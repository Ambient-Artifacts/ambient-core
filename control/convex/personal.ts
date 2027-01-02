// Encrypted personal wiki. The gateway encrypts before calling and decrypts
// after reading; nothing here can read note text, or keeps a page's path in the clear
// (personalPages.path in the schema).
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel.js";
import { mutation, query, type QueryCtx } from "./_generated/server.js";
import { assertAccount } from "./lib/account.js";
import { assertService, secretArg } from "./lib/service.js";

export const getKey = query({
  args: { ...secretArg, uid: v.id("users") },
  handler: async (ctx, { secret, uid }) => {
    assertService(secret);
    const k = await ctx.db.query("userKeys").withIndex("by_user", (q) => q.eq("userId", uid)).unique();
    return k ? { masterKeyId: k.masterKeyId, wrapped: k.wrapped } : null;
  },
});

/** Store a wrapped key unless one exists; always returns the key that is now on record. */
export const putKeyIfAbsent = mutation({
  args: { ...secretArg, uid: v.id("users"), masterKeyId: v.string(), wrapped: v.string(), now: v.number() },
  handler: async (ctx, { secret, uid, masterKeyId, wrapped, now }) => {
    assertService(secret);
    const k = await ctx.db.query("userKeys").withIndex("by_user", (q) => q.eq("userId", uid)).unique();
    if (k) return { masterKeyId: k.masterKeyId, wrapped: k.wrapped };
    await assertAccount(ctx, uid);
    await ctx.db.insert("userKeys", { userId: uid, masterKeyId, wrapped, createdAt: now });
    // No key, so no pages yet: theirs never have a readable path.
    await ctx.db.patch(uid, { sealPaths: true });
    return { masterKeyId, wrapped };
  },
});

/** The sealed path of a row, null on one from before (then `path` is the path itself). */
const sealedPath = (r: { pathIv?: string; pathCiphertext?: string }) => (r.pathIv && r.pathCiphertext ? { iv: r.pathIv, ciphertext: r.pathCiphertext } : null);

/** A page's rows by its path's key and by the path itself (from before). Two only if an older gateway wrote one meanwhile; newest first. */
async function rowsOf<T extends "personalPages" | "personalTombstones">(ctx: QueryCtx, table: T, uid: Id<"users">, path: string, key: string | undefined): Promise<Doc<T>[]> {
  const out: Doc<T>[] = [];
  for (const p of key === undefined ? [path] : [key, path]) {
    const row = await ctx.db
      .query(table as "personalPages")
      .withIndex("by_user_path", (q) => q.eq("userId", uid).eq("path", p))
      .unique();
    if (row) out.push(row as unknown as Doc<T>);
  }
  return out.sort((a, b) => b.seq - a.seq);
}

export const seq = query({
  args: { ...secretArg, uid: v.id("users") },
  handler: async (ctx, { secret, uid }) => {
    assertService(secret);
    return (await ctx.db.get(uid))?.personalSeq ?? 0;
  },
});

export const list = query({
  args: { ...secretArg, uid: v.id("users") },
  handler: async (ctx, { secret, uid }) => {
    assertService(secret);
    const user = await ctx.db.get(uid);
    const pages = await ctx.db
      .query("personalPages")
      .withIndex("by_user_path", (q) => q.eq("userId", uid))
      .collect();
    return {
      seq: user?.personalSeq ?? 0,
      pages: pages.map((p) => ({ path: p.path, sealedPath: sealedPath(p), hash: p.hash, iv: p.iv, ciphertext: p.ciphertext, updated: p.updated, origin: p.origin ?? "phone" })),
    };
  },
});

/**
 * A person's pages a part at a time, by path after `after`: a Convex function reads at most 16 MB,
 * and a wiki brought in from someone's repo is bigger than that (thousands of pages). Stops after
 * about BYTES_PER_CALL of pages; `next` is where the following call starts (null: that was all).
 */
const BYTES_PER_CALL = 8_000_000;
export const listPart = query({
  args: { ...secretArg, uid: v.id("users"), after: v.optional(v.string()), contents: v.optional(v.boolean()) },
  handler: async (ctx, { secret, uid, after, contents = true }) => {
    assertService(secret);
    const user = await ctx.db.get(uid);
    const pages = [];
    let bytes = 0;
    let next: string | null = null;
    const rows = ctx.db.query("personalPages").withIndex("by_user_path", (q) => (after !== undefined ? q.eq("userId", uid).gt("path", after) : q.eq("userId", uid)));
    for await (const p of rows) {
      if (pages.length && (bytes > BYTES_PER_CALL || pages.length >= 2000)) {
        next = pages[pages.length - 1]!.path;
        break;
      }
      bytes += p.ciphertext.length + p.path.length;
      pages.push(contents ? { path: p.path, sealedPath: sealedPath(p), hash: p.hash, iv: p.iv, ciphertext: p.ciphertext, updated: p.updated, origin: p.origin ?? "phone" } : { path: p.path, sealedPath: sealedPath(p), hash: p.hash, iv: "", ciphertext: "", updated: p.updated, origin: p.origin ?? "phone" });
    }
    return { seq: user?.personalSeq ?? 0, pages, next };
  },
});

