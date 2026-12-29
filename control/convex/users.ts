import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel.js";
import { mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server.js";
import { assertService, secretArg } from "./lib/service.js";
import { computerUrl, giveHostToTeam, rehome, releaseHost, teamComputer } from "./routines.js";
import { noteServer, reserveSlug } from "./teams.js";

/**
 * Who may make a new account on a server whose sign-ups aren't open (a self-hosted one): exact
 * emails and "@domain" entries. Absent: anyone (Ambient Cloud).
 */
const signupsArg = v.optional(v.object({ allow: v.array(v.string()) }));

function allowed(email: string, allow: string[]): boolean {
  const e = email.toLowerCase();
  return allow.some((a) => (a.startsWith("@") ? e.endsWith(a) : e === a));
}

/** Sign in with Apple: find or create the user for this Apple subject. */
export const upsertApple = mutation({
  args: {
    ...secretArg,
    appleSub: v.string(),
    email: v.optional(v.string()),
    /** Apple confirmed the email belongs to the person (a "Hide My Email" relay address counts too). */
    emailVerified: v.optional(v.boolean()),
    name: v.optional(v.string()),
    signups: signupsArg,
    now: v.number(),
  },
  handler: async (ctx, { secret, appleSub, email, emailVerified, name, signups, now }) => {
    assertService(secret);
    const existing = await ctx.db
      .query("users")
      .withIndex("by_appleSub", (q) => q.eq("appleSub", appleSub))
      .unique();
    if (existing) {
      // Apple sends name and email only on the first sign-in; keep what we have.
      const patch: { email?: string; name?: string } = {};
      if (email && !existing.email) patch.email = email;
      if (name && (existing.name === "Ambient user" || existing.name === "Brain user")) patch.name = name;
      if (existing.deletingAt) return null;  // being deleted; a new account once it's gone
      if (Object.keys(patch).length) await ctx.db.patch(existing._id, patch);
      if (existing.disabled) return null;
      return { uid: existing._id, name: patch.name ?? existing.name, email: patch.email ?? existing.email ?? null, created: false };
    }
    if (signups) {
      // Sign-ups aren't open: the admin's account for this (Apple-verified) email takes the Apple
      // sign-in from now on, or the email is on the allow list, or there's no account.
      const verified = emailVerified && email ? email.toLowerCase() : null;
      const local = verified
        ? await ctx.db
            .query("users")
            .withIndex("by_localId", (q) => q.eq("localId", verified))
            .unique()
        : null;
      if (local && verified && !local.appleSub) {
        if (local.disabled || local.deletingAt) return null;
        // Apple's name replaces the placeholder `admin user add` made from the email.
        const better = name?.trim() && local.name === verified.split("@")[0] ? name.trim().slice(0, 80) : undefined;
        await ctx.db.patch(local._id, better ? { appleSub, name: better } : { appleSub });
        return { uid: local._id, name: better ?? local.name, email: local.email ?? verified, created: false };
      }
      if (!verified || !allowed(verified, signups.allow)) throw new ConvexError({ code: "not_invited" });
    }
    const uid = await ctx.db.insert("users", {
      appleSub,
      email,
      name: name?.trim() || "Ambient user",
      personalSeq: 0,
      createdAt: now,
    });
    return { uid, name: name?.trim() || "Ambient user", email: email ?? null, created: true };
  },
});

/**
 * Sign in with Microsoft: find or create the user for this Microsoft account ("tid:oid").
 * Separate from an Apple sign-in of the same person: accounts aren't joined by email, which
 * Microsoft doesn't guarantee is verified or stable.
 */
export const upsertMicrosoft = mutation({
  args: { ...secretArg, microsoftId: v.string(), email: v.optional(v.string()), name: v.optional(v.string()), signups: signupsArg, now: v.number() },
  handler: async (ctx, { secret, microsoftId, email, name, signups, now }) => {
    assertService(secret);
    const existing = await ctx.db
      .query("users")
      .withIndex("by_microsoftId", (q) => q.eq("microsoftId", microsoftId))
      .unique();
    if (existing) {
      // Microsoft sends name and email every time; fill gaps, never overwrite what the user set.
      const patch: { email?: string; name?: string } = {};
      if (email && !existing.email) patch.email = email;
      if (name?.trim() && (existing.name === "Ambient user" || existing.name === "Brain user")) patch.name = name.trim();
      if (existing.deletingAt) return null;  // being deleted; a new account once it's gone
      if (Object.keys(patch).length) await ctx.db.patch(existing._id, patch);
      if (existing.disabled) return null;
      return { uid: existing._id, name: patch.name ?? existing.name, email: patch.email ?? existing.email ?? null, created: false };
    }
    // Microsoft doesn't vouch for the email in every tenant, so it can't match an allow list or
    // the admin's accounts: on a server whose sign-ups aren't open, no new Microsoft accounts.
    if (signups) throw new ConvexError({ code: "not_invited" });
    const uid = await ctx.db.insert("users", {
      microsoftId,
      email,
      name: name?.trim() || "Ambient user",
      personalSeq: 0,
      createdAt: now,
    });
    return { uid, name: name?.trim() || "Ambient user", email: email ?? null, created: true };
  },
});

/**
 * Sign in with Google: find or create the user for this Google account ("sub"). Its own account,
 * like Microsoft's: not joined by email to an Apple or Microsoft sign-in of the same person. Where
 * Google vouches for the email (`emailTrusted`: a Gmail address, or one in the account's Google
 * Workspace domain), it counts like Apple's on a server whose sign-ups aren't open: it takes over
 * the admin's account for that email, or passes the allow list.
 */
export const upsertGoogle = mutation({
  args: {
    ...secretArg,
    googleSub: v.string(),
    email: v.optional(v.string()),
    emailTrusted: v.optional(v.boolean()),
    name: v.optional(v.string()),
    signups: signupsArg,
    now: v.number(),
  },
  handler: async (ctx, { secret, googleSub, email, emailTrusted, name, signups, now }) => {
    assertService(secret);
    const existing = await ctx.db
      .query("users")
      .withIndex("by_googleSub", (q) => q.eq("googleSub", googleSub))
      .unique();
    if (existing) {
      // Google sends name and email every time; fill gaps, never overwrite what the user set.
      const patch: { email?: string; name?: string } = {};
      if (email && !existing.email) patch.email = email;
      if (name?.trim() && (existing.name === "Ambient user" || existing.name === "Brain user")) patch.name = name.trim().slice(0, 80);
      if (existing.deletingAt) return null;  // being deleted; a new account once it's gone
      if (Object.keys(patch).length) await ctx.db.patch(existing._id, patch);
      if (existing.disabled) return null;
      return { uid: existing._id, name: patch.name ?? existing.name, email: patch.email ?? existing.email ?? null, created: false };
    }
    if (signups) {
      const vouched = emailTrusted && email ? email.toLowerCase() : null;
      const local = vouched
        ? await ctx.db
            .query("users")
            .withIndex("by_localId", (q) => q.eq("localId", vouched))
            .unique()
        : null;
      if (local && vouched && !local.googleSub) {
        if (local.disabled || local.deletingAt) return null;
        const better = name?.trim() && local.name === vouched.split("@")[0] ? name.trim().slice(0, 80) : undefined;
        await ctx.db.patch(local._id, better ? { googleSub, name: better } : { googleSub });
        return { uid: local._id, name: better ?? local.name, email: local.email ?? vouched, created: false };
      }
      if (!vouched || !allowed(vouched, signups.allow)) throw new ConvexError({ code: "not_invited" });
    }
    const uid = await ctx.db.insert("users", {
      googleSub,
      email,
      name: name?.trim().slice(0, 80) || "Ambient user",
      personalSeq: 0,
      createdAt: now,
    });
    return { uid, name: name?.trim().slice(0, 80) || "Ambient user", email: email ?? null, created: true };
  },
});

export const get = query({
  args: { ...secretArg, uid: v.string() },
  handler: async (ctx, { secret, uid }) => {
    assertService(secret);
    const id = ctx.db.normalizeId("users", uid);
    if (!id) return null;
    const u = await ctx.db.get(id);
    if (!u || u.disabled || u.deletingAt) return null;
    return {
      uid: u._id,
      name: u.name,
      email: u.email ?? null,
      personalSeq: u.personalSeq,
      consolidate: u.consolidate === true,
      consolidateAsked: u.consolidate !== undefined,
      digest: u.digest !== false,
      pcc: u.pcc !== false,
      diagnostics: u.diagnostics ?? null,
      personalBrain: u.personalBrain ?? null,
    };
  },
});

/** Where a person's wiki is: a brain on their computer, or (null) the encrypted store. */
export const setPersonalBrain = mutation({
  args: {
    ...secretArg,
    uid: v.id("users"),
    brain: v.union(v.null(), v.object({ hostId: v.id("routineHosts"), brainId: v.string(), state: v.union(v.literal("moving"), v.literal("live")), since: v.number(), storeSeq: v.optional(v.number()), backupSeq: v.optional(v.number()), backupAt: v.optional(v.number()) })),
  },
  handler: async (ctx, { secret, uid, brain }) => {
    assertService(secret);
    await ctx.db.patch(uid, { personalBrain: brain ?? undefined });
  },
});

/** How far the encrypted store has been brought up to date behind a person's brain. */
export const setBrainBackup = mutation({
  args: { ...secretArg, uid: v.id("users"), seq: v.number(), at: v.number() },
  handler: async (ctx, { secret, uid, seq, at }) => {
    assertService(secret);
    const u = await ctx.db.get(uid);
    if (!u?.personalBrain) return;
    await ctx.db.patch(uid, { personalBrain: { ...u.personalBrain, backupSeq: seq, backupAt: at } });
  },
});

/** Everyone whose wiki is a brain on their computer (few): for the backup behind it and the health check. */
export const brains = query({
  args: { ...secretArg },
  handler: async (ctx, { secret }) => {
    assertService(secret);
    const out = [];
    for await (const u of ctx.db.query("users")) if (u.personalBrain && !u.disabled && !u.deletingAt) out.push({ uid: u._id, name: u.name, brain: u.personalBrain });
    return out;
  },
});

/**
 * A device's sync applied pages in a person's brain: their seq moves, as the store's does, so the
 * personal worker knows there's something to keep current (work.due).
 */
export const touchPersonal = mutation({
  args: { ...secretArg, uid: v.id("users"), seq: v.number() },
  handler: async (ctx, { secret, uid, seq }) => {
    assertService(secret);
    const u = await ctx.db.get(uid);
    if (!u) return;
    await ctx.db.patch(uid, { personalSeq: Math.max(u.personalSeq, seq), personalWriteAt: Date.now() });
  },
});

/** The user's switches. `consolidate`: let Claude keep the personal wiki current (opt-in); `digest`: the morning push of open action items (on unless turned off). */
export const setPrefs = mutation({
  args: { ...secretArg, uid: v.id("users"), consolidate: v.optional(v.boolean()), digest: v.optional(v.boolean()), pcc: v.optional(v.boolean()), diagnostics: v.optional(v.boolean()) },
  handler: async (ctx, { secret, uid, consolidate, digest, pcc, diagnostics }) => {
    assertService(secret);
    await ctx.db.patch(uid, {
      ...(consolidate !== undefined ? { consolidate } : {}),
      ...(digest !== undefined ? { digest } : {}),
      ...(pcc !== undefined ? { pcc } : {}),
      ...(diagnostics !== undefined ? { diagnostics } : {}),
    });
  },
});

export const rename = mutation({
  args: { ...secretArg, uid: v.id("users"), name: v.string() },
  handler: async (ctx, { secret, uid, name }) => {
    assertService(secret);
    const trimmed = name.trim().slice(0, 80);
    if (trimmed) await ctx.db.patch(uid, { name: trimmed });
  },
});

// ---- Setup: has the user connected an AI app? ----

/** An AI app was approved or a personal token made: the app's setup reminder goes away. */
export const markAppConnected = mutation({
  args: { ...secretArg, uid: v.id("users"), now: v.number() },
  handler: async (ctx, { secret, uid, now }) => {
    assertService(secret);
    const u = await ctx.db.get(uid);
    if (u && !u.aiAppConnectedAt) await ctx.db.patch(uid, { aiAppConnectedAt: now });
  },
});

/**
 * Whether the user has connected an AI app. Accounts from before the field are checked once
 * against their tokens and grants; after that the answer is the field.
 */
export const checkAppConnected = mutation({
  args: { ...secretArg, uid: v.id("users"), now: v.number() },
  handler: async (ctx, { secret, uid, now }) => {
    assertService(secret);
    const u = await ctx.db.get(uid);
    if (!u) return { connected: false };
    if (u.aiAppConnectedAt) return { connected: true };
    if (u.aiAppCheckedAt) return { connected: false };
    const pats = await ctx.db.query("pats").withIndex("by_user", (q) => q.eq("userId", uid)).collect();
    let connected = pats.some((p) => !p.revokedAt);
    if (!connected) {
      // The Ambient apps' own sign-in is a grant too ("ambient-app", gateway oauth/provider.ts).
      const grants = await ctx.db.query("oauth").withIndex("by_model_account", (q) => q.eq("model", "Grant").eq("accountId", uid)).collect();
      connected = grants.some((g) => g.clientId !== "ambient-app");
    }
    if (!connected) {
      // Grants from before accountId had a column of its own: only those are read one by one.
      for await (const row of ctx.db.query("oauth").withIndex("by_model_account", (q) => q.eq("model", "Grant").eq("accountId", undefined))) {
        if (!row.payload.startsWith("{")) continue;
        try {
          const grant = JSON.parse(row.payload) as { accountId?: string; clientId?: string };
          if (grant.accountId === uid && grant.clientId !== "ambient-app") {
            connected = true;
            break;
          }
        } catch {
          // not ours to judge
        }
      }
    }
    await ctx.db.patch(uid, connected ? { aiAppConnectedAt: now } : { aiAppCheckedAt: now });
    return { connected };
  },
});

// ---- Deleting an account ----
//
// In two steps, so a big wiki never hits a mutation's limits: `beginDeletion` shuts the account
// (every token and query refuses it from then on) and settles its teams; `purgeBatch` then
// deletes its data a slice at a time until the user row itself goes. Signing in with the same
// Apple account afterwards starts a new, empty account.

// A team nobody else is in goes with the account, in the same two steps. `closeOwnTeams` comes
// before both: from then on nobody can join it, so ending its access elsewhere and erasing its
// server (gateway account-goodbye.ts) can't hit a team that just got a second member.

/** Closes the teams only this person is in, and says which. Safe to repeat. */
export const closeOwnTeams = mutation({
  args: { ...secretArg, uid: v.id("users") },
  handler: async (ctx, { secret, uid }) => {
    assertService(secret);
    const out: { id: Id<"teams">; slug: string; serverUrl: string | null }[] = [];
    for (const m of await ctx.db.query("members").withIndex("by_user", (q) => q.eq("userId", uid)).collect()) {
      const team = await ctx.db.get(m.teamId);
      if (!team || (await othersIn(ctx, m)).length) continue;
      await ctx.db.patch(team._id, { status: "canceled" });
      await noteServer(ctx, team);
      out.push({ id: team._id, slug: team.slug, serverUrl: team.serverUrl ?? null });
    }
    return out;
  },
});

const othersIn = async (ctx: { db: QueryCtx["db"] }, m: Doc<"members">) =>
  (await ctx.db.query("members").withIndex("by_team", (q) => q.eq("teamId", m.teamId)).collect()).filter((o) => o.userId !== m.userId).sort((a, b) => a.joinedAt - b.joinedAt);

/** Who owns the team once `m` is gone: a co-owner keeps it, else its longest-standing admin, or member. */
const heirOf = (others: Doc<"members">[]) => others.find((o) => o.role === "owner") ?? others.find((o) => o.role === "admin") ?? others[0];

/** The person's computer that `team` runs on (its brain or its bots), if one does. */
async function servingHost(ctx: { db: QueryCtx["db"] }, uid: Id<"users">, team: Doc<"teams">): Promise<Doc<"routineHosts"> | null> {
  const bots = await teamComputer(ctx, team._id);
  for (const h of await ctx.db.query("routineHosts").withIndex("by_user", (q) => q.eq("userId", uid)).collect())
    if (h.teamId === team._id && h.tokenHash && (bots?._id === h._id || team.serverUrl === computerUrl(h._id))) return h;
  return null;
}

/**
 * What deleting the account does to each of the person's teams, for the app to say before: deleted
 * with it, or staying (and whose it is then), and whether it runs on the person's own computer.
 */
export const deletionPlan = query({
  args: { ...secretArg, uid: v.id("users") },
  handler: async (ctx, { secret, uid }) => {
    assertService(secret);
    const out = [];
    for (const m of await ctx.db.query("members").withIndex("by_user", (q) => q.eq("userId", uid)).collect()) {
      const team = await ctx.db.get(m.teamId);
      if (!team || team.status !== "active") continue;
      const others = await othersIn(ctx, m);
      const heir = heirOf(others);
      const h = heir ? await servingHost(ctx, uid, team) : null;
      out.push({
        slug: team.slug,
        name: team.name,
        deleted: !heir,
        newOwner: m.role === "owner" && heir && heir.role !== "owner" ? ((await ctx.db.get(heir.userId))?.name ?? null) : null,
        computer: h ? { id: h._id, name: h.name, wiki: team.serverUrl === computerUrl(h._id) } : null,
      });
    }
    return out;
  },
});

/** Teams the user owns pass to their longest-standing admin, or member; a team with nobody else is canceled, and deleted by `purgeBatch`. */
export const beginDeletion = mutation({
  args: {
    ...secretArg,
    uid: v.id("users"),
    now: v.number(),
    /** Their computers that stay, as the own computer of the team they serve. Any other goes with the account. */
    keepComputers: v.optional(v.array(v.string())),
  },
  handler: async (ctx, { secret, uid, now, keepComputers = [] }) => {
    assertService(secret);
    const user = await ctx.db.get(uid);
    if (!user) return { ok: false as const, error: "not_found" };
    if (!user.deletingAt) await ctx.db.patch(uid, { deletingAt: now });
    const teams: { slug: string; outcome: "left" | "handed_over" | "canceled" }[] = [];
    // What the owners of the teams that stay are told.
    const tell: { uids: Id<"users">[]; team: string; newOwner: boolean; computer: { kept: boolean; wiki: boolean } | null }[] = [];
    const memberships = await ctx.db.query("members").withIndex("by_user", (q) => q.eq("userId", uid)).collect();
    for (const m of memberships) {
      const team = await ctx.db.get(m.teamId);
      const others = await othersIn(ctx, m);
      if (team && !others.length) {
        // Their membership stays until the team's rows are gone: it's how purgeBatch finds them.
        await ctx.db.patch(team._id, { status: "canceled", deletingAt: now });
        await noteServer(ctx, team);
        teams.push({ slug: team.slug, outcome: "canceled" });
        continue;
      }
      let outcome: "left" | "handed_over" | "canceled" = "left";
      const heir = heirOf(others);
      const newOwner = m.role === "owner" && !!heir && heir.role !== "owner";
      if (m.role === "owner" && heir) {
        if (newOwner) await ctx.db.patch(heir._id, { role: "owner" });
        outcome = "handed_over";
      }
      const h = team && (await servingHost(ctx, uid, team));
      const kept = !!h && keepComputers.includes(h._id);
      if (kept) await giveHostToTeam(ctx, h);
      if (team?.status === "active" && (newOwner || h)) {
        const owners = others.filter((o) => o.role === "owner" || (newOwner && o._id === heir!._id));
        tell.push({ uids: owners.map((o) => o.userId), team: team.name, newOwner, computer: h ? { kept, wiki: team.serverUrl === computerUrl(h._id) } : null });
      }
      await ctx.db.delete(m._id);
      await reserveSlug(ctx, m.teamId, uid, m.peopleSlug);
      if (team) teams.push({ slug: team.slug, outcome });
    }
    // A computer that served a team that stays goes now rather than with the rest, so the team can take another.
    for (const h of await ctx.db.query("routineHosts").withIndex("by_user", (q) => q.eq("userId", uid)).collect())
      if (h.teamId && !(await ctx.db.get(h.teamId))?.deletingAt) await releaseHost(ctx, h, now);
    return { ok: true as const, teams, tell };
  },
});

const PURGE_BATCH = 200;
const BIG_BATCH = 50;

/** Deletes up to `PURGE_BATCH` of the user's rows (lib/account.ts says which tables); the user row last. Call until `done`. */
export const purgeBatch = mutation({
  args: { ...secretArg, uid: v.id("users") },
  handler: async (ctx, { secret, uid }) => {
    assertService(secret);
    const user = await ctx.db.get(uid);
    if (!user) return { done: true };
    if (!user.deletingAt) throw new Error("purgeBatch before beginDeletion");
    // The memberships still there are of teams nobody else is in (beginDeletion): those go first.
    const own = await ctx.db.query("members").withIndex("by_user", (q) => q.eq("userId", uid)).first();
    if (own) {
      await purgeTeam(ctx, own);
      return { done: false };
    }
    let left = PURGE_BATCH;
    const drop = async (ids: Id<any>[]) => {
      for (const id of ids) await ctx.db.delete(id);
      left -= ids.length;
    };
    const take = PURGE_BATCH;
    const byUser = (table: "personalWork" | "userKeys" | "voices" | "repos" | "pairingCodes" | "appSessions" | "pats" | "routineHosts" | "pushDevices" | "widgetDevices" | "widgetReloads" | "ambientChat" | "ambientState" | "decisions" | "botReads") =>
      ctx.db.query(table).withIndex("by_user", (q) => q.eq("userId", uid)).take(take);

    await drop((await ctx.db.query("personalPages").withIndex("by_user_path", (q) => q.eq("userId", uid)).take(left)).map((r) => r._id));
    if (left > 0) await drop((await ctx.db.query("personalTombstones").withIndex("by_user_path", (q) => q.eq("userId", uid)).take(left)).map((r) => r._id));
    if (left > 0) await drop((await ctx.db.query("sessionInbox").withIndex("by_user_session", (q) => q.eq("userId", uid)).take(left)).map((r) => r._id));
    if (left > 0) await drop((await ctx.db.query("sessionNotes").withIndex("by_user", (q) => q.eq("userId", uid)).take(left)).map((r) => r._id));
    if (left > 0) {
      // Files sent in their chat and their personal bots' threads, with their stored bytes.
      const files = await ctx.db.query("attachments").withIndex("by_user", (q) => q.eq("userId", uid)).take(left);
      for (const f of files) await ctx.storage.delete(f.storageId);
      await drop(files.map((r) => r._id));
    }
    for (const table of ["personalWork", "userKeys", "voices", "repos", "pairingCodes", "appSessions", "pats", "routineHosts", "pushDevices", "widgetDevices", "widgetReloads", "ambientChat", "ambientState", "decisions", "botReads"] as const) {
      if (left <= 0) break;
      await drop((await byUser(table)).slice(0, left).map((r) => r._id));
    }
    if (left > 0) await drop((await ctx.db.query("approvals").withIndex("by_user", (q) => q.eq("uid", uid)).take(left)).map((r) => r._id));
    // What bots asked them, with their answers.
    if (left > 0) await drop((await ctx.db.query("botPersonAsks").withIndex("by_to", (q) => q.eq("toUid", uid)).take(left)).map((r) => r._id));
    if (left > 0) await purgeRoutines(ctx, uid, (n) => (left -= n), () => left);
    if (left <= 0) return { done: false };

    // What's kept by owner: folders, memory and connections (records), sessions' backups with their
    // stored bytes, and turns in flight. Bigger rows, so fewer at a time.
    if (!(await purgeOwned(ctx, "user", String(uid)))) return { done: false };

    // Nothing of theirs is left: the user row goes too.
    await ctx.db.delete(uid);
    return { done: true };
  },
});

/** A slice of what's kept by owner; true once nothing is left. */
async function purgeOwned(ctx: MutationCtx, ownerKind: "user" | "team", ownerId: string): Promise<boolean> {
  const records = await ctx.db.query("records").withIndex("by_key", (q) => q.eq("ownerKind", ownerKind).eq("ownerId", ownerId)).take(BIG_BATCH);
  for (const r of records) await ctx.db.delete(r._id);
  if (records.length === BIG_BATCH) return false;
  const backups = await ctx.db.query("sessionBackups").withIndex("by_lane", (q) => q.eq("ownerKind", ownerKind).eq("ownerId", ownerId)).take(BIG_BATCH);
  for (const b of backups) {
    await ctx.storage.delete(b.storageId);
    await ctx.db.delete(b._id);
  }
  if (backups.length === BIG_BATCH) return false;
  const turns = await ctx.db.query("turns").withIndex("by_owner", (q) => q.eq("ownerKind", ownerKind).eq("ownerId", ownerId)).take(BIG_BATCH);
  for (const t of turns) await ctx.db.delete(t._id);
  return turns.length < BIG_BATCH;
}

/**
 * A slice of a team nobody else is in: its bots, files, folders, keys, computers and invites; the
 * team and the membership last. Its server's row stays until that is taken down (teams.retiredServers).
 */
async function purgeTeam(ctx: MutationCtx, own: Doc<"members">): Promise<void> {
  const teamId = own.teamId;
  let left = PURGE_BATCH;
  const spent = (n: number) => (left -= n);
  for (const r of await ctx.db.query("routines").withIndex("by_team", (q) => q.eq("teamId", teamId)).take(PURGE_BATCH)) {
    const files = await ctx.db.query("attachments").withIndex("by_routine", (q) => q.eq("routineId", r._id)).take(left);
    for (const f of files) {
      await ctx.storage.delete(f.storageId);
      await ctx.db.delete(f._id);
    }
    spent(files.length);
    if (left <= 0) return;
    await purgeRoutine(ctx, r, spent, () => left);
    if (left <= 0) return;
  }
  if (!(await purgeOwned(ctx, "team", String(teamId)))) return;
  for (const h of await ctx.db.query("routineHosts").withIndex("by_team", (q) => q.eq("teamId", teamId)).collect()) {
    if (h.userId) {
      // A person's computer that served the team too: only theirs again.
      await ctx.db.patch(h._id, { teamId: undefined });
      continue;
    }
    const approvals = await ctx.db.query("approvals").withIndex("by_host", (q) => q.eq("hostId", h._id)).take(left);
    for (const a of approvals) await ctx.db.delete(a._id);
    spent(approvals.length);
    if (left <= 0) return;
    await rehome(ctx, h._id, Date.now());
    await ctx.db.delete(h._id);
  }
  for (const page of [
    () => ctx.db.query("routineSecrets").withIndex("by_team", (q) => q.eq("teamId", teamId)).take(left),
    () => ctx.db.query("invites").withIndex("by_team", (q) => q.eq("teamId", teamId)).take(left),
    () => ctx.db.query("removals").withIndex("by_team_user", (q) => q.eq("teamId", teamId)).take(left),
    () => ctx.db.query("teamKeys").withIndex("by_team", (q) => q.eq("teamId", teamId)).take(left),
    () => ctx.db.query("revisions").withIndex("by_key", (q) => q.eq("key", `team:${teamId}`)).take(left),
  ]) {
    const rows: { _id: Id<any> }[] = await page();
    for (const row of rows) await ctx.db.delete(row._id);
    spent(rows.length);
    if (left <= 0) return;
  }
  if (await ctx.db.get(teamId)) await ctx.db.delete(teamId);
  await ctx.db.delete(own._id);
}

/** One bot or routine with its runs, thread, wake-ups, read marks and own GitHub Apps; the routine itself last. */
async function purgeRoutine(ctx: MutationCtx, r: Doc<"routines">, spent: (n: number) => void, left: () => number) {
  for (const page of [
    () => ctx.db.query("routineRuns").withIndex("by_routine", (q) => q.eq("routineId", r._id)).take(left()),
    () => ctx.db.query("botMessages").withIndex("by_routine", (q) => q.eq("routineId", r._id)).take(left()),
    () => ctx.db.query("botWakes").withIndex("by_routine", (q) => q.eq("routineId", r._id)).take(left()),
    () => ctx.db.query("botAsks").withIndex("by_from", (q) => q.eq("fromId", r._id)).take(left()),
    () => ctx.db.query("botHandovers").withIndex("by_from", (q) => q.eq("fromId", r._id)).take(left()),
    () => ctx.db.query("botPersonAsks").withIndex("by_from", (q) => q.eq("fromId", r._id)).take(left()),
    () => ctx.db.query("botReads").withIndex("by_routine_user", (q) => q.eq("routineId", r._id)).take(left()),
    () => ctx.db.query("githubApps").withIndex("by_routine", (q) => q.eq("routineId", r._id)).take(left()),
  ]) {
    const rows: { _id: Id<any> }[] = await page();
    for (const row of rows) await ctx.db.delete(row._id);
    spent(rows.length);
    if (left() <= 0) return;
  }
  await ctx.db.delete(r._id);
  spent(1);
}

/** Their personal routines and bots, and their personal secrets. A team's routines stay the team's. */
async function purgeRoutines(ctx: MutationCtx, uid: Id<"users">, spent: (n: number) => void, left: () => number) {
  const routines = await ctx.db.query("routines").withIndex("by_user", (q) => q.eq("userId", uid)).collect();
  for (const r of routines) {
    if (r.teamId) continue;
    await purgeRoutine(ctx, r, spent, left);
    if (left() <= 0) return;
  }
  const secrets = await ctx.db.query("routineSecrets").withIndex("by_user", (q) => q.eq("userId", uid)).collect();
  for (const s of secrets) {
    if (s.teamId) continue;
    await ctx.db.delete(s._id);
    spent(1);
    if (left() <= 0) return;
  }
}
