// Push notifications to the iPhone and Mac apps, through Apple's push service (APNs). The apps
// register their device tokens (PUT /v1/app/push-device, kept in Convex `pushDevices`); what's
// worth a push is decided next to the event (a routine run failed: routines.finishRun) and sent
// from here. Needs an APNs key (.p8) from the Apple Developer account; without one nothing is
// sent and nothing else changes.
import { connect, constants, type ClientHttp2Session } from "node:http2";
import { importPKCS8, SignJWT } from "jose";
import { api, type Control } from "./control.ts";

export interface ApnsConfig {
  teamId: string;
  keyId: string;
  /** The .p8 key's PEM text. */
  privateKey: string;
  /** The apps' bundle id (the iPhone and Mac apps share one). */
  topic: string;
}

export interface PushMessage {
  title: string;
  body: string;
  /** An ambient:// link the app opens when the notification is tapped. */
  url?: string;
  /** Groups the app's notifications in Notification Center. */
  thread?: string;
  /** A newer notification with the same id replaces the one still showing (at most 64 bytes). */
  collapseId?: string;
}

export interface PushDevice {
  token: string;
  sandbox: boolean;
}

/** "gone": Apple won't take this token (the app was deleted, or the wrong environment). */
export type PushOutcome = "sent" | "gone" | "failed";
export type PushSender = (device: PushDevice, message: PushMessage) => Promise<PushOutcome>;
/** Has the widgets behind a WidgetKit token ask the server again (widget-pushes.ts). Carries nothing. */
export type WidgetSender = (device: PushDevice) => Promise<PushOutcome>;
/** One push to Apple; the alerts and the widgets' reloads share its key and connections. */
type Apns = (device: PushDevice, headers: Record<string, string>, payload: unknown) => Promise<PushOutcome>;

export const APNS_ORIGINS = { production: "https://api.push.apple.com", sandbox: "https://api.sandbox.push.apple.com" };
/** Apple wants a new provider token at most every 20 minutes and at least every 60. */
const TOKEN_TTL_MS = 50 * 60_000;
const TIMEOUT_MS = 10_000;
/** Kept by Apple while the device is offline, then dropped. */
const EXPIRES_S = 24 * 3600;
/** A device that was off longer than this has its widget ask on its own anyway. */
const WIDGET_EXPIRES_S = 3600;
const GONE = new Set(["BadDeviceToken", "DeviceTokenNotForTopic", "Unregistered"]);

export function apnsSenders(config: ApnsConfig | undefined, origins = APNS_ORIGINS): { alert: PushSender; widget: WidgetSender } | undefined {
  if (!config) return undefined;
  const send = apns(config, origins);
  return {
    alert: (device, message) =>
      send(
        device,
        {
          "apns-topic": config.topic,
          "apns-push-type": "alert",
          "apns-priority": "10",
          "apns-expiration": String(Math.floor(Date.now() / 1000) + EXPIRES_S),
          ...(message.collapseId ? { "apns-collapse-id": message.collapseId } : {}),
        },
        {
          aps: { alert: { title: message.title, body: message.body }, sound: "default", ...(message.thread ? { "thread-id": message.thread } : {}) },
          ...(message.url ? { url: message.url } : {}),
        },
      ),
    // The topic, type and payload are WidgetKit's ("Updating widgets with WidgetKit push notifications").
    widget: (device) =>
      send(
        device,
        { "apns-topic": `${config.topic}.push-type.widgets`, "apns-push-type": "widgets", "apns-priority": "10", "apns-expiration": String(Math.floor(Date.now() / 1000) + WIDGET_EXPIRES_S) },
        { aps: { "content-changed": true } },
      ),
  };
}

export const apnsSender = (config: ApnsConfig | undefined, origins = APNS_ORIGINS): PushSender | undefined => apnsSenders(config, origins)?.alert;

