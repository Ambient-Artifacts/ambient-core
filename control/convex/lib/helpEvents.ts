// What bots do with each other and with people, as events in PostHog (docs/bots.md, "Watching it"):
// each step of a question, a handover or a question to a person, once. Ids, counts and times only,
// never a text or a name, and not even the id of a person who was asked.
//
// Queued in the same step that changes the row, so an event is sent exactly when that happened.
// Only for bots the switch names one by one (lib/together.ts): with it on for everyone, people who
// don't share diagnostics would be in it too, and Convex doesn't know who they are.
import type { Doc, Id } from "../_generated/dataModel.js";
import type { MutationCtx } from "../_generated/server.js";
import { internal } from "../_generated/api.js";
import { listed } from "./together.js";

export type HelpKind = "bot" | "handover" | "person";
export type HelpStep = "asked" | "refused" | "approved" | "declined" | "changed" | "sent" | "answered" | "done" | "dismissed" | "expired" | "failed" | "run" | "rated";

/** `row`: what it's about (none when it was refused). */
export async function track(
  ctx: MutationCtx,
  kind: HelpKind,
  step: HelpStep,
  from: Id<"routines">,
  row: Doc<"botAsks"> | Doc<"botHandovers"> | Doc<"botPersonAsks"> | null,
  now: number,
  more: { reason?: string; helped?: string; ok?: boolean; cost_usd?: number; turns?: number; run_seconds?: number } = {},
): Promise<void> {
  if (!process.env.POSTHOG_KEY || !listed(from)) return;
  await ctx.scheduler.runAfter(0, internal.helpEvents.send, {
    bot: from,
    at: now,
    attempt: 0,
    properties: {
      kind,
      step,
      ...(row ? { request: row._id, seconds: Math.max(0, Math.round((now - row.createdAt) / 1000)) } : {}),
      ...(row && "toId" in row ? { to_bot: row.toId } : {}),
      ...(row && kind !== "bot" ? { auto: "auto" in row && row.auto === true } : {}),
      ...more,
    },
  });
}
