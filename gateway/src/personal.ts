// Personal wikis: encrypted at rest in Convex, decrypted only here, in memory,
// to answer a search or restore a phone. One in-memory index per user, rebuilt
// when the user's sequence number moves.
import { isPersonalPath } from "@brain/spec";
import { changesSince, deletePages, LocalReader, syncPages, WikiStore, writePages, type PageChange, type PagePort, type SyncOp, type SyncReply, type WikiReader } from "@brain/wiki";
import { api, type Control } from "./control.ts";
import {
  decryptPage,
  encryptPage,
  newDataKey,
  openPath,
  pathKey,
  sealPath,
  unwrapDataKey,
  wrapDataKey,
  type MasterKey,
  decryptBytes,
  encryptBytes,
} from "./crypto.ts";

export type { PageChange, SyncDelete, SyncOp, SyncUpsert } from "@brain/wiki";
export { deviceOrigin } from "@brain/wiki";

/** Store paths (spec's isPersonalPath): pages under wiki/ named as the person's repo names them, transcripts under raw/. */
export const PERSONAL_PATH = { test: isPersonalPath };

export class PersonalStore {
  private indexes = new Map<string, { seq: number; reader: WikiReader; at: number }>();
  private keys = new Map<string, Buffer>();

  constructor(
    private control: Control,
    private master: MasterKey,
    private opts: { maxCachedUsers?: number } = {},
  ) {}

  private async dataKey(uid: string): Promise<Buffer> {
    const cached = this.keys.get(uid);
    if (cached) return cached;
    let rec = await this.control.q(api.personal.getKey, { uid: uid as never });
    if (!rec) {
      const dek = newDataKey();
      rec = await this.control.m(api.personal.putKeyIfAbsent, {
        uid: uid as never,
        masterKeyId: this.master.id,
        wrapped: wrapDataKey(this.master, uid, dek),
        now: Date.now(),
      });
    }
    return this.unwrap(uid, rec);
  }

  private unwrap(uid: string, rec: { masterKeyId: string; wrapped: string }): Buffer {
    const cached = this.keys.get(uid);
    if (cached) return cached;
    if (rec.masterKeyId !== this.master.id) throw new Error(`user key wrapped by unknown master key ${rec.masterKeyId}`);
    const dek = unwrapDataKey(this.master, uid, rec.wrapped);
    this.keys.set(uid, dek);
    return dek;
  }

  /**
   * Validate, encrypt and store a batch from the phone, and return what the server changed
   * since the phone's `sinceSeq` (Claude upkeep, overview, captures). A living page the server
   * rewrote is merged: the server's head, both timelines (see mergeLiving).
   */
  /**
   * The store as a PagePort for the shared sync (wiki/src/personal-sync.ts): pages encrypted with
   * the person's own data key, in Convex. Every write that changes a page drops the person's
   * cached search index.
   */
  async port(uid: string, dek?: Buffer): Promise<PagePort> {
    const key = dek ?? (await this.dataKey(uid));
    const u = uid as never;
    return {
      seq: () => this.control.q(api.personal.seq, { uid: u }),
      get: async (paths) => {
        const out = new Map<string, { content: string; origin: string }>();
        for (let i = 0; i < paths.length; i += 200) {
          const rows = await this.control.q(api.personal.getMany, { uid: u, pages: paths.slice(i, i + 200).map((path) => ({ path, key: pathKey(key, uid, path) })) });
          for (const r of rows) {
            const path = openPath(key, uid, r);
            out.set(path, { content: decryptPage(key, uid, path, r.iv, r.ciphertext), origin: r.origin });
          }
        }
        return out;
      },
      all: async () => {
        const { seq, pages } = await this.rows(uid);
        return { seq, pages: pages.map((p) => ({ path: p.path, hash: p.hash, updated: p.updated, content: decryptPage(key, uid, p.path, p.iv, p.ciphertext) })) };
      },
      apply: async (ops, origin) => {
        const sealed = ops.map((o) => {
          const sealed = sealPath(key, uid, o.path);
          if (o.op === "delete") return { op: "delete" as const, path: o.path, sealed };
          const { iv, ciphertext } = encryptPage(key, uid, o.path, o.content);
          return { op: "upsert" as const, path: o.path, sealed, hash: o.hash, iv, ciphertext, updated: o.updated };
        });
        let seq = 0;
        let applied = 0;
        for (let i = 0; i < sealed.length; i += 100) {
          const r = await this.control.m(api.personal.apply, { uid: u, ops: sealed.slice(i, i + 100), origin });
          seq = r.seq;
          applied += r.applied;
        }
        if (applied > 0) this.indexes.delete(uid);
        return { seq, applied };
      },
      changedSince: async (since, device) => {
        const r = await this.control.q(api.personal.changedSince, { uid: u, since, device });
        return {
          pages: r.pages.map((p) => {
            const path = openPath(key, uid, p);
            return { path, hash: p.hash, seq: p.seq, content: decryptPage(key, uid, path, p.iv, p.ciphertext) };
          }),
          deleted: r.deleted.map((t) => ({ path: openPath(key, uid, t), seq: t.seq })),
          through: r.through,
        };
      },
    };
  }