function apns(config: ApnsConfig, origins: typeof APNS_ORIGINS): Apns {
  const key = importPKCS8(config.privateKey, "ES256");
  let jwt: { value: string; at: number } | undefined;
  const providerToken = async (renew: boolean) => {
    if (!renew && jwt && Date.now() - jwt.at < TOKEN_TTL_MS) return jwt.value;
    const value = await new SignJWT({}).setProtectedHeader({ alg: "ES256", kid: config.keyId }).setIssuer(config.teamId).setIssuedAt().sign(await key);
    jwt = { value, at: Date.now() };
    return value;
  };

  // One HTTP/2 connection per environment, kept open as Apple asks, opened again once it closes.
  const sessions = new Map<string, ClientHttp2Session>();
  const session = (origin: string) => {
    const open = sessions.get(origin);
    if (open && !open.closed && !open.destroyed) return open;
    const s = connect(origin);
    const forget = () => {
      if (sessions.get(origin) === s) sessions.delete(origin);
    };
    s.on("error", (err) => {
      forget();
      console.warn(`[push] apns connection: ${err.message}`);
    });
    s.on("goaway", forget);
    s.on("close", forget);
    // An idle connection never keeps the process running, but one with a push on the way does:
    // the one-shot jobs (digest) would otherwise exit mid-send with an unsettled await (code 13).
    s.unref();
    sessions.set(origin, s);
    return s;
  };
  const inFlight = new Map<ClientHttp2Session, number>();
  const hold = (s: ClientHttp2Session) => {
    inFlight.set(s, (inFlight.get(s) ?? 0) + 1);
    s.ref();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (inFlight.get(s) ?? 1) - 1;
      if (left > 0) return void inFlight.set(s, left);
      inFlight.delete(s);
      if (!s.destroyed) s.unref();
    };
  };

  const post = (origin: string, token: string, headers: Record<string, string>, body: string) =>
    new Promise<{ status: number; reason?: string }>((resolve, reject) => {
      const s = session(origin);
      const release = hold(s);
      const req = s.request({ ":method": "POST", ":path": `/3/device/${token}`, "content-type": "application/json", ...headers });
      let status = 0;
      let data = "";
      req.on("close", release);
      req.setTimeout(TIMEOUT_MS, () => {
        req.close(constants.NGHTTP2_CANCEL);
        release();
        reject(new Error("timed out"));
      });
      req.on("response", (h) => (status = Number(h[":status"])));
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => (data += chunk));
      req.on("end", () => {
        let reason: string | undefined;
        try {
          reason = (JSON.parse(data) as { reason?: string }).reason;
        } catch {
          // 200 has no body
        }
        release();
        resolve({ status, reason });
      });
      req.on("error", (err) => {
        release();
        reject(err);
      });
      req.end(body);
    });

  return async (device, headers, message) => {
    const payload = JSON.stringify(message);
    const origin = device.sandbox ? origins.sandbox : origins.production;
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const out = await post(origin, device.token, { ...headers, authorization: `bearer ${await providerToken(attempt > 0)}` }, payload);
        if (out.status === 200) return "sent";
        if (out.status === 410 || (out.reason && GONE.has(out.reason))) return "gone";
        if (out.status === 403 && out.reason === "ExpiredProviderToken" && attempt === 0) continue;
        console.warn(`[push] apns refused: ${out.status} ${out.reason ?? ""}`);
        return "failed";
      }
      return "failed";
    } catch (err) {
      console.warn(`[push] apns unreachable: ${(err as Error).message}`);
      return "failed";
    }
  };
}

/** Sends a user's notifications to each app install they're signed in on. Never throws. */
export class Notifier {
  constructor(private d: { control: Control; send?: PushSender }) {}

  async notify(uid: string, message: PushMessage): Promise<void> {
    const send = this.d.send;
    if (!send) return;
    try {
      const devices = await this.d.control.q(api.push.devices, { uid: uid as never });
      await Promise.all(devices.map((device) => this.deliver(send, device, message)));
    } catch (err) {
      console.warn(`[push] couldn't notify: ${(err as Error).message}`);
    }
  }

  private deliver(send: PushSender, device: PushDevice, message: PushMessage): Promise<PushOutcome> {
    const { control } = this.d;
    return deliver((d) => send(d, message), device, {
      moved: (d) => control.m(api.push.setSandbox, d),
      gone: (token) => control.m(api.push.removeDevice, { token }),
    });
  }
}

/** Sends to one device, and keeps where it is up to date when Apple won't take the token there. */
export async function deliver(send: WidgetSender, device: PushDevice, on: { moved: (d: PushDevice) => Promise<unknown>; gone: (token: string) => Promise<unknown> }): Promise<PushOutcome> {
  const first = await send(device);
  if (first !== "gone") return first;
  // A token from the other environment (a Release build run from Xcode, say) is refused as a
  // bad token: try that environment once before giving the device up.
  const other = { token: device.token, sandbox: !device.sandbox };
  const second = await send(other);
  if (second === "sent") await on.moved(other);
  // Only when both refuse it: Apple out of reach for the second says nothing about the token.
  else if (second === "gone") await on.gone(device.token);
  return second;
}
