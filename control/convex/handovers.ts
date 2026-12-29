// A bot hands work to another bot of the same owner (docs/bots.md, "Bots hand work over"). Its
// owner says yes to each one, reading the whole task; that yes and the handover are one step here,
// so nothing is given that wasn't agreed to. An owner can set a bot to do it without asking
// (botSettings.handovers); every limit here holds then too. The other bot does it in a run of its own and can't
// hand it on; the bot that proposed it hears once how it went. Text is sealed by the gateway
// (gateway/src/bots/handovers.ts).
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel.js";
import { mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server.js";
import { tellAsker } from "./asks.js";
import { runByToken } from "./bots.js";
import { track } from "./lib/helpEvents.js";
import { assertService, secretArg } from "./lib/service.js";
import { together } from "./lib/together.js";
import { teamComputer } from "./routines.js";

/** Handovers of a bot that wait for its owner's yes at once, and what it may propose in 24 hours. */
export const MAX_PROPOSED = 5;
export const MAX_DAY = 5;
/** Work nobody finished by then goes back. */
export const EXPIRES_MS = 7 * 24 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
/** A proposal its owner left lying this long doesn't hold up new ones any more (they can still say yes to it). */
const HOLDS_MS = 3 * DAY_MS;
/** What its owner said no to isn't proposed again for this long. */
const NO_MEANS_NO_MS = 7 * DAY_MS;
const KEEP_MS = 30 * DAY_MS;

type Ctx = { db: QueryCtx["db"] };
type Handover = Doc<"botHandovers">;

const waits = (h: Handover) => h.status === "proposed" || h.status === "given" || h.status === "running";

/** Whether a bot was given work that may start a run now. */
export function handedNext(r: Doc<"routines">): boolean {
  return Boolean(r.bot && r.handedAt && r.enabled && together(r._id));
}

export async function nextHanded(ctx: Ctx, routineId: Id<"routines">): Promise<Handover | null> {
  return ctx.db.query("botHandovers").withIndex("by_to", (q) => q.eq("toId", routineId).eq("status", "given")).first();
}

/** The bot's handedAt, from what it still has to start on. */
export async function keepHanded(ctx: MutationCtx, routineId: Id<"routines">, now: number): Promise<void> {
  const r = await ctx.db.get(routineId);
  if (!r) return;
  const next = await nextHanded(ctx, routineId);
  if (Boolean(next) !== Boolean(r.handedAt)) await ctx.db.patch(routineId, { handedAt: next ? now : undefined });
}

/** It's over, and the bot that proposed it has to hear so. */
async function close(ctx: MutationCtx, h: Handover, status: "done" | "failed" | "expired", now: number, result?: { iv: string; ct: string }): Promise<void> {
  await ctx.db.patch(h._id, { status, finishedAt: now, undelivered: true, ...(result ? { resultIv: result.iv, resultCt: result.ct } : {}) });
  await track(ctx, "handover", status, h.fromId, h, now);
}

/**
 * The handover a starting run works on: the one it starts with, or, for a run that starts with an
 * answer (its owner's, or a bot's it asked), the one the run that asked was working on.
 */
export async function handedWork(ctx: Ctx, r: Doc<"routines">, pending: Doc<"botMessages"> | null): Promise<Handover | null> {
  if (!pending) return null;
  let id = pending.handoverId;
  if (!id && pending.askId) id = (await runOf(ctx, (await ctx.db.get(pending.askId))?.fromRunId))?.handoverId;
  if (!id && pending.kind === "answer") {
    const questions = await ctx.db.query("botMessages").withIndex("by_routine", (q) => q.eq("routineId", r._id)).order("desc").take(200);
    id = (await runOf(ctx, questions.find((m) => m.answerId === pending._id)?.runId))?.handoverId;
  }
  const h = id ? await ctx.db.get(id) : null;
  return h && h.toId === r._id && h.status === "running" ? h : null;
}

async function runOf(ctx: Ctx, id: Id<"routineRuns"> | undefined) {
  return id ? await ctx.db.get(id) : null;
}

/** Whether something this run asked for is still to come: then the work goes on in the run that starts with it. */
async function goesOn(ctx: Ctx, r: Doc<"routines">, run: Doc<"routineRuns">): Promise<boolean> {
  const said = await ctx.db.query("botMessages").withIndex("by_routine", (q) => q.eq("routineId", r._id).gte("createdAt", run.startedAt)).take(500);
  if (said.some((m) => m.kind === "question" && m.runId === run._id && (!m.answeredAt || (m.answerId !== undefined && m.answerId === r.pendingMessageId)))) return true;
  const asks = await ctx.db.query("botAsks").withIndex("by_from", (q) => q.eq("fromId", r._id).gte("createdAt", run.startedAt)).take(50);
  const pending = r.pendingMessageId ? await ctx.db.get(r.pendingMessageId) : null;
  return asks.some((a) => a.fromRunId === run._id && (a.status === "queued" || a.status === "running" || a.undelivered || pending?.askId === a._id));
}

/** A run that worked on a handover ended (not one held at Claude's limit: that starts again by itself). */
export async function endHanded(ctx: MutationCtx, run: Doc<"routineRuns">, ok: boolean, result: { iv: string; ct: string } | undefined, now: number): Promise<void> {
  const h = run.handoverId ? await ctx.db.get(run.handoverId) : null;
  const r = await ctx.db.get(run.routineId);
  // (A run taken for lost can still report: it counts while nobody was told otherwise.)
  if (!h || !r || h.runId !== run._id || !(h.status === "running" || (h.status === "failed" && h.undelivered))) return;
  if (ok && (await goesOn(ctx, r, run))) return;
  await close(ctx, h, ok ? "done" : "failed", now, result);
}

/** A run held at Claude's limit whose message made way for a newer one: the work waits its turn again. */
export async function requeueHanded(ctx: MutationCtx, run: Doc<"routineRuns">, now: number): Promise<void> {
  const h = run.handoverId ? await ctx.db.get(run.handoverId) : null;
  if (!h || h.runId !== run._id || h.status !== "running") return;
  await ctx.db.patch(h._id, { status: "given", runId: undefined });
  await keepHanded(ctx, run.routineId, now);
}

/** A bot goes: what it proposed with it; what it was given goes back. */
export async function dropHandovers(ctx: MutationCtx, routineId: Id<"routines">, now: number): Promise<void> {
  for (const h of await ctx.db.query("botHandovers").withIndex("by_from", (q) => q.eq("fromId", routineId)).take(1000)) await ctx.db.delete(h._id);
  for (const status of ["given", "running"] as const) {
    for (const h of await ctx.db.query("botHandovers").withIndex("by_to", (q) => q.eq("toId", routineId).eq("status", status)).take(100)) await close(ctx, h, "failed", now);
  }
}

// ---- its owner's answer (bots.post) ----

export async function handoverOf(ctx: Ctx, questionId: Id<"botMessages">): Promise<Handover | null> {
  const h = await ctx.db.query("botHandovers").withIndex("by_question", (q) => q.eq("questionId", questionId)).first();
  return h?.status === "proposed" ? h : null;
}

/**
 * Its owner answered. Yes: the task goes to the other bot exactly as they read it. No: it's over.
 * Anything else is an answer the bot that asked reads and goes on with; nothing is handed over.
 */
export async function decide(ctx: MutationCtx, h: Handover, said: "yes" | "no" | "other", now: number): Promise<{ hostId: Id<"routineHosts"> | null; routineId: Id<"routines"> } | null> {
  // (Set to "auto", nobody was asked.)
  if (!h.auto) await track(ctx, "handover", said === "yes" ? "approved" : said === "no" ? "declined" : "changed", h.fromId, h, now);
  if (said !== "yes") {
    await ctx.db.patch(h._id, { status: said === "no" ? "declined" : "answered", finishedAt: now });
    return null;
  }
  const t = await ctx.db.get(h.toId);
  if (!t?.bot) {
    await close(ctx, h, "failed", now);
    return null;
  }
  const from = await ctx.db.get(h.fromId);
  const messageId = await ctx.db.insert("botMessages", { routineId: t._id, teamId: t.teamId, role: "user", kind: "message", iv: h.iv, ct: h.ct, authorName: from?.name ?? "Another bot", handoverId: h._id, aside: true, createdAt: now });
  await ctx.db.patch(h._id, { status: "given", messageId, expiresAt: now + EXPIRES_MS });
  await ctx.db.patch(t._id, { handedAt: now });
  return { hostId: t.teamId ? ((await teamComputer(ctx, t.teamId))?._id ?? null) : (t.hostId ?? null), routineId: t._id };
}

// ---- the bot that proposes (its run token) ----

export const propose = mutation({
  args: { ...secretArg, runTokenHash: v.string(), to: v.string(), iv: v.string(), ct: v.string(), hash: v.string(), placeIv: v.optional(v.string()), placeCt: v.optional(v.string()), now: v.number() },
  handler: async (ctx, { secret, runTokenHash, to, iv, ct, hash, placeIv, placeCt, now }) => {
    assertService(secret);
    const refuse = (error: string) => ({ ok: false as const, error });
    const found = await runByToken(ctx, runTokenHash);
    if (!found) return refuse("run_over");
    const { run, r } = found;
    if (run.askId) return refuse("answering");
    // Work that was handed over isn't handed on, by none of the runs that work on it.
    if (run.handoverId) return refuse("handed");
    if (!together(r._id)) return refuse("together_off");
    if (r.bot?.colleagues === false) return refuse("asks_off");
    const tid = ctx.db.normalizeId("routines", to);
    const t = tid ? await ctx.db.get(tid) : null;
    if (!t?.bot || t._id === r._id || !together(t._id)) return refuse("no_such_bot");
    if (r.teamId ? t.teamId !== r.teamId : t.teamId || t.userId !== r.userId) return refuse("no_such_bot");
    if (t.bot.colleagues === false) return refuse("not_asked");
    if (!t.enabled) return refuse("paused");
    if (!(t.teamId ? await teamComputer(ctx, t.teamId) : t.hostId)) return refuse("no_computer");
    const recent = await ctx.db.query("botHandovers").withIndex("by_from", (q) => q.eq("fromId", r._id).gt("createdAt", now - KEEP_MS)).order("desc").take(200);
    const same = recent.filter((h) => h.toId === t._id && h.hash === hash);
    if (same.some(waits)) return refuse("already_proposed");
    if (same.some((h) => h.status === "declined" && (h.finishedAt ?? 0) > now - NO_MEANS_NO_MS)) return refuse("declined");
    // Read here, not taken from the caller: only the bot's settings let it go without asking.
    const auto = r.bot?.handovers === "auto";
    if (!auto && recent.filter((h) => h.status === "proposed" && h.createdAt > now - HOLDS_MS).length >= MAX_PROPOSED) return refuse("proposed_limit");
    const today = recent.filter((h) => h.createdAt > now - DAY_MS).length;
    if (today >= MAX_DAY) return refuse("handover_day_limit");
    const id = await ctx.db.insert("botHandovers", { fromId: r._id, toId: t._id, fromRunId: run._id, chain: run.chain ?? String(run._id), hash, status: "proposed", ...(auto ? { auto } : {}), iv, ct, ...(placeIv && placeCt ? { placeIv, placeCt } : {}), createdAt: now, expiresAt: now + KEEP_MS });
    for (const old of await ctx.db.query("botHandovers").withIndex("by_from", (q) => q.eq("fromId", r._id).lt("createdAt", now - KEEP_MS)).take(20)) if (!waits(old) || old.status === "proposed") await ctx.db.delete(old._id);
    if (auto) await track(ctx, "handover", "asked", r._id, await ctx.db.get(id), now);
    const given = auto ? await decide(ctx, (await ctx.db.get(id))!, "yes", now) : null;
    return { ok: true as const, id, auto, given, left: MAX_DAY - today - 1 };
  },
});

/** The question its owner answers it with; without one (it couldn't be asked) the proposal goes. */
export const asked = mutation({
  args: { ...secretArg, id: v.id("botHandovers"), questionId: v.optional(v.string()) },
  handler: async (ctx, { secret, id, questionId }) => {
    assertService(secret);
    const qid = questionId ? ctx.db.normalizeId("botMessages", questionId) : null;
    const h = await ctx.db.get(id);
    if (qid) await ctx.db.patch(id, { questionId: qid });
    else await ctx.db.delete(id);
    if (qid && h) await track(ctx, "handover", "asked", h.fromId, h, h.createdAt);
  },
});

// ---- the gateway's ticker ----

export const undelivered = query({
  args: { ...secretArg, limit: v.number() },
  handler: async (ctx, { secret, limit }) => {
    assertService(secret);
    const rows = await ctx.db.query("botHandovers").withIndex("by_undelivered", (q) => q.eq("undelivered", true)).take(Math.min(Math.max(limit, 1), 100));
    return Promise.all(
      rows.map(async (h) => {
        const from = await ctx.db.get(h.fromId);
        return {
          id: h._id,
          status: h.status,
          from: from ? { teamId: from.teamId ?? null, createdBy: from.userId } : null,
          toName: (await ctx.db.get(h.toId))?.name ?? null,
          task: { iv: h.iv, ct: h.ct },
          result: h.resultIv && h.resultCt ? { iv: h.resultIv, ct: h.resultCt } : null,
          place: h.placeIv && h.placeCt ? { iv: h.placeIv, ct: h.placeCt } : null,
        };
      }),
    );
  },
});

/** How it went, into the thread of the bot that proposed it, which starts with it. Once. */
export const deliver = mutation({
  args: { ...secretArg, id: v.id("botHandovers"), iv: v.string(), ct: v.string(), authorName: v.string(), now: v.number() },
  handler: async (ctx, { secret, id, iv, ct, authorName, now }) => {
    assertService(secret);
    const h = await ctx.db.get(id);
    if (!h?.undelivered) return { ok: false as const, error: "delivered" as const };
    await ctx.db.patch(h._id, { undelivered: undefined, deliveredAt: now });
    return tellAsker(ctx, h.fromId, { iv, ct, authorName, handoverId: h._id }, now);
  },
});

/** Work nobody started on or finished in time goes back; returns how many. */
export const expire = mutation({
  args: { ...secretArg, now: v.number() },
  handler: async (ctx, { secret, now }) => {
    assertService(secret);
    let gone = 0;
    for (const status of ["given", "running"] as const) {
      for (const h of await ctx.db.query("botHandovers").withIndex("by_status", (q) => q.eq("status", status).lte("expiresAt", now)).take(100)) {
        const run = await runOf(ctx, h.runId);
        if (status === "running" && run?.status === "running" && (run.aliveAt ?? run.startedAt) > now - DAY_MS) continue;
        await close(ctx, h, "expired", now);
        await keepHanded(ctx, h.toId, now);
        gone++;
      }
    }
    return gone;
  },
});
