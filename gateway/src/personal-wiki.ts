// A person's wiki, wherever it is (docs/design/personal-brain.md): the encrypted store on the
// gateway (StoreWiki, below), or later a brain on the person's own computer. Everything that
// serves any personal wiki (the apps' sync, MCP, briefs, the `me` page, work sessions) goes
// through PersonalWikis and never to the store itself. What only the store has (its repo mirror,
// the personal worker, upkeep scheduling) still uses PersonalStore, and so do the per-person keys
// (seal/open): they aren't wiki pages and stay on the gateway.
import type { WikiReader } from "@brain/wiki";
import { api, type Control } from "./control.ts";
import type { PageChange, PersonalStore, SyncOp } from "./personal.ts";
import { personalBrainUrl } from "./relay.ts";
import type { TeamLink } from "./teams.ts";

export type SyncReply = Awaited<ReturnType<PersonalStore["sync"]>>;
export type PageList = Awaited<ReturnType<PersonalStore["pages"]>>;
export type WriteReply = Awaited<ReturnType<PersonalStore["serverWrite"]>>;

/** A person's pages and transcripts, and the apps' sync with them. */
export interface PersonalWiki {
  /** A device's changes in, and what changed elsewhere since `sinceSeq` out (POST /v1/app/personal/sync). */
  sync(uid: string, ops: SyncOp[], sinceSeq?: number, deviceId?: string): Promise<SyncReply>;
  changesSince(uid: string, since: number, deviceId?: string): Promise<{ changes: PageChange[]; through: number | null }>;
  /** Every page and transcript, with the wiki's current seq. */
  pages(uid: string): Promise<PageList>;
  /** Paths and hashes only (GET /v1/app/personal/paths). */
  paths(uid: string): Promise<unknown>;
  /** The wiki's sequence number: it moves with every change. */
  seq(uid: string): Promise<number>;
  readPage(uid: string, path: string): Promise<string | undefined>;
  reader(uid: string): Promise<WikiReader>;
  transcript(uid: string, rawPath: string): Promise<string | undefined>;
  /** Write pages as the server (see PersonalStore.serverWrite for `skipRefused`). */
  serverWrite(uid: string, pages: { path: string; content: string }[], opts?: { skipRefused?: boolean }): Promise<WriteReply>;
  serverDelete(uid: string, paths: string[]): Promise<void>;
}

/** The encrypted store on the gateway: today every person's wiki, and later the fallback without a computer. */
export class StoreWiki implements PersonalWiki {
  constructor(
    readonly store: PersonalStore,
    private control: Control,
  ) {}

  sync(uid: string, ops: SyncOp[], sinceSeq?: number, deviceId?: string) {
    return this.store.sync(uid, ops, sinceSeq, deviceId);
  }
  changesSince(uid: string, since: number, deviceId?: string) {
    return this.store.changesSince(uid, since, undefined, deviceId);
  }
  pages(uid: string) {
    return this.store.pages(uid);
  }
  async paths(uid: string): Promise<unknown> {
    const { seq, pages } = await this.store.rows(uid, { contents: false });
    return { seq, paths: pages.map((p) => ({ path: p.path, hash: p.hash })) };
  }
  seq(uid: string): Promise<number> {
    return this.control.q(api.personal.seq, { uid: uid as never });
  }
  readPage(uid: string, path: string) {
    return this.store.readPage(uid, path);
  }
  reader(uid: string) {
    return this.store.reader(uid);
  }
  transcript(uid: string, rawPath: string) {
    return this.store.transcript(uid, rawPath);
  }
  serverWrite(uid: string, pages: { path: string; content: string }[], opts?: { skipRefused?: boolean }) {
    return this.store.serverWrite(uid, pages, opts);
  }
  serverDelete(uid: string, paths: string[]) {
    return this.store.serverDelete(uid, paths);
  }
}

/**
 * A person's wiki as a brain on their own computer (docs/design/personal-brain.md), reached through
 * its runner (relay.ts, `computer://<host>/@personal`) and answering only on their behalf. The same
 * sync as the store's runs there (wiki/src/personal-sync.ts).
 */
export class BrainWiki implements PersonalWiki {
  private brain: { id: string; slug: string; serverUrl: string };

  constructor(
    private teams: TeamLink,
    private control: Control,
    at: { hostId: string; brainId: string },
  ) {
    this.brain = { id: at.brainId, slug: "personal", serverUrl: personalBrainUrl(at.hostId) };
  }

  private call<T>(uid: string, method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    return this.teams.personal(this.brain, uid, method, path, body) as Promise<T>;
  }

