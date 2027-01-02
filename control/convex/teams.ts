import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel.js";
import { internalMutation, mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server.js";
import { assertService, secretArg } from "./lib/service.js";
import { role } from "./schema.js";
import { shareWithOwnedTeam } from "./routines.js";

function shape(team: Doc<"teams">, member?: Doc<"members">) {
  return {
    id: team._id,
    slug: team.slug,
    name: team.name,
    status: team.status,
    serverUrl: team.serverUrl ?? null,
    role: member?.role ?? null,
    peopleSlug: member?.peopleSlug ?? null,
    personalOnTeamComputer: member?.personalOnTeamComputer ?? false,
    seats: team.seats ?? null,
  };
}

/**
 * How many more people may join: the seats we gave the team, else the server's free size
 * (`freeSeats`, BRAIN_FREE_SEATS); Infinity where neither is set (self-hosted). Checked when an
 * invite is made and again when someone joins, since several codes can be out at once. A team
 * already over it keeps its people; nobody new gets in.
 */
async function seatsLeft(ctx: QueryCtx, team: Doc<"teams">, freeSeats?: number): Promise<number> {
  const limit = team.seats ?? freeSeats;
  if (limit === undefined) return Infinity;
  const members = await ctx.db.query("members").withIndex("by_team", (q) => q.eq("teamId", team._id)).collect();
  return Math.max(limit - members.length, 0);
}

async function teamsOfUser(ctx: QueryCtx, userId: Id<"users">) {
  const memberships = await ctx.db
    .query("members")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .collect();
  const out = [];
  for (const m of memberships) {
    const team = await ctx.db.get(m.teamId);
    if (team && team.status !== "canceled") out.push(shape(team, m));
  }
  return out;
}

export const bySlug = query({
  args: { ...secretArg, slug: v.string() },
  handler: async (ctx, { secret, slug }) => {
    assertService(secret);
    const team = await ctx.db
      .query("teams")
      .withIndex("by_slug", (q) => q.eq("slug", slug))
      .unique();
    return team ? shape(team) : null;
  },
});

/** One team by id (where its brain runs changes, so it's read fresh). */
export const byId = query({
  args: { ...secretArg, teamId: v.id("teams") },
  handler: async (ctx, { secret, teamId }) => {
    assertService(secret);
    const team = await ctx.db.get(teamId);
    return team ? shape(team) : null;
  },
});

/** Active teams with a server, for the health check. */
export const active = query({
  args: { ...secretArg },
  handler: async (ctx, { secret }) => {
    assertService(secret);
    const teams = await ctx.db.query("teams").collect();
    return teams
      .filter((t) => t.status === "active" && t.serverUrl)
      .map((t) => ({ id: t._id, slug: t.slug, name: t.name, serverUrl: t.serverUrl!, microsoftTenantId: t.microsoftTenantId ?? null }));
  },
});

export const ofUser = query({
  args: { ...secretArg, uid: v.string() },
  handler: async (ctx, { secret, uid }) => {
    assertService(secret);
    const id = ctx.db.normalizeId("users", uid);
    return id ? teamsOfUser(ctx, id) : [];
  },
});

/**
 * One team per person (Nikolai, 2026-11-20): the apps switch between Personal and the one team,
 * and Settings has one team's page. The team someone is in (an active one), if any; `except`, a
 * team that doesn't count (the one they're joining again).
 */
export async function teamOfUser(ctx: { db: QueryCtx["db"] }, uid: Id<"users">, except?: Id<"teams">): Promise<Doc<"teams"> | null> {
  for (const m of await ctx.db.query("members").withIndex("by_user", (q) => q.eq("userId", uid)).collect()) {
    if (m.teamId === except) continue;
    const t = await ctx.db.get(m.teamId);
    if (t && t.status === "active") return t;
  }
  return null;
}

/**
 * Whether this person can join with this invite now, for showing it and for joining, so the two
 * can't disagree. `existing`: they're in the team already.
 */
async function usableInvite(ctx: QueryCtx, { uid, codeHash, now, freeSeats }: { uid: Id<"users">; codeHash: string; now: number; freeSeats?: number }) {
  const invite = await ctx.db
    .query("invites")
    .withIndex("by_code", (q) => q.eq("codeHash", codeHash))
    .unique();
  if (!invite || invite.usesLeft <= 0 || invite.expiresAt < now) return { ok: false as const, error: "invalid_code" };
  const team = await ctx.db.get(invite.teamId);
  if (!team || team.status !== "active") return { ok: false as const, error: "team_unavailable" };
  // An invite works only while whoever made it still manages the team (not after they were
  // removed, left, lost the admin role or deleted their account): a removed admin can't keep a
  // stack of codes to let themselves, or anyone, back in.
  if (invite.createdBy) {
    const maker = await ctx.db.query("members").withIndex("by_team_user", (q) => q.eq("teamId", team._id).eq("userId", invite.createdBy!)).unique();
    if (!maker || !canManage(maker.role)) return { ok: false as const, error: "invalid_code" };
  }
  // Someone who was removed needs an invite made after that: a code they kept, or a link still
  // going round, doesn't bring them back.
  const removed = await ctx.db.query("removals").withIndex("by_team_user", (q) => q.eq("teamId", team._id).eq("userId", uid)).unique();
  if (removed && removed.at >= invite.createdAt) return { ok: false as const, error: "invalid_code" };
  const existing = await ctx.db
    .query("members")
    .withIndex("by_team_user", (q) => q.eq("teamId", team._id).eq("userId", uid))
    .unique();
  if (existing) return { ok: true as const, invite, team, existing };
  const other = await teamOfUser(ctx, uid, team._id);
  if (other) return { ok: false as const, error: "one_team", team: other.name };
  if ((await seatsLeft(ctx, team, freeSeats)) < 1) return { ok: false as const, error: "team_full", team: team.name };
  return { ok: true as const, invite, team, existing: null };
}

/** What an invite is for, before joining: the team, who made the invite (if known) and the role. */
export const previewInvite = query({
  args: { ...secretArg, uid: v.id("users"), codeHash: v.string(), now: v.number(), freeSeats: v.optional(v.number()) },
  handler: async (ctx, { secret, ...args }) => {
    assertService(secret);
    const found = await usableInvite(ctx, args);
    if (!found.ok) return found;
    const { invite, team, existing } = found;
    const maker = invite.createdBy ? await ctx.db.get(invite.createdBy) : null;
    return { ok: true as const, team: team.name, invitedBy: maker?.name ?? null, role: existing?.role ?? invite.role, joinedAt: existing?.joinedAt ?? null };
  },
});

/** Accept an invite code (hashed by the gateway). Returns the team or an error code. */
export const joinWithInvite = mutation({
  args: { ...secretArg, uid: v.id("users"), codeHash: v.string(), peopleSlug: v.string(), now: v.number(), freeSeats: v.optional(v.number()) },
  handler: async (ctx, { secret, uid, codeHash, peopleSlug, now, freeSeats }) => {
    assertService(secret);
    const found = await usableInvite(ctx, { uid, codeHash, now, freeSeats });
    if (!found.ok) return found;
    const { invite, team, existing } = found;
    if (existing) return { ok: true as const, team: shape(team, existing) };
    // Keep people slugs unique inside a team (two "Anna Müller"s get -2), and never hand someone
    // a removed member's page by renaming themselves after them (their own comes back to them).
    const taken = new Set(
      (await ctx.db.query("members").withIndex("by_team", (q) => q.eq("teamId", team._id)).collect()).map((m) => m.peopleSlug),
    );
    for (const r of await ctx.db.query("removals").withIndex("by_team_user", (q) => q.eq("teamId", team._id)).collect()) {
      if (r.peopleSlug && r.userId !== uid) taken.add(r.peopleSlug);
    }
    let slug = peopleSlug;
    for (let i = 2; taken.has(slug); i++) slug = `${peopleSlug}-${i}`;
    const memberId = await ctx.db.insert("members", { teamId: team._id, userId: uid, role: invite.role, peopleSlug: slug, joinedAt: now });
    await ctx.db.patch(invite._id, { usesLeft: invite.usesLeft - 1 });
    return { ok: true as const, team: shape(team, (await ctx.db.get(memberId))!) };
  },
});

/**
 * Whether a member's personal space (their own brain's upkeep) may run on the team's computer
 * while they have none of their own (docs/bots.md, "Every computer has a person"). Their choice
 * only: whoever runs that computer can see what runs there.
 */
export const setPersonalOnTeamComputer = mutation({
  args: { ...secretArg, uid: v.id("users"), teamId: v.id("teams"), on: v.boolean() },
  handler: async (ctx, { secret, uid, teamId, on }) => {
    assertService(secret);
    const m = await ctx.db.query("members").withIndex("by_team_user", (q) => q.eq("teamId", teamId).eq("userId", uid)).unique();
    const team = await ctx.db.get(teamId);
    if (!m || !team || team.status !== "active") return { ok: false as const, error: "not_a_member" };
    await ctx.db.patch(m._id, { personalOnTeamComputer: on || undefined });
    return { ok: true as const, team: shape(team, (await ctx.db.get(m._id))!) };
  },
});

// ---- Staff operations: `npx convex run teams:create '{...}'` (internal, no secret) ----

export const create = internalMutation({
  args: { slug: v.string(), name: v.string(), serverUrl: v.optional(v.string()) },
  handler: async (ctx, { slug, name, serverUrl }) => {
    if (!/^[a-z0-9][a-z0-9-]{1,38}$/.test(slug)) throw new ConvexError("slug must be lowercase letters, digits and hyphens");
    const clash = await ctx.db.query("teams").withIndex("by_slug", (q) => q.eq("slug", slug)).unique();
    if (clash) throw new ConvexError(`team ${slug} exists`);
    return ctx.db.insert("teams", { slug, name, status: "active", serverUrl, createdAt: Date.now() });
  },
});

/** The Microsoft 365 tenant a team connected with Ambient's own Microsoft app, or null. */
export const microsoftTenant = query({
  args: { ...secretArg, slug: v.string() },
  handler: async (ctx, { secret, slug }) => {
    assertService(secret);
    const team = await ctx.db.query("teams").withIndex("by_slug", (q) => q.eq("slug", slug)).unique();
    return team?.microsoftTenantId ?? null;
  },
});

/**
 * The Microsoft 365 tenant connected with Ambient's own Microsoft app (null: disconnected). Only
 * the gateway sets it, at the end of "Connect Microsoft 365" or when the team disconnects.
 */
export const setMicrosoftTenant = mutation({
  args: { ...secretArg, slug: v.string(), tenantId: v.union(v.string(), v.null()) },
  handler: async (ctx, { secret, slug, tenantId }) => {
    assertService(secret);
    if (tenantId !== null && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(tenantId)) throw new ConvexError("bad tenant id");
    const team = await ctx.db.query("teams").withIndex("by_slug", (q) => q.eq("slug", slug)).unique();
    if (!team) throw new ConvexError(`no team ${slug}`);
    await ctx.db.patch(team._id, { microsoftTenantId: tenantId ?? undefined });
  },
});

export const setServerUrl = internalMutation({
  args: { slug: v.string(), serverUrl: v.string() },
  handler: async (ctx, { slug, serverUrl }) => {
    const team = await ctx.db.query("teams").withIndex("by_slug", (q) => q.eq("slug", slug)).unique();
    if (!team) throw new ConvexError(`no team ${slug}`);
    await ctx.db.patch(team._id, { serverUrl });
  },
});

export const setStatus = internalMutation({
  args: { slug: v.string(), status: v.union(v.literal("active"), v.literal("suspended"), v.literal("canceled")) },
  handler: async (ctx, { slug, status }) => {
    const team = await ctx.db.query("teams").withIndex("by_slug", (q) => q.eq("slug", slug)).unique();
    if (!team) throw new ConvexError(`no team ${slug}`);
    await ctx.db.patch(team._id, { status });
  },
});

/** The code itself is generated and hashed by ops/new-invite.mjs; only the hash lands here. */
export const createInvite = internalMutation({
  args: { slug: v.string(), codeHash: v.string(), role: v.optional(role), uses: v.optional(v.number()), days: v.optional(v.number()) },
  handler: async (ctx, { slug, codeHash, role, uses, days }) => {
    const team = await ctx.db.query("teams").withIndex("by_slug", (q) => q.eq("slug", slug)).unique();
    if (!team) throw new ConvexError(`no team ${slug}`);
    const now = Date.now();
    await ctx.db.insert("invites", {
      teamId: team._id,
      codeHash,
      role: role ?? "member",
      usesLeft: uses ?? 20,
      expiresAt: now + (days ?? 14) * 86_400_000,
      createdAt: now,
    });
  },
});

export const removeMember = internalMutation({
  args: { slug: v.string(), uid: v.id("users") },
  handler: async (ctx, { slug, uid }) => {
    const team = await ctx.db.query("teams").withIndex("by_slug", (q) => q.eq("slug", slug)).unique();
    if (!team) throw new ConvexError(`no team ${slug}`);
    const m = await ctx.db
      .query("members")
      .withIndex("by_team_user", (q) => q.eq("teamId", team._id).eq("userId", uid))
      .unique();
    if (m) {
      await ctx.db.delete(m._id);
      await recordRemoval(ctx, team._id, uid, m.peopleSlug);
    }
  },
});

// ---- Teams managed from the app (the gateway calls these for a signed-in user) ----

async function membership(ctx: QueryCtx, uid: Id<"users">, slug: string) {
  const team = await ctx.db.query("teams").withIndex("by_slug", (q) => q.eq("slug", slug)).unique();
  if (!team || team.status === "canceled") return null;
  const member = await ctx.db
    .query("members")
    .withIndex("by_team_user", (q) => q.eq("teamId", team._id).eq("userId", uid))
    .unique();
  return member ? { team, member } : null;
}

const canManage = (r: string) => r === "owner" || r === "admin";

/**
 * Create a team with the user as owner, on a free server from the pool. Returns the server to
 * claim (the gateway tells it which team it now serves); `no_server` when the pool is empty.
 */
export const createOwned = mutation({
  /**
   * `pool`: take a server from Ambient's pool (hosted teams). False (new teams since 2026-11-19):
   * the team starts without a server and runs on a computer of its own, connected by its owner
   * (docs/architecture.md, "A team on its own computer"); creating it never waits for the pool.
   */
  /**
   * `shareComputer`: whether the owner's computer serves the new team too (the app asks; absent,
   * from apps and tools before it asked: yes).
   */
  args: { ...secretArg, uid: v.id("users"), name: v.string(), peopleSlug: v.string(), now: v.number(), pool: v.optional(v.boolean()), shareComputer: v.optional(v.boolean()) },
  handler: async (ctx, { secret, uid, name, peopleSlug, now, pool = true, shareComputer = true }) => {
    assertService(secret);
    const clean = name.trim().slice(0, 80);
    if (!clean) return { ok: false as const, error: "bad_name" };
    // Each team takes a server from the pool for good, so one account can't empty it.
    let owned = 0;
    for (const m of await ctx.db.query("members").withIndex("by_user", (q) => q.eq("userId", uid)).collect()) {
      if (m.role === "owner" && (await ctx.db.get(m.teamId))?.status === "active") owned++;
    }
    if (owned >= MAX_OWNED_TEAMS) return { ok: false as const, error: "too_many_teams" };
    const other = await teamOfUser(ctx, uid);
    if (other) return { ok: false as const, error: "one_team", team: other.name };
    const server = pool ? await ctx.db.query("teamServers").withIndex("by_status", (q) => q.eq("status", "free")).first() : null;
    if (pool && !server) return { ok: false as const, error: "no_server" };
    const base = clean.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "team";
    let slug = base.length >= 2 ? base : `${base}-team`;
    for (let i = 2; await ctx.db.query("teams").withIndex("by_slug", (q) => q.eq("slug", slug)).unique(); i++) slug = `${base}-${i}`;
    const teamId = await ctx.db.insert("teams", { slug, name: clean, status: "active", ...(server ? { serverUrl: server.url } : {}), createdAt: now });
    await ctx.db.insert("members", { teamId, userId: uid, role: "owner", peopleSlug, joinedAt: now });
    if (server) await ctx.db.patch(server._id, { status: "claimed", teamId });
    // The owner's computer is the team's too, when they said so, until they connect another for it
    // (docs/bots.md, "Personal bots on the team's computer"): the one seen last, when they have several.
    const own = shareComputer ? (await ctx.db.query("routineHosts").withIndex("by_user", (q) => q.eq("userId", uid)).take(20)).filter((h) => h.tokenHash && !h.teamId) : [];
    const mine = own.sort((a, b) => (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0))[0];
    const computer = mine && (await shareWithOwnedTeam(ctx, mine, now)) ? { id: mine._id, name: mine.name } : null;
    const team = (await ctx.db.get(teamId))!;
    const member = await ctx.db.query("members").withIndex("by_team_user", (q) => q.eq("teamId", teamId).eq("userId", uid)).unique();
    return { ok: true as const, team: shape(team, member ?? undefined), server: server ? { serverId: server.serverId, url: server.url } : null, computer };
  },
});

/** How many active teams one account can own (each takes a server from the pool). */
export const MAX_OWNED_TEAMS = 3;

/**
 * Note that `userId` was taken out of `teamId` now, so older invites can't bring them back, and
 * end every invite made before now. The block above is per account, and sign-ups are open: a code
 * they kept or a link still going round would let them back in with another account.
 */
export async function recordRemoval(ctx: MutationCtx, teamId: Id<"teams">, userId: Id<"users">, peopleSlug?: string): Promise<{ invitesEnded: number }> {
  const at = Date.now();
  const prior = await ctx.db.query("removals").withIndex("by_team_user", (q) => q.eq("teamId", teamId).eq("userId", userId)).unique();
  if (prior) await ctx.db.patch(prior._id, { at, ...(peopleSlug ? { peopleSlug } : {}) });
  else await ctx.db.insert("removals", { teamId, userId, at, ...(peopleSlug ? { peopleSlug } : {}) });
  let invitesEnded = 0;
  for (const invite of await ctx.db.query("invites").withIndex("by_team", (q) => q.eq("teamId", teamId)).collect()) {
    if (invite.usesLeft <= 0 || invite.expiresAt < at || invite.createdAt > at) continue;
    await ctx.db.patch(invite._id, { usesLeft: 0 });
    invitesEnded++;
  }
  return { invitesEnded };
}

/**
 * Someone left (or deleted their account): their people page stays theirs, never handed to someone
 * who joins later with the same name. They can come back with any invite.
 */
export async function reserveSlug(ctx: MutationCtx, teamId: Id<"teams">, userId: Id<"users">, peopleSlug: string): Promise<void> {
  const prior = await ctx.db.query("removals").withIndex("by_team_user", (q) => q.eq("teamId", teamId).eq("userId", userId)).unique();
  if (prior) await ctx.db.patch(prior._id, { peopleSlug });
  else await ctx.db.insert("removals", { teamId, userId, at: 0, peopleSlug });
}

/**
 * Undo `createOwned` when the server couldn't be claimed: the team goes, and the server is free
 * again (`release`, the default) or, when it says it's already in use, stays out of the pool.
 */
export const abandonCreate = mutation({
  args: { ...secretArg, teamId: v.id("teams"), release: v.optional(v.boolean()) },
  handler: async (ctx, { secret, teamId, release }) => {
    assertService(secret);
    for (const m of await ctx.db.query("members").withIndex("by_team", (q) => q.eq("teamId", teamId)).collect()) await ctx.db.delete(m._id);
    const server = await ctx.db.query("teamServers").filter((q) => q.eq(q.field("teamId"), teamId)).first();
    if (server) await ctx.db.patch(server._id, release === false ? { teamId: undefined } : { status: "free", teamId: undefined });
    // The owner's computer that was to serve it is only theirs again.
    for (const h of await ctx.db.query("routineHosts").withIndex("by_team", (q) => q.eq("teamId", teamId)).collect()) {
      if (h.userId) await ctx.db.patch(h._id, { teamId: undefined });
    }
    await ctx.db.delete(teamId);
  },
});

/** The team's members, for anyone in the team. */
export const members = query({
  args: { ...secretArg, uid: v.id("users"), slug: v.string() },
  handler: async (ctx, { secret, uid, slug }) => {
    assertService(secret);
    const m = await membership(ctx, uid, slug);
    if (!m) return null;
    const all = await ctx.db.query("members").withIndex("by_team", (q) => q.eq("teamId", m.team._id)).collect();
    const out = [];
    for (const x of all) {
      const user = await ctx.db.get(x.userId);
      out.push({ uid: x.userId, name: user?.name ?? "Member", role: x.role, peopleSlug: x.peopleSlug, joinedAt: x.joinedAt });
    }
    const order = { owner: 0, admin: 1, member: 2 } as const;
    return out.sort((a, b) => order[a.role] - order[b.role] || a.name.localeCompare(b.name));
  },
});

/** Who looks after a team (its owner and admins), for the health job to tell when its repo stops syncing. */
export const managers = query({
  args: { ...secretArg, teamId: v.id("teams") },
  handler: async (ctx, { secret, teamId }) => {
    assertService(secret);
    const out: Id<"users">[] = [];
    for (const m of await ctx.db.query("members").withIndex("by_team", (q) => q.eq("teamId", teamId)).collect()) {
      if (!canManage(m.role)) continue;
      const user = await ctx.db.get(m.userId);
      if (user && !user.disabled && !user.deletingAt) out.push(m.userId);
    }
    return out;
  },
});

/** A new invite code (hashed by the gateway), by an owner or admin. */
export const invite = mutation({
  args: { ...secretArg, uid: v.id("users"), slug: v.string(), codeHash: v.string(), role: v.optional(role), uses: v.number(), days: v.number(), now: v.number(), freeSeats: v.optional(v.number()) },
  handler: async (ctx, { secret, uid, slug, codeHash, role: r, uses, days, now, freeSeats }) => {
    assertService(secret);
    const m = await membership(ctx, uid, slug);
    if (!m) return { ok: false as const, error: "not_a_member" };
    if (!canManage(m.member.role)) return { ok: false as const, error: "forbidden" };
    const left = await seatsLeft(ctx, m.team, freeSeats);
    if (left < 1) return { ok: false as const, error: "team_full" };
    // Never more uses than free seats, so the code doesn't promise a place there isn't.
    const usesLeft = Math.min(Math.max(uses, 1), 100, left);
    const inviteRole = r === "admin" && m.member.role === "owner" ? "admin" : "member";
    const expiresAt = now + Math.min(Math.max(days, 1), 90) * 86_400_000;
    await ctx.db.insert("invites", { teamId: m.team._id, codeHash, role: inviteRole, usesLeft, expiresAt, createdAt: now, createdBy: uid });
    return { ok: true as const, expiresAt, role: inviteRole, uses: usesLeft };
  },
});

/** Remove someone: the owner removes anyone else, an admin removes members. Not the owner. */
export const removeMemberBy = mutation({
  args: { ...secretArg, uid: v.id("users"), slug: v.string(), target: v.string() },
  handler: async (ctx, { secret, uid, slug, target: raw }) => {
    assertService(secret);
    const target = ctx.db.normalizeId("users", raw);
    const m = await membership(ctx, uid, slug);
    if (!target) return { ok: false as const, error: "forbidden" };
    if (!m || !canManage(m.member.role) || target === uid) return { ok: false as const, error: "forbidden" };
    const t = await ctx.db.query("members").withIndex("by_team_user", (q) => q.eq("teamId", m.team._id).eq("userId", target)).unique();
    if (!t) return { ok: true as const };
    if (t.role === "owner" || (t.role === "admin" && m.member.role !== "owner")) return { ok: false as const, error: "forbidden" };
    await ctx.db.delete(t._id);
    const { invitesEnded } = await recordRemoval(ctx, m.team._id, target, t.peopleSlug);
    return { ok: true as const, invitesEnded };
  },
});

/** Make someone an admin or a member again (the owner only). */
export const setRole = mutation({
  args: { ...secretArg, uid: v.id("users"), slug: v.string(), target: v.string(), role: v.union(v.literal("admin"), v.literal("member")) },
  handler: async (ctx, { secret, uid, slug, target: raw, role: r }) => {
    assertService(secret);
    const target = ctx.db.normalizeId("users", raw);
    const m = await membership(ctx, uid, slug);
    if (!target) return { ok: false as const, error: "forbidden" };
    if (!m || m.member.role !== "owner" || target === uid) return { ok: false as const, error: "forbidden" };
    const t = await ctx.db.query("members").withIndex("by_team_user", (q) => q.eq("teamId", m.team._id).eq("userId", target)).unique();
    if (!t || t.role === "owner") return { ok: false as const, error: "forbidden" };
    await ctx.db.patch(t._id, { role: r });
    return { ok: true as const };
  },
});

/** Leave a team. The owner can't (someone has to own it); they'd hand it over first. */
export const leaveBySlug = mutation({
  args: { ...secretArg, uid: v.id("users"), slug: v.string() },
  handler: async (ctx, { secret, uid, slug }) => {
    assertService(secret);
    const m = await membership(ctx, uid, slug);
    if (!m) return { ok: true as const };
    if (m.member.role === "owner") return { ok: false as const, error: "owner_cannot_leave" };
    await ctx.db.delete(m.member._id);
    await reserveSlug(ctx, m.team._id, uid, m.member.peopleSlug);
    return { ok: true as const };
  },
});

// ---- The server pool (staff: `npx convex run teams:registerServer '{...}'`) ----

/** Add a provisioned, unclaimed team server to the pool. */
export const registerServer = internalMutation({
  args: { serverId: v.string(), url: v.string() },
  handler: async (ctx, { serverId, url }) => {
    const existing = await ctx.db.query("teamServers").withIndex("by_server", (q) => q.eq("serverId", serverId)).unique();
    if (existing) throw new ConvexError(`server ${serverId} is already registered (${existing.status})`);
    await ctx.db.insert("teamServers", { serverId, url: url.replace(/\/+$/, ""), status: "free", createdAt: Date.now() });
  },
});

/** The hosted server of a team that's being deleted, on record so it's erased and taken down even if it's off now. */
export async function noteServer(ctx: MutationCtx, team: Doc<"teams">): Promise<void> {
  if (!team.serverUrl || team.serverUrl.startsWith("computer://")) return;
  const known = await ctx.db.query("teamServers").filter((q) => q.eq(q.field("teamId"), team._id)).first();
  // One set up by hand was never in the pool.
  if (!known) await ctx.db.insert("teamServers", { serverId: `team-${team._id}`, url: team.serverUrl, status: "claimed", teamId: team._id, createdAt: Date.now() });
}

/** Servers whose team is deleted (the health check erases those that weren't yet, and says to take them down). They never go back to the pool. */
export const retiredServers = query({
  args: { ...secretArg },
  handler: async (ctx, { secret }) => {
    assertService(secret);
    const out: { serverId: string; url: string; teamId: Id<"teams">; erased: boolean }[] = [];
    for (const s of await ctx.db.query("teamServers").withIndex("by_status", (q) => q.eq("status", "claimed")).collect()) {
      if (s.teamId && !(await ctx.db.get(s.teamId))) out.push({ serverId: s.serverId, url: s.url, teamId: s.teamId, erased: s.erasedAt !== undefined });
    }
    return out;
  },
});

/** A deleted team's server erased its data. */
export const serverErased = mutation({
  args: { ...secretArg, teamId: v.id("teams"), now: v.number() },
  handler: async (ctx, { secret, teamId, now }) => {
    assertService(secret);
    const s = await ctx.db.query("teamServers").filter((q) => q.eq(q.field("teamId"), teamId)).first();
    if (s) await ctx.db.patch(s._id, { erasedAt: now });
  },
});

/** Forget a server that was taken down (staff). Only one whose team is gone and that was erased. */
export const removeServer = internalMutation({
  args: { serverId: v.string() },
  handler: async (ctx, { serverId }) => {
    const s = await ctx.db.query("teamServers").withIndex("by_server", (q) => q.eq("serverId", serverId)).unique();
    if (!s) throw new ConvexError(`no server ${serverId}`);
    if (!s.teamId || (await ctx.db.get(s.teamId)) || !s.erasedAt) throw new ConvexError(`server ${serverId} isn't an erased server of a deleted team`);
    await ctx.db.delete(s._id);
  },
});

/** Free servers left in the pool (the health check pings them and warns when none are left). */
export const freeServers = query({
  args: { ...secretArg },
  handler: async (ctx, { secret }) => {
    assertService(secret);
    const free = await ctx.db.query("teamServers").withIndex("by_status", (q) => q.eq("status", "free")).collect();
    return free.map((s) => ({ serverId: s.serverId, url: s.url }));
  },
});

/** Whether the computer a team's brain was on is gone from Ambient: another may take its place. */
export const computerGone = query({
  args: { ...secretArg, teamId: v.id("teams") },
  handler: async (ctx, { secret, teamId }) => {
    assertService(secret);
    const url = (await ctx.db.get(teamId))?.serverUrl;
    if (!url?.startsWith("computer://")) return false;
    const id = ctx.db.normalizeId("routineHosts", url.slice("computer://".length));
    return !id || !(await ctx.db.get(id));
  },
});

/**
 * Where a team's brain is (docs/architecture.md, "A team on its own computer"): set once the team's
 * computer runs it (`computer://<hostId>`). Only a team without a server, or one already on that
 * computer, is changed: a hosted team's server is never replaced from a computer.
 */
export const setComputerServer = mutation({
  args: { ...secretArg, teamId: v.id("teams"), hostId: v.id("routineHosts") },
  handler: async (ctx, { secret, teamId, hostId }) => {
    assertService(secret);
    const team = await ctx.db.get(teamId);
    const host = await ctx.db.get(hostId);
    if (!team || !host || host.teamId !== teamId) return { ok: false as const };
    const url = `computer://${hostId}`;
    if (team.serverUrl && team.serverUrl !== url && !team.serverUrl.startsWith("computer://")) return { ok: false as const };
    if (team.serverUrl !== url) await ctx.db.patch(teamId, { serverUrl: url });
    return { ok: true as const, changed: team.serverUrl !== url };
  },
});
