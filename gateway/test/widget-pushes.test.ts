// The Bots widget's pushes: WidgetKit's request to a stand-in Apple, when a change is worth one
// (at once, or grouped), and the whole path from a widget registering to a bot's run reaching it.
import { createServer, type IncomingHttpHeaders } from "node:http2";
import type { AddressInfo } from "node:net";
import { exportPKCS8, generateKeyPair } from "jose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Control } from "../src/control.ts";
import { apnsSenders, type PushDevice, type PushOutcome } from "../src/push.ts";
import { WidgetPushes, type WidgetShown } from "../src/widget-pushes.ts";
import { appCall, signIn, startStack, type Stack } from "./helpers.ts";

/** As long as WidgetKit's in the simulator. */
const TOKEN = "b2".repeat(128);

it("asks Apple as WidgetKit wants it", async () => {
  const seen: { headers: IncomingHttpHeaders; body: string }[] = [];
  const apple = createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      seen.push({ headers: req.headers, body });
      res.writeHead(200);
      res.end();
    });
  });
  await new Promise<void>((r) => apple.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${(apple.address() as AddressInfo).port}`;
  const privateKey = await exportPKCS8((await generateKeyPair("ES256", { extractable: true })).privateKey);
  const send = apnsSenders({ teamId: "TEAM123456", keyId: "KEY1234567", privateKey, topic: "com.example.brain" }, { production: origin, sandbox: origin })!;
  expect(await send.widget({ token: TOKEN, sandbox: true })).toBe("sent");
  expect(seen[0]!.headers).toMatchObject({ ":path": `/3/device/${TOKEN}`, "apns-topic": "com.example.brain.push-type.widgets", "apns-push-type": "widgets" });
  expect(JSON.parse(seen[0]!.body)).toEqual({ aps: { "content-changed": true } });
  // An alert goes over the same connection, signed with the same token (Apple limits new ones).
  await send.alert({ token: TOKEN, sandbox: true }, { title: "a", body: "b" });
  expect(seen[1]!.headers.authorization).toBe(seen[0]!.headers.authorization);
  await new Promise<void>((r) => apple.close(() => r()));
});

describe("when a change is worth a push", () => {
  let shown: (s: WidgetShown | null) => void;
  let people: (uids: string[]) => void;
  let sent: number;
  let pushes: WidgetPushes;
  let outcome: PushOutcome;
  let calls: string[];
  const MIN = 60_000;
  beforeEach(() => {
    vi.useFakeTimers();
    sent = 0;
    outcome = "sent";
    calls = [];
    const control = {
      m: async (_f: unknown, args: Record<string, unknown>) => {
        calls.push("sentAt" in args ? "release" : "claim");
        return [{ token: TOKEN, sandbox: false }];
      },
    } as unknown as Control;
    pushes = new WidgetPushes({
      control,
      send: async () => (sent++, outcome),
      source: { people: (f) => ((people = f), () => {}), shown: (_uid, f) => ((shown = f), () => {}) },
      burst: 2,
    });
    pushes.start();
    people(["u1"]);
  });
  afterEach(() => {
    pushes.stop();
    vi.useRealTimers();
  });
  const settle = () => vi.advanceTimersByTimeAsync(2_000);

  it("changes that come together go as one", async () => {
    shown({ urgent: "", news: "a" });
    shown({ urgent: "", news: "b" });
    shown({ urgent: "q1", news: "b" });
    await settle();
    expect(sent).toBe(1);
  });

  it("who started and finished: a few in a row, then one with the latest each quarter of an hour; a question never waits", async () => {
    for (const news of ["a", "b"]) {
      shown({ urgent: "", news });
      await settle();
    }
    expect(sent).toBe(2);
    for (const news of ["c", "d", "e"]) {
      shown({ urgent: "", news });
      await settle();
    }
    expect(sent).toBe(2);
    shown({ urgent: "q1", news: "e" });
    await settle();
    expect(sent).toBe(3);
    shown({ urgent: "q1", news: "f" });
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(sent).toBe(3);
    await vi.advanceTimersByTimeAsync(11 * MIN);
    expect(sent).toBe(4);
    expect(pushes.counts().days[0]).toMatchObject({ held: 4, busiest: 4 });
  });

  it("one that didn't get out is unsent again and tried again, until it does", async () => {
    outcome = "failed";
    shown({ urgent: "q1", news: "a" });
    await settle();
    expect(calls).toEqual(["claim", "release"]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sent).toBe(2);
    outcome = "sent";
    await vi.advanceTimersByTimeAsync(2 * MIN);
    expect(sent).toBe(3);
    await vi.advanceTimersByTimeAsync(60 * MIN);
    expect(sent).toBe(3);
    expect(pushes.counts()).toMatchObject({ people: 1, days: [{ urgent: 1, news: 0, failed: 2, busiest: 1 }] });
  });

  it("gives up after four more tries; the next change starts over", async () => {
    outcome = "failed";
    shown({ urgent: "q1", news: "a" });
    await vi.advanceTimersByTimeAsync(180 * MIN);
    expect(sent).toBe(5);
    outcome = "sent";
    shown({ urgent: "q1", news: "b" });
    await settle();
    expect(sent).toBe(6);
  });

  it("no push for the same thing, nor once the widget is gone", async () => {
    shown({ urgent: "", news: "a" });
    await settle();
    shown({ urgent: "", news: "a" });
    await settle();
    expect(sent).toBe(1);
    shown({ urgent: "q1", news: "a" });
    people([]);
    await settle();
    expect(sent).toBe(1);
  });
});

describe("a bot's changes reach the widget", () => {
  let s: Stack;
  let lena: string;
  let ben: string;
  let host: string;
  let id: string;
  const sent: PushDevice[] = [];
  const refused = new Set<string>();
  let down = false;
  const send = async (d: PushDevice): Promise<PushOutcome> => {
    if (refused.has(`${d.token}:${d.sandbox}`)) return "gone";
    if (down) return "failed";
    sent.push(d);
    return "sent";
  };
  const hostCall = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${s.origin}${path}`, { method, headers: { authorization: `Bearer ${host}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
  };
  const start = async () => ((await hostCall("POST", `/v1/host/routines/${id}/runs`)).run as { id: string }).id;
  const finish = (run: string, status = "succeeded") => hostCall("POST", `/v1/host/runs/${run}`, { status, summary: "Done." });
  const pushes = (n: number) => vi.waitFor(() => expect(sent).toHaveLength(n));
  const quiet = async (n: number) => {
    await new Promise((r) => setTimeout(r, 120));
    expect(sent).toHaveLength(n);
  };
  const devices = () => s.t.run(async (ctx) => ctx.db.query("widgetDevices").collect());

  beforeAll(async () => {
    s = await startStack({ push: async () => "sent", widgetPush: { send, settleMs: 5, burst: 1000, retryMs: Array(100).fill(20) } });
    lena = (await signIn(s, "apple-lena", "Lena Vogel")).access_token;
    ben = (await signIn(s, "apple-ben", "Ben Weiss")).access_token;
    const code = String((await appCall(s, lena, "POST", "/v1/app/computers", { name: "Build server" })).json.code);
    const setup = await fetch(`${s.origin}/v1/host/setup`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, info: { hostname: "srv", os: "Linux", runner: "0.1.0", claude: "2" } }) });
    host = String(((await setup.json()) as { token: string }).token);
    id = ((await appCall(s, lena, "POST", "/v1/app/routines", { name: "Blog draft", prompt: "Draft it.", schedule: { every: "day", time: "08:00", timezone: "Europe/Vienna" } })).json.routine as { id: string }).id;
  });
  afterAll(() => s.close());

  it("the widget registers its own token; it shows the latest already, so nothing is sent", async () => {
    expect((await appCall(s, lena, "PUT", "/v1/app/widget-push", { token: "nope", sandbox: true })).status).toBe(400);
    const r = await appCall(s, lena, "PUT", "/v1/app/widget-push", { token: TOKEN.toUpperCase(), sandbox: true });
    expect(r).toMatchObject({ status: 200, json: { pushes: true } });
    expect(await devices()).toMatchObject([{ token: TOKEN, sandbox: true }]);
    // Never where notifications go.
    expect(await s.t.run(async (ctx) => ctx.db.query("pushDevices").collect())).toEqual([]);
    await quiet(0);
  });

  it("a run starts, ends, fails; its thread being read is no news", async () => {
    const run = await start();
    await pushes(1);
    expect(sent[0]).toEqual({ token: TOKEN, sandbox: true });
    await finish(run);
    await pushes(2);
    await appCall(s, lena, "GET", `/v1/app/routines/${id}/thread`);
    await quiet(2);
    const next = await start();
    await pushes(3);
    await finish(next, "failed");
    await pushes(4);
  });

  it("a question that waits for her, and it being answered", async () => {
    const uid = ((await appCall(s, lena, "GET", "/v1/app/me")).json.user as { uid: string }).uid;
    const d = (await s.control.m(s.api.bots.createDecision, { uid: uid as never, iv: "x", ct: "x", urgent: false, now: Date.now() })) as unknown as { id: string };
    await pushes(5);
    await s.control.m(s.api.bots.resolveDecision, { uid: uid as never, id: d.id, answerIv: "x", answerCt: "x", by: "Lena", via: "app", now: Date.now() });
    await pushes(6);
  });

  it("someone else's bots don't reach it", async () => {
    await appCall(s, ben, "POST", "/v1/app/computers", { name: "Ben's" });
    await quiet(6);
  });

  it("a token from the other environment is moved there; one Apple refuses in both goes, and pushes stop", async () => {
    refused.add(`${TOKEN}:true`);
    const run = await start();
    await pushes(7);
    expect(sent[6]!.sandbox).toBe(false);
    await vi.waitFor(async () => expect(await devices()).toMatchObject([{ sandbox: false }]));
    refused.add(`${TOKEN}:false`);
    await finish(run);
    await vi.waitFor(async () => expect(await devices()).toEqual([]));
    expect(await s.t.run(async (ctx) => ctx.db.query("widgetReloads").collect())).toEqual([]);
    refused.clear();
    await finish(await start());
    await quiet(7);
  });

  it("Apple out of reach: sent once it's back, and the token is kept", async () => {
    await appCall(s, lena, "PUT", "/v1/app/widget-push", { token: TOKEN, sandbox: true });
    down = true;
    const run = await start();
    await vi.waitFor(async () => expect(await s.t.run(async (ctx) => ctx.db.query("widgetReloads").collect())).toMatchObject([{ news: "unsent" }]));
    // The other environment out of reach isn't a refusal.
    refused.add(`${TOKEN}:true`);
    await new Promise((r) => setTimeout(r, 60));
    expect(await devices()).toHaveLength(1);
    refused.clear();
    down = false;
    await pushes(8);
    await finish(run);
    await pushes(9);
  });

  it("a widget silent for a week (signed out offline) gets nothing more, and is swept", async () => {
    const old = Date.now() - 8 * 24 * 3600_000;
    await s.t.run(async (ctx) => ctx.db.patch((await ctx.db.query("widgetDevices").collect())[0]!._id, { updatedAt: old }));
    await finish(await start());
    await quiet(9);
    expect(await s.t.mutation(s.internal.widgets.sweepSilent, {})).toBe(1);
    expect(await devices()).toEqual([]);
    expect(await s.t.run(async (ctx) => ctx.db.query("widgetReloads").collect())).toEqual([]);
  });

  it("signing out takes it back, only its own account's; deleting the account too", async () => {
    await appCall(s, lena, "PUT", "/v1/app/widget-push", { token: TOKEN, sandbox: true });
    await appCall(s, ben, "DELETE", `/v1/app/widget-push/${TOKEN}`);
    expect(await devices()).toHaveLength(1);
    expect((await appCall(s, lena, "DELETE", `/v1/app/widget-push/${TOKEN}`)).status).toBe(204);
    expect(await devices()).toEqual([]);
    await appCall(s, ben, "PUT", "/v1/app/widget-push", { token: TOKEN, sandbox: true });
    expect((await appCall(s, ben, "DELETE", "/v1/app/me", {})).status).toBe(200);
    expect(await devices()).toEqual([]);
    expect(await s.t.run(async (ctx) => ctx.db.query("widgetReloads").collect())).toEqual([]);
  });
});
