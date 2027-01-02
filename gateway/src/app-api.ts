// /v1/app/*: the iOS app's API. In the MVP the app talks only to the gateway;
// Convex sits behind it.
import { tellOwner } from "./team-handover.ts";
import { CLAUDE_CODE_PLUGIN, claudeCodeInstall, clientKind, connectLinks, type AgentKind } from "./connect-agents.ts";
import express, { type NextFunction, type Request, type RequestHandler, type Response, type Router } from "express";
import { z } from "zod";
import { SyncRequest, TeamNoteV1 } from "@brain/spec";
import { GitError, HasContent, QueryRequest, dispatchQuery, fileLinks, renderListing, type WikiReader } from "@brain/wiki";
import type { AppAccess } from "./auth/app-access.ts";
import type { AppleRevoker } from "./auth/apple-revoke.ts";
import type { Pairing } from "./auth/pairing.ts";
import type { PatService } from "./auth/pats.ts";
import { api, type Control } from "./control.ts";
import { sha256Hex } from "./crypto.ts";
import type { Directory } from "./directory.ts";
import { addressKey, inFlight, limiter } from "./limiter.ts";
import { appStores, meetingBrief, waitingOn } from "./briefs.ts";
import { localDay, validZone } from "./digest.ts";
import type { PersonalStore } from "./personal.ts";
import { BrainWiki, brainRepoStatus, type PersonalWikis } from "./personal-wiki.ts";
import type { PersonalRepos } from "./repos/personal.ts";
import { routineAppRoutes } from "./routines/route.ts";
import { botAppRoutes } from "./bots/route.ts";
import type { BotService } from "./bots/service.ts";
import type { AmbientChat } from "./bots/ambient.ts";
import type { AdminService } from "./bots/admin.ts";
import type { DecisionService } from "./bots/decisions.ts";
import type { Folders } from "./bots/files.ts";
import type { RoutineService } from "./routines/service.ts";
import { openMeta, type SessionService } from "./sessions/service.ts";
import type { EventHub, Revisions } from "./revisions.ts";
import type { LiveText } from "./bots/live.ts";
import { TeamServerError, type TeamLink } from "./teams.ts";
import { SettingsService, type Reply } from "./team-admin.ts";
import type { CodeHasher } from "./auth/codes.ts";
import type { MicrosoftConnectFlow } from "./microsoft-connect.ts";
import type { SignInNonces } from "./auth/signin-nonce.ts";
import { VoiceBody, Voices } from "./voices.ts";
import { upkeepOf, type UpkeepComputers } from "./upkeep.ts";
import { serverKind } from "./relay.ts";
import { PeopleService } from "./people.ts";
import { endOutsideAccess } from "./account-goodbye.ts";

export interface AppApiDeps {
  /** An AI app's name, by its client id (oidc-provider's registered clients). */
  clientName?: (clientId: string) => Promise<string | undefined>;
  /** An OAuth client's name and redirect URIs (which AI app it is: connect-agents.ts). */
  clientInfo?: (clientId: string) => Promise<{ name?: string; redirectUris: string[] } | undefined>;
  /** This server's public address (connect links and the Claude Code plugin's server). */
  origin?: string;
  /** Sign-in nonces for Apple, Microsoft and Google (auth/signin-nonce.ts). */
  signInNonces: SignInNonces;
  /** Invite codes are stored keyed (auth/codes.ts). */
  codes: CodeHasher;
  control: Control;
  directory: Directory;
  /** Who an app request is from (its DPoP-bound access token); the apps sign in at /oauth. */
  access: AppAccess;
  pairing: Pairing;
  personal: PersonalStore;
  /** Each person's wiki, wherever it is (personal-wiki.ts): every page read and write goes here. */
  wiki: PersonalWikis;
  teams: TeamLink;
  pats: PatService;
  repos: PersonalRepos;
  sessions: SessionService;
  routines: RoutineService;
  /** Teams and the person's profile (people.ts): the same service as the AI apps' tools. */
  people?: PeopleService;
  /** Where the person's brain upkeep runs (upkeep.ts): their own computer. */
  upkeep?: UpkeepComputers;
  /** Bots and the chat with Ambient (docs/bots.md). */
  bots?: BotService;
  ambient?: AmbientChat;
  admin?: AdminService;
  decisions?: DecisionService;
  folders?: Folders;
  /** A recorded meeting landed in someone's brain: automations may listen (docs/bots.md, "Automations"). */
  onMeetingNote?: (e: { uid: string; title: string; ref: string; team: string | null }) => void;
  appleRevoke: AppleRevoker;
  /** Microsoft's app registration id the apps sign in with (/v1/app/config), when there is one. */
  microsoftClientId?: string;
  /** Google's OAuth client id the apps sign in with (/v1/app/config), when there is one. */
  googleClientId?: string;
  /** Whether the apps can sign in with Apple here (a self-hosted server may take only Microsoft, or neither). */
  appleSignIn: boolean;
  /** "Connect Microsoft 365" with Ambient's own Microsoft app, when this server has it. */
  microsoftConnect?: MicrosoftConnectFlow;
  /** What the app checks at launch, before anyone signs in. */
  appConfig: { minimumVersion?: string; updateUrl?: string };
  revisions: Revisions;
  events: EventHub;
  /** Bots' answers as they're written (event: bot_live), for the threads the user may read. */
  live?: LiveText;
  /** Whether this server pushes to the Bots widget (widget-pushes.ts). */
  widgetPushes?: boolean;
  /** How long an event stream stays open before the app reconnects (with a fresh token). */
  streamMaxMs?: number;
}

