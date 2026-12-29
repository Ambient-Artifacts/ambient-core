// Bots ask each other (docs/bots.md, "Bots ask each other"): a running bot puts one question to
// another bot of the same owner, which answers it in a run of its own. One question, one answer,
// one hop: a run that answers can't ask another bot, so there is no circle to go round and nobody
// waits on somebody who waits on them. What one piece of work may ask is counted here, across
// every run its answers start (`chain`), so rewording a question or going round through a third
// bot doesn't get past it. Text is sealed by the gateway (gateway/src/bots/asks.ts).
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel.js";
import { mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server.js";
import { runByToken } from "./bots.js";
import { track } from "./lib/helpEvents.js";
import { assertService, secretArg } from "./lib/service.js";
import { together } from "./lib/together.js";
import { teamComputer } from "./routines.js";

/** Questions one piece of work may put to other bots, over all the runs their answers start. */
export const MAX_PER_CHAIN = 5;
/** A bot's questions waiting for an answer at once. */
export const MAX_OPEN = 3;
/** What a bot may ask one other bot, and all of them together, in 24 hours. */
export const MAX_PAIR_DAY = 10;
export const MAX_DAY = 20;
/** A question nobody started on by then goes back unanswered. */
export const EXPIRES_MS = 2 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
/** Kept for the counts and to look back; the exchange itself stays in the asked bot's thread. */
const KEEP_MS = 30 * DAY_MS;

type Ctx = { db: QueryCtx["db"] };

function askShape(a: Doc<"botAsks">) {
  return { id: a._id, fromId: a.fromId, toId: a.toId, status: a.status, questionId: a.questionId, answerId: a.answerId ?? null, placeIv: a.placeIv ?? null, placeCt: a.placeCt ?? null, createdAt: a.createdAt };
}

const open = (a: Doc<"botAsks">) => a.status === "queued" || a.status === "running";

/** The bots `r` shares an owner with that the switch is on for (lib/together.ts): its team's, or its person's own. Never across the two. */
async function siblings(ctx: Ctx, r: Doc<"routines">): Promise<Doc<"routines">[]> {
  if (!together(r._id)) return [];
  const rows = r.teamId
    ? await ctx.db.query("routines").withIndex("by_team", (q) => q.eq("teamId", r.teamId)).take(200)
    : (await ctx.db.query("routines").withIndex("by_user", (q) => q.eq("userId", r.userId)).take(500)).filter((x) => !x.teamId);
  return rows.filter((x) => x._id !== r._id && x.bot && together(x._id));
}

/** Whether this bot's run may ask other bots at all: it isn't answering one, it's allowed to, and there is one to ask. */
export async function mayAsk(ctx: Ctx, run: Doc<"routineRuns">, r: Doc<"routines">): Promise<boolean> {
  if (run.askId || r.bot?.colleagues === false) return false;
  return (await siblings(ctx, r)).some((x) => x.enabled && x.bot?.colleagues !== false);
}

/** Whether a bot has a question of another bot's to answer that may start a run now. */
export function answersNext(r: Doc<"routines">): boolean {
  return Boolean(r.bot && r.askRequestedAt && r.enabled && r.bot.colleagues !== false && together(r._id));
}

export async function nextAsk(ctx: Ctx, routineId: Id<"routines">, now: number): Promise<Doc<"botAsks"> | null> {
  const rows = await ctx.db.query("botAsks").withIndex("by_to", (q) => q.eq("toId", routineId).eq("status", "queued")).take(50);
  return rows.find((a) => a.expiresAt > now) ?? null;
}

/** The bot's askRequestedAt, from what still waits for it. */
export async function keepAsked(ctx: MutationCtx, routineId: Id<"routines">, now: number): Promise<void> {
  const r = await ctx.db.get(routineId);
  if (!r) return;
  const next = await nextAsk(ctx, routineId, now);
  if (Boolean(next) !== Boolean(r.askRequestedAt)) await ctx.db.patch(routineId, { askRequestedAt: next ? now : undefined });
}

/** A question is over: answered, failed or expired. The one who asked still has to hear it. */
export async function settle(ctx: MutationCtx, a: Doc<"botAsks">, status: "answered" | "failed" | "expired", now: number, answerId?: Id<"botMessages">): Promise<void> {
  await ctx.db.patch(a._id, { status, finishedAt: now, undelivered: true, ...(answerId ? { answerId } : {}) });
  await track(ctx, "bot", status, a.fromId, a, now);
}

/** A bot goes: its questions with it; those waiting for it go back to the bots that asked. */
export async function dropAsks(ctx: MutationCtx, routineId: Id<"routines">, now: number): Promise<void> {
  for (const a of await ctx.db.query("botAsks").withIndex("by_from", (q) => q.eq("fromId", routineId)).take(1000)) await ctx.db.delete(a._id);
  for (const status of ["queued", "running"] as const) {
    for (const a of await ctx.db.query("botAsks").withIndex("by_to", (q) => q.eq("toId", routineId).eq("status", status)).take(100)) await settle(ctx, a, "failed", now);
  }
}

// ---- the bot that asks (its run token) ----

/** The other bots of a bot's owner, for its run's instructions and to find the one it names. */
export const colleagues = query({
  args: { ...secretArg, id: v.string() },
  handler: async (ctx, { secret, id }) => {
    assertService(secret);
    const rid = ctx.db.normalizeId("routines", id);
    const r = rid ? await ctx.db.get(rid) : null;
    if (!r?.bot) return [];
    const team = r.teamId ? await teamComputer(ctx, r.teamId) : null;
    const out = [];
    for (const x of await siblings(ctx, r)) {
      const host = x.teamId ? team : x.hostId ? await ctx.db.get(x.hostId) : null;
      out.push({ id: x._id, name: x.name, promptIv: x.promptIv, promptCt: x.promptCt, enabled: x.enabled, colleagues: x.bot?.colleagues ?? null, lastSeenAt: host?.lastSeenAt ?? null });
    }
    return out;
  },
});

export const create = mutation({
  args: {
    ...secretArg,
    runTokenHash: v.string(),
    to: v.string(),
    /** The question as the asked bot's thread keeps it, and a hash to know the same one again. */
    iv: v.string(),
    ct: v.string(),
    hash: v.string(),
    /** The conversation it was asked in (a Slack thread): where its answer goes back to. */
    placeIv: v.optional(v.string()),
    placeCt: v.optional(v.string()),
    now: v.number(),
  },
  handler: async (ctx, { secret, runTokenHash, to, iv, ct, hash, placeIv, placeCt, now }) => {
    assertService(secret);
    const refuse = (error: string) => ({ ok: false as const, error });
    const found = await runByToken(ctx, runTokenHash);
    if (!found) return refuse("run_over");
    const { run, r } = found;
    if (run.askId) return refuse("answering");
    if (!together(r._id)) return refuse("together_off");
    if (r.bot?.colleagues === false) return refuse("asks_off");
    const tid = ctx.db.normalizeId("routines", to);
    const t = tid ? await ctx.db.get(tid) : null;
    if (!t?.bot || t._id === r._id || !together(t._id)) return refuse("no_such_bot");
    // The same owner's only: the same team's bots, or the same person's own.
    if (r.teamId ? t.teamId !== r.teamId : t.teamId || t.userId !== r.userId) return refuse("no_such_bot");
    if (t.bot.colleagues === false) return refuse("not_asked");
    if (!t.enabled) return refuse("paused");
    const hostId = t.teamId ? ((await teamComputer(ctx, t.teamId))?._id ?? null) : (t.hostId ?? null);
    if (!hostId) return refuse("no_computer");

    const today = await ctx.db.query("botAsks").withIndex("by_from", (q) => q.eq("fromId", r._id).gt("createdAt", now - DAY_MS)).take(MAX_DAY + 1);
    // Asked again while it still waits (a retried call): the same question, not a second one.
    const same = today.find((a) => a.toId === t._id && a.hash === hash && open(a));
    if (same) return { ok: true as const, ask: askShape(same), name: t.name, hostId, again: true, left: null };
    const chain = run.chain ?? String(run._id);
    const asked = (await ctx.db.query("botAsks").withIndex("by_chain", (q) => q.eq("chain", chain)).take(MAX_PER_CHAIN)).length;
    if (asked >= MAX_PER_CHAIN) return refuse("chain_limit");
    if (today.filter(open).length >= MAX_OPEN) return refuse("open_limit");
    if (today.length >= MAX_DAY) return refuse("day_limit");
    if (today.filter((a) => a.toId === t._id).length >= MAX_PAIR_DAY) return refuse("pair_limit");

    const askId = await ctx.db.insert("botAsks", { fromId: r._id, toId: t._id, fromRunId: run._id, chain, hash, status: "queued", ...(placeIv && placeCt ? { placeIv, placeCt } : {}), createdAt: now, expiresAt: now + EXPIRES_MS });
    const questionId = await ctx.db.insert("botMessages", { routineId: t._id, teamId: t.teamId, role: "user", kind: "message", iv, ct, authorName: r.name, askId, aside: true, createdAt: now });
    await ctx.db.patch(askId, { questionId });
    await ctx.db.patch(t._id, { askRequestedAt: now });
    await track(ctx, "bot", "asked", r._id, await ctx.db.get(askId), now);
    for (const old of await ctx.db.query("botAsks").withIndex("by_from", (q) => q.eq("fromId", r._id).lt("createdAt", now - KEEP_MS)).take(20)) await ctx.db.delete(old._id);
    return { ok: true as const, ask: askShape((await ctx.db.get(askId))!), name: t.name, hostId, again: false, left: { work: MAX_PER_CHAIN - asked - 1, day: MAX_DAY - today.length - 1 } };
  },
});

async function askOfRun(ctx: Ctx, runTokenHash: string, askId: string) {
  const found = await runByToken(ctx, runTokenHash);
  if (!found) return { error: "run_over" as const };
  const id = ctx.db.normalizeId("botAsks", askId);
  const a = id ? await ctx.db.get(id) : null;
  // The bot's own questions only; a later run of its may still wait for one.
  if (!a || a.fromId !== found.r._id) return { error: "no_such_ask" as const };
  return { a, r: found.r, run: found.run };
}

/** The run waits for the answer until then: it takes it itself, and no new run starts with it. */
export const waitFor = mutation({
  args: { ...secretArg, runTokenHash: v.string(), askId: v.string(), until: v.number() },
  handler: async (ctx, { secret, runTokenHash, askId, until }) => {
    assertService(secret);
    const out = await askOfRun(ctx, runTokenHash, askId);
    if ("error" in out) return { ok: false as const, error: out.error };
    await ctx.db.patch(out.a._id, { waitingUntil: until, waitingRunId: out.run._id });
    const t = await ctx.db.get(out.a.toId);
    return { ok: true as const, askedAt: out.a.createdAt, name: t?.name ?? "The bot" };
  },
});

/** Whether it's over yet (what the waiting run looks at every second: a read, no write). */
export const over = query({
  args: { ...secretArg, askId: v.string() },
  handler: async (ctx, { secret, askId }) => {
    assertService(secret);
    const id = ctx.db.normalizeId("botAsks", askId);
    const a = id ? await ctx.db.get(id) : null;
    return !a || !open(a);
  },
});

/** The waiting run takes the answer. If it went into the thread meanwhile, the run it would have started is called off. */
export const take = mutation({
  args: { ...secretArg, runTokenHash: v.string(), askId: v.string(), now: v.number() },
  handler: async (ctx, { secret, runTokenHash, askId, now }) => {
    assertService(secret);
    const out = await askOfRun(ctx, runTokenHash, askId);
    if ("error" in out) return { ok: false as const, error: out.error };
    const { a, r } = out;
    if (open(a)) return { ok: true as const, status: a.status, answer: null };
    if (a.undelivered) await ctx.db.patch(a._id, { undelivered: undefined, deliveredAt: now });
    const pending = r.pendingMessageId ? await ctx.db.get(r.pendingMessageId) : null;
    if (pending?.askId === a._id) await ctx.db.patch(r._id, { pendingMessageId: undefined, runRequestedAt: undefined, runRequestedBy: undefined });
    const m = a.answerId ? await ctx.db.get(a.answerId) : null;
    return { ok: true as const, status: a.status, answer: m ? { iv: m.iv, ct: m.ct } : null };
  },
});

// ---- the gateway's ticker: late answers and questions nobody got to ----

/** Is the bot that asked still waiting for this itself? */
async function stillWaiting(ctx: Ctx, a: Doc<"botAsks">, now: number): Promise<boolean> {
  if ((a.waitingUntil ?? 0) <= now || !a.waitingRunId) return false;
  return (await ctx.db.get(a.waitingRunId))?.status === "running";
}

/** Answers (or none) that the bots that asked haven't heard yet, and whose run isn't waiting for them. */
export const undelivered = query({
  args: { ...secretArg, now: v.number(), limit: v.number() },
  handler: async (ctx, { secret, now, limit }) => {
    assertService(secret);
    const rows = await ctx.db.query("botAsks").withIndex("by_undelivered", (q) => q.eq("undelivered", true)).take(Math.min(Math.max(limit, 1), 100));
    const out = [];
    for (const a of rows) {
      if (await stillWaiting(ctx, a, now)) continue;
      const from = await ctx.db.get(a.fromId);
      const to = await ctx.db.get(a.toId);
      const question = a.questionId ? await ctx.db.get(a.questionId) : null;
      const answer = a.answerId ? await ctx.db.get(a.answerId) : null;
      out.push({
        ...askShape(a),
        from: from ? { teamId: from.teamId ?? null, createdBy: from.userId } : null,
        toName: to?.name ?? null,
        question: question ? { iv: question.iv, ct: question.ct } : null,
        answer: answer ? { iv: answer.iv, ct: answer.ct } : null,
      });
    }
    return out;
  },
});

/** What another bot says to a bot, into its thread; it starts with it, unless it's paused or a message its owner left goes first. */
export async function tellAsker(ctx: MutationCtx, id: Id<"routines">, said: { iv: string; ct: string; authorName: string; askId?: Id<"botAsks">; handoverId?: Id<"botHandovers">; personAskId?: Id<"botPersonAsks"> }, now: number) {
  const r = await ctx.db.get(id);
  if (!r?.bot) return { ok: false as const, error: "no_such_bot" as const };
  const messageId = await ctx.db.insert("botMessages", { routineId: r._id, teamId: r.teamId, role: "user", kind: "message", ...said, createdAt: now });
  const hostId = r.teamId ? ((await teamComputer(ctx, r.teamId))?._id ?? null) : (r.hostId ?? null);
  if (r.enabled) {
    const pending = r.pendingMessageId ? await ctx.db.get(r.pendingMessageId) : null;
    await ctx.db.patch(r._id, { ...(pending ? {} : { pendingMessageId: messageId }), runRequestedAt: now, runRequestedBy: said.authorName, updatedAt: now });
  }
  return { ok: true as const, routineId: r._id, hostId, enabled: r.enabled };
}

/**
 * An answer that came after the run stopped waiting: into the thread of the bot that asked, which
 * starts with it (as bots.wake: a message its owner left waits first, a paused bot only gets the
 * note). Once.
 */
export const deliver = mutation({
  args: { ...secretArg, askId: v.string(), iv: v.string(), ct: v.string(), authorName: v.string(), now: v.number() },
  handler: async (ctx, { secret, askId, iv, ct, authorName, now }) => {
    assertService(secret);
    const id = ctx.db.normalizeId("botAsks", askId);
    const a = id ? await ctx.db.get(id) : null;
    if (!a?.undelivered) return { ok: false as const, error: "delivered" as const };
    if (await stillWaiting(ctx, a, now)) return { ok: false as const, error: "waiting" as const };
    await ctx.db.patch(a._id, { undelivered: undefined, deliveredAt: now });
    return tellAsker(ctx, a.fromId, { iv, ct, authorName, askId: a._id }, now);
  },
});

/** Questions nobody started on in time are over, and those whose run is gone; returns how many. */
export const expire = mutation({
  args: { ...secretArg, now: v.number() },
  handler: async (ctx, { secret, now }) => {
    assertService(secret);
    const rows = await ctx.db.query("botAsks").withIndex("by_status", (q) => q.eq("status", "queued").lte("expiresAt", now)).take(100);
    for (const a of rows) {
      await settle(ctx, a, "expired", now);
      await keepAsked(ctx, a.toId, now);
    }
    // One that was started on, by a run that's gone without a word (its computer died in the first
    // minute, before "lost runs" would notice): the bot that asked isn't left waiting for good.
    const started = await ctx.db.query("botAsks").withIndex("by_status", (q) => q.eq("status", "running").lte("expiresAt", now)).take(100);
    let gone = 0;
    for (const a of started) {
      const run = a.runId ? await ctx.db.get(a.runId) : null;
      if (run?.status === "running" && (run.aliveAt ?? run.startedAt) > now - EXPIRES_MS) continue;
      await settle(ctx, a, "failed", now);
      gone++;
    }
    return rows.length + gone;
  },
});
