// A bot asks a person in its owner's team (docs/bots.md, "Bots ask people"). Its owner says yes to
// each question first, reading exactly what the person will get, unless they set the bot to ask by
// itself (botSettings.people). The person gets it as a decision of theirs, wherever Ambient reaches
// them, and their one answer goes back to the bot once. Text is sealed by the gateway
// (gateway/src/bots/person-asks.ts): the bot's side with its owner's key, the decision with the
// person's own.
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel.js";
import { mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server.js";
import { tellAsker } from "./asks.js";
import { runByToken } from "./bots.js";
import { track } from "./lib/helpEvents.js";
import { assertService, secretArg } from "./lib/service.js";
import { together } from "./lib/together.js";

/** Questions of a bot that wait for its owner's yes at once, that wait for people, and what it may ask in 24 hours. */
export const MAX_PROPOSED = 2;
export const MAX_OPEN = 3;
export const MAX_DAY = 5;
/** What one person gets in 24 hours from bots that aren't theirs, all together. */
export const MAX_PERSON_DAY = 5;
/** A question nobody answered by then is over. */
export const EXPIRES_MS = 5 * 24 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
/** A question its owner left lying this long doesn't hold up new ones any more (they can still say yes to it). */
const HOLDS_MS = 3 * DAY_MS;
/** What the owner said no to isn't asked again for this long. */
const NO_MEANS_NO_MS = 7 * DAY_MS;
/** A person who said "Not now" isn't asked by that bot for this long: often they're only busy. */
const NOT_NOW_MS = 2 * DAY_MS;
const KEEP_MS = 30 * DAY_MS;

type Ctx = { db: QueryCtx["db"] };
type PersonAsk = Doc<"botPersonAsks">;

const waits = (a: PersonAsk) => a.status === "proposed" || a.status === "approved" || a.status === "sent";

/** The people a bot may ask: everyone in its team (a person's own bot: in their teams) but its owner, who has ask_owner. */
async function peopleOf(ctx: Ctx, r: Doc<"routines">): Promise<Map<Id<"users">, { name: string; peopleSlug: string }>> {
  const teams = r.teamId ? [r.teamId] : (await ctx.db.query("members").withIndex("by_user", (q) => q.eq("userId", r.userId)).collect()).map((m) => m.teamId);
  const out = new Map<Id<"users">, { name: string; peopleSlug: string }>();
  for (const teamId of teams) {
    if ((await ctx.db.get(teamId))?.status !== "active") continue;
    for (const m of await ctx.db.query("members").withIndex("by_team", (q) => q.eq("teamId", teamId)).collect()) {
      const user = m.userId === r.userId ? null : await ctx.db.get(m.userId);
      if (user && !user.disabled && !user.deletingAt && user.name) out.set(user._id, { name: user.name, peopleSlug: m.peopleSlug });
    }
  }
  return out;
}

/** Whether a run may ask people: not one that only answers a bot, nor one doing what a bot handed over. */
export async function mayAskPeople(ctx: Ctx, run: Doc<"routineRuns">, r: Doc<"routines">): Promise<boolean> {
  return Boolean(r.bot) && together(r._id) && r.bot?.people !== "off" && !run.askId && !run.handoverId && (await peopleOf(ctx, r)).size > 0;
}

/** It's over, and the bot hears how it went; a card the person still has is settled. */
async function close(ctx: MutationCtx, a: PersonAsk, status: "answered" | "dismissed" | "expired" | "failed", now: number, answer?: { iv: string; ct: string }): Promise<void> {
  await ctx.db.patch(a._id, { status, finishedAt: now, undelivered: true, ...(answer ? { answerIv: answer.iv, answerCt: answer.ct } : {}) });
  await track(ctx, "person", status, a.fromId, a, now);
  await retire(ctx, a, now);
}

async function retire(ctx: MutationCtx, a: PersonAsk, now: number): Promise<void> {
  const d = a.decisionId ? await ctx.db.get(a.decisionId) : null;
  if (d?.status === "open") await ctx.db.patch(d._id, { status: "expired", answeredAt: now });
}

/** A bot goes, and what it asked with it. */
export async function dropPersonAsks(ctx: MutationCtx, routineId: Id<"routines">, now: number): Promise<void> {
  for (const a of await ctx.db.query("botPersonAsks").withIndex("by_from", (q) => q.eq("fromId", routineId)).take(1000)) {
    await retire(ctx, a, now);
    await ctx.db.delete(a._id);
  }
}

// ---- its owner's answer (bots.post) ----

export async function personAskOf(ctx: Ctx, questionId: Id<"botMessages">): Promise<PersonAsk | null> {
  const a = await ctx.db.query("botPersonAsks").withIndex("by_question", (q) => q.eq("questionId", questionId)).first();
  return a?.status === "proposed" ? a : null;
}

/** Only a plain yes sends it, as they read it; anything but a plain no goes to the bot as their answer. */
export async function decidePersonAsk(ctx: MutationCtx, a: PersonAsk, said: "yes" | "no" | "other", now: number): Promise<void> {
  await ctx.db.patch(a._id, said === "yes" ? { status: "approved", expiresAt: now + EXPIRES_MS } : { status: said === "no" ? "declined" : "changed", finishedAt: now });
  await track(ctx, "person", said === "yes" ? "approved" : said === "no" ? "declined" : "changed", a.fromId, a, now);
}

// ---- the person's answer (bots.resolveDecision) ----

/** Their answer, sealed for the bot; nothing of it when they left the team since. */
export async function answerPersonAsk(ctx: MutationCtx, id: Id<"botPersonAsks">, said: { iv: string; ct: string; dismissed: boolean }, now: number): Promise<void> {
  const a = await ctx.db.get(id);
  const r = a?.status === "sent" ? await ctx.db.get(a.fromId) : null;
  if (!a || !r) return;
  if (!(await peopleOf(ctx, r)).has(a.toUid)) await close(ctx, a, "failed", now);
  else if (said.dismissed) await close(ctx, a, "dismissed", now);
  else await close(ctx, a, "answered", now, said);
}

// ---- the bot (its run token) ----

/** Who a bot may ask, by name; none when it may not. */
export const people = query({
  args: { ...secretArg, id: v.string() },
  handler: async (ctx, { secret, id }) => {
    assertService(secret);
    const rid = ctx.db.normalizeId("routines", id);
    const r = rid ? await ctx.db.get(rid) : null;
    if (!r?.bot || !together(r._id) || r.bot.people === "off") return [];
    return [...(await peopleOf(ctx, r))].map(([uid, p]) => ({ uid, ...p })).sort((a, b) => a.name.localeCompare(b.name));
  },
});

export const propose = mutation({
  args: { ...secretArg, runTokenHash: v.string(), to: v.id("users"), iv: v.string(), ct: v.string(), hash: v.string(), placeIv: v.optional(v.string()), placeCt: v.optional(v.string()), /** What its thread keeps when it goes out without its owner reading it: whom it asked what, and why them. */ noteIv: v.optional(v.string()), noteCt: v.optional(v.string()), now: v.number() },
  handler: async (ctx, { secret, runTokenHash, to, iv, ct, hash, placeIv, placeCt, noteIv, noteCt, now }) => {
    assertService(secret);
    const refuse = (error: string) => ({ ok: false as const, error });
    const found = await runByToken(ctx, runTokenHash);
    if (!found) return refuse("run_over");
    const { run, r } = found;
    if (run.askId) return refuse("answering");
    if (run.handoverId) return refuse("handed_person");
    if (!together(r._id)) return refuse("together_off");
    if (r.bot?.people === "off") return refuse("people_off");
    if (!(await peopleOf(ctx, r)).has(to)) return refuse("no_such_person");
    const recent = await ctx.db.query("botPersonAsks").withIndex("by_from", (q) => q.eq("fromId", r._id).gt("createdAt", now - KEEP_MS)).order("desc").take(200);
    const theirs = recent.filter((a) => a.toUid === to);
    const holds = (a: PersonAsk) => waits(a) && !(a.status === "proposed" && a.createdAt <= now - HOLDS_MS);
    if (theirs.some(holds)) return refuse("person_waiting");
    if (theirs.some((a) => a.status === "dismissed" && (a.finishedAt ?? 0) > now - NOT_NOW_MS)) return refuse("person_said_no");
    if (theirs.some((a) => a.hash === hash && a.status === "declined" && (a.finishedAt ?? 0) > now - NO_MEANS_NO_MS)) return refuse("person_declined");
    // Read here, not taken from the caller: only the bot's settings let it ask by itself.
    const auto = r.bot?.people === "auto";
    if (!auto && recent.filter((a) => a.status === "proposed" && holds(a)).length >= MAX_PROPOSED) return refuse("person_proposed_limit");
    if (recent.filter((a) => a.status === "approved" || a.status === "sent").length >= MAX_OPEN) return refuse("person_open_limit");
    const today = recent.filter((a) => a.createdAt > now - DAY_MS).length;
    if (today >= MAX_DAY) return refuse("person_day_limit");
    if (await full(ctx, to, now)) return refuse("person_full");
    const id = await ctx.db.insert("botPersonAsks", { fromId: r._id, toUid: to, fromRunId: run._id, chain: run.chain ?? String(run._id), hash, status: auto ? "approved" : "proposed", ...(auto ? { auto } : {}), iv, ct, ...(placeIv && placeCt ? { placeIv, placeCt } : {}), createdAt: now, expiresAt: now + (auto ? EXPIRES_MS : KEEP_MS) });
    for (const old of await ctx.db.query("botPersonAsks").withIndex("by_from", (q) => q.eq("fromId", r._id).lt("createdAt", now - KEEP_MS)).take(20)) if (old.status !== "approved" && old.status !== "sent") await ctx.db.delete(old._id);
    if (auto) await track(ctx, "person", "asked", r._id, await ctx.db.get(id), now);
    if (auto && noteIv && noteCt) await ctx.db.insert("botMessages", { routineId: r._id, teamId: r.teamId, role: "bot", kind: "message", iv: noteIv, ct: noteCt, runId: run._id, aside: true, createdAt: now });
    return { ok: true as const, id, auto, left: MAX_DAY - today - 1 };
  },
});

/** Whether bots that aren't theirs asked this person enough for a day. */
async function full(ctx: Ctx, uid: Id<"users">, now: number): Promise<boolean> {
  return (await ctx.db.query("botPersonAsks").withIndex("by_to", (q) => q.eq("toUid", uid).gt("sentAt", now - DAY_MS)).take(MAX_PERSON_DAY)).length >= MAX_PERSON_DAY;
}

/** The question its owner answers it with; without one (they couldn't be asked) it goes. */
export const asked = mutation({
  args: { ...secretArg, id: v.id("botPersonAsks"), questionId: v.optional(v.string()) },
  handler: async (ctx, { secret, id, questionId }) => {
    assertService(secret);
    const qid = questionId ? ctx.db.normalizeId("botMessages", questionId) : null;
    const a = await ctx.db.get(id);
    if (qid) await ctx.db.patch(id, { questionId: qid });
    else await ctx.db.delete(id);
    if (qid && a) await track(ctx, "person", "asked", a.fromId, a, a.createdAt);
  },
});

// ---- the gateway: sending, telling, letting go ----

const ownerOf = (r: Doc<"routines">) => ({ teamId: r.teamId ?? null, createdBy: r.userId });

/** What may go to a person now. */
export const toSend = query({
  args: { ...secretArg, limit: v.number() },
  handler: async (ctx, { secret, limit }) => {
    assertService(secret);
    const out = [];
    for (const a of await ctx.db.query("botPersonAsks").withIndex("by_status", (q) => q.eq("status", "approved")).take(Math.min(Math.max(limit, 1), 100))) {
      const r = await ctx.db.get(a.fromId);
      // (Switched off, it waits: it goes out once it's on again, or expires.)
      if (!r?.bot || !together(r._id)) continue;
      const team = r.teamId ? await ctx.db.get(r.teamId) : null;
      out.push({ id: a._id, to: a.toUid, from: { ...ownerOf(r), id: r._id, name: r.name, face: r.bot.face, color: r.bot.color ?? null, wear: r.bot.wear ?? null, ownerName: (await ctx.db.get(r.userId))?.name ?? null, team: team?.name ?? null }, iv: a.iv, ct: a.ct, place: a.placeIv && a.placeCt ? { iv: a.placeIv, ct: a.placeCt } : null });
    }
    return out;
  },
});

/** The question becomes a decision of the person's, once. What changed since the yes counts: the team, the bot's setting, their day. */
export const send = mutation({
  args: { ...secretArg, id: v.id("botPersonAsks"), iv: v.string(), ct: v.string(), now: v.number() },
  handler: async (ctx, { secret, id, iv, ct, now }) => {
    assertService(secret);
    const a = await ctx.db.get(id);
    if (a?.status !== "approved") return { ok: false as const };
    const r = await ctx.db.get(a.fromId);
    if (!r?.bot || r.bot.people === "off" || !(await peopleOf(ctx, r)).has(a.toUid) || (await full(ctx, a.toUid, now))) {
      await close(ctx, a, "failed", now);
      return { ok: false as const };
    }
    const decisionId = await ctx.db.insert("decisions", { userId: a.toUid, personAskId: a._id, iv, ct, status: "open", urgent: false, createdAt: now });
    await ctx.db.patch(a._id, { status: "sent", decisionId, sentAt: now, expiresAt: now + EXPIRES_MS });
    await track(ctx, "person", "sent", a.fromId, a, now);
    return { ok: true as const, decisionId };
  },
});

/** Whose bot asked, for the gateway to seal the person's answer for it. */
export const asker = query({
  args: { ...secretArg, id: v.string() },
  handler: async (ctx, { secret, id }) => {
    assertService(secret);
    const aid = ctx.db.normalizeId("botPersonAsks", id);
    const a = aid ? await ctx.db.get(aid) : null;
    const r = a ? await ctx.db.get(a.fromId) : null;
    return r ? ownerOf(r) : null;
  },
});

export const undelivered = query({
  args: { ...secretArg, limit: v.number() },
  handler: async (ctx, { secret, limit }) => {
    assertService(secret);
    const rows = await ctx.db.query("botPersonAsks").withIndex("by_undelivered", (q) => q.eq("undelivered", true)).take(Math.min(Math.max(limit, 1), 100));
    return Promise.all(
      rows.map(async (a) => {
        const r = await ctx.db.get(a.fromId);
        return {
          id: a._id,
          status: a.status,
          from: r ? ownerOf(r) : null,
          toName: (await ctx.db.get(a.toUid))?.name ?? null,
          question: { iv: a.iv, ct: a.ct },
          answer: a.answerIv && a.answerCt ? { iv: a.answerIv, ct: a.answerCt } : null,
          place: a.placeIv && a.placeCt ? { iv: a.placeIv, ct: a.placeCt } : null,
        };
      }),
    );
  },
});

/** How it went, into the thread of the bot that asked, which starts with it. Once. */
export const deliver = mutation({
  args: { ...secretArg, id: v.id("botPersonAsks"), iv: v.string(), ct: v.string(), authorName: v.string(), now: v.number() },
  handler: async (ctx, { secret, id, iv, ct, authorName, now }) => {
    assertService(secret);
    const a = await ctx.db.get(id);
    if (!a?.undelivered) return { ok: false as const, error: "delivered" as const };
    await ctx.db.patch(a._id, { undelivered: undefined, deliveredAt: now });
    return tellAsker(ctx, a.fromId, { iv, ct, authorName, personAskId: a._id }, now);
  },
});

/** Questions nobody answered in time are over; returns how many. */
export const expire = mutation({
  args: { ...secretArg, now: v.number() },
  handler: async (ctx, { secret, now }) => {
    assertService(secret);
    let gone = 0;
    for (const status of ["approved", "sent"] as const) {
      for (const a of await ctx.db.query("botPersonAsks").withIndex("by_status", (q) => q.eq("status", status).lte("expiresAt", now)).take(100)) {
        await close(ctx, a, "expired", now);
        gone++;
      }
    }
    return gone;
  },
});
