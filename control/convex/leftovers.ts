// Rows of accounts deleted before users.purgeBatch covered every table (until 2026-12-28): a
// person's rows whose person is gone, and a bot's whose bot is gone. Run by hand, once:
//   npx convex run leftovers:clean                    counts them, changes nothing
//   npx convex run leftovers:clean '{"remove":true}'  deletes them
import { v } from "convex/values";
import { internal } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import { internalAction, internalMutation, type MutationCtx } from "./_generated/server.js";

const TABLES = ["ambientChat", "ambientState", "decisions", "approvals", "botReads", "attachments", "records", "sessionBackups", "turns", "userKeys", "botMessages", "botWakes", "botAsks", "botHandovers", "botPersonAsks", "routineRuns", "githubApps"] as const;
type Table = (typeof TABLES)[number];
const PAGE = 50;

/** The person a lookup row points at (iMessage numbers, GitHub installations, sign-ins on the way). */
function pointsAt(ct: string): string | null {
  try {
    const o = JSON.parse(atob(ct.replace(/-/g, "+").replace(/_/g, "/"))) as { u?: unknown; k?: unknown; i?: unknown };
    const id = typeof o.u === "string" ? o.u : o.k === "user" ? o.i : null;
    return typeof id === "string" ? id : null;
  } catch {
    return null;
  }
}

async function missing(ctx: MutationCtx, table: "users" | "routines", raw: unknown): Promise<boolean> {
  const id = typeof raw === "string" ? ctx.db.normalizeId(table, raw) : null;
  return id !== null && (await ctx.db.get(id)) === null;
}

async function left(ctx: MutationCtx, table: Table, row: Record<string, unknown>): Promise<boolean> {
  if (table === "approvals") return missing(ctx, "users", row.uid);
  if (table === "records" || table === "sessionBackups" || table === "turns") {
    if (row.ownerKind === "user") return missing(ctx, "users", row.ownerId);
    // Lookup rows are kept under made-up owners ("_imessage"), unsealed.
    return table === "records" && String(row.ownerId).startsWith("_") && missing(ctx, "users", pointsAt(String(row.ct)));
  }
  if (table === "botMessages" || table === "botWakes" || table === "routineRuns" || table === "githubApps") return missing(ctx, "routines", row.routineId);
  if (table === "botAsks" || table === "botHandovers") return missing(ctx, "routines", row.fromId);
  if (table === "botPersonAsks") return (await missing(ctx, "routines", row.fromId)) || missing(ctx, "users", row.toUid);
  return missing(ctx, "users", row.userId);
}

export const page = internalMutation({
  args: { table: v.union(...TABLES.map((t) => v.literal(t))), cursor: v.union(v.string(), v.null()), remove: v.boolean() },
  handler: async (ctx, { table, cursor, remove }): Promise<{ found: number; cursor: string | null }> => {
    const out = await ctx.db.query(table as Table).paginate({ cursor, numItems: PAGE });
    let found = 0;
    for (const row of out.page) {
      if (!(await left(ctx, table as Table, row))) continue;
      found++;
      if (!remove) continue;
      if ("storageId" in row) await ctx.storage.delete(row.storageId as Id<"_storage">);
      await ctx.db.delete(row._id);
    }
    return { found, cursor: out.isDone ? null : out.continueCursor };
  },
});

export const clean = internalAction({
  args: { remove: v.optional(v.boolean()) },
  handler: async (ctx, { remove }): Promise<{ removed: boolean; found: Record<string, number> }> => {
    const found: Record<string, number> = {};
    for (const table of TABLES) {
      found[table] = 0;
      let cursor: string | null = null;
      do {
        const out: { found: number; cursor: string | null } = await ctx.runMutation(internal.leftovers.page, { table, cursor, remove: remove === true });
        found[table] += out.found;
        cursor = out.cursor;
      } while (cursor);
    }
    return { removed: remove === true, found };
  },
});