  /** A device's sync (wiki/src/personal-sync.ts, the same for every place a personal wiki is kept). */
  async sync(uid: string, ops: SyncOp[], sinceSeq?: number, deviceId?: string): Promise<SyncReply> {
    return syncPages(await this.port(uid), ops, sinceSeq, deviceId);
  }

  /**
   * What a device should pull after `since`: pages and deletions by the server and the user's
   * other devices (only the server's pages for older builds without a device id). `through`
   * is set when there is more to fetch: the device asks again from that seq.
   */
  async changesSince(uid: string, since: number, dek?: Buffer, deviceId?: string): Promise<{ changes: PageChange[]; through: number | null }> {
    return changesSince(await this.port(uid, dek), since, deviceId);
  }

  /**
   * Write pages as the server (Claude upkeep, overview, captures). A page that can't go in
   * (refusePersonalPage) throws, unless `skipRefused`: then it's left out and returned in
   * `rejected`, and the rest go in (pages from a person's repo, where one odd file mustn't keep
   * the others out). The phone pulls them on its next sync.
   */
  async serverWrite(
    uid: string,
    pages: { path: string; content: string }[],
    opts: { skipRefused?: boolean } = {},
  ): Promise<{ seq: number; applied: number; rejected: { path: string; reason: string }[] }> {
    return writePages(await this.port(uid), pages, opts);
  }

  /** Delete pages as the server; devices delete them too (tombstones). */
  async serverDelete(uid: string, paths: string[]): Promise<void> {
    await deletePages(await this.port(uid), paths);
  }

  /** One page's current text, or undefined. */
  async readPage(uid: string, path: string): Promise<string | undefined> {
    if (!PERSONAL_PATH.test(path) || path.includes("..")) return undefined;
    const dek = await this.dataKey(uid);
    const [row] = await this.control.q(api.personal.getMany, { uid: uid as never, pages: [{ path, key: pathKey(dek, uid, path) }] });
    return row ? decryptPage(dek, uid, path, row.iv, row.ciphertext) : undefined;
  }

  /** A file's bytes, sealed with the user's own data key (attachments in their chat). */
  async sealBytes(uid: string, label: string, bytes: Buffer): Promise<{ iv: string; ciphertext: string }> {
    return encryptBytes(await this.dataKey(uid), uid, label, bytes);
  }

  async openBytes(uid: string, label: string, iv: string, ciphertext: string): Promise<Buffer> {
    return decryptBytes(await this.dataKey(uid), uid, label, iv, ciphertext);
  }

  /** Encrypt a small secret (a repo token, sync state) with the user's own data key. */
  async seal(uid: string, label: string, text: string): Promise<{ iv: string; ciphertext: string }> {
    return encryptPage(await this.dataKey(uid), uid, label, text);
  }

  async open(uid: string, label: string, iv: string, ciphertext: string): Promise<string> {
    return decryptPage(await this.dataKey(uid), uid, label, iv, ciphertext);
  }

  /**
   * As `open`, with the user's wrapped key read in the same query as the sealed value: values of
   * many users (a team's voices) open without a key lookup per user.
   */
  openWithKey(uid: string, key: { masterKeyId: string; wrapped: string }, label: string, iv: string, ciphertext: string): string {
    return decryptPage(this.unwrap(uid, key), uid, label, iv, ciphertext);
  }