  async sync(uid: string, ops: SyncOp[], sinceSeq?: number, deviceId?: string): Promise<SyncReply> {
    const out = await this.call<SyncReply>(uid, "POST", "/v1/personal/sync", { device_id: deviceId ?? "iphone", ops, ...(sinceSeq !== undefined ? { since_seq: sinceSeq } : {}) });
    // A device wrote pages: the person's seq moves, so the personal worker sees there's work (work.due).
    if (out.applied > 0) await this.control.m(api.users.touchPersonal, { uid: uid as never, seq: out.seq });
    return out;
  }
  changesSince(uid: string, since: number, deviceId?: string) {
    return this.call<{ changes: PageChange[]; through: number | null }>(uid, "POST", "/v1/personal/changes", { since, ...(deviceId ? { device_id: deviceId } : {}) });
  }
  pages(uid: string) {
    return this.call<PageList>(uid, "GET", "/v1/personal/pages");
  }
  paths(uid: string) {
    return this.call<unknown>(uid, "GET", "/v1/personal/paths");
  }
  async seq(uid: string) {
    return (await this.call<{ seq: number }>(uid, "GET", "/v1/personal/seq")).seq;
  }
  async readPage(uid: string, path: string) {
    return (await this.call<{ content: string | null }>(uid, "POST", "/v1/personal/read", { path })).content ?? undefined;
  }
  async reader(uid: string) {
    return this.teams.reader({ id: this.brain.id, slug: this.brain.slug, name: "Your brain", status: "active", serverUrl: this.brain.serverUrl } as never, uid);
  }
  async transcript(uid: string, rawPath: string) {
    return this.readPage(uid, rawPath);
  }
  serverWrite(uid: string, pages: { path: string; content: string }[], opts?: { skipRefused?: boolean }) {
    return this.call<WriteReply>(uid, "POST", "/v1/personal/write", { pages, ...(opts?.skipRefused ? { skipRefused: true } : {}) });
  }
  async serverDelete(uid: string, paths: string[]) {
    await this.call(uid, "POST", "/v1/personal/delete", { paths });
  }

  /**
   * The brain's own repo (its git checkout is the wiki, read as it is, like a team's): the app's
   * Repository screen for a person whose wiki is here. Two-way; `existing` once they've seen what
   * the repo holds.
   */
  repo(uid: string, method: "GET" | "POST" | "DELETE", body?: { url: string; token: string; existing?: boolean }) {
    const payload = method === "POST" ? { url: body?.url ?? "", token: body?.token ?? "", mode: "two-way", existing: body?.existing === true } : undefined;
    return this.teams.repo({ id: this.brain.id, slug: this.brain.slug, name: "Your brain", status: "active", serverUrl: this.brain.serverUrl } as never, uid, method, payload);
  }
}

/** A brain's repo status as the app shows a personal repo's (RepoStatus in repos/personal.ts). */
export function brainRepoStatus(repo: unknown) {
  if (!repo || typeof repo !== "object") return null;
  const r = repo as { url?: string; branch?: string; status?: "ok" | "error"; lastPushAt?: string | null; lastPullAt?: string | null; lastError?: string | null };
  const at = [r.lastPushAt, r.lastPullAt].map((x) => (x ? Date.parse(x) : 0)).filter((x) => x > 0);
  return { url: r.url ?? "", branch: r.branch ?? "main", status: r.status ?? "ok", lastSyncAt: at.length ? Math.max(...at) : null, lastError: r.lastError ?? null, layout: "top" as const, lastSync: null };
}

/**
 * Each person's wiki, by person: the one place that decides where a person's pages are. The
 * encrypted store, unless their wiki has moved to a brain on their computer (users.personalBrain,
 * "live"); while it's moving, the store is still theirs.
 */
export class PersonalWikis implements PersonalWiki {
  constructor(
    readonly store: StoreWiki,
    private brains?: { control: Control; teams: TeamLink },
  ) {}

  /**
   * The wiki a person's pages are in, looked up on every call: a move is switched by an admin's
   * command in another process, and no write may go to the old place after it (personal-move.ts).
   */
  async for(uid: string): Promise<PersonalWiki> {
    if (!this.brains) return this.store;
    const pb = (await this.brains.control.q(api.users.get, { uid }))?.personalBrain;
    return pb?.state === "live" ? new BrainWiki(this.brains.teams, this.brains.control, { hostId: String(pb.hostId), brainId: pb.brainId }) : this.store;
  }

  async sync(uid: string, ops: SyncOp[], sinceSeq?: number, deviceId?: string) {
    return (await this.for(uid)).sync(uid, ops, sinceSeq, deviceId);
  }
  async changesSince(uid: string, since: number, deviceId?: string) {
    return (await this.for(uid)).changesSince(uid, since, deviceId);
  }
  async pages(uid: string) {
    return (await this.for(uid)).pages(uid);
  }
  async paths(uid: string) {
    return (await this.for(uid)).paths(uid);
  }
  async seq(uid: string) {
    return (await this.for(uid)).seq(uid);
  }
  async readPage(uid: string, path: string) {
    return (await this.for(uid)).readPage(uid, path);
  }
  async reader(uid: string) {
    return (await this.for(uid)).reader(uid);
  }
  async transcript(uid: string, rawPath: string) {
    return (await this.for(uid)).transcript(uid, rawPath);
  }
  async serverWrite(uid: string, pages: { path: string; content: string }[], opts?: { skipRefused?: boolean }) {
    return (await this.for(uid)).serverWrite(uid, pages, opts);
  }
  async serverDelete(uid: string, paths: string[]) {
    return (await this.for(uid)).serverDelete(uid, paths);
  }
}
