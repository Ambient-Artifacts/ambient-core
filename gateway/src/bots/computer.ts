// Ambient on the person's own computer: their runner keeps one Claude Code session open there,
// signed in with their own Claude plan, and stays connected to the gateway (a long poll). A chat
// message goes to it at once; the reply comes back the same way. The session has Ambient's tools
// (a personal token, renewed daily) and the computer's own, so Ambient can work on that machine.
//
//   app ──▶ AmbientChat ──▶ ask(host) ──▶ queue ──▶ GET /v1/host/ambient/next (the runner waits here)
//                                     ◀── reply ◀── POST /v1/host/ambient/:jobId
//
// Ambient's own turns (a bot's question, the heartbeat) go the same way with mode "internal": the
// runner answers them in a short session beside the chat's, never in it.
//
// One gateway process holds the queues: a restart loses a message in flight, and the chat says so.
import { randomUUID } from "node:crypto";
import { AMB_CLIENT, type PatService } from "../auth/pats.ts";
import type { Turn } from "../ai/loop.ts";
import type { LlmAnswer, WireRequest } from "@brain/team";
import type { RelayRequest, RelayResponse } from "../relay.ts";

/** A file Ambient made on the computer for the person (its outbox), as it comes with a reply. */
export interface OutboxFile {
  name: string;
  type: string;
  data: string;
}

/** Work for the computer that isn't a chat message: a root command, or a bot run to start now. */
export type ControlJob =
  | { id: string; kind: "exec"; command: string; timeoutS: number }
  | { id: string; kind: "start"; routineId: string }
  /** Sign Codex in on the computer with a ChatGPT plan (device code): the runner sends back the link and code. */
  | { id: string; kind: "codex-login" }
  /**
   * One structured answer from Claude Code there, for the brain's upkeep (docs/architecture.md,
   * "Upkeep on your computer"): no tools, no MCP, no settings, no saved session.
   */
  | ({ id: string; kind: "complete" } & WireRequest)
  /** A request for the team's brain on this computer (relay.ts): the runner passes it to 127.0.0.1. */
  | ({ id: string; kind: "http" } & RelayRequest);

export interface ComputerJob {
  id: string;
  kind?: "chat";
  /**
   * chat: the person's message, in their open session. internal: Ambient's own turn (a bot's
   * question, the heartbeat), in a short session of its own, so it neither waits behind the chat
   * nor ends up in its history. Runners before 0.7.7 don't know it and use the chat's session.
   */
  mode?: "chat" | "internal";
  /** Whose chat it is (a team's server runs Ambient for each of its people, one session each). */
  uid: string;
  /** What the person wrote. */
  text: string;
  /** Their name, and Ambient's instructions (the session's system prompt). */
  name: string;
  instructions: string;
  /** The chat was cleared (or is new): start a new session; `history` is what it starts from. */
  fresh: boolean;
  history: Turn[];
  /** Amb's skills (docs/bots.md, "One folder for every bot"): the runner puts them in the session's folder. */
  skills?: { path: string; content: string }[];
  /**
   * The MCP servers the person gave Amb (docs/bots.md, "MCP connections"): each by the name its
   * tools carry and its address at the gateway, reached with the session's own token (runner 0.16.0).
   */
  mcp?: { name: string; path: string }[];
  /** Files sent with the message (base64); the computer saves them in the person's folder. */
  attachments?: { name: string; type: string; data: string }[];
  /** The person's token for Ambient's MCP (the same until it's renewed). */
  token: string;
  /**
   * Where that token is for: a team's token (a team's Amb in a channel) only works at that team's
   * `/t/<slug>/mcp`; none: `/mcp`. Runners before 0.21.1 always used `/mcp`, so a team's lane got 401.
   */
  ambient?: string;
  /**
   * The lane (docs/bots.md, "Conversations and sessions"): a shared thread's id; none for the
   * person's main lane. The runner keeps one session per lane, in a folder of its own.
   */
  lane?: string;
  /** The lane's session as the gateway last heard of it (from another computer, maybe): resumed when it's there. */
  session?: string;
  /**
   * The person's chat may have a browser here (docs/bots.md, "Amb's browser"): the computer isn't
   * Full root. Runner 0.20.0 gives one when Podman is there and its image is ready.
   */
  browser?: boolean;
}

