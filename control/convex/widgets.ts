// The iPhone app's Bots widget, kept current by pushes (gateway/src/widget-pushes.ts): where to
// send them (WidgetKit gives an app's widgets their own token, apart from the app's in
// `pushDevices`), what the widget shows of a person's bots, and what was last sent.
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel.js";
import { internalMutation, mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server.js";
import { assertService, secretArg } from "./lib/service.js";

/** iPhones and iPads with the widget, per user; the longest-unseen goes first. */
const MAX_DEVICES = 20;
/**
 * A widget gives its token anew every day it loads. One that hasn't for this long is off, or was
 * signed out without a connection, when nobody could take the token back: nothing more goes there.
 */
const SILENT_MS = 7 * 24 * 3600_000;
/** Open questions looked at: with more than that waiting, one more doesn't change the widget. */
const MAX_ASKS = 50;

const byToken = (ctx: { db: QueryCtx["db"] }, token: string) => ctx.db.query("widgetDevices").withIndex("by_token", (q) => q.eq("token", token)).unique();

/** What the widget shows of a bot, and whether it's stuck. */
function botLine(r: Doc<"routines">): { stuck: boolean; line: string } {
  const last = r.lastRun;
  if (!r.enabled) return { stuck: false, line: `${r._id}:paused` };
  if (last?.status === "running") return { stuck: false, line: `${r._id}:working` };
  // Stopped at Claude's limit isn't stuck: it carries on by itself.
  const stuck = last?.status === "failed" && !last.heldUntil;
  return { stuck, line: `${r._id}:${stuck ? "stuck" : "quiet"}:${last?.finishedAt ?? 0}:${r.openQuestionId ?? ""}` };
}

/**
 * What the widget shows, as two strings to compare: `urgent` (what waits for the person, and who
 * is stuck) and `news` (who's working, who finished). Not that they read a thread, and nothing a
 * run does on the way: a widget's pushes are few. Null: no such account (any more).
 */
async function shownTo(ctx: { db: QueryCtx["db"] }, uid: Id<"users">): Promise<{ urgent: string; news: string } | null> {
  const user = await ctx.db.get(uid);
  if (!user || user.disabled || user.deletingAt) return null;
  const bots = (await ctx.db.query("routines").withIndex("by_user", (q) => q.eq("userId", uid)).collect()).filter((r) => !r.teamId);
  for (const m of await ctx.db.query("members").withIndex("by_user", (q) => q.eq("userId", uid)).collect()) {
    const team = await ctx.db.get(m.teamId);
    if (team && team.status !== "canceled") bots.push(...(await ctx.db.query("routines").withIndex("by_team", (q) => q.eq("teamId", team._id)).collect()));
  }
  const asks = await ctx.db.query("decisions").withIndex("by_user", (q) => q.eq("userId", uid).eq("status", "open")).order("desc").take(MAX_ASKS);
  const lines = bots.map(botLine);
  const stuck = bots.filter((_, i) => lines[i]!.stuck).map((r) => String(r._id));
  return { urgent: [...asks.map((a) => String(a._id)), ...stuck].sort().join("|"), news: lines.map((l) => l.line).sort().join("|") };
}

/** The token of a device's widgets, for `uid`. One another account had moves here (signed in anew). */
export const register = mutation({
  args: { ...secretArg, uid: v.id("users"), token: v.string(), sandbox: v.boolean(), now: v.number() },
  handler: async (ctx, { secret, uid, token, sandbox, now }) => {
    assertService(secret);
    const existing = await byToken(ctx, token);
    if (existing) {
      await ctx.db.patch(existing._id, { userId: uid, sandbox, updatedAt: now });
    } else {
      await ctx.db.insert("widgetDevices", { userId: uid, token, sandbox, updatedAt: now });
      const all = await ctx.db.query("widgetDevices").withIndex("by_user", (q) => q.eq("userId", uid)).collect();
      for (const d of all.sort((a, b) => b.updatedAt - a.updatedAt).slice(MAX_DEVICES)) await ctx.db.delete(d._id);
    }
    // The widget asked the server itself moments ago: what it shows now needs no push.
    if (await ctx.db.query("widgetReloads").withIndex("by_user", (q) => q.eq("userId", uid)).unique()) return;
    const shown = await shownTo(ctx, uid);
    if (shown) await ctx.db.insert("widgetReloads", { userId: uid, ...shown, sentAt: now });
  },
});

/** The widget is gone, the person signed out (`uid`: only if it's still theirs), or Apple refused the token. */
export const remove = mutation({
  args: { ...secretArg, uid: v.optional(v.id("users")), token: v.string() },
  handler: async (ctx, { secret, uid, token }) => {
    assertService(secret);
    const d = await byToken(ctx, token);
    if (!d || (uid && d.userId !== uid)) return;
    await drop(ctx, d);
  },
});

/** A device's token goes, and with a person's last one what their widget was last told. */
async function drop(ctx: MutationCtx, d: Doc<"widgetDevices">) {
  await ctx.db.delete(d._id);
  if (await ctx.db.query("widgetDevices").withIndex("by_user", (q) => q.eq("userId", d.userId)).first()) return;
  const sent = await ctx.db.query("widgetReloads").withIndex("by_user", (q) => q.eq("userId", d.userId)).unique();
  if (sent) await ctx.db.delete(sent._id);
}

/** Daily (crons.ts): the tokens of widgets that went silent. */
export const sweepSilent = internalMutation({
  args: {},
  handler: async (ctx) => {
    const old = await ctx.db.query("widgetDevices").withIndex("by_updated", (q) => q.lt("updatedAt", Date.now() - SILENT_MS)).take(500);
    for (const d of old) await drop(ctx, d);
    return old.length;
  },
});

/** Apple took the token in the other environment (a build that isn't what it said it was). */
export const setSandbox = mutation({
  args: { ...secretArg, token: v.string(), sandbox: v.boolean() },
  handler: async (ctx, { secret, token, sandbox }) => {
    assertService(secret);
    const d = await byToken(ctx, token);
    if (d) await ctx.db.patch(d._id, { sandbox });
  },
});

/** Everyone with the widget: whose bots the gateway watches. Live. */
export const people = query({
  args: { ...secretArg },
  handler: async (ctx, { secret }) => {
    assertService(secret);
    return [...new Set((await ctx.db.query("widgetDevices").collect()).map((d) => String(d.userId)))].sort();
  },
});

/** What a person's widget shows. Live: Convex runs it again when one of their bots changes. */
export const shown = query({
  args: { ...secretArg, uid: v.id("users") },
  handler: async (ctx, { secret, uid }) => {
    assertService(secret);
    return shownTo(ctx, uid);
  },
});

/**
 * About to push: the devices to reload, or none when the widget has this already. What was sent is
 * kept here, not in the gateway, so a restart misses nothing and a second gateway sends nothing twice.
 */
export const claim = mutation({
  args: { ...secretArg, uid: v.id("users"), now: v.number() },
  handler: async (ctx, { secret, uid, now }) => {
    assertService(secret);
    const devices = (await ctx.db.query("widgetDevices").withIndex("by_user", (q) => q.eq("userId", uid)).take(MAX_DEVICES)).filter((d) => d.updatedAt > now - SILENT_MS);
    // Signed out since the change: nothing is kept about them.
    if (!devices.length) return [];
    const shown = await shownTo(ctx, uid);
    if (!shown) return [];
    const sent = await ctx.db.query("widgetReloads").withIndex("by_user", (q) => q.eq("userId", uid)).unique();
    if (sent && sent.urgent === shown.urgent && sent.news === shown.news) return [];
    if (sent) await ctx.db.patch(sent._id, { ...shown, sentAt: now });
    else await ctx.db.insert("widgetReloads", { userId: uid, ...shown, sentAt: now });
    return devices.map((d) => ({ token: d.token, sandbox: d.sandbox }));
  },
});

/** The push of `claim` at `sentAt` didn't get out: what the widget shows counts as unsent again. */
export const release = mutation({
  args: { ...secretArg, uid: v.id("users"), sentAt: v.number() },
  handler: async (ctx, { secret, uid, sentAt }) => {
    assertService(secret);
    const sent = await ctx.db.query("widgetReloads").withIndex("by_user", (q) => q.eq("userId", uid)).unique();
    // "unsent" is never what a widget shows, so the next `claim` differs.
    if (sent?.sentAt === sentAt) await ctx.db.patch(sent._id, { urgent: "unsent", news: "unsent" });
  },
});
