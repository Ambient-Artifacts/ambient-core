// A person's wiki and their devices: the sync, once, for every place a personal wiki can be kept
// (docs/design/personal-brain.md). The encrypted store on the gateway and a brain on the person's
// computer each give it a PagePort (how pages are kept there); what a sync does with them is here:
// which uploads are refused, how a page changed on two sides is merged, what a deleted recording
// takes with it, and what each device pulls.
import { createHash } from "node:crypto";
import { forgetNotes, frontmatterOf, isPersonalPath, ownedByAmbient, parsePageLenient, refusePersonalPage, tryMergeLiving } from "@brain/spec";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export interface SyncUpsert {
  op: "upsert";
  path: string;
  hash: string;
  content: string;
  updated: string;
}
export interface SyncDelete {
  op: "delete";
  path: string;
}
export type SyncOp = SyncUpsert | SyncDelete;

export interface PageChange {
  path: string;
  hash: string;
  content: string;
  /** Deleted on another device (or by the server): delete it here too. */
  deleted?: boolean;
}

/** A write as a PagePort applies it: a page with its text and hash, or a deletion. */
export type PortOp = SyncUpsert | SyncDelete;

/**
 * How pages are kept in one place (the store, or a brain): the few operations the sync needs.
 * `apply` is idempotent on (path, hash), moves the wiki's seq once per page it changes, records
 * who wrote each page (`origin`), and leaves a tombstone for a deletion so other devices delete it.
 */
export interface PagePort {
  seq(): Promise<number>;
  /** The current text of these pages and who wrote each last (missing paths aren't in the map). */
  get(paths: string[]): Promise<Map<string, { content: string; origin: string }>>;
  /** Every page and transcript, with the seq. */
  all(): Promise<{ seq: number; pages: { path: string; hash: string; content: string; updated: string }[] }>;
  apply(ops: PortOp[], origin: string): Promise<{ seq: number; applied: number }>;
  /**
   * Pages and deletions after `since` by anyone but `device` (without one: only the server's
   * pages, for app builds before device ids), oldest first, a batch at a time: `through` is then
   * the seq the device has caught up to, and it asks again from there.
   */
  changedSince(since: number, device: string | undefined): Promise<{ pages: { path: string; hash: string; content: string; seq: number }[]; deleted: { path: string; seq: number }[]; through: number | null }>;
}

export interface SyncReply {
  seq: number;
  applied: number;
  rejected: { path: string; reason: string }[];
  changes: PageChange[];
  through: number | null;
  /** This reply follows per-device sync (tells new app builds the server has it). */
  devices: boolean;
}

const LIVING = /^wiki\/(people|orgs|projects|topics)\//;
/** A page Ambient didn't write (spec/src/adopted.ts). */
const adopted = (text: string) => {
  const p = parsePageLenient(text);
  return !ownedByAmbient(p.frontmatter, p.body);
};

/**
 * Who a sync comes from, as stored on the pages it writes: "device:<id>" for app builds that
 * send their own id, "phone" for older ones (which all said "iphone" and only pulled the
 * server's writes).
 */
export function deviceOrigin(deviceId: string | undefined): string {
  return deviceId && deviceId !== "iphone" ? `device:${deviceId}` : "phone";
}

