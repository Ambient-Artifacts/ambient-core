// Events about bots asking and helping each other: sending them to PostHog, and what only the gateway
// or the bot itself knows (a refusal, whether an answer helped). What's in them: lib/helpEvents.ts.
import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel.js";
import { internal } from "./_generated/api.js";
import { internalAction, mutation } from "./_generated/server.js";
import { runByToken } from "./bots.js";
import { track } from "./lib/helpEvents.js";
import { assertService, secretArg } from "./lib/service.js";

const EU = "https://eu.i.posthog.com";
/** PostHog didn't take it: again after these. */
const AGAIN_MS = [60_000, 10 * 60_000, 60 * 60_000];
/** How old an answer can be that a bot still says something about. */
const RATE_MS = 7 * 24 * 60 * 60_000;

export const send = internalAction({
  args: { bot: v.string(), at: v.number(), attempt: v.number(), uuid: v.optional(v.string()), properties: v.record(v.string(), v.union(v.string(), v.number(), v.boolean())) },
  handler: async (ctx, { bot, at, attempt, uuid = crypto.randomUUID(), properties }): Promise<void> => {
    const key = process.env.POSTHOG_KEY;
    if (!key) return;
    let failed: string;
    try {
      const res = await fetch(`${(process.env.POSTHOG_HOST || EU).replace(/\/+$/, "")}/i/v0/e/`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        // (The same uuid when it's sent again: PostHog counts it once.)
        body: JSON.stringify({ api_key: key, event: "bot_help", uuid, distinct_id: bot, timestamp: new Date(at).toISOString(), properties: { ...properties, $process_person_profile: false, $geoip_disable: true } }),
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) return;
      failed = String(res.status);
      // It won't take this one later either (a wrong key).
      if (res.status < 500 && res.status !== 429) return console.warn(`[help events] PostHog said ${failed}`);
    } catch (err) {
      failed = (err as Error).message;
    }
    const wait = AGAIN_MS[attempt];
    if (wait === undefined) return console.warn(`[help events] one is lost: ${failed}`);
    await ctx.scheduler.runAfter(wait, internal.helpEvents.send, { bot, at, attempt: attempt + 1, uuid, properties });
  },
});

/** The run wanted to ask or hand over and wasn't let. The gateway says so: it turns some down without asking Convex. */
export const refused = mutation({
  args: { ...secretArg, runTokenHash: v.string(), kind: v.union(v.literal("bot"), v.literal("handover"), v.literal("person")), reason: v.string(), now: v.number() },
  handler: async (ctx, { secret, runTokenHash, kind, reason, now }) => {
    assertService(secret);
    const found = await runByToken(ctx, runTokenHash);
    if (found) await track(ctx, kind, "refused", found.r._id, null, now, { reason: reason.slice(0, 40) });
  },
});

/** What the bot says about the newest answer it got from someone, once: whether it helped. */
export const rate = mutation({
  args: { ...secretArg, runTokenHash: v.string(), from: v.string(), helped: v.union(v.literal("yes"), v.literal("partly"), v.literal("no")), now: v.number() },
  handler: async (ctx, { secret, runTokenHash, from, helped, now }) => {
    assertService(secret);
    const found = await runByToken(ctx, runTokenHash);
    if (!found || found.run.askId) return { ok: false as const };
    const name = plain(from);
    const mine = found.r._id;
    const got: (Doc<"botAsks"> | Doc<"botPersonAsks">)[] = [
      ...(await ctx.db.query("botAsks").withIndex("by_from", (q) => q.eq("fromId", mine).gt("createdAt", now - RATE_MS)).order("desc").take(200)),
      ...(await ctx.db.query("botPersonAsks").withIndex("by_from", (q) => q.eq("fromId", mine).gt("createdAt", now - RATE_MS)).order("desc").take(50)),
    ].filter((a) => a.status === "answered" && a.deliveredAt);
    got.sort((a, b) => (b.deliveredAt ?? 0) - (a.deliveredAt ?? 0));
    for (const a of got) {
      const who = "toUid" in a ? await ctx.db.get(a.toUid) : await ctx.db.get(a.toId);
      if (!who || plain(who.name ?? "") !== name) continue;
      if (!a.helped) {
        await ctx.db.patch(a._id, { helped });
        await track(ctx, "toUid" in a ? "person" : "bot", "rated", mine, a, now, { helped });
      }
      return { ok: true as const };
    }
    return { ok: false as const };
  },
});

const plain = (name: string) => name.replace(/\s+/g, " ").trim().replace(/^@/, "").toLowerCase();