const SessionRules = z.object({ rules: z.array(z.object({ match: z.string().trim().min(2).max(200), team: z.string().min(1).max(80) })).max(50) });
const InviteBody = z.object({ role: z.enum(["admin", "member"]).optional(), uses: z.number().int().min(1).max(100).optional(), days: z.number().int().min(1).max(90).optional() });

const DeleteAccount = z.object({
  authorizationCode: z.string().min(10).max(4000).optional(),
  /** The person's computers that stay with the team they serve (GET /v1/app/me/deletion lists them). */
  keepComputers: z.array(z.string().min(1).max(80)).max(20).optional(),
});

/** An app install's APNs device token (hex; 32 bytes today, longer allowed). */
/** Apple keeps the length open: a phone's is 64 characters, WidgetKit's in the simulator 256. */
const PushToken = z.string().regex(/^[0-9a-fA-F]{64,512}$/);
const PushDeviceBody = z.object({
  token: PushToken,
  sandbox: z.boolean(),
  platform: z.enum(["ios", "macos"]),
  /** IANA time zone, for pushes meant for the morning. */
  timeZone: z.string().max(64).regex(/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+){0,2}$/).optional(),
});

/** A calendar meeting about to start: its title and who's invited, as the calendar names them. */
const BriefBody = z.object({ title: z.string().max(200).optional(), attendees: z.array(z.string().min(1).max(120)).min(1).max(20) });


/** Live event streams one account can hold open at once (see /v1/app/events). */
export const MAX_STREAMS = 8;