/** A device's sync: its changes in, then (with `sinceSeq`) what changed elsewhere out. */
export async function syncPages(port: PagePort, ops: SyncOp[], sinceSeq?: number, deviceId?: string): Promise<SyncReply> {
  const origin = deviceOrigin(deviceId);
  const rejected: { path: string; reason: string }[] = [];
  const out: PortOp[] = [];
  // A deleted recording: strip it from the server's copies of the living pages first, so the
  // merge below can't bring its timeline lines back from a page the server rewrote.
  const forgotten = ops.filter((o) => o.op === "delete" && /^wiki\/notes\//.test(o.path)).map((o) => o.path);
  if (forgotten.length) await forgetRecordings(port, forgotten);
  const stored = await port.get(ops.filter((o) => o.op === "upsert" && o.path.startsWith("wiki/")).map((o) => o.path));
  const merged: { path: string; content: string }[] = [];
  for (const o of ops) {
    if (o.op === "delete") {
      if (!isPersonalPath(o.path)) rejected.push({ path: o.path, reason: "bad_path" });
      else out.push({ op: "delete", path: o.path });
      continue;
    }
    const refused = refusePersonalPage(o.path, o.content);
    if (refused) {
      rejected.push({ path: o.path, reason: refused });
      continue;
    }
    if (sha256(o.content) !== o.hash) {
      rejected.push({ path: o.path, reason: "hash_mismatch" });
      continue;
    }
    if (frontmatterOf(o.content).scope === "team") {
      // Team notes travel through the team inbox, never into the personal wiki.
      rejected.push({ path: o.path, reason: "team_scope" });
      continue;
    }
    const prev = stored.get(o.path);
    if (prev && prev.origin !== origin) {
      // Someone else wrote this page last: the server (Claude upkeep) or another device.
      // Living pages keep that version's head and gain this device's new timeline lines, so
      // neither side's lines are lost; everyone pulls the merge. Other pages: the server's
      // own writes win over an older device copy; between devices the newest upload wins.
      // A page Ambient didn't write (adopted.ts) merges the same way: this device's text and the
      // server's block, never one side's text dropped.
      if (LIVING.test(o.path) || adopted(prev.content) || adopted(o.content)) {
        const content = tryMergeLiving(prev.content, o.content, { ambient: "first" });
        // No merge would keep both (front matter that isn't YAML, or both sides' text changed):
        // this device's copy waits (it's sent again) and the server's stays.
        if (content === null) rejected.push({ path: o.path, reason: "unmergeable" });
        else if (content !== prev.content) merged.push({ path: o.path, content });
        continue;
      }
      if (prev.origin === "server") continue;
    }
    out.push({ op: "upsert", path: o.path, hash: o.hash, content: o.content, updated: o.updated });
  }
  let seq = out.length === 0 ? await port.seq() : 0;
  let applied = 0;
  if (out.length) {
    const r = await port.apply(out, origin);
    seq = r.seq;
    applied += r.applied;
  }
  if (merged.length) {
    const r = await writePages(port, merged);
    seq = Math.max(seq, r.seq);
    applied += r.applied;
  }
  const pulled = sinceSeq === undefined ? { changes: [], through: null } : await changesSince(port, sinceSeq, deviceId);
  return { seq, applied, rejected, ...pulled, devices: origin !== "phone" };
}

/**
 * Remove deleted recordings from every page (see spec forgetNotes): all of them in one pass over
 * the pages. One by one, a sync of 500 deletes (real or made up) re-read every page 500 times.
 */
async function forgetRecordings(port: PagePort, notePaths: string[]): Promise<void> {
  const pages = new Map((await port.all()).pages.map((p) => [p.path, p.content]));
  const r = forgetNotes(notePaths, pages);
  const deletes = new Set(r.deletes);
  const writes = r.writes.filter((w) => !deletes.has(w.path));
  if (writes.length) await writePages(port, writes);
  const ops = [...deletes].filter((p) => isPersonalPath(p)).map((path) => ({ op: "delete" as const, path }));
  // As a device's deletion (the store's default origin), so every other device deletes them too.
  if (ops.length) await port.apply(ops, "phone");
}

/** What a device should pull after `since`, oldest first. */
export async function changesSince(port: PagePort, since: number, deviceId?: string): Promise<{ changes: PageChange[]; through: number | null }> {
  const origin = deviceOrigin(deviceId);
  const r = await port.changedSince(since, origin === "phone" ? undefined : origin);
  const changes: PageChange[] = [
    ...r.pages.map((p) => ({ seq: p.seq, change: { path: p.path, hash: p.hash, content: p.content } })),
    ...r.deleted.map((d) => ({ seq: d.seq, change: { path: d.path, hash: "", content: "", deleted: true } })),
  ]
    .sort((a, b) => a.seq - b.seq)
    .map((x) => x.change);
  return { changes, through: r.through };
}

/**
 * Write pages as the server (upkeep, overview, captures, merges); devices pull them. A page that
 * can't go in (refusePersonalPage) throws, unless `skipRefused`: then it's left out and returned
 * in `rejected`, and the rest go in.
 */
export async function writePages(
  port: PagePort,
  pages: { path: string; content: string }[],
  opts: { skipRefused?: boolean } = {},
): Promise<{ seq: number; applied: number; rejected: { path: string; reason: string }[] }> {
  const today = new Date().toISOString().slice(0, 10);
  const rejected: { path: string; reason: string }[] = [];
  const ops: PortOp[] = pages.flatMap((p) => {
    const refused = refusePersonalPage(p.path, p.content);
    if (refused) {
      if (!opts.skipRefused) throw new Error(`can't write ${p.path}: ${refused}`);
      rejected.push({ path: p.path, reason: refused });
      return [];
    }
    const updated = String(frontmatterOf(p.content).updated ?? today).slice(0, 10);
    return [{ op: "upsert" as const, path: p.path, hash: sha256(p.content), content: p.content, updated }];
  });
  if (!ops.length) return { seq: 0, applied: 0, rejected };
  const r = await port.apply(ops, "server");
  return { ...r, rejected };
}

/** Delete pages as the server; devices delete them too. */
export async function deletePages(port: PagePort, paths: string[]): Promise<{ seq: number; applied: number }> {
  const ops = paths.filter((p) => isPersonalPath(p)).map((path) => ({ op: "delete" as const, path }));
  if (!ops.length) return { seq: 0, applied: 0 };
  return port.apply(ops, "server");
}