  /** A note's transcript, if the phone backed it up (`raw` in the note's front matter). */
  async transcript(uid: string, rawPath: string): Promise<string | undefined> {
    if (!/^raw\/\d{4}\/\d{2}\/[0-9A-Za-z_-]+\.md$/.test(rawPath) || rawPath.includes("..")) return undefined;
    const dek = await this.dataKey(uid);
    const [row] = await this.control.q(api.personal.getMany, { uid: uid as never, pages: [{ path: rawPath, key: pathKey(dek, uid, rawPath) }] });
    return row ? decryptPage(dek, uid, rawPath, row.iv, row.ciphertext) : undefined;
  }

  /** Every page and transcript with who wrote it last: what a move to a brain takes over (personal-move.ts). */
  async export(uid: string): Promise<{ seq: number; pages: { path: string; hash: string; content: string; updated: string; origin: string }[] }> {
    const dek = await this.dataKey(uid);
    const { seq, pages } = await this.rows(uid);
    return { seq, pages: pages.map((p) => ({ path: p.path, hash: p.hash, updated: p.updated, origin: p.origin, content: decryptPage(dek, uid, p.path, p.iv, p.ciphertext) })) };
  }

  /**
   * Every stored page (encrypted), read a part at a time (personal.listPart): one Convex call reads
   * at most 16 MB, less than a wiki brought in from a repo can hold. `contents: false`: paths and
   * hashes only. The seq is the one before the first part, so a change while reading is pulled again.
   * In the paths' order (the store's is that of their keys).
   */
  async rows(uid: string, opts: { contents?: boolean } = {}) {
    const dek = await this.dataKey(uid);
    const pages = new Map<string, { path: string; hash: string; iv: string; ciphertext: string; updated: string; origin: string }>();
    let seq: number | null = null;
    let after: string | undefined;
    for (let i = 0; i < 10_000; i++) {
      const part = await this.control.q(api.personal.listPart, { uid: uid as never, ...(after !== undefined ? { after } : {}), contents: opts.contents ?? true });
      seq ??= part.seq;
      for (const { sealedPath, ...p } of part.pages) {
        const path = openPath(dek, uid, { path: p.path, sealedPath });
        pages.set(path, { ...p, path });
      }
      if (part.next === null) break;
      after = part.next;
    }
    return { seq: seq ?? 0, pages: [...pages.values()].sort((a, b) => (a.path < b.path ? -1 : 1)) };
  }

  /**
   * Seal the paths of this person's pages from before they were sealed (`admin pages seal`); pages
   * written from now on are sealed anyway. Can be stopped and run again. Returns how many rows.
   */
  async sealPaths(uid: string): Promise<number> {
    const u = uid as never;
    const dek = await this.dataKey(uid);
    await this.control.m(api.personal.startSealingPaths, { uid: u });
    const seal = <T extends { path: string }>(rows: T[]) => rows.map((r) => ({ ...r, ...sealPath(dek, uid, r.path) }));
    let sealed = 0;
    for (;;) {
      const left = await this.control.q(api.personal.readablePaths, { uid: u });
      if (!left.pages.length && !left.tombstones.length) return sealed;
      sealed += await this.control.m(api.personal.sealPaths, { uid: u, pages: seal(left.pages), tombstones: seal(left.tombstones) });
    }
  }

  /** All pages decrypted, for "restore from cloud" on a new phone. */
  async pages(uid: string): Promise<{ seq: number; pages: { path: string; hash: string; content: string; updated: string }[] }> {
    return (await this.port(uid)).all();
  }

  /** In-memory search index over the user's decrypted pages, reused while unchanged. */
  async reader(uid: string): Promise<WikiReader> {
    const seq = await this.control.q(api.personal.seq, { uid: uid as never });
    const hit = this.indexes.get(uid);
    if (hit && hit.seq === seq) {
      hit.at = Date.now();
      return hit.reader;
    }
    const { pages } = await this.pages(uid);
    const store = new WikiStore("personal");
    for (const p of pages) if (p.path.startsWith("wiki/")) store.upsert(p.path, p.content);
    const reader = new LocalReader(store);
    this.indexes.set(uid, { seq, reader, at: Date.now() });
    this.evict();
    return reader;
  }

  private evict(): void {
    const max = this.opts.maxCachedUsers ?? 500;
    if (this.indexes.size <= max) return;
    const oldest = [...this.indexes.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, this.indexes.size - max);
    for (const [uid] of oldest) this.indexes.delete(uid);
  }
}