/** Every page's path and hash, no content: a device checks what it has against this. */
export const paths = query({
  args: { ...secretArg, uid: v.id("users") },
  handler: async (ctx, { secret, uid }) => {
    assertService(secret);
    const user = await ctx.db.get(uid);
    const pages = await ctx.db
      .query("personalPages")
      .withIndex("by_user_path", (q) => q.eq("userId", uid))
      .collect();
    return { seq: user?.personalSeq ?? 0, paths: pages.map((p) => ({ path: p.path, hash: p.hash })) };
  },
});

/**
 * A path's key and the sealed path. The gateway always sends them, next to the path, which is only
 * used to find a row from before; absent from a gateway from before.
 */
const sealed = v.optional(v.object({ key: v.string(), iv: v.string(), ciphertext: v.string() }));

const op = v.union(
  v.object({ op: v.literal("upsert"), path: v.string(), sealed, hash: v.string(), iv: v.string(), ciphertext: v.string(), updated: v.string() }),
  v.object({ op: v.literal("delete"), path: v.string(), sealed }),
);

/**
 * Apply a batch of page writes. Idempotent on (path, hash). `origin` says who wrote them:
 * a device ("device:<id>"; "phone" from older app builds, the default; both also mark when the
 * user last synced) or the server (Claude upkeep, overview, captures, merges). Other devices
 * pull these writes, and deletes leave a tombstone so they delete the page too.
 */
export const apply = mutation({
  args: { ...secretArg, uid: v.id("users"), ops: v.array(op), origin: v.optional(v.string()) },
  handler: async (ctx, { secret, uid, ops, origin = "phone" }) => {
    assertService(secret);
    const user = await ctx.db.get(uid);
    if (!user) throw new Error("no such user");
    let seq = user.personalSeq;
    let applied = 0;
    for (const o of ops) {
      const [existing, ...older] = await rowsOf(ctx, "personalPages", uid, o.path, o.sealed?.key);
      const tombs = await rowsOf(ctx, "personalTombstones", uid, o.path, o.sealed?.key);
      const named =
        user.sealPaths && o.sealed
          ? { path: o.sealed.key, pathIv: o.sealed.iv, pathCiphertext: o.sealed.ciphertext }
          : { path: o.path };
      if (o.op === "delete") {
        if (existing) {
          for (const row of [existing, ...older, ...tombs]) await ctx.db.delete(row._id);
          seq++;
          applied++;
          await ctx.db.insert("personalTombstones", { userId: uid, ...named, seq, origin, at: Date.now() });
        }
        continue;
      }
      if (existing?.hash === o.hash) continue;
      for (const row of [...older, ...tombs]) await ctx.db.delete(row._id);
      seq++;
      applied++;
      const doc = { userId: uid, ...named, hash: o.hash, iv: o.iv, ciphertext: o.ciphertext, updated: o.updated, seq, origin };
      if (existing) await ctx.db.replace(existing._id, doc);
      else await ctx.db.insert("personalPages", doc);
    }
    if (seq !== user.personalSeq) {
      await ctx.db.patch(uid, origin !== "server" ? { personalSeq: seq, personalWriteAt: Date.now() } : { personalSeq: seq });
    }
    return { seq, applied };
  },
});

/** Current versions of some pages (encrypted), to merge a phone upload with the server's version. */
export const getMany = query({
  args: { ...secretArg, uid: v.id("users"), pages: v.optional(v.array(v.object({ path: v.string(), key: v.string() }))), /** From a gateway from before `pages`. */ paths: v.optional(v.array(v.string())) },
  handler: async (ctx, { secret, uid, pages, paths = [] }) => {
    assertService(secret);
    const out = [];
    const wanted: { path: string; key?: string }[] = pages ?? paths.map((path) => ({ path }));
    for (const w of wanted.slice(0, 200)) {
      const [p] = await rowsOf(ctx, "personalPages", uid, w.path, w.key);
      if (p) out.push({ path: p.path, sealedPath: sealedPath(p), hash: p.hash, iv: p.iv, ciphertext: p.ciphertext, updated: p.updated, origin: p.origin ?? "phone" });
    }
    return out;
  },
});

/**
 * What changed after `since` (a device's last seen seq), oldest first, for that device to pull:
 * pages and deletions by anyone but `device` itself. Without `device` (app builds before
 * per-device ids) only the server's writes, as before. At most 500 of each per call; `through`
 * is then the seq the device has fully caught up to, and it asks again from there.
 */
