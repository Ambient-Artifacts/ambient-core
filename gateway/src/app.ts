import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import type Provider from "oidc-provider";
import { appApiRouter } from "./app-api.ts";
import { appleRevoker, type AppleRevoker } from "./auth/apple-revoke.ts";
import { joinRouter } from "./join.ts";
import { addressKey, limiter } from "./limiter.ts";
import { CodeHasher } from "./auth/codes.ts";
import { SignInNonces } from "./auth/signin-nonce.ts";
import { appAccess } from "./auth/app-access.ts";
import type { AppleVerifier } from "./auth/apple.ts";
import { googleVerifier, type GoogleVerifier } from "./auth/google.ts";
import { microsoftVerifier, type MicrosoftVerifier } from "./auth/microsoft.ts";
import { createBearerVerifier } from "./auth/bearer.ts";
import { Pairing } from "./auth/pairing.ts";
import { AMB_CLIENT, PatService } from "./auth/pats.ts";
import type { GatewayConfig } from "./config.ts";
import { api, Control, type ConvexCaller } from "./control.ts";
import { Directory } from "./directory.ts";
import type { ReaderSource } from "./mcp/tools.ts";
import { contextRouter } from "./context/route.ts";
import { mcpRouter, protectedResourceRouter } from "./mcp/route.ts";
import { SettingsService } from "./team-admin.ts";
import { Voices } from "./voices.ts";
import { interactionRouter } from "./oauth/interactions.ts";
import { createProvider } from "./oauth/provider.ts";
import { PersonalStore } from "./personal.ts";
import { PersonalWikis, StoreWiki } from "./personal-wiki.ts";
import { apnsSenders, Notifier, type PushSender, type WidgetSender } from "./push.ts";
import { WidgetPushes, type WidgetSource } from "./widget-pushes.ts";
import { PersonalRepos } from "./repos/personal.ts";
import { LiveText } from "./bots/live.ts";
import { EventHub, PollingRevisionSource, Revisions, type RevisionSource } from "./revisions.ts";
import { hostRouter } from "./routines/route.ts";
import { BotService } from "./bots/service.ts";
import { McpConfirmations } from "./bots/mcp-confirm.ts";
import { AmbientChat } from "./bots/ambient.ts";
import { ambientHostRouter, botRunRouter, githubHookRouter, linqHookRouter, slackHookRouter, teamsHookRouter } from "./bots/route.ts";
import { GitHubEvents } from "./bots/github.ts";
import { GitHubApps } from "./bots/github-apps.ts";
import { SlackApps } from "./bots/slack-apps.ts";
import { BotAskers } from "./bots/askers.ts";
import { BotAsks } from "./bots/asks.ts";
import { BotHandovers } from "./bots/handovers.ts";
import { PersonAsks } from "./bots/person-asks.ts";
import { BotReach } from "./bots/bot-reach.ts";
import { TeamsApps } from "./bots/teams-apps.ts";
import { TeamAmb } from "./bots/team-amb.ts";
import { sameName, TeamCorrections } from "./channels/teams-corrections.ts";
import { SessionBackups } from "./bots/session-backups.ts";
import { BotLanes } from "./bots/bot-lanes.ts";
import { EarlierMessages } from "./channels/earlier.ts";
import { TurnQueue } from "./bots/turn-queue.ts";
import type { TeamTurnPayload } from "./channels/amb-doors.ts";
import { sha256Hex } from "./crypto.ts";
import type { AmbDoorDeps } from "./channels/amb-doors.ts";
import { resumeTeamTurn } from "./channels/router.ts";
import { BotFolder } from "./bots/folder.ts";
import { BotFiles, type Folders } from "./bots/files.ts";
import { HistorySearch } from "./bots/history.ts";
import { BotMirror } from "./bots/mirror.ts";
import { Automations, askedBefore } from "./bots/automations.ts";
import { BotLearning } from "./bots/learning.ts";
import { AmbSettings } from "./bots/amb-settings.ts";
import { AmbientComputers } from "./bots/computer.ts";
import { AdminService } from "./bots/admin.ts";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { DecisionService } from "./bots/decisions.ts";
import { Heartbeat } from "./bots/heartbeat.ts";
import { Wakes } from "./bots/wakes.ts";
import { AppChannel, botThreadPush } from "./channels/channel.ts";
import { IMessageChannel } from "./channels/imessage.ts";
import { AmbReach } from "./channels/reach.ts";
import { McpConnections } from "./bots/mcp-connections.ts";
import { mcpRelayPath, mcpRelayRouter, mcpSignInRouter } from "./bots/mcp-relay.ts";
import { microsoftMcpRouter } from "./bots/microsoft-mcp.ts";
import { microsoftTeamsMcpRouter } from "./bots/microsoft-teams-mcp.ts";
import { Transcriber } from "./channels/transcribe.ts";
import { RoutineKeys } from "./routines/keys.ts";
import { loadInstaller, loadRunner, RoutineService } from "./routines/service.ts";
import { sessionUploadRouter } from "./sessions/route.ts";
import { SessionService } from "./sessions/service.ts";
import { MicrosoftConnectFlow, MicrosoftConnector } from "./microsoft-connect.ts";
import { TeamLink } from "./teams.ts";
import { buildMcpServer, correctionNote } from "./mcp/tools.ts";
import { MCP_SCOPES, TEAM_MCP_SCOPES } from "./mcp/route.ts";
import { personalInstructions } from "./mcp/context.ts";
import { MsTeamsBot } from "./msteams/bot.ts";
import { BotClient, InboundVerifier } from "./msteams/botframework.ts";
import { msteamsRouter } from "./msteams/route.ts";
import { internalRouter, Upkeep, upkeepOf, useServerKey } from "./upkeep.ts";
import { PeopleService } from "./people.ts";
import { botPrincipal } from "./mcp/bot-principal.ts";
import { Attachments } from "./bots/attachments.ts";
import { relayingFetch, type Relay } from "./relay.ts";
import { teamBundler, type TeamBundle } from "./team-bundle.ts";
import { opsStatusRouter, RecentErrors } from "./ops-status.ts";

export const VERSION = "0.1.0";

