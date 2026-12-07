// A person's wiki, wherever it is (docs/design/personal-brain.md): the encrypted store on the
// gateway (StoreWiki, below), or later a brain on the person's own computer. Everything that
// serves any personal wiki (the apps' sync, MCP, briefs, the `me` page, work sessions) goes
// through PersonalWikis and never to the store itself. What only the store has (its repo mirror,
// the personal worker, upkeep scheduling) still uses PersonalStore, and so do the per-person keys
// (seal/open): they aren't wiki pages and stay on the gateway.
import type { WikiReader } from "@brain/wiki";
import { api, type Control } from "./control.ts";
import type { PageChange, PersonalStore, SyncOp } from "./personal.ts";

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
  paths(uid: string): Promise<unknown> {
    return this.control.q(api.personal.paths, { uid: uid as never });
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
 * Each person's wiki, by person: the one place that decides where a person's pages are. Today
 * that's the store for everyone; a brain on the person's computer comes in here
 * (docs/design/personal-brain.md, "Moving a person").
 */
export class PersonalWikis implements PersonalWiki {
  constructor(readonly store: StoreWiki) {}

  /** The wiki a person's pages are in. */
  async for(_uid: string): Promise<PersonalWiki> {
    return this.store;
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