export const changedSince = query({
  args: { ...secretArg, uid: v.id("users"), since: v.number(), device: v.optional(v.string()) },
  handler: async (ctx, { secret, uid, since, device }) => {
    assertService(secret);
    const LIMIT = 500;
    // At most LIMIT pages, and stopped once about BYTES_PER_CALL are read (big pages, a wiki just
    // brought in from a repo): `through` then says where the device carries on.
    const pages = [];
    let bytes = 0;
    let cut = false;
    for await (const p of ctx.db.query("personalPages").withIndex("by_user_seq", (q) => q.eq("userId", uid).gt("seq", since))) {
      if (pages.length >= LIMIT || (pages.length && bytes > BYTES_PER_CALL)) {
        cut = true;
        break;
      }
      bytes += p.ciphertext.length;
      pages.push(p);
    }
    const tombs = device
      ? await ctx.db
          .query("personalTombstones")
          .withIndex("by_user_seq", (q) => q.eq("userId", uid).gt("seq", since))
          .take(LIMIT)
      : [];
    const mine = (origin: string | undefined) => (device ? (origin ?? "phone") === device : (origin ?? "phone") !== "server");
    const full = [cut ? pages[pages.length - 1]!.seq : Infinity, tombs.length === LIMIT ? tombs[tombs.length - 1]!.seq : Infinity];
    const through = Math.min(...full);
    const within = (seq: number) => seq <= through;
    return {
      pages: pages
        .filter((p) => !mine(p.origin) && within(p.seq))
        .map((p) => ({ path: p.path, sealedPath: sealedPath(p), hash: p.hash, iv: p.iv, ciphertext: p.ciphertext, updated: p.updated, seq: p.seq })),
      deleted: tombs.filter((t) => !mine(t.origin) && within(t.seq)).map((t) => ({ path: t.path, sealedPath: sealedPath(t), seq: t.seq })),
      through: Number.isFinite(through) ? through : null,
    };
  },
});

/** From now on this account's pages are written with sealed paths; `readablePaths` are the ones left. */
export const startSealingPaths = mutation({
  args: { ...secretArg, uid: v.id("users") },
  handler: async (ctx, { secret, uid }) => {
    assertService(secret);
    await assertAccount(ctx, uid);
    await ctx.db.patch(uid, { sealPaths: true });
  },
});

/** Rows whose path is still in the clear, as many as sealPaths takes in one call; both empty: none left. */
export const readablePaths = query({
  args: { ...secretArg, uid: v.id("users") },
  handler: async (ctx, { secret, uid }) => {
    assertService(secret);
    const MOST = 200;
    // The keys start with "~", which sorts after every path (wiki/…, raw/…).
    const pages: { id: Id<"personalPages">; path: string }[] = [];
    let bytes = 0;
    for await (const p of ctx.db.query("personalPages").withIndex("by_user_path", (q) => q.eq("userId", uid).lt("path", "~"))) {
      pages.push({ id: p._id, path: p.path });
      bytes += p.ciphertext.length;
      if (pages.length >= MOST || bytes > SEAL_BYTES) break;
    }
    const tombstones = (
      await ctx.db
        .query("personalTombstones")
        .withIndex("by_user_path", (q) => q.eq("userId", uid).lt("path", "~"))
        .take(MOST)
    ).map((t) => ({ id: t._id, path: t.path }));
    return { pages, tombstones };
  },
});

/** Pages are at most about 1 MB, and sealing one rewrites its row: well under what a mutation may read and write. */
const SEAL_BYTES = 3_000_000;

/**
 * Put sealed paths in place of readable ones. Nothing changed for the devices, so `seq` stays and
 * no device pulls anything. A row that changed or went since it was read is left alone.
 */
export const sealPaths = mutation({
  args: {
    ...secretArg,
    uid: v.id("users"),
    pages: v.array(v.object({ id: v.id("personalPages"), path: v.string(), key: v.string(), iv: v.string(), ciphertext: v.string() })),
    tombstones: v.array(v.object({ id: v.id("personalTombstones"), path: v.string(), key: v.string(), iv: v.string(), ciphertext: v.string() })),
  },
  handler: async (ctx, { secret, uid, pages, tombstones }) => {
    assertService(secret);
    let sealed = 0;
    for (const [table, rows] of [["personalPages", pages], ["personalTombstones", tombstones]] as const) {
      for (const r of rows) {
        const row = await ctx.db.get(r.id);
        if (!row || row.userId !== uid || row.path !== r.path) continue;
        // Written both ways (an older gateway, meanwhile): the newer one stays.
        const both = await rowsOf(ctx, table, uid, r.path, r.key);
        for (const older of both.slice(1)) await ctx.db.delete(older._id);
        if (both[0]!._id !== row._id) continue;
        await ctx.db.patch(r.id, { path: r.key, pathIv: r.iv, pathCiphertext: r.ciphertext });
        sealed++;
      }
    }
    return sealed;
  },
});