export interface AppDeps {
  config: GatewayConfig;
  convex: ConvexCaller;
  apple: AppleVerifier;
  /** Tests only: stands in for Apple's token revocation. */
  appleRevoke?: AppleRevoker;
  /** Tests only: stands in for Apple's push service. */
  push?: PushSender;
  /** Tests only: the same, for the Bots widget's reloads, and how they're spaced. */
  widgetPush?: { send: WidgetSender; settleMs?: number; burst?: number; newsEveryMs?: number; retryMs?: number[] };
  /** Live: who has the Bots widget and what it shows (production: Convex subscriptions). Without it no widget is pushed. */
  widgetSource?: WidgetSource | ((control: Control) => WidgetSource);
  /** Tests: checks Microsoft ID tokens against local keys. */
  microsoft?: MicrosoftVerifier;
  /** Tests: checks Google ID tokens against local keys. */
  google?: GoogleVerifier;
  fetchImpl?: typeof fetch;
  /** Where ambient-runner.mjs lives (the repo's runner/ by default). */
  runnerDir?: string;
  /** Live revisions (production: a Convex subscription); polling Convex when absent (tests). */
  revisionSource?: RevisionSource;
  /** Tests: how often the polling source asks, and how long an event stream stays open. */
  revisionPollMs?: number;
  streamMaxMs?: number;
  /** Tests: the Teams bots against a fake Bot Framework, with their state in memory. */
  msteams?: { fetchImpl?: typeof fetch; verifier?: InboundVerifier; apiKey?: string };
  /** Tests: Ambient's chat against a fake Anthropic; how long it may look at a bot's question; no heartbeat timer. */
  /** Tests: the team brain's bundle, instead of building it. */
  teamBundle?: () => Promise<TeamBundle>;
  ambient?: { fetchImpl?: typeof fetch; apiKey?: string; triageMs?: number; noHeartbeat?: boolean; turnMs?: number };
  /** Tests: how long after a change bots are mirrored into git (default 30 s). */
  mirrorDelayMs?: number;
  /** Tests: how long GitHub's events on one PR are gathered before they wake its bot (default 90 s). */
  githubBatchMs?: number;
  /** Tests: Ambient's GitHub App against a stand-in GitHub API. */
  githubFetch?: typeof fetch;
  /** Tests: bots' Slack apps against a stand-in Slack Web API. */
  slack?: { apiBase?: string; fetchImpl?: typeof fetch };
  /** Tests: bots' Teams apps against a stand-in Microsoft (sign-in, Graph, Azure, Bot Framework). */
  teamsApps?: { fetchImpl?: typeof fetch; login?: string; graph?: string; arm?: string; verifier?: import("./bots/teams-apps.ts").ActivityVerifier; retryMs?: number };
  /** Tests: MCP servers on 127.0.0.1 over http may be connected. */
  mcpConnections?: { allowLocal?: boolean };
  /** Tests: Ambient's Microsoft 365 server against stand-ins for Graph and Microsoft's sign-in. */
  microsoftMcp?: { graph?: string; authority?: string };
  /** Tests: Amb's iMessage line against a stand-in Linq API (a Shared line's contacts too). */
  linq?: { apiBase?: string; fetchImpl?: typeof fetch };
  /** Tests: how long after a signal Amb looks at a bot (default 10 minutes). */
  learning?: { reviewAfterMs?: number };
  /** Tests: Ambient's Microsoft app against a fake Microsoft, and no wait for its access to spread. */
  microsoftConnect?: { connector: MicrosoftConnector; fetchImpl?: typeof fetch; propagationDelayMs?: number };
}