interface Waiter {
  resolve: (job: ComputerJob | ControlJob | null) => void;
  timer: NodeJS.Timeout;
}

/** A computer that asked for work this recently is connected. */
const CONNECTED_MS = 60_000;
const TOKEN_TTL_MS = 24 * 3600_000;
const TOKEN_RENEW_MS = 3600_000;
/** In a token's key: it's for one team only. */
const TEAM_KEY = "#team:";
/** The cache key's mark for the token of the person's own main chat lane (tagged AMB_CLIENT). */
const AMB_KEY = "#amb";
/** After a turn of a lane, its computer may back up and fetch the lane's session this long. */
const LANE_GRANT_MS = 2 * 3600_000;
const REPLY_TIMEOUT_MS = 15 * 60_000;
/** How long one of upkeep's answers may take on the computer (the runner stops Claude Code at 4 min). */
const COMPLETE_TIMEOUT_MS = 5 * 60_000;

/** The computer can't take the work now: not connected, or it didn't answer in time. */
export class ComputerUnavailable extends Error {
  constructor(readonly reason: "offline" | "timeout" | "no_computer") {
    super(reason === "no_computer" ? "no computer is connected" : reason === "offline" ? "the computer isn't connected" : "the computer didn't answer in time");
  }
}

export class AmbientComputers {
  private queues = new Map<string, (ComputerJob | ControlJob)[]>();
  private waiters = new Map<string, Waiter>();
  private seen = new Map<string, number>();
  private pending = new Map<string, { hostId: string; resolve: (text: string) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>();
  private tokens = new Map<string, { token: string; expiresAt: number }>();
  /** The person's own chat turns in flight, by `${hostId}:${uid}`: only while one is open does that computer's Amb token count as Amb (ambTurnOpen). */
  private ambTurns = new Map<string, number>();
  /** The channel threads a team's token is answering in right now, by the token's key (channelsOf). */
  private teamTurns = new Map<string, string[]>();
  /** Files that came with a reply, until `askWithFiles` takes them. */
  private replyFiles = new Map<string, OutboxFile[]>();
  /** The session a reply came from, until `askWithFiles` takes it. */
  private replySessions = new Map<string, string>();
  /** Which lanes a computer was given turns of lately, and whose they are: its session's backup is theirs. */
  private laneOwners = new Map<string, { owner: { kind: "user"; uid: string } | { kind: "team"; teamId: string }; until: number }>();
  private relays = new Map<string, { hostId: string; resolve: (r: RelayResponse) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>();

  constructor(
    private d: {
      pats: PatService;
      scopes: string[];
      now?: () => number;
    },
  ) {}

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  /** Whether the computer is connected (it's waiting for work, or asked within the last minute). */
  connected(hostId: string): boolean {
    return this.waiters.has(hostId) || this.now() - (this.seen.get(hostId) ?? 0) < CONNECTED_MS;
  }

  /** The person's token for Ambient's tools on that computer, renewed a day at a time. */
  /** With `teamId`: a token for that team alone (a team's Amb in a channel: nothing personal reaches it). */
  /**
   * `amb`: the token of the person's own main chat lane, tagged AMB_CLIENT (a bot Amb makes there
   * starts at once, docs/bots.md "On and off"). Team lanes, shared threads and internal turns get
   * an untagged one of their own: nobody but the person asked for what they do.
   */
  private async token(hostId: string, uid: string, computer: string, teamId?: string, amb = false): Promise<string> {
    const key = `${teamId ? `${hostId}:${uid}${TEAM_KEY}${teamId}` : `${hostId}:${uid}`}${amb ? AMB_KEY : ""}`;
    const t = this.tokens.get(key);
    if (t && t.expiresAt - this.now() > TOKEN_RENEW_MS) return t.token;
    const expiresAt = this.now() + TOKEN_TTL_MS;
    const made = await this.d.pats.create({ uid, scopes: this.d.scopes, resource: teamId ? { kind: "team", teamId } : { kind: "personal" }, label: teamId ? `Ambient for a team on ${computer}` : `Ambient on ${computer}`, expiresAt, ...(amb ? { client: AMB_CLIENT } : {}) });
    this.tokens.set(key, { token: made.token, expiresAt });
    return made.token;
  }

  /**
   * Whether one of the person's own chat turns is open on a computer now. Amb's token lives in a
   * file on the computer, so outside a turn it's only a token: a bot there that read it doesn't
   * get Amb's way of making bots that start at once.
   */
  /** `token`: the bearer token as sent. True only for the current Amb token of a computer with a turn open. */
  ambTurnOpen(token: string): boolean {
    for (const [key, t] of this.tokens) {
      if (t.token !== token || !key.endsWith(AMB_KEY) || t.expiresAt <= this.now()) continue;
      return (this.ambTurns.get(key.slice(0, -AMB_KEY.length)) ?? 0) > 0;
    }
    return false;
  }

  /**
   * The conversations ("slack:<channel>:<thread>") a team's token is answering in right now: what
   * its read_channel may read. Outside a turn the token reads no channel; null: not such a token.
   */
  channelsOf(token: string): string[] | null {
    for (const [key, t] of this.tokens) {
      if (t.token === token && t.expiresAt > this.now() && key.includes(TEAM_KEY)) return [...(this.teamTurns.get(key) ?? [])];
    }
    return null;
  }

  /** Whose token this is, when it's one handed to Amb's session on a computer and still good (the relay's check). */
  uidOfToken(token: string): string | null {
    for (const [key, t] of this.tokens) {
      // A team's token reaches no one's own MCP connections.
      if (t.token === token && t.expiresAt > this.now() && !key.includes(TEAM_KEY)) return key.slice(key.indexOf(":") + 1).replace(AMB_KEY, "");
    }
    return null;
  }

  /** Hand a message to the computer and wait for Ambient's reply there. */
  async ask(host: { id: string; uid: string; name: string }, job: Omit<ComputerJob, "id" | "token" | "uid">): Promise<string> {
    return (await this.askWithFiles(host, job)).text;
  }

  /** As `ask`, with the files Ambient made for the person there (its outbox), if any. */
  async askWithFiles(host: { id: string; uid: string; name: string }, job: Omit<ComputerJob, "id" | "token" | "uid">, opts: { teamId?: string; conversation?: string } = {}): Promise<{ text: string; files: OutboxFile[]; session?: string }> {
    // The person's own main lane, asked by them: its token is Amb's while the turn is open.
    const amb = !opts.teamId && job.mode === "chat" && !job.lane;
    const full: ComputerJob = { ...job, id: randomUUID(), uid: host.uid, token: await this.token(host.id, host.uid, host.name, opts.teamId, amb) };
    if (job.mode !== "internal") this.laneOwners.set(`${host.id}:${job.lane || host.uid}`, { owner: opts.teamId ? { kind: "team", teamId: opts.teamId } : { kind: "user", uid: host.uid }, until: this.now() + LANE_GRANT_MS });
    const reply = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(full.id);
        reject(new Error("no reply from the computer"));
      }, REPLY_TIMEOUT_MS);
      timer.unref();
      this.pending.set(full.id, { hostId: host.id, resolve, reject, timer });
    });
    const turn = `${host.id}:${host.uid}`;
    if (amb) this.ambTurns.set(turn, (this.ambTurns.get(turn) ?? 0) + 1);
    const teamTurn = opts.teamId && opts.conversation ? { key: `${host.id}:${host.uid}${TEAM_KEY}${opts.teamId}`, conversation: opts.conversation } : null;
    if (teamTurn) this.teamTurns.set(teamTurn.key, [...(this.teamTurns.get(teamTurn.key) ?? []), teamTurn.conversation]);
    this.hand(host.id, full);
    const text = await reply.finally(() => {
      if (teamTurn) {
        const open = this.teamTurns.get(teamTurn.key) ?? [];
        const i = open.indexOf(teamTurn.conversation);
        const left = open.filter((_, n) => n !== i);
        if (left.length) this.teamTurns.set(teamTurn.key, left);
        else this.teamTurns.delete(teamTurn.key);
      }
      if (!amb) return;
      const left = (this.ambTurns.get(turn) ?? 1) - 1;
      if (left > 0) this.ambTurns.set(turn, left);
      else this.ambTurns.delete(turn);
    });
    const files = this.replyFiles.get(full.id) ?? [];
    this.replyFiles.delete(full.id);
    const session = this.replySessions.get(full.id);
    this.replySessions.delete(full.id);
    return { text, files, ...(session ? { session } : {}) };
  }

  /** To the computer's waiting long poll, or first in its queue. */
  private hand(hostId: string, job: ComputerJob | ControlJob) {
    const waiter = this.waiters.get(hostId);
    if (waiter) {
      this.waiters.delete(hostId);
      clearTimeout(waiter.timer);
      waiter.resolve(job);
    } else {
      this.queues.set(hostId, [...(this.queues.get(hostId) ?? []), job]);
    }
  }

  /** Run a command as root on the computer (its runner, as root) and wait for its output. */
  exec(hostId: string, command: string, timeoutS = 120): Promise<{ code: number; output: string }> {
    const job: ControlJob = { id: randomUUID(), kind: "exec", command, timeoutS };
    const done = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(job.id);
        reject(new Error("the computer didn't answer"));
      }, (timeoutS + 30) * 1000);
      timer.unref();
      this.pending.set(job.id, { hostId, resolve, reject, timer });
    });
    this.hand(hostId, job);
    return done.then((text) => {
      try {
        const out = JSON.parse(text) as { code?: number; output?: string };
        return { code: typeof out.code === "number" ? out.code : -1, output: String(out.output ?? "") };
      } catch {
        return { code: -1, output: text };
      }
    });
  }

  /**
   * Start Codex's ChatGPT sign-in on the computer (docs/bots.md, "Codex next to Claude Code"): the
   * runner starts `codex login --device-auth` as the routine user and sends back the link and the
   * one-time code; the person finishes it in their browser, and the computer's next sync says it's
   * signed in.
   */
  async codexLogin(hostId: string, waitMs = 90_000): Promise<{ url: string; code: string; expiresAt: number }> {
    if (!this.connected(hostId)) throw new Error("not_connected");
    const job: ControlJob = { id: randomUUID(), kind: "codex-login" };
    const text = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(job.id);
        reject(new Error("the computer didn't answer"));
      }, waitMs);
      timer.unref();
      this.pending.set(job.id, { hostId, resolve, reject, timer });
      this.hand(hostId, job);
    });
    const out = JSON.parse(text) as { url?: unknown; code?: unknown; expiresAt?: unknown };
    if (typeof out.url !== "string" || !/^https:\/\//.test(out.url) || typeof out.code !== "string") throw new Error("the computer sent no sign-in code");
    return { url: out.url, code: out.code, expiresAt: typeof out.expiresAt === "number" ? out.expiresAt : this.now() + 15 * 60_000 };
  }

  /**
   * One structured answer from Claude Code on the computer, signed in with its Claude: the brain's
   * upkeep runs there instead of on Ambient's key. Rejects when the computer isn't connected or
   * doesn't answer in time; the answer's shape is checked by the caller.
   */
  async complete(hostId: string, req: WireRequest, waitMs = COMPLETE_TIMEOUT_MS): Promise<LlmAnswer> {
    if (!this.connected(hostId)) throw new ComputerUnavailable("offline");
    const job: ControlJob = { id: randomUUID(), kind: "complete", ...req };
    const text = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(job.id);
        this.unqueue(hostId, job.id);
        reject(new ComputerUnavailable("timeout"));
      }, waitMs);
      timer.unref();
      this.pending.set(job.id, { hostId, resolve, reject, timer });
      this.hand(hostId, job);
    });
    let out: { output?: unknown; usage?: Partial<LlmAnswer["usage"]> };
    try {
      out = JSON.parse(text);
    } catch {
      throw new Error(`the computer's answer to the ${req.what} wasn't JSON`);
    }
    if (out.output === undefined) throw new Error(`the computer sent no ${req.what}`);
    const u = out.usage ?? {};
    return { output: out.output, usage: { input_tokens: Number(u.input_tokens) || 0, output_tokens: Number(u.output_tokens) || 0, cache_read_tokens: Number(u.cache_read_tokens) || 0 } };
  }

  /**
   * A request for the team's brain on the computer (relay.ts), answered as the team server answered
   * it. Rejects when the computer isn't connected or doesn't answer within `timeoutMs`.
   */
  relay(hostId: string, req: RelayRequest, timeoutMs: number): Promise<RelayResponse> {
    if (!this.connected(hostId)) return Promise.reject(new ComputerUnavailable("offline"));
    const job: ControlJob = { id: randomUUID(), kind: "http", ...req };
    return new Promise<RelayResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.relays.delete(job.id);
        this.unqueue(hostId, job.id);
        reject(new ComputerUnavailable("timeout"));
      }, timeoutMs);
      timer.unref();
      this.relays.set(job.id, { hostId, resolve, reject, timer });
      this.hand(hostId, job);
    });
  }

  /** The team server's answer to a relayed request, from the computer. */
  relayed(hostId: string, jobId: string, res: RelayResponse | { error: string }): boolean {
    const p = this.relays.get(jobId);
    if (!p || p.hostId !== hostId) return false;
    this.relays.delete(jobId);
    clearTimeout(p.timer);
    if ("error" in res) p.reject(new Error(res.error));
    else p.resolve(res);
    return true;
  }

  /** A job that timed out before the computer took it leaves its queue. */
  private unqueue(hostId: string, jobId: string) {
    const q = this.queues.get(hostId);
    if (!q) return;
    const left = q.filter((j) => j.id !== jobId);
    if (left.length) this.queues.set(hostId, left);
    else this.queues.delete(hostId);
  }

  /** Start a bot's run on the computer now (a message to it), instead of at its next check. */
  start(hostId: string, routineId: string): boolean {
    if (!this.connected(hostId)) return false;
    this.hand(hostId, { id: randomUUID(), kind: "start", routineId });
    return true;
  }

  /** The computer waits up to `waitMs` for the next message (null: nothing yet, ask again). */
  next(hostId: string, waitMs: number): Promise<ComputerJob | ControlJob | null> {
    this.seen.set(hostId, this.now());
    const queued = this.queues.get(hostId);
    if (queued?.length) {
      const job = queued.shift()!;
      if (!queued.length) this.queues.delete(hostId);
      return Promise.resolve(job);
    }
    // A second connection from the same computer replaces the first.
    const old = this.waiters.get(hostId);
    if (old) {
      clearTimeout(old.timer);
      old.resolve(null);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiters.delete(hostId);
        this.seen.set(hostId, this.now());
        resolve(null);
      }, waitMs);
      timer.unref();
      this.waiters.set(hostId, { resolve, timer });
    });
  }

  /** Whose lane this is, if the computer was given a turn of it lately (it may back up or fetch its session). */
  laneOwner(hostId: string, lane: string): { kind: "user"; uid: string } | { kind: "team"; teamId: string } | null {
    const g = this.laneOwners.get(`${hostId}:${lane}`);
    return g && g.until > this.now() ? g.owner : null;
  }

  /** The computer's reply to a message it took, with the files Ambient put in its outbox. */
  reply(hostId: string, jobId: string, text: string, files: OutboxFile[] = [], session?: string): boolean {
    const p = this.pending.get(jobId);
    if (!p || p.hostId !== hostId) return false;
    if (files.length) this.replyFiles.set(jobId, files);
    if (session) this.replySessions.set(jobId, session);
    this.pending.delete(jobId);
    clearTimeout(p.timer);
    p.resolve(text);
    return true;
  }

  /** The computer couldn't answer (its Claude Code failed): the chat says why. */
  fail(hostId: string, jobId: string, why: string): boolean {
    const p = this.pending.get(jobId);
    if (!p || p.hostId !== hostId) return false;
    this.pending.delete(jobId);
    clearTimeout(p.timer);
    p.reject(new Error(why));
    return true;
  }

  /** A waiting long poll stops (its connection closed). */
  drop(hostId: string) {
    const w = this.waiters.get(hostId);
    if (!w) return;
    clearTimeout(w.timer);
    this.waiters.delete(hostId);
    w.resolve(null);
  }

  /** A message handed to a connection that had just closed goes first in line again. */
  requeue(hostId: string, job: ComputerJob | ControlJob) {
    this.queues.set(hostId, [job, ...(this.queues.get(hostId) ?? [])]);
  }
}