export function appApiRouter(d: AppApiDeps): Router {
  const r = express.Router();
  const settings = new SettingsService(d);
  // Teams and the person's own profile (people.ts), shared with the AI apps' tools.
  const people = d.people ?? new PeopleService({ control: d.control, directory: d.directory, teams: d.teams, codes: d.codes, wiki: d.wiki, microsoftConnect: d.microsoftConnect });
  /** A service's answer as the route's response (204: no body). */
  const send = (res: Response, out: Reply) => {
    if (out.status === 204) res.status(204).end();
    else res.status(out.status).json(out.json);
  };
  const voices = new Voices(d);
  // Sync batches may carry transcripts; the app splits batches well below this. Routes put `auth`
  // before `json`, so nobody can make the gateway inflate and buffer a body without signing in,
  // and an account has a few bodies in the works at a time (its devices), not hundreds at 8 MB.
  const parse = express.json({ limit: "8mb" });
  const bodies = inFlight(6);
  const json: RequestHandler = (req, res, next) => {
    const release = bodies((res.locals.uid as string | undefined) ?? addressKey(req.ip));
    if (!release) {
      res.status(429).json({ error: "slow_down" });
      return;
    }
    res.on("close", release);
    parse(req, res, next);
  };
  const authLimit = limiter(30);
  const userLimit = limiter(240);

  const auth = async (req: Request, res: Response, next: NextFunction) => {
    const uid = await d.access(req);
    if (!uid || !(await d.directory.user(uid))) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }
    if (!userLimit(uid)) {
      res.status(429).json({ error: "slow_down" });
      return;
    }
    res.locals.uid = uid;
    next();
  };
  const uidOf = (res: Response) => res.locals.uid as string;

  // ---- launch config (no sign-in needed) ----

  // A nonce for Sign in with Apple, Microsoft or Google: the app puts it into the request, they sign it
  // into the ID token, and this server's sign-in step takes only its own (auth/signin-nonce.ts).
  const nonceLimit = limiter(60);
  r.get("/v1/app/sign-in-nonce", (req, res) => {
    res.set("Cache-Control", "no-store");
    if (!nonceLimit(addressKey(req.ip))) {
      res.status(429).json({ error: "slow_down" });
      return;
    }
    res.json(d.signInNonces.issue());
  });

  // An app older than `minimumVersion` asks to be updated before it goes on (it can't keep in
  // step with the server any more).
  r.get("/v1/app/config", (_req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({
      minimumVersion: d.appConfig.minimumVersion ?? null,
      updateUrl: d.appConfig.updateUrl ?? null,
      // The apps show "Continue with Microsoft" only when this is set,
      microsoftClientId: d.microsoftClientId ?? null,
      // And "Continue with Google" only when this is.
      googleClientId: d.googleClientId ?? null,
      // and "Continue with Apple" unless this is false (apps before it always show it).
      appleSignIn: d.appleSignIn,
      // Team settings offer "Connect Microsoft 365" (Ambient's own Microsoft app) when true.
      microsoftConnect: !!d.microsoftConnect,
    });
  });

  // ---- sign-in: the OAuth server (/oauth/authorize, then oauth/interactions.ts) ----

  // ---- account ----

  // ---- what changed: the apps fetch only what moved ----

  // The user's revisions now (revisions.forUser): at launch and back in the app, before
  // deciding what to fetch.
  r.get("/v1/app/revisions", auth, async (_req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({ revisions: await d.revisions.forUser(uidOf(res)) });
  });

  // Live streams per account, oldest first: a few devices each, so past MAX_STREAMS the oldest
  // closes (its app reconnects if it's still there). Each holds a socket and a timer for up to
  // streamMaxMs, and the per-account rate limit alone would let one account keep thousands open.
  const streams = new Map<string, (() => void)[]>();
  // The same, live, while the app is open: server-sent events, a `revisions` event at once and
  // another whenever something moves. Closed after `streamMaxMs`, and the app reconnects with a
  // fresh token; a comment every 25 s keeps proxies from closing an idle stream.
  r.get("/v1/app/events", auth, (req, res) => {
    const uid = uidOf(res);
    res.status(200);
    res.set({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();
    const send = (chunk: string) => {
      if (!res.writableEnded) res.write(chunk);
    };
    send("retry: 5000\n\n");
    const stopRevisions = d.events.subscribe(uid, (revisions) => send(`event: revisions\ndata: ${JSON.stringify(revisions)}\n\n`));
    const stopLive = d.live?.subscribe(uid, (e) => send(`event: bot_live\ndata: ${JSON.stringify(e)}\n\n`));
    const stopChats = d.live?.subscribeChats(uid, (e) => send(`event: chat\ndata: ${JSON.stringify(e)}\n\n`));
    const stop = () => {
      stopRevisions();
      stopLive?.();
      stopChats?.();
    };
    const ping = setInterval(() => send(": ping\n\n"), 25_000);
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearInterval(ping);
      clearTimeout(end);
      stop();
      const list = streams.get(uid);
      const i = list?.indexOf(close) ?? -1;
      if (list && i >= 0) list.splice(i, 1);
      if (list?.length === 0) streams.delete(uid);
    };
    const close = () => {
      finish();
      res.end();
    };
    const end = setTimeout(close, d.streamMaxMs ?? 10 * 60_000);
    req.on("close", finish);
    const list = streams.get(uid) ?? [];
    list.push(close);
    streams.set(uid, list);
    while (list.length > MAX_STREAMS) list.shift()!();
  });

  // How the brain's upkeep is doing (upkeep.ts): pages current, notes waiting for the computer, or why not.
  r.get("/v1/app/me/upkeep", auth, async (_req, res) => {
    res.json(await upkeepOf(d, uidOf(res)));
  });

  r.get("/v1/app/me", auth, async (_req, res) => {
    const uid = uidOf(res);
    const [user, teams, record, aiApp] = await Promise.all([
      d.directory.user(uid),
      d.directory.teamsOf(uid),
      d.control.q(api.users.get, { uid }),
      d.control.m(api.users.checkAppConnected, { uid: uid as never, now: Date.now() }),
    ]);
    res.json({
      user,
      // Where each team's brain runs: Ambient's server ("hosted"), the team's computer, or nowhere yet.
      teams: teams.map((t) => ({ slug: t.slug, name: t.name, status: t.status, role: t.role, peopleSlug: t.peopleSlug, server: serverKind(t.serverUrl), personalOnTeamComputer: t.personalOnTeamComputer ?? false })),
      // Claude upkeep is opt-in: the app asks once (consolidateAsked) and it's off until then.
      prefs: { consolidate: record?.consolidate ?? false, consolidateAsked: record?.consolidateAsked ?? false, digest: record?.digest ?? true, pcc: record?.pcc ?? true },
      // What's left to set up (the app's reminder dot).
      setup: { aiAppConnected: aiApp.connected },
    });
  });

  // What deleting the account does to the person's teams, for the app to show before (and to ask
  // whether their computer stays with a team that runs on it).
  r.get("/v1/app/me/deletion", auth, async (_req, res) => {
    res.set("Cache-Control", "no-store").json({ teams: await d.control.q(api.users.deletionPlan, { uid: uidOf(res) as never }) });
  });

  // Delete the account and everything of it: tokens stop working at once, owned teams pass to the
  // longest-standing admin or member (a team with nobody else is deleted too), a computer in
  // `keepComputers` stays with the team it serves, personal pages,
  // keys, the voice fingerprint, repos, sessions, routines, secrets and AI-app connections are
  // deleted, and Apple's token is revoked when the app sent a fresh authorization code (App Store
  // 5.1.1(v)). Access to other services is ended first (account-goodbye.ts); `unfinished` names
  // the ones where that didn't work.
  r.delete("/v1/app/me", auth, json, async (req, res) => {
    const body = DeleteAccount.safeParse(req.body ?? {});
    if (!body.success) {
      res.status(400).json({ error: "bad_request" });
      return;
    }
    const uid = uidOf(res);
    const own = await d.control.m(api.users.closeOwnTeams, { uid: uid as never });
    const ownTeams = own.map((t) => ({
      id: String(t.id),
      slug: t.slug,
      erase: async () => {
        const erased = await d.teams.erase({ ...t, id: String(t.id) });
        if (erased) await d.control.m(api.teams.serverErased, { teamId: t.id, now: Date.now() });
        return erased;
      },
    }));
    const [apple, unfinished] = await Promise.all([d.appleRevoke(body.data.authorizationCode), endOutsideAccess(d.folders, uid, ownTeams)]);
    const begun = await d.control.m(api.users.beginDeletion, { uid: uid as never, now: Date.now(), ...(body.data.keepComputers ? { keepComputers: body.data.keepComputers } : {}) });
    d.directory.invalidate(uid);
    if (!begun.ok) {
      res.status(404).json({ error: begun.error });
      return;
    }
    let done = false;
    for (let i = 0; i < 5000 && !done; i++) done = (await d.control.m(api.users.purgeBatch, { uid: uid as never })).done;
    await d.control.m(api.oauth.destroyByAccount, { accountId: uid });
    for (const t of begun.tell) for (const to of t.uids) void tellOwner(d, String(to), t);
    console.log(`[gateway] account deleted (${begun.teams.length} teams, apple ${apple}${unfinished.length ? `, not ended: ${unfinished.join(", ")}` : ""}${done ? "" : ", purge unfinished"})`);
    res.json({ deleted: done, apple, teams: begun.teams, unfinished });
  });

  r.post("/v1/app/me/prefs", auth, json, async (req, res) => {
    const consolidate = typeof req.body?.consolidate === "boolean" ? (req.body.consolidate as boolean) : undefined;
    const digest = typeof req.body?.digest === "boolean" ? (req.body.digest as boolean) : undefined;
    const pcc = typeof req.body?.pcc === "boolean" ? (req.body.pcc as boolean) : undefined;
    if (consolidate === undefined && digest === undefined && pcc === undefined) {
      res.status(400).json({ error: "bad_request" });
      return;
    }
    res.json({ prefs: await settings.prefs(uidOf(res), { consolidate, digest, pcc }) });
  });

  // ---- before a meeting, and what's waiting on you (briefs.ts) ----

  // The app asks when a meeting with others is about to start (it reads the calendar on the
  // device; only the attendees' names come here, to look up their pages).
  r.post("/v1/app/briefs", auth, json, async (req, res) => {
    const body = BriefBody.safeParse(req.body ?? {});
    if (!body.success) {
      res.status(400).json({ error: "bad_request" });
      return;
    }
    const uid = uidOf(res);
    const stores = await appStores(uid, d);
    res.set("Cache-Control", "no-store").json(await meetingBrief(stores, body.data.attendees, body.data.title ?? null));
  });

  r.get("/v1/app/actions", auth, async (req, res) => {
    const uid = uidOf(res);
    const zone = validZone(typeof req.query.tz === "string" ? req.query.tz : undefined);
    const [stores, user] = await Promise.all([appStores(uid, d), d.directory.user(uid)]);
    res.set("Cache-Control", "no-store").json(await waitingOn(stores, user?.name, localDay(new Date(), zone)));
  });

  // ---- about you: the `me` page every AI app starts from (me.ts) ----

  r.get("/v1/app/me/about", auth, async (_req, res) => {
    res.json(await people.about(uidOf(res)));
  });

  // What they write about themselves, kept word for word; Claude's upkeep writes the rest of
  // the page from it and their notes (when upkeep is on).
  r.put("/v1/app/me/about", auth, json, async (req, res) => {
    send(res, await people.setAbout(uidOf(res), req.body?.about));
  });

  r.post("/v1/app/me/name", auth, json, async (req, res) => {
    send(res, await people.rename(uidOf(res), req.body?.name));
  });

  // ---- your voice (voices.ts) ----

  // The fingerprint a device learned from the user's own voice. It replaces the one stored, goes
  // to the user's other devices, and to every active team they're in, so the members' apps can
  // name them in recordings.
  r.put("/v1/app/me/voice", auth, json, async (req, res) => {
    const body = VoiceBody.safeParse(req.body ?? {});
    if (!body.success) {
      res.status(400).json({ error: "bad_request", message: "Send the fingerprint as 64 to 1024 numbers, with the model that made it." });
      return;
    }
    if (!(await voices.put(uidOf(res), body.data))) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }
    res.status(204).end();
  });

  r.get("/v1/app/me/voice", auth, async (_req, res) => {
    res.set("Cache-Control", "no-store");
    const voice = await voices.get(uidOf(res));
    if (!voice) {
      res.status(404).json({ error: "no_voice" });
      return;
    }
    res.json(voice);
  });

  r.delete("/v1/app/me/voice", auth, async (_req, res) => {
    await voices.remove(uidOf(res));
    res.status(204).end();
  });

  // ---- push notifications ----

  // The app's device token, sent at every launch while signed in (it can change).
  r.put("/v1/app/push-device", auth, json, async (req, res) => {
    const body = PushDeviceBody.safeParse(req.body ?? {});
    if (!body.success) {
      res.status(400).json({ error: "bad_request" });
      return;
    }
    const { token, sandbox, platform, timeZone } = body.data;
    await d.control.m(api.push.registerDevice, { uid: uidOf(res) as never, token: token.toLowerCase(), sandbox, platform, timeZone: validZone(timeZone), now: Date.now() });
    res.status(204).end();
  });

  // Signing out: this install stops getting the account's notifications.
  r.delete("/v1/app/push-device/:token", auth, async (req, res) => {
    const token = PushToken.safeParse(req.params.token);
    if (!token.success) {
      res.status(400).json({ error: "bad_request" });
      return;
    }
    await d.control.m(api.push.removeDevice, { uid: uidOf(res) as never, token: token.data.toLowerCase() });
    res.status(204).end();
  });

  // The Bots widget's own push token (widget-pushes.ts), from the widget or the app. `pushes`:
  // whether this server sends any; without them the widget asks more often by itself.
  r.put("/v1/app/widget-push", auth, json, async (req, res) => {
    const body = z.object({ token: PushToken, sandbox: z.boolean() }).safeParse(req.body ?? {});
    if (!body.success) {
      res.status(400).json({ error: "bad_request" });
      return;
    }
    await d.control.m(api.widgets.register, { uid: uidOf(res) as never, token: body.data.token.toLowerCase(), sandbox: body.data.sandbox, now: Date.now() });
    res.json({ pushes: d.widgetPushes === true });
  });

  // The last widget was taken away, or the person signed out.
  r.delete("/v1/app/widget-push/:token", auth, async (req, res) => {
    const token = PushToken.safeParse(req.params.token);
    if (!token.success) {
      res.status(400).json({ error: "bad_request" });
      return;
    }
    await d.control.m(api.widgets.remove, { uid: uidOf(res) as never, token: token.data.toLowerCase() });
    res.status(204).end();
  });

  r.post("/v1/app/pairing-codes", auth, async (_req, res) => {
    res.json(await d.pairing.create(uidOf(res)));
  });

  r.post("/v1/app/pats", auth, json, async (req, res) => {
    const body = z.object({ label: z.string().min(1).max(80), team: z.string().optional(), purpose: z.enum(["claude-code"]).optional() }).safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: "bad_request" });
      return;
    }
    const uid = uidOf(res);
    await d.control.m(api.users.markAppConnected, { uid: uid as never, now: Date.now() });
    if (body.data.team) {
      const team = await d.directory.membership(uid, body.data.team);
      if (!team) {
        res.status(403).json({ error: "not_a_member" });
        return;
      }
      // A team token (a company's Copilot) reads the team wiki and logs finished work to it.
      res.json(await d.pats.create({ uid, scopes: ["team:read", "team:write"], resource: { kind: "team", teamId: team.id }, label: body.data.label }));
      return;
    }
    // The Claude Code plugin's token also sends finished sessions (and serves its MCP connection).
    const scopes = ["personal:read", "personal:write", "team:read", ...(body.data.purpose === "claude-code" ? ["sessions:write"] : [])];
    res.json(await d.pats.create({ uid, scopes, resource: { kind: "personal" }, label: body.data.label }));
  });

  // A token that leaked (a laptop, a dotfile, a CI log) is revoked here; it stops working at once.
  // A team token says its team's slug (`team`), as the app knows teams; null once the person left it.
  r.get("/v1/app/pats", auth, async (_req, res) => {
    const uid = uidOf(res);
    const [tokens, teams] = await Promise.all([d.pats.list(uid), d.directory.teamsOf(uid)]);
    const slugOf = new Map(teams.map((t) => [t.id, t.slug]));
    res.json({ tokens: tokens.map((t) => ({ ...t, team: t.teamId ? (slugOf.get(t.teamId) ?? null) : null })) });
  });

  r.delete("/v1/app/pats/:id", auth, async (req, res) => {
    const id = String(req.params.id);
    if (!/^[a-z0-9]{10,64}$/.test(id) || !(await d.pats.revoke(uidOf(res), id))) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    res.status(204).end();
  });

  // The AI apps connected over OAuth ("Disconnect any time in the app", the consent page says):
  // disconnecting one ends its grant and refresh tokens at once. An access token it already has is
  // a signed JWT nothing stores, so it works until it expires (accessTokenTtl, an hour by default).
  // Each one says which AI app it is (`kind`, docs/connect-agents.md), so the app can tick off
  // "Connected" per app. The Claude Code plugin signs in with a token instead of OAuth: its tokens
  // are listed here too (`via: "token"`), and disconnecting one revokes it.
  r.get("/v1/app/connections", auth, async (_req, res) => {
    const uid = uidOf(res);
    const grants = await d.control.q(api.oauth.listGrants, { accountId: uid, now: Date.now() });
    const oauth = await Promise.all(
      grants.map(async (g) => {
        const info = d.clientInfo ? await d.clientInfo(g.clientId).catch(() => undefined) : undefined;
        const name = info?.name ?? (await d.clientName?.(g.clientId).catch(() => undefined)) ?? g.clientId;
        return { id: g.grantId, clientId: g.clientId, name, since: g.since, kind: clientKind(name, info?.redirectUris), via: "oauth" as const, lastUsedAt: null };
      }),
    );
    const plugin = (await d.pats.list(uid))
      .filter((p) => p.scopes.includes("sessions:write"))
      .map((p) => ({ id: p.id, clientId: null, name: p.label, since: p.createdAt, kind: "claude-code" as AgentKind, via: "token" as const, lastUsedAt: null }));
    res.json({ connections: [...oauth, ...plugin] });
  });

  r.delete("/v1/app/connections/:id", auth, async (req, res) => {
    const id = String(req.params.id);
    const uid = uidOf(res);
    const ok =
      id.length <= 200 &&
      ((await d.control.m(api.oauth.revokeGrant, { accountId: uid, grantId: id })).ok ||
        (/^[a-z0-9]{10,64}$/.test(id) && (await d.pats.list(uid)).some((p) => p.id === id && p.scopes.includes("sessions:write")) && (await d.pats.revoke(uid, id))));
    if (!ok) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    res.status(204).end();
  });

  // ---- connecting AI apps in one step (docs/connect-agents.md) ----

  r.get("/v1/app/connect-links", auth, (_req, res) => {
    if (!d.origin) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    res.json(connectLinks(d.origin));
  });

  // The Mac app installs the Claude Code plugin for the person: a fresh plugin token and the exact
  // command, so nothing is copied by hand. The token is shown once, like any token.
  r.post("/v1/app/connect/claude-code", auth, json, async (req, res) => {
    if (!d.origin) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    const body = z.object({ device: z.string().trim().max(60).optional() }).safeParse(req.body ?? {});
    const uid = uidOf(res);
    await d.control.m(api.users.markAppConnected, { uid: uid as never, now: Date.now() });
    const label = `Claude Code${body.success && body.data.device ? ` on ${body.data.device}` : ""}`;
    const made = await d.pats.create({ uid, scopes: ["personal:read", "personal:write", "team:read", "sessions:write"], resource: { kind: "personal" }, label });
    res.json({ token: made.token, id: made.id, server: d.origin, command: claudeCodeInstall(d.origin, made.token), plugin: CLAUDE_CODE_PLUGIN });
  });

  // ---- work sessions (Claude Code and AI apps) ----

  r.get("/v1/app/sessions", auth, async (_req, res) => {
    const uid = uidOf(res);
    const [rules, pending, teams] = await Promise.all([
      d.control.q(api.sessions.rules, { uid: uid as never }),
      d.control.q(api.sessions.pending, { uid: uid as never }),
      d.directory.teamsOf(uid),
    ]);
    res.json({
      rules,
      pending: await Promise.all(pending.map(async (p) => {
        const team = teams.find((t) => t.id === p.teamId);
        // One title that can't be read must not take the list away: this is where a copy is held back.
        const { title, path } = await openMeta(d.personal, uid, p).catch((err) => {
          console.error(`[sessions] a note's title couldn't be read: ${(err as Error).message}`);
          return { title: "Work session", path: "" };
        });
        return { sessionId: p.sessionId, title, tool: p.tool, path: path || null, team: team ? { slug: team.slug, name: team.name } : null, dueAt: p.shareDueAt };
      })),
    });
  });

  r.put("/v1/app/sessions/rules", auth, json, async (req, res) => {
    const body = SessionRules.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: "bad_request", message: "Each rule needs a folder or repo and a team." });
      return;
    }
    send(res, await people.setSessionRules(uidOf(res), body.data.rules));
  });

  r.post("/v1/app/sessions/:sessionId/keep", auth, async (req, res) => {
    const out = await d.control.m(api.sessions.keepPersonal, { uid: uidOf(res) as never, sessionId: String(req.params.sessionId), now: Date.now() });
    if (!out.ok) {
      res.status(409).json({ error: "already_shared", message: "This session already went to the team." });
      return;
    }
    res.status(204).end();
  });

  // ---- routines (prompts Claude Code runs on a schedule on the user's computers) ----

  routineAppRoutes(r, { routines: d.routines, directory: d.directory, auth, json });
  if (d.bots && d.ambient) botAppRoutes(r, { routines: d.routines, bots: d.bots, ambient: d.ambient, admin: d.admin, decisions: d.decisions, files: d.folders?.files, folder: d.folders?.folder, automations: () => d.folders?.automations, github: () => d.folders?.github, githubApp: () => d.folders?.githubApp, slack: () => d.folders?.slack, teams: () => d.folders?.teams, askers: () => d.folders?.askers, botReach: () => d.folders?.botReach, learning: () => d.folders?.learning, ambSettings: () => d.folders?.ambSettings, imessage: () => d.folders?.imessage, mcp: () => d.folders?.mcp, reach: () => d.folders?.reach, wakes: () => d.folders?.wakes, history: () => d.folders?.history, directory: d.directory, auth, json });

  // ---- teams ----

  // What an invite is for, before joining. The code is in the body, so it stays out of access logs.
  r.post("/v1/app/teams/join/preview", auth, json, async (req, res) => {
    send(res, await people.previewInvite(uidOf(res), req.body?.code));
  });

  r.post("/v1/app/teams/join", auth, json, async (req, res) => {
    send(res, await people.joinTeam(uidOf(res), req.body?.code));
  });

  // Create a team (the user owns it): on a computer of its own, or a pool server (people.ts).
  r.post("/v1/app/teams", auth, json, async (req, res) => {
    send(res, await people.createTeam(uidOf(res), req.body?.name, req.body?.shareComputer));
  });

  // Whether the user's personal space runs on the team's computer (docs/bots.md, "Every computer has a person").
  r.put("/v1/app/teams/:slug/personal-on-computer", auth, json, async (req, res) => {
    send(res, await people.setPersonalOnTeamComputer(uidOf(res), String(req.params.slug), req.body?.on));
  });

  const managed = async (req: Request, res: Response) => {
    const team = await d.directory.membership(uidOf(res), String(req.params.slug));
    if (!team) res.status(403).json({ error: "not_a_member" });
    return team;
  };
  const refused = (res: Response, error: string) => {
    const messages: Record<string, string> = {
      forbidden: "Only the team's owner and admins can do that.",
      not_a_member: "You're not in this team.",
      owner_cannot_leave: "You own this team. Make someone else the owner first.",
    };
    res.status(error === "not_a_member" ? 403 : error === "forbidden" ? 403 : 400).json({ error, message: messages[error] ?? "That didn't work." });
  };

  r.get("/v1/app/teams/:slug/members", auth, async (req, res) => {
    send(res, await people.members(uidOf(res), String(req.params.slug)));
  });

  // Every member's voice fingerprint (theirs included), for the app to name who speaks in a
  // recording. Any member reads them; someone who left or was removed is gone from the list at once.
  r.get("/v1/app/teams/:slug/voices", auth, async (req, res) => {
    res.set("Cache-Control", "no-store");
    const list = await voices.ofTeam(uidOf(res), String(req.params.slug));
    if (!list) {
      res.status(403).json({ error: "not_a_member" });
      return;
    }
    res.json({ voices: list });
  });

  r.post("/v1/app/teams/:slug/invites", auth, json, async (req, res) => {
    const body = InviteBody.safeParse(req.body ?? {});
    if (!body.success) {
      // A team the user isn't in answers not_a_member first, as before.
      const team = await d.directory.membership(uidOf(res), String(req.params.slug));
      if (!team) res.status(403).json({ error: "not_a_member" });
      else res.status(400).json({ error: "bad_request" });
      return;
    }
    send(res, await people.invite(uidOf(res), String(req.params.slug), body.data));
  });

  r.delete("/v1/app/teams/:slug/members/:uid", auth, async (req, res) => {
    send(res, await people.removeMember(uidOf(res), String(req.params.slug), String(req.params.uid)));
  });

  r.post("/v1/app/teams/:slug/members/:uid/role", auth, json, async (req, res) => {
    send(res, await people.setRole(uidOf(res), String(req.params.slug), String(req.params.uid), req.body?.role));
  });

  r.post("/v1/app/teams/:slug/leave", auth, async (req, res) => {
    send(res, await people.leave(uidOf(res), String(req.params.slug)));
  });

  r.post("/v1/app/teams/:slug/notes", auth, json, async (req, res) => {
    const uid = uidOf(res);
    const team = await d.directory.membership(uid, String(req.params.slug));
    if (!team || team.status !== "active") {
      res.status(403).json({ error: "not_a_member" });
      return;
    }
    const user = await d.directory.user(uid);
    const parsed = TeamNoteV1.safeParse({ ...req.body, team_id: team.id, recorded_by: uid, recorded_by_name: user?.name });
    if (!parsed.success) {
      res.status(400).json({ error: "bad_note", issues: parsed.error.issues.slice(0, 5).map((i) => i.path.join(".")) });
      return;
    }
    try {
      const delivered = await d.teams.deliver(team, parsed.data, uid, team.peopleSlug ?? null);
      if (parsed.data.kind === "meeting" || parsed.data.kind === "call") {
        const title = typeof parsed.data.entry_page.frontmatter.title === "string" ? parsed.data.entry_page.frontmatter.title : "A meeting";
        d.onMeetingNote?.({ uid, title, ref: `team:${team.slug}:${parsed.data.note_id}`, team: team.name });
      }
      res.json(delivered);
    } catch (err) {
      if (err instanceof TeamServerError && err.status === 409) {
        // The team's repo is kept by another tool (connected read-only): it takes no notes. 403,
        // so the phone sets the note aside instead of retrying it (and holding up the rest).
        res.status(403).json({ error: "read_only", message: "Another tool keeps this team's brain, and it has no folder set for recordings. Record it as Personal, or ask an admin to set a folder under Transcripts and work logs." });
        return;
      }
      if (err instanceof TeamServerError) {
        // 503: the phone keeps the note in its outbox and retries later.
        res.status(err.status).json({ error: "team_server_unavailable" });
        return;
      }
      throw err;
    }
  });

  r.post("/v1/app/teams/:slug/query", auth, json, async (req, res) => {
    const uid = uidOf(res);
    const team = await d.directory.membership(uid, String(req.params.slug));
    if (!team || team.status !== "active") {
      res.status(403).json({ error: "not_a_member" });
      return;
    }
    const q = QueryRequest.safeParse(req.body);
    if (!q.success) {
      res.status(400).json({ error: "bad_query" });
      return;
    }
    try {
      res.json({ result: await dispatchQuery(d.teams.reader(team, uid), q.data) });
    } catch (err) {
      if (err instanceof TeamServerError) {
        res.status(err.status).json({ error: "team_server_unavailable" });
        return;
      }
      throw err;
    }
  });

  // ---- personal wiki ----

  r.post("/v1/app/personal/sync", auth, json, async (req, res) => {
    const body = SyncRequest.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: "bad_request", issues: body.error.issues.slice(0, 5).map((i) => i.path.join(".")) });
      return;
    }
    const uid = uidOf(res);
    const out = await d.wiki.sync(uid, body.data.ops, body.data.since_seq, body.data.device_id);
    // A recorded meeting's note arriving in the personal brain (a new note under wiki/notes/).
    if (d.onMeetingNote) {
      const rejected = new Set(out.rejected.map((r) => r.path));
      for (const op of body.data.ops) {
        if (op.op !== "upsert" || rejected.has(op.path) || !/^wiki\/notes\/\d{4}\/\d{2}\/[^/]+\.md$/.test(op.path)) continue;
        const front = /^---\n([\s\S]*?)\n---/.exec(op.content)?.[1] ?? "";
        if (!/^kind:\s*["']?(meeting|call)["']?\s*$/m.test(front)) continue;
        const title = /^title:\s*["']?(.+?)["']?\s*$/m.exec(front)?.[1] ?? "A meeting";
        d.onMeetingNote({ uid, title, ref: `personal:${op.path.replace(/^wiki\//, "").replace(/\.md$/, "")}`, team: null });
      }
    }
    res.json(out);
  });

  // What the server holds (paths and hashes only): a device removes pages it synced before
  // that are gone here, e.g. deleted on another device before deletions were recorded.
  r.get("/v1/app/personal/paths", auth, async (_req, res) => {
    res.json(await d.wiki.paths(uidOf(res)));
  });

  // A wiki's index.md or a folder's _index.md, exactly as in its git repo (they're generated
  // from the pages, so the app doesn't sync them; the Wiki tab shows them like the repo does).
  r.get("/v1/app/wiki/index", auth, async (req, res) => {
    const uid = uidOf(res);
    const folder = String(req.query.folder ?? "").replace(/^\/+|\/+$/g, "");
    if (!/^[a-z0-9/_.-]*$/.test(folder) || folder.includes("..")) {
      res.status(400).json({ error: "bad_request" });
      return;
    }
    const slug = typeof req.query.team === "string" ? req.query.team : "";
    let reader: WikiReader;
    let title: string;
    if (slug) {
      const team = await d.directory.membership(uid, slug);
      if (!team || team.status !== "active") {
        res.status(403).json({ error: "not_a_member" });
        return;
      }
      reader = d.teams.reader(team, uid);
      title = `${team.name} wiki`;
    } else {
      reader = await d.wiki.reader(uid);
      title = "Ambient wiki";
    }
    try {
      const listing = await reader.listing(folder);
      if (folder && !listing.folders.length && !listing.pages.length) {
        res.status(404).json({ error: "no_such_folder" });
        return;
      }
      res.json({ path: folder ? `${folder}/_index.md` : "index.md", markdown: renderListing(listing, title, fileLinks) });
    } catch (err) {
      if (err instanceof TeamServerError) {
        res.status(err.status).json({ error: "team_server_unavailable" });
        return;
      }
      throw err;
    }
  });

  // The personal wiki's links as the server reads them (front matter, text, a wiki's own fields and
  // [[wikilinks]]), to pages that exist: the apps add them to the graph they build on the device,
  // so one set of link rules serves every wiki.
  r.get("/v1/app/personal/links", auth, async (_req, res) => {
    const reader = await d.wiki.reader(uidOf(res));
    res.json({ links: reader.links ? await reader.links() : [] });
  });

  r.get("/v1/app/personal/pages", auth, async (_req, res) => {
    res.json(await d.wiki.pages(uidOf(res)));
  });

  // The personal wiki's own git repo (optional). Errors carry a sentence for the user.
  const repoError = (res: Response, err: unknown) => {
    // Files of its own: the app shows what's there and asks before connecting it.
    if (err instanceof HasContent) {
      res.status(409).json({ error: err.code, message: err.message, files: err.files, sample: err.sample });
      return;
    }
    if (err instanceof GitError) {
      res.status(400).json({ error: err.code, message: err.message });
      return;
    }
    throw err;
  };

  // A person whose wiki is a brain on their computer connects the brain's own repo (like a team's);
  // everyone else the store's mirror (repos/personal.ts).
  const brainOf = async (uid: string) => {
    const w = await d.wiki.for(uid);
    return w instanceof BrainWiki ? w : null;
  };
  const brainRepo = async (res: Response, brain: BrainWiki, method: "GET" | "POST" | "DELETE", body?: { url: string; token: string; existing?: boolean }, wrap?: (repo: unknown) => unknown) => {
    try {
      const out = await brain.repo(uidOf(res), method, body);
      if (out.status === 204) res.status(204).end();
      else if (out.status === 200) res.json(wrap ? wrap(brainRepoStatus((out.json as { repo?: unknown }).repo)) : { repo: brainRepoStatus((out.json as { repo?: unknown }).repo) });
      else res.status(out.status).json(out.json);
    } catch (err) {
      if (err instanceof TeamServerError) res.status(503).json({ error: "computer_unavailable", message: "Your computer, where your wiki is, isn't reachable right now." });
      else throw err;
    }
  };

  r.get("/v1/app/repo", auth, async (_req, res) => {
    const brain = await brainOf(uidOf(res));
    if (brain) return brainRepo(res, brain, "GET");
    res.json({ repo: await d.repos.status(uidOf(res)) });
  });

  r.post("/v1/app/repo", auth, json, async (req, res) => {
    const url = typeof req.body?.url === "string" ? req.body.url : "";
    const token = typeof req.body?.token === "string" ? req.body.token : "";
    const brain = await brainOf(uidOf(res));
    if (brain) return brainRepo(res, brain, "POST", { url, token, existing: req.body?.existing === true });
    try {
      res.json({ repo: await d.repos.connect(uidOf(res), url, token, { existing: req.body?.existing === true }) });
    } catch (err) {
      repoError(res, err);
    }
  });

  r.post("/v1/app/repo/sync", auth, async (_req, res) => {
    // A brain pulls its repo before every write and pushes after it; "sync now" shows where it stands.
    const brain = await brainOf(uidOf(res));
    if (brain) return brainRepo(res, brain, "GET", undefined, (repo) => ({ result: { exported: 0, imported: 0, merged: 0, commit: null, skipped: 0 }, repo }));
    try {
      res.json({ result: await d.repos.sync(uidOf(res)), repo: await d.repos.status(uidOf(res)) });
    } catch (err) {
      repoError(res, err);
    }
  });

  r.delete("/v1/app/repo", auth, async (_req, res) => {
    const brain = await brainOf(uidOf(res));
    if (brain) return brainRepo(res, brain, "DELETE");
    await d.repos.disconnect(uidOf(res));
    res.status(204).end();
  });

  // A team wiki's own repo: any member sees the status; owners and admins connect it (SettingsService).
  const teamRepo = (method: "GET" | "POST" | "PATCH" | "DELETE") => async (req: Request, res: Response) => {
    const out = await settings.teamRepo(uidOf(res), String(req.params.slug), method, (req.body ?? {}) as Record<string, unknown>);
    if (out.status === 204) res.status(204).end();
    else res.status(out.status).json(out.json);
  };
  r.get("/v1/app/teams/:slug/repo", auth, teamRepo("GET"));
  r.post("/v1/app/teams/:slug/repo", auth, json, teamRepo("POST"));
  r.patch("/v1/app/teams/:slug/repo", auth, json, teamRepo("PATCH"));
  r.delete("/v1/app/teams/:slug/repo", auth, teamRepo("DELETE"));

  // Team settings (product/sources.md): where transcripts and copies of work logs go, the
  // Microsoft 365 connection and who writes meeting notes. Members see them (never the secret);
  // owners and admins change them (SettingsService, which AI apps use too).
  const teamSettings = (method: "GET" | "PUT") => async (req: Request, res: Response) => {
    const out = await settings.teamSettings(uidOf(res), String(req.params.slug), method, (req.body ?? {}) as Record<string, unknown>);
    res.status(out.status).json(out.json);
  };
  // "Connect Microsoft 365": the address the app opens in a browser sheet, for an owner or admin.
  r.post("/v1/app/teams/:slug/microsoft/connect", auth, json, async (req, res) => {
    send(res, await people.microsoftLink(uidOf(res), String(req.params.slug), req.body?.for === "work" ? "work" : "transcripts"));
  });
  r.get("/v1/app/teams/:slug/settings", auth, teamSettings("GET"));
  r.put("/v1/app/teams/:slug/settings", auth, json, teamSettings("PUT"));

  return r;
}