export function createApp(deps: AppDeps) {
  const { config } = deps;
  const control = new Control(deps.convex, config.serviceSecret);
  const directory = new Directory(control, config.directoryTtlMs);
  const pats = new PatService(control);
  const codeHasher = new CodeHasher(config.masterKey);
  const signInNonces = new SignInNonces(config.masterKey, async (key, expiresAt) => (await control.m(api.oauth.useOnce, { model: "SignInNonce", key, expiresAt })).first);
  const pairing = new Pairing(control, codeHasher);
  const personal = new PersonalStore(control, config.masterKey);
  // A person's bots go into their repo with each sync (docs/bots.md, "A bot's folder in git").
  let botMirror: BotMirror | undefined;
  const repos = new PersonalRepos(control, personal, { allowFile: config.allowFileRepos }, { files: (uid) => botMirror?.personalFiles(uid) ?? Promise.resolve(new Map()) });
  const revisions = new Revisions(control);
  // A team on its own computer is reached through that computer's runner (relay.ts); the computers'
  // queue is made further down, so the relay is looked up when a request goes out.
  let relay: Relay = () => Promise.reject(new Error("the gateway is still starting"));
  const teamFetch = relayingFetch((host, req, ms) => relay(host, req, ms), deps.fetchImpl ?? fetch);
  const teams = new TeamLink(config.origin, config.signingKeys[0]!, teamFetch, (team) => revisions.teamChanged(team.id));
  // Each person's wiki, wherever it is (the store, or a brain on their computer): every page read
  // and write goes through here (personal-wiki.ts).
  const wiki = new PersonalWikis(new StoreWiki(personal, control), { control, teams });
  const events = new EventHub(deps.revisionSource ?? new PollingRevisionSource(revisions, deps.revisionPollMs ?? 5_000));
  const microsoft = deps.microsoft ?? (config.microsoftClientIds?.length ? microsoftVerifier(config.microsoftClientIds) : undefined);
  const google = deps.google ?? (config.googleClientIds?.length ? googleVerifier(config.googleClientIds) : undefined);
  const connector = deps.microsoftConnect?.connector ?? (config.microsoftConnect ? new MicrosoftConnector(config.microsoftConnect) : undefined);
  const microsoftConnect = connector
    ? new MicrosoftConnectFlow({
        origin: config.origin,
        connector,
        control,
        teams,
        fetchImpl: deps.microsoftConnect?.fetchImpl,
        propagationDelayMs: deps.microsoftConnect?.propagationDelayMs,
      })
    : undefined;
  const provider: Provider = createProvider(config, directory, control);
  const verify = createBearerVerifier({ issuer: config.origin, signingKeys: config.signingKeys, directory, pats });
  const sessions = new SessionService({ control, personal, wiki, directory, teams });
  const apns = apnsSenders(config.apns);
  const notifier = new Notifier({ control, send: deps.push ?? apns?.alert });
  // The iPhone's Bots widget, told when what it shows changes.
  const widgetSend = deps.widgetPush?.send ?? apns?.widget;
  const widgetSource = typeof deps.widgetSource === "function" ? deps.widgetSource(control) : deps.widgetSource;
  const widgetPushes = widgetSend && widgetSource ? new WidgetPushes({ control, ...deps.widgetPush, send: widgetSend, source: widgetSource }) : undefined;
  widgetPushes?.start();
  const runnerDir = deps.runnerDir ?? fileURLToPath(new URL("../../runner/", import.meta.url));
  // The team's brain for teams on their own computer (team-bundle.ts), built when first asked for.
  const teamBundle = deps.teamBundle ?? teamBundler(fileURLToPath(new URL("../../", import.meta.url)), VERSION);
  const runner = loadRunner(runnerDir, config.origin);
  const installer = loadInstaller(runnerDir, config.origin);
  const routineKeys = new RoutineKeys({ control, personal, master: config.masterKey });
  // Bots' folders, memory and handoffs, and Amb's memory (docs/bots.md, "A bot's folder").
  const folder = new BotFolder({ control, keys: routineKeys });
  const routines = new RoutineService({
    control,
    keys: routineKeys,
    folder,
    codes: codeHasher,
    origin: config.origin,
    runner: runner && { version: runner.version, sha256: runner.sha256, signature: runner.signature },
    notifier,
    teamsOf: (uid) => directory.teamsOf(uid),
    teamBySlug: (slug) => directory.teamBySlug(slug),
    teamBundle: async () => {
      const b = await teamBundle();
      return { version: b.version, sha256: b.sha256 };
    },
    onTeamServer: () => directory.forgetTeams(),
  });
  botMirror = new BotMirror({ control, keys: routineKeys, folder, teams, repos, delayMs: deps.mirrorDelayMs });
  const mirror = botMirror;
  folder.onChange = (owner, change) => mirror.changed(owner, change);
  const folders: Folders = {
    folder,
    mirror,
    files: new BotFiles({ routines, folder, mirror }),
    history: new HistorySearch({ control, keys: routineKeys, routines, folder, nameOf: async (uid) => (await directory.user(uid))?.name ?? "them" }),
  };
  // Bots talk to people through channels; the app is the first (docs/bots.md).
  let startNow: ((hostId: string, routineId: string) => boolean) | undefined;
  // A bot's question goes to Ambient first (DecisionService, set up below with Ambient).
  let onQuestion: ((q: Parameters<DecisionService["onBotQuestion"]>[0]) => void) | undefined;
  // Files sent in Ambient's chat and bots' threads, kept so they show again (bots/attachments.ts).
  const attachments = new Attachments({ control, keys: routines.keys });
  // Bots' answers as they're written: from the runner to the readers' event streams (bots/live.ts).
  const live = new LiveText({ control });
  const bots = new BotService({
    routines,
    attachments,
    live,
    channels: [new AppChannel(notifier)],
    startNow: (hostId, routineId) => startNow?.(hostId, routineId) ?? false,
    onQuestion: (q) => (onQuestion ? onQuestion(q) : undefined),
  });
  // A bot's offers to change its own files are saved when its owner says Update (propose_my_change).
  bots.proposals = folders.files;
  // Where a person's own bot writes to them first (docs/bots.md, "Where a bot writes to you").
  const botReach = new BotReach({ control, keys: routineKeys, notifier });
  folders.botReach = botReach;
  routines.botReach = botReach;
  bots.onOwnWords = (owner, id, name, runId, text, files) =>
    void botReach.at(owner, id, runId).then((at) => at && botReach.said(at, text, files, botThreadPush({ botId: id, name, team: null, text: text || `sent ${files.length === 1 ? "a file" : `${files.length} files`}` }), false));
  // Wake-ups bots book for themselves (bots/wakes.ts): fired by its ticker, started at once.
  const wakes = new Wakes({ routines, startNow: (hostId, routineId) => startNow?.(hostId, routineId) ?? false });
  folders.wakes = wakes;
  routines.wakesFor = (r) => wakes.forRun(r);
  // Bots ask each other (bots/asks.ts): the answer is taken by the run that waits, or starts a new one.
  const asks = new BotAsks({ routines, askers: () => folders.askers, startNow: (hostId, routineId) => startNow?.(hostId, routineId) ?? false });
  folders.asks = asks;
  routines.rosterFor = (owner, id) => asks.roster(owner, id);
  // …and hand each other work, each time with their owner's yes (bots/handovers.ts).
  const handovers = new BotHandovers({ routines, asks, bots: () => bots, startNow: (hostId, routineId) => startNow?.(hostId, routineId) ?? false });
  folders.handovers = handovers;
  // …and ask people in the team, as a decision of theirs (bots/person-asks.ts).
  const personAsks = new PersonAsks({ routines, asks, bots: () => bots, bring: (q) => decisions.askPerson(q), startNow: (hostId, routineId) => startNow?.(hostId, routineId) ?? false });
  folders.personAsks = personAsks;
  routines.peopleFor = async (id) => (await personAsks.people(id)).map((p) => p.name);
  bots.onPersonYes = () => void personAsks.tick();
  routines.onAnswered = () => void asks.tick();
  routines.onHandedDone = () => void handovers.tick();
  const userName = async (uid: string) => (await directory.user(uid))?.name;
  const readers: ReaderSource = {
    personal: (uid) => wiki.reader(uid),
    personalTranscript: (uid, rawPath) => wiki.transcript(uid, rawPath),
    savePersonal: async (uid, path, content) => {
      await wiki.serverWrite(uid, [{ path, content }]);
    },
    personalPage: (uid, path) => wiki.readPage(uid, path),
    team: (team, uid) => (team.serverUrl ? teams.reader(team, uid) : undefined),
    logWork: (uid, spec) => sessions.writeNote(uid, spec),
    userName,
    // No hold: the person asked for the correction to go to the team.
    deliverToTeam: (team, uid, note) => teams.deliver(team, note, uid, team.peopleSlug ?? null),
  };

  // An owner's answer to a correction card in Teams (channels/teams-corrections.ts): the question is
  // read from the page, and the answer filed as that person's own correction, as suggest_correction does.
  const activeTeam = async (uid: string, teamId: string) => (await directory.teamsOf(uid)).find((t) => t.id === teamId && t.status === "active");
  const corrections = new TeamCorrections({
    reader: async (uid, teamId) => {
      const team = await activeTeam(uid, teamId);
      return team?.serverUrl ? teams.reader(team, uid) : undefined;
    },
    correct: async (teamId, c) => {
      const team = await activeTeam(c.uid, teamId);
      if (!team?.serverUrl) throw new Error(`${c.name} isn't in the team, or it has no server`);
      const note = correctionNote({ team, uid: c.uid, name: c.name, app: "Microsoft Teams", source: "msteams", wrong: c.wrong, right: c.right, howKnown: c.howKnown, refs: c.refs, subject: c.subject, now: new Date() });
      return teams.deliver(team, note, c.uid, team.peopleSlug ?? null);
    },
  });

  // Teams' bots in Microsoft Teams: a click is filed as the clicker's own correction, a question is
  // answered by Claude with the team's MCP server built for the person who asked (team scope, as
  // /t/<team>/mcp gives it). The morning report and the cards come from the team's own loops.
  const msteamsBots = (config.msteamsBots ?? []).map(
    (b) =>
      new MsTeamsBot({
        config: b,
        client: new BotClient(b, deps.msteams?.fetchImpl ?? deps.fetchImpl),
        apiKey: deps.msteams?.apiKey ?? (useServerKey() ? process.env.ANTHROPIC_API_KEY : undefined),
        // Without the bot's own key: the team's Amb answers on the team's computer (its Claude
        // plan), in a lane per conversation, the same as an @mention of Amb in a channel.
        teamTurn: async (asker, conversation, question) => {
          const team = await directory.membership(asker.uid, b.team);
          if (!team) throw new Error(`${asker.name} isn't in the team ${b.team}`);
          return teamAmb.turn(team.id, asker, conversation, question);
        },
        fetchImpl: deps.msteams?.fetchImpl ?? deps.fetchImpl,
        // The team's members with their sign-in email (Convex has no lookup by email; a team is small).
        accounts: async () => {
          const { users } = await control.q(api.admin.overview, {});
          const inTeam = await Promise.all(users.map(async (u) => ((await directory.membership(String(u.uid), b.team)) ? u : undefined)));
          return inTeam.filter((u): u is NonNullable<typeof u> => !!u).map((u) => ({ uid: String(u.uid), name: u.name, email: u.email ?? null }));
        },
        teamId: async (uid) => (await directory.membership(uid, b.team))?.id,
        mcp: async (uid) => {
          const team = await directory.membership(uid, b.team);
          if (!team) return undefined;
          const principal = { uid, scopes: new Set(TEAM_MCP_SCOPES), via: "pat" as const, clientId: "msteams", personal: false, teams: [team] };
          return buildMcpServer({ principal, readers, version: VERSION, personal: null });
        },
        corrections,
      }),
  );

  const app: Express = express();
  app.disable("x-powered-by");
  app.set("trust proxy", config.trustProxy ?? "loopback");

  // Ambient's logo for the cards AI apps draw (mcp/tools.ts serverInfo) and for favicon lookups on this host.
  const logo = readFileSync(new URL("../assets/teams/ambient-color.png", import.meta.url));
  for (const path of ["/icon.png", "/favicon.ico", "/favicon.png", "/apple-touch-icon.png"]) {
    app.get(path, (_req, res) => {
      res.type("image/png").set("Cache-Control", "public, max-age=86400").send(logo);
    });
  }

  app.get("/health", (_req, res) => {
    res.json({ status: "ok", service: "brain-gateway", version: VERSION });
  });
  if (config.opsToken) {
    const errors = new RecentErrors();
    errors.watch();
    app.use(opsStatusRouter({ token: config.opsToken, errors, stateFile: process.env.BRAIN_HEALTH_STATE ?? "/var/lib/brain-health/state.json", version: VERSION, startedAt: Date.now(), widgets: () => widgetPushes?.counts() ?? null }));
  }

  app.use(protectedResourceRouter(config.origin));

  // RFC 8414 metadata: same document oidc-provider serves as OIDC discovery.
  app.get("/.well-known/oauth-authorization-server", (req, _res, next) => {
    req.url = "/.well-known/openid-configuration";
    next();
  });

  // Settings an AI app can change for its user, the same service as the app's routes.
  const settings = new SettingsService({ directory, teams, control });
  const voices = new Voices({ control, personal, directory });
  // Ambient, the master bot: Claude with the person's own MCP server, every scope, as /mcp gives it.
  // Ambient on a person's own computer (their Claude plan) when one is connected; the server's key otherwise.
  const computers = new AmbientComputers({ pats, scopes: MCP_SCOPES });
  // Amb's turns in flight (bots/turn-queue.ts): a restart picks an unanswered message up again.
  const turnQueue = new TurnQueue({ control, keys: routines.keys });
  // A bot's conversation lanes (bots/bot-lanes.ts): each Slack or Teams thread resumes its own session.
  const botLanes = new BotLanes({ control, keys: routines.keys });
  routines.botLanes = botLanes;
  // What was said in a channel before a message to a bot: for its run only (channels/earlier.ts).
  const earlier = new EarlierMessages({ control, keys: routines.keys });
  routines.earlier = earlier;
  // Lanes' sessions, backed up (product/conversations.md): a wiped or replaced computer resumes them.
  const sessionBackups = new SessionBackups({ control, keys: routines.keys });
  startNow = (hostId, routineId) => computers.start(hostId, routineId);
  relay = (host, req, ms) => computers.relay(host, req, ms);
  // The brain's upkeep and work-session notes, written by Claude on the person's own computer.
  const upkeep = new Upkeep({ routines, computers });
  // Teams and the person's own profile (people.ts): the app's routes and the AI apps' tools share it.
  const people = new PeopleService({ control, directory, teams, codes: codeHasher, wiki, microsoftConnect, freeSeats: config.freeSeats });
  const upkeepFor = (uid: string) => upkeepOf({ control, upkeep }, uid);
  // Root commands Ambient asks for, run by the computer's runner after an approval (or at once on full access).
  const admin = new AdminService({ control, keys: routines.keys, routines, computers, notifier });
  // The MCP servers a person gave Amb (set once the connections are up, below).
  let ambientMcp: (uid: string) => Promise<{ name: string; path: string; title: string }[]> = async () => [];
  const ambient: AmbientChat = new AmbientChat({
    turns: turnQueue,
    onChanged: (uid) => live.chatChanged(uid, "ambient"),
    attachments,
    mcpFor: (uid) => ambientMcp(uid),
    control,
    keys: routines.keys,
    mcp: async (uid): Promise<McpServer> => {
      const principal = { uid, scopes: new Set(MCP_SCOPES), via: "pat" as const, clientId: AMB_CLIENT, personal: true, teams: await directory.teamsOf(uid) };
      const personal = await personalInstructions(principal, readers, { name: await userName(uid).catch(() => undefined) });
      return buildMcpServer({ principal, readers, routines, bots, admin, decisions, folders, settings, voices, people, upkeep: upkeepFor, userName, version: VERSION, personal });
    },
    // Without a computer, the server's key answers only where the operator pays (upkeep.ts, useServerKey).
    apiKey: deps.ambient ? deps.ambient.apiKey : useServerKey() ? process.env.ANTHROPIC_API_KEY : undefined,
    model: config.ambientModel ?? "claude-sonnet-5-5",
    fetchImpl: deps.ambient?.fetchImpl ?? deps.fetchImpl,
    computers,
    computersOf: (uid) => routines.computersOf(uid),
    claudeResult: (id, ok) => routines.claudeResult(id, ok),
    nameOf: async (uid) => (await directory.user(uid))?.name,
    folder,
  });
  // Bots report to Ambient, Ambient reports to the person (docs/bots.md, "Decisions").
  // Every routine is a bot (docs/bots.md, "Loops are bots"): loops from a server that had bots
  // off become bots that run as before, once, at start (as `admin bots adopt-loops`).
  void (control.m(api.bots.adoptPlainLoops, { now: Date.now() }) as Promise<{ adopted: number }>)
    .then((out) => {
      if (out.adopted) console.log(`[bots] ${out.adopted} loop(s) from before bots are bots now`);
    })
    .catch((err: Error) => console.warn(`[bots] loops weren't adopted: ${err.message}`));
  const actorFor = async (uid: string) => ({ uid, teams: await directory.teamsOf(uid), personal: true, canWritePersonal: true, canWriteTeams: true });
  // Where Amb's own words go besides the app's chat (channels/reach.ts): an answer back through
  // the channel it was asked in; what Amb says first to the one place the person chose.
  let reachOf: (uid: string) => Promise<string> = async () => "app";
  // Someone asked Amb to stop texting: it writes first in the app again (set with Amb's settings, below).
  let reachBackToApp: (uid: string) => Promise<void> = async () => undefined;
  // A pick in a poll files the decision's answer (set once the decisions are up, just below).
  let answerDecision: (uid: string, id: string, answer: string, via?: string) => Promise<void> = async () => {
    throw new Error("Decisions aren't up yet.");
  };
  const reach = new AmbReach({ notifier, reachOf: (uid) => reachOf(uid) });
  ambient.onForget = (uid) => sessionBackups.forget({ kind: "user", uid });
  folders.reach = reach;
  // What Amb made with its answer (a picture, a PDF) goes back with it.
  ambient.onReply = async (uid, via, text, files, react) => {
    const made = await Promise.all(files.map(async (f) => ({ id: f.id, ...(await ambient.file(uid, f.id)) })).map((p) => p.catch(() => null)));
    await reach.reply(uid, via, text, made.filter((f): f is NonNullable<typeof f> => f !== null), react);
  };
  if (config.linq) {
    // Voice memos become text, when a speech-to-text key is set (channels/transcribe.ts).
    const transcriber = config.transcribe ? new Transcriber({ config: config.transcribe, fetchImpl: deps.linq?.fetchImpl ?? deps.fetchImpl }) : undefined;
    const imessage = new IMessageChannel({ control, keys: routineKeys, master: config.masterKey, config: config.linq, inbox: ambient, answer: (uid, id, answer) => answerDecision(uid, id, answer), onOptOut: (uid) => reachBackToApp(uid), ...(transcriber ? { transcribe: (bytes: Buffer, type: string) => transcriber.transcribe(bytes, type) } : {}), fetchImpl: deps.linq?.fetchImpl ?? deps.fetchImpl, apiBase: deps.linq?.apiBase, contactsBase: deps.linq?.apiBase });
    folders.imessage = imessage;
    reach.add(imessage);
  }
  const decisions: DecisionService = new DecisionService({ control, keys: routines.keys, routines, bots, ambient, channels: [new AppChannel(notifier)], reach, botReach, actorFor, triageMs: deps.ambient?.triageMs });
  ambient.decisionView = (uid, row) => decisions.view(uid, row);
  answerDecision = async (uid, id, answer, via = "imessage") => void (await decisions.answer(await actorFor(uid), id, answer, via));
  onQuestion = (q) => void decisions.onBotQuestion(q);
  decisions.onPersonAnswered = () => void personAsks.tick();
  // Who Ambient's background work is for: everyone with bots or a chat with Ambient. Bots are
  // everyone's; with BRAIN_BOTS=all this was nobody (the "*" was dropped before asking Convex), so
  // the heartbeat, Amb's nightly memory and automations didn't run (2026-11-20).
  const withBots = async () => ((await control.q(api.bots.people, {})) as { users: string[] }).users.map(String);
  const heartbeat = new Heartbeat({ control, ambient, people: withBots, notifier, reach });
  // What Amb does on its own: templates on a schedule or an event (docs/bots.md, "Automations").
  const automations = new Automations({ control, keys: routineKeys, routines, ambient, files: folders.files, decisions, notifier, reach, people: withBots, actorFor, tellBot: (actor, id, text) => bots.postAsAmbient(actor, id, text), turnMs: deps.ambient?.turnMs });
  folders.automations = automations;
  // Watching the bots is part of Amb (its settings), not an automation.
  const ambSettings = new AmbSettings({ control, keys: routineKeys, legacyOff: (uid) => automations.legacyWatchOff(uid), canReach: (uid, kind) => reach.linked(uid, kind) });
  reachOf = (uid) => ambSettings.reach(uid);
  reachBackToApp = async (uid) => {
    if ((await ambSettings.reach(uid)) !== "app") await ambSettings.set(uid, { reach: "app" });
  };
  folders.ambSettings = ambSettings;
  heartbeat.watching = (uid) => ambSettings.notifies(uid);
  ambient.browserOn = (uid) => ambSettings.browser(uid);
  // Every bot learns on its own (docs/bots.md, "How bots learn").
  const learning = new BotLearning({
    control,
    keys: routineKeys,
    folder,
    files: folders.files,
    ambient,
    decisions,
    actorFor,
    reviewAfterMs: deps.learning?.reviewAfterMs,
    turnMs: deps.ambient?.turnMs,
    owners: async () => {
      const out = (await control.q(api.bots.people, {})) as { users: string[]; teams: string[] };
      return [...out.users.map((uid) => ({ kind: "user" as const, uid: String(uid) })), ...out.teams.map((teamId) => ({ kind: "team" as const, teamId: String(teamId) }))];
    },
  });
  folders.learning = learning;
  const ownerOf = async (routineId: string) => {
    const r = (await control.q(api.bots.routineOwner, { id: routineId })) as { teamId: string | null; createdBy: string } | null;
    return r ? (r.teamId ? { kind: "team" as const, teamId: String(r.teamId) } : { kind: "user" as const, uid: String(r.createdBy) }) : null;
  };
  // What happens in a bot's thread: automations for the person, and signals for the bot's learning.
  const onBotEvent = (e: Parameters<Automations["onEvent"]>[0]) => {
    void automations.onEvent(e);
    if (e.kind !== "bot_failed" && e.kind !== "bot_corrected" && e.kind !== "bot_asked") return;
    void (async () => {
      const owner = await ownerOf(e.routineId);
      if (!owner) return;
      if (e.kind === "bot_failed") await learning.signal(owner, e.routineId, { kind: "run_failed", text: e.text.slice(0, 600), source: `run ${e.runId}` });
      else if (e.kind === "bot_corrected") await learning.signal(owner, e.routineId, { kind: "corrected", text: e.text.slice(0, 600) });
      else if (await askedBefore(control, routineKeys, e, Date.now())) await learning.signal(owner, e.routineId, { kind: "asked_twice", text: e.text.slice(0, 600) });
    })().catch((err: Error) => console.warn(`[learning] ${err.message}`));
  };
  routines.onBotEvent = onBotEvent;
  bots.onEvent = onBotEvent;
  // GitHub's events wake the bot whose pull request it is; the PR gate (docs/bots.md).
  const github = new GitHubEvents({
    control,
    keys: routineKeys,
    origin: config.origin,
    startNow: (hostId, routineId) => computers.start(hostId, routineId),
    onCiFailed: (e) => void automations.onEvent({ kind: "github_ci_failed", ...e }),
    onSignal: (owner, routineId, signal) => void learning.signal(owner, routineId, signal),
    batchMs: deps.githubBatchMs,
  });
  folders.github = github;
  routines.githubFor = (owner, id) => github.forRun(owner, id);
  // Connect GitHub: Ambient's GitHub App, when it's set up (docs/bots.md, "Connect GitHub").
  // Ambient's GitHub Apps: the shared one (its config), the template roles' and bots' own (Convex).
  const githubApp = new GitHubApps({ control, keys: routineKeys, master: config.masterKey, origin: config.origin, github, shared: config.githubApp, apiBase: config.githubApp?.apiBase, fetchImpl: deps.githubFetch ?? deps.fetchImpl });
  folders.githubApp = githubApp;
  github.appOf = async (owner, bot) => (await githubApp.appFor(owner, bot))?.key ?? null;
  routines.githubToken = async (owner, id, opts) => githubApp.tokenFor(owner, { id, ...(await github.watchOf(owner, id)) }, opts);
  // MCP servers people connect once and give to bots or to Amb (docs/bots.md, "MCP connections");
  // a run reaches them through the gateway (bots/mcp-relay.ts), never with their key.
  const mcpConnections = new McpConnections({ control, keys: routineKeys, origin: config.origin, allowLocal: deps.mcpConnections?.allowLocal, apps: { ...(config.googleServices ? { google: config.googleServices } : {}), ...(config.microsoftServices ? { microsoft: config.microsoftServices } : {}) } });
  folders.mcp = mcpConnections;
  routines.mcpFor = async (owner, id) => (await mcpConnections.forBot(owner, id)).map((c) => ({ name: c.name, path: mcpRelayPath(c.id) }));
  ambientMcp = async (uid) => (await mcpConnections.forAmb(uid)).map((c) => ({ name: c.name, path: mcpRelayPath(c.id), title: c.title }));
  // Amb in Slack and Teams (channels/amb-doors.ts): a direct message is a door to the writer's own
  // Amb chat; a channel gets the team's Amb, on the team's computer with the team's brain only.
  const teamAmb = new TeamAmb({
    computers,
    computersOf: (uid) => routines.computersOf(uid),
    teamsOf: (uid) => directory.teamsOf(uid),
    teamMcp: async (uid, team, conversation) => buildMcpServer({ folders, principal: { uid, channels: [conversation], scopes: new Set(TEAM_MCP_SCOPES), via: "pat" as const, clientId: "ambient-team", personal: false, teams: [team] }, readers, version: VERSION, personal: null }),
    apiKey: deps.ambient ? deps.ambient.apiKey : useServerKey() ? process.env.ANTHROPIC_API_KEY : undefined,
    model: config.ambientModel ?? "claude-sonnet-5-5",
    fetchImpl: deps.ambient?.fetchImpl ?? deps.fetchImpl,
    // A channel thread's turns with the team's Amb: sealed with the team's key, in its records.
    store: {
      get: async (teamId, conversation): Promise<import("./bots/team-amb.ts").LaneRecord | null> => {
        const owner = { kind: "team" as const, teamId };
        const key = sha256Hex(conversation).slice(0, 40);
        const r = (await control.q(api.records.get, { ownerKind: "team", ownerId: teamId, kind: "team-amb:thread", key })) as { iv: string; ct: string; deleted: boolean } | null;
        if (!r || r.deleted) return null;
        return JSON.parse(await routineKeys.open(owner, "record:team-amb:thread", r.iv, r.ct)) as import("./bots/team-amb.ts").LaneRecord;
      },
      put: async (teamId, conversation, value) => {
        const sealed = await routineKeys.seal({ kind: "team", teamId }, "record:team-amb:thread", JSON.stringify(value));
        await control.m(api.records.put, { ownerKind: "team", ownerId: teamId, kind: "team-amb:thread", key: sha256Hex(conversation).slice(0, 40), iv: sealed.iv, ct: sealed.ciphertext, size: sealed.ciphertext.length, byKind: "user", keep: 1, now: Date.now() });
      },
    },
  });
  const ambDoors: AmbDoorDeps = {
    inbox: ambient,
    accountByEmail: async (owner, email) => {
      const want = email.trim().toLowerCase();
      if (owner.kind === "user") {
        const u = await directory.user(owner.uid);
        return u?.email?.toLowerCase() === want ? { uid: u.uid, name: u.name } : null;
      }
      const { users } = await control.q(api.admin.overview, {});
      for (const u of users.filter((x) => x.email?.toLowerCase() === want)) {
        if ((await directory.teamsOf(String(u.uid))).some((t) => t.id === owner.teamId && t.status === "active")) return { uid: String(u.uid), name: u.name };
      }
      return null;
    },
    answer: (uid, id, answer, via) => answerDecision(uid, id, answer, via),
    corrections,
    memberByName: async (teamId, name) => {
      const { users } = await control.q(api.admin.overview, {});
      for (const u of users.filter((x) => sameName(x.name, name))) {
        if ((await directory.teamsOf(String(u.uid))).some((t) => t.id === teamId && t.status === "active")) return { uid: String(u.uid), name: u.name, email: u.email ?? null };
      }
      return null;
    },
    turns: turnQueue,
    teamTurn: (...turn) => teamAmb.turn(...turn),
  };
  // A click on a question's button or card (or a reply to it in its thread) answers it as its
  // owner would in the bot's thread, while that question is still the open one.
  const answerBotQuestion = async (uid: string, routineId: string, questionId: string, text: string): Promise<"answered" | "gone" | { error: string }> => {
    const actor = await actorFor(uid);
    const t = await bots.thread(actor, routineId, 200, { markSeen: false }).catch(() => null);
    if (!t || t.openQuestion?.id !== questionId) return "gone";
    try {
      await bots.post(actor, routineId, text);
      return "answered";
    } catch (err) {
      return { error: (err as Error).message };
    }
  };
  // Bots' own Slack apps (docs/bots.md, "Slack"): one app per bot, made by Ambient, one tap to install.
  // Who can ask each bot in Slack and Teams (docs/bots.md, "Who can ask it").
  const askers = new BotAskers({ control, keys: routineKeys });
  folders.askers = askers;
  const slack = new SlackApps({ askers, control, keys: routineKeys, master: config.masterKey, origin: config.origin, attachments, amb: ambDoors, answer: answerBotQuestion, lanes: botLanes, earlier, startNow: (hostId, routineId) => computers.start(hostId, routineId), fetchImpl: deps.slack?.fetchImpl ?? deps.fetchImpl, apiBase: deps.slack?.apiBase });
  folders.slack = slack;
  reach.add(slack.ambChannel());
  routines.slackToken = (owner, id) => slack.botToken(owner, id);
  routines.slackFor = (owner, id) => slack.forRun(owner, id);
  // Bots' own Microsoft Teams apps (docs/bots.md, "Microsoft Teams"): made in the company's own tenant.
  const teamsApps = config.teamsApps
    ? new TeamsApps({
        control,
        keys: routineKeys,
        master: config.masterKey,
        origin: config.origin,
        config: config.teamsApps,
        verifier: deps.teamsApps?.verifier ?? new InboundVerifier(deps.teamsApps?.fetchImpl ?? deps.fetchImpl),
        startNow: (hostId, routineId) => computers.start(hostId, routineId),
        emailOf: async (uid) => (await directory.user(uid))?.email ?? null,
        attachments,
        askers,
        amb: ambDoors,
        lanes: botLanes,
        earlier,
        answer: answerBotQuestion,
        fetchImpl: deps.teamsApps?.fetchImpl ?? deps.fetchImpl,
        login: deps.teamsApps?.login,
        graph: deps.teamsApps?.graph,
        arm: deps.teamsApps?.arm,
        retryMs: deps.teamsApps?.retryMs,
      })
    : undefined;
  folders.teams = teamsApps;
  botReach.answering.push((owner, id, runId) => slack.answering(owner, id, runId));
  if (teamsApps) {
    reach.add(teamsApps.ambChannel());
    botReach.add(teamsApps.botDoor());
    botReach.answering.push((owner, id, runId) => teamsApps.answering(owner, id, runId));
    bots.onAnswered = (owner, id, questionId, answer, by) => teamsApps.answered(owner, id, questionId, answer, by);
  }
  routines.teamsFor = teamsApps
    ? async (owner, id) => {
        const told = await teamsApps.forRun(owner, id);
        return told && (await botReach.writesIn(owner, id, "teams")) ? { ...told, writes: true } : told;
      }
    : undefined;
  // A bot's words go to the Slack and Teams threads its run took (each knows its own).
  routines.onBotSaid = (owner, id, text, final, runId) => {
    slack.said(owner, id, text, final, { id: runId });
    teamsApps?.said(owner, id, text, final, { id: runId });
  };
  routines.onBotRunStarted = async (owner, id, runId, hash) => {
    await Promise.all([slack.runStarted(owner, id, runId, hash), teamsApps?.runStarted(owner, id, runId, hash)]);
  };
  bots.onSaid = (owner, id, text, hash, question, files) => {
    slack.said(owner, id, text, false, { hash }, files?.map((f) => ({ name: f.name, type: f.type, data: f.data })), question);
    teamsApps?.said(owner, id, text, false, { hash }, question, files?.map((f) => ({ ref: f.ref, data: f.data })));
  };
  bots.onTookSlack = async (owner, id, hash) => {
    await Promise.all([slack.runTook(owner, id, hash), teamsApps?.runTook(owner, id, hash)]);
  };
  // Turns a previous start left unanswered: Amb's chat answers through the door it was asked in; a
  // team's channel turn is answered again and posted in its thread.
  turnQueue.on("amb-chat", async (owner, p) => {
    if (owner.kind === "user") await ambient.resume(owner.uid, { name: String(p.name ?? ""), text: String(p.text ?? ""), via: String(p.via ?? "app"), files: Array.isArray(p.files) ? p.files.map(String) : [] });
  });
  turnQueue.on("team-amb", (owner, raw) =>
    resumeTeamTurn((...a) => teamAmb.turn(...a), {
      slack: (o, to, text) => slack.ambPost(o, to as { channel: string; thread: string }, text),
      teams: teamsApps ? (o, to, text) => teamsApps.ambPost(o, to as { serviceUrl: string; conv: string }, text) : undefined,
    }, owner, raw as unknown as TeamTurnPayload),
  );
  if (!deps.ambient?.noHeartbeat) {
    void new Promise((r) => setTimeout(r, 5_000).unref()).then(() => turnQueue.recover().catch((err: Error) => console.warn(`[turns] ${err.message}`)));
    heartbeat.start();
    automations.start();
    wakes.start();
    asks.start();
    handovers.start();
    personAsks.start();
    learning.start();
    // Runs whose computer went away mid-run end with a note (routines/service.ts, endLostRuns).
    routines.startLostRuns();
  }
  // Bots' runs read the brain too, as an employee's AI app would (mcp/bot-principal.ts).
  // Amb's token on a computer is Amb only while one of the person's chat turns is open there
  // (AmbientComputers.ambTurnOpen); otherwise it's an ordinary token, like any AI app's.
  // Checked by the token itself: the computer it was made for must have the turn open, and a tagged
  // token the gateway no longer holds (an older one, or after a restart) is ordinary.
  const mcpVerify: typeof verify = async (header, target, request) => {
    const p = await verify(header, target, request);
    const token = header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
    // A team's Amb in a channel: which channels it's answering in now (read_channel).
    const channels = p.via === "pat" && !p.personal ? computers.channelsOf(token) : null;
    if (channels) return { ...p, channels };
    return p.via === "pat" && p.clientId === AMB_CLIENT && !computers.ambTurnOpen(token) ? { ...p, clientId: undefined } : p;
  };
  app.use(mcpRouter({ origin: config.origin, verify: mcpVerify, readers, routines, bots, admin, decisions, folders, settings, voices, people, upkeep: upkeepFor, version: VERSION, userName, botPrincipal: (h, t) => botPrincipal({ control, directory }, h, t) }));
  app.use(contextRouter({ origin: config.origin, verify, readers, userName }));
  app.use(hostRouter({ routines, directory, runnerSource: runner?.source, installSource: installer, teamBundle, live }));
  app.use(botRunRouter({ bots, history: folders.history, wakes }));
  app.use(githubHookRouter(() => folders.github, () => folders.githubApp));
  app.use(slackHookRouter(() => folders.slack));
  app.use(teamsHookRouter(() => folders.teams));
  app.use(linqHookRouter(() => folders.imessage));
  app.use(mcpSignInRouter(() => folders.mcp));
  // Ambient's own Microsoft 365 server, for the Outlook connection (only where its app is set up).
  if (config.microsoftServices || deps.microsoftMcp) {
    app.use(microsoftMcpRouter({ origin: config.origin, ...deps.microsoftMcp }));
    app.use(microsoftTeamsMcpRouter({ origin: config.origin, ...deps.microsoftMcp }));
  }
  app.use(mcpRelayRouter({ connections: () => folders.mcp, control, ambUid: (token) => computers.uidOfToken(token), confirmations: new McpConfirmations({ bots }), version: VERSION }));
  app.use(ambientHostRouter({ routines, directory, computers, backups: sessionBackups }));
  app.use(internalRouter({ secret: config.serviceSecret, upkeep, relay: (host, req, ms) => computers.relay(host, req, ms) }));
  app.use(sessionUploadRouter({ pats, directory, sessions }));
  app.use(
    appApiRouter({
      control,
      upkeep,
      people,
      directory,
      access: appAccess(config.origin, config.signingKeys),
      pairing,
      codes: codeHasher,
      signInNonces,
      clientName: async (clientId) => (await provider.Client.find(clientId))?.clientName,
      clientInfo: async (clientId) => {
        const c = await provider.Client.find(clientId);
        return c ? { name: c.clientName, redirectUris: [...(c.redirectUris ?? [])] } : undefined;
      },
      origin: config.origin,
      personal,
      wiki,
      teams,
      pats,
      repos,
      sessions,
      routines,
      bots,
      ambient,
      admin,
      decisions,
      folders,
      onMeetingNote: (e) => void automations.onEvent({ kind: "meeting_note", ...e }),
      appleRevoke: deps.appleRevoke ?? appleRevoker(config.appleRevoke, deps.fetchImpl),
      microsoftClientId: microsoft ? config.microsoftClientIds?.[0] : undefined,
      googleClientId: google ? config.googleClientIds?.[0] : undefined,
      appleSignIn: config.appleAudiences.length > 0,
      microsoftConnect,
      appConfig: { minimumVersion: config.minAppVersion, updateUrl: config.appUpdateUrl },
      revisions,
      events,
      widgetPushes: widgetPushes !== undefined,
      live,
      streamMaxMs: deps.streamMaxMs,
    }),
  );
  app.use(msteamsRouter(msteamsBots, deps.msteams?.verifier ?? new InboundVerifier(deps.fetchImpl)));
  app.use(joinRouter());
  if (microsoftConnect) app.use(microsoftConnect.router());
  // Where people get the code for an AI app: from the app; without Apple, Microsoft or Google sign-in
  // there's no app to show one, so from the admin CLI; on a self-hosted server, either.
  const appSignIn = config.appleAudiences.length > 0 || !!microsoft || !!google;
  const codes = !appSignIn ? "admin" : config.adminCodes ? "both" : "app";
  app.use(interactionRouter(provider, directory, pairing, control, { apple: deps.apple, microsoft, google, codes, signups: config.signups, nonces: signInNonces, requireNonce: config.requireSignInNonce }));

  // Client registration and the authorize step are open to anyone and each stores rows in Convex.
  // A registered client is kept for good, so registering is limited tightly per address; the
  // authorize step's rows expire (oauth.sweepExpired), so it only gets a ceiling against floods.
  const registrations = limiter(20);
  const authorizations = limiter(300);
  const tooMany = (res: Response) => res.status(429).json({ error: "rate_limited", error_description: "Too many requests. Try again in a minute." });
  app.post("/oauth/register", (req, res, next) => (registrations(addressKey(req.ip)) ? next() : tooMany(res)));
  app.use(["/oauth/authorize", "/oauth/par"], (req, res, next) => (authorizations(addressKey(req.ip)) ? next() : tooMany(res)));

  // Everything else (/.well-known/openid-configuration, /oauth/*) is the provider.
  app.use(provider.callback());

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    console.error("[gateway] unhandled", err);
    if (!res.headersSent) res.status(500).json({ error: "server_error" });
  });

  return { app, provider, control, directory, pairing, personal, wiki, pats, repos, sessions, routines, bots, ambient, decisions, heartbeat, folders, automations, revisions, events, live, notifier, widgetPushes, teams, microsoftConnect, msteamsBots, turns: turnQueue };
}
