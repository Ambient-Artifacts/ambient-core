// Moving a person's wiki from the encrypted store to a brain on their own computer, and back
// (docs/design/personal-brain.md, "Moving a person"). One person at a time, by an admin:
//
//   1. start   users.personalBrain = { state: "moving" } on their computer: the runner starts the
//              brain there on its next sync (routines/service.ts, personalBrain).
//   2. copy    every page and transcript, as the store has them (who wrote each, the store's seq),
//              so their devices, already up to that seq, pull nothing again.
//   3. check   the brain holds every page with the same hash.
//   4. switch  "live": every personal call goes to the brain (PersonalWikis.for).
//   5. catch up anything a device synced to the store between 2 and 4 is copied too.
//
// The store's copy stays as it was (the way back: `back`, which copies what changed in the
// brain into the store first). A personal repo has to be disconnected first: the brain connects
// its own (the store's repo mirror only serves the store).
import { randomBytes } from "node:crypto";
import { api, type Control } from "./control.ts";
import type { PersonalStore } from "./personal.ts";
import { personalBrainUrl } from "./relay.ts";
import type { TeamLink } from "./teams.ts";

export interface MoveDeps {
  control: Control;
  personal: PersonalStore;
  teams: TeamLink;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export class MoveError extends Error {}

type Brain = { hostId: string; brainId: string; state: "moving" | "live"; since: number; storeSeq?: number; backupSeq?: number; backupAt?: number };

/** A computer a brain may go to: on (seen in the last 10 minutes) and with a runner that runs one. */
const RECENT_MS = 10 * 60_000;
const MIN_RUNNER = [0, 21, 0];
function runnerOk(v: string | null): boolean {
  const n = (v ?? "").split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((n[i] ?? 0) !== MIN_RUNNER[i]) return (n[i] ?? 0) > MIN_RUNNER[i]!;
  return true;
}

/** How a person's wiki stands: where it is, and their computers. */
export async function moveStatus(d: MoveDeps, uid: string) {
  const user = await d.control.q(api.users.get, { uid });
  if (!user) throw new MoveError("No such account.");
  const hosts = await d.control.q(api.routines.personalHosts, { uid: uid as never });
  return { name: user.name, brain: (user.personalBrain ?? null) as Brain | null, hosts };
}

/**
 * Move a person's wiki to a brain on their computer, or carry on with a move that's under way.
 * Waits up to `waitMs` for the brain to answer on its computer; returns where it got to.
 */
export async function moveToBrain(d: MoveDeps, uid: string, opts: { hostId?: string; waitMs?: number; log?: (line: string) => void } = {}): Promise<{ state: "live" | "waiting"; pages: number; hostName: string }> {
  const log = opts.log ?? (() => undefined);
  const now = d.now ?? Date.now;
  const sleep = d.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const status = await moveStatus(d, uid);
  if (await d.control.q(api.repos.get, { uid: uid as never })) throw new MoveError("Their personal wiki is connected to a repo. Disconnect it first; the brain connects its own afterwards.");
  let brain = status.brain;
  const host = brain ? status.hosts.find((h) => String(h.id) === String(brain!.hostId)) : opts.hostId ? status.hosts.find((h) => String(h.id) === opts.hostId) : status.hosts[0];
  if (!host) throw new MoveError(opts.hostId ? "That computer isn't one of theirs." : "They have no computer of their own connected.");
  if (brain?.state === "live") return { state: "live", pages: -1, hostName: host.name };
  if (!brain) {
    // Only to a computer that's on, so the wiki is reachable: a server, not a laptop that sleeps.
    // (Computers with a runner are Linux machines; the Mac app never hosts a brain.)
    if (!host.lastSeenAt || now() - host.lastSeenAt > RECENT_MS) throw new MoveError(`${host.name} hasn't been seen in the last 10 minutes. A brain needs a computer that stays on.`);
    if (!runnerOk(host.runner)) throw new MoveError(`${host.name} runs runner ${host.runner ?? "?"}; a brain needs 0.21.0 or newer (it updates itself within a few minutes).`);
    brain = { hostId: String(host.id), brainId: randomBytes(10).toString("hex"), state: "moving", since: now() };
    await d.control.m(api.users.setPersonalBrain, { uid: uid as never, brain: { ...brain, hostId: brain.hostId as never } });
    log(`Starting ${status.name}'s brain on ${host.name}.`);
  }
  // 1. Started: the runner reports it answering on its next sync (about a minute).
  const deadline = now() + (opts.waitMs ?? 5 * 60_000);
  for (;;) {
    const h = (await d.control.q(api.routines.personalHosts, { uid: uid as never })).find((x) => String(x.id) === brain!.hostId);
    if (h?.personalBrain?.ok) break;
    if (now() > deadline) {
      log(`The brain doesn't answer on ${host.name} yet${h?.runner ? ` (runner ${h.runner}; it needs 0.21.0 or newer)` : ""}. Run this again once it does.`);
      return { state: "waiting", pages: 0, hostName: host.name };
    }
    await sleep(10_000);
  }
  const target = { id: brain.brainId, slug: "personal", serverUrl: personalBrainUrl(brain.hostId) };
  // 2. Copy, in batches the brain takes (8 MB a request).
  const store = await d.personal.export(uid);
  let batch: typeof store.pages = [];
  let size = 0;
  const flush = async () => {
    if (!batch.length) return;
    await d.teams.personal(target, uid, "POST", "/v1/personal/import", { seq: store.seq, pages: batch }, 280_000);
    batch = [];
    size = 0;
  };
  for (const p of store.pages) {
    const bytes = Buffer.byteLength(p.content, "utf8") + 400;
    if (size + bytes > 6_000_000 || batch.length >= 1500) await flush();
    batch.push(p);
    size += bytes;
  }
  await flush();
  log(`Copied ${store.pages.length} pages and transcripts.`);
  // 3. Check: every page, the same hash.
  const there = new Map(((await d.teams.personal(target, uid, "GET", "/v1/personal/paths")) as { paths: { path: string; hash: string }[] }).paths.map((p) => [p.path, p.hash]));
  const missing = store.pages.filter((p) => there.get(p.path) !== p.hash).map((p) => p.path);
  if (missing.length) throw new MoveError(`${missing.length} pages didn't arrive as they are (e.g. ${missing.slice(0, 3).join(", ")}); the store stays theirs. Run this again.`);
  // 4. Switch.
  // The store stays as the encrypted backup behind the brain, up to date to here (backupBrain).
  await d.control.m(api.users.setPersonalBrain, { uid: uid as never, brain: { ...brain, hostId: brain.hostId as never, state: "live", since: now(), storeSeq: store.seq, backupSeq: store.seq, backupAt: now() } });
  log(`Switched: ${status.name}'s wiki is on ${host.name} now.`);
  // 5. Catch up with what a device synced to the store in the meantime.
  const after = await d.personal.export(uid);
  const changed = after.pages.filter((p) => there.get(p.path) !== p.hash && store.pages.find((s) => s.path === p.path)?.hash !== p.hash);
  if (changed.length) {
    await d.teams.personal(target, uid, "POST", "/v1/personal/write", { pages: changed.map((p) => ({ path: p.path, content: p.content })), skipRefused: true });
    log(`Caught up ${changed.length} pages synced during the move.`);
  }
  return { state: "live", pages: store.pages.length, hostName: host.name };
}

/** Back to the encrypted store: what changed in the brain since the move is copied there first. */
export async function moveBack(d: MoveDeps, uid: string, opts: { log?: (line: string) => void } = {}): Promise<{ copied: number }> {
  const log = opts.log ?? (() => undefined);
  const { brain, name } = await moveStatus(d, uid);
  if (!brain) throw new MoveError("Their wiki is in the store already.");
  let copied = 0;
  if (brain.state === "live") {
    // New writes go to the store from now on; then what the brain has that the store hasn't.
    await d.control.m(api.users.setPersonalBrain, { uid: uid as never, brain: { ...brain, hostId: brain.hostId as never, state: "moving" } });
    const target = { id: brain.brainId, slug: "personal", serverUrl: personalBrainUrl(brain.hostId) };
    const inBrain = (await d.teams.personal(target, uid, "GET", "/v1/personal/pages", undefined, 280_000)) as { pages: { path: string; hash: string; content: string }[] };
    const inStore = new Map((await d.personal.export(uid)).pages.map((p) => [p.path, p.hash]));
    const changed = inBrain.pages.filter((p) => inStore.get(p.path) !== p.hash);
    if (changed.length) await d.personal.serverWrite(uid, changed.map((p) => ({ path: p.path, content: p.content })), { skipRefused: true });
    const gone = [...inStore.keys()].filter((p) => !inBrain.pages.some((b) => b.path === p));
    if (gone.length) await d.personal.serverDelete(uid, gone);
    copied = changed.length;
  }
  await d.control.m(api.users.setPersonalBrain, { uid: uid as never, brain: null });
  log(`${name}'s wiki is in the encrypted store again${copied ? ` (${copied} pages copied back)` : ""}; their computer stops the brain on its next sync, its data stays there.`);
  return { copied };
}

/**
 * The encrypted store as the backup behind a person's brain: what changed there since the last
 * backup (pages and deletions, a batch at a time) is written into the store, sealed with their key.
 * A computer that dies takes no page with it. Run after each pass of the personal worker.
 */
export async function backupBrain(d: MoveDeps, uid: string): Promise<{ pages: number; deleted: number } | null> {
  const user = await d.control.q(api.users.get, { uid });
  const brain = user?.personalBrain as Brain | null | undefined;
  if (!brain || brain.state !== "live") return null;
  const now = d.now ?? Date.now;
  const target = { id: brain.brainId, slug: "personal", serverUrl: personalBrainUrl(brain.hostId) };
  // Everything up to here is backed up once the changes below are in; anything newer, next time.
  const upTo = ((await d.teams.personal(target, uid, "GET", "/v1/personal/seq")) as { seq: number }).seq;
  let since = brain.backupSeq ?? brain.storeSeq ?? 0;
  let pages = 0;
  let deleted = 0;
  for (let i = 0; i < 100; i++) {
    // As a device of its own ("backup"), so every change counts, whoever made it, deletions too.
    const r = (await d.teams.personal(target, uid, "POST", "/v1/personal/changes", { since, device_id: "backup" }, 280_000)) as { changes: { path: string; content: string; deleted?: boolean }[]; through: number | null };
    const writes = r.changes.filter((c) => !c.deleted).map((c) => ({ path: c.path, content: c.content }));
    const gone = r.changes.filter((c) => c.deleted).map((c) => c.path);
    if (writes.length) pages += (await d.personal.serverWrite(uid, writes, { skipRefused: true })).applied;
    if (gone.length) {
      await d.personal.serverDelete(uid, gone);
      deleted += gone.length;
    }
    if (r.through === null) break;
    since = r.through;
  }
  await d.control.m(api.users.setBrainBackup, { uid: uid as never, seq: upTo, at: now() });
  return { pages, deleted };
}
