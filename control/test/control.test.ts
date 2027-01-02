/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { beforeEach, describe, expect, it } from "vitest";
import { api, internal } from "../convex/_generated/api.js";
import schema from "../convex/schema.js";

const modules = import.meta.glob("../convex/**/*.ts");
const secret = "s".repeat(40);

beforeEach(() => {
  process.env.BRAIN_SERVICE_SECRET = secret;
});

async function setup() {
  const t = convexTest(schema, modules);
  const lena = await t.mutation(api.users.upsertApple, { secret, appleSub: "apple-lena", email: "lena@example.com", name: "Lena Vogel", now: 1 });
  return { t, uid: lena!.uid };
}

describe("service secret", () => {
  it("rejects calls without the right secret", async () => {
    const { t, uid } = await setup();
    await expect(t.query(api.users.get, { secret: "wrong".repeat(10), uid })).rejects.toThrow();
  });
});

describe("users", () => {
  it("creates once per Apple subject and keeps the first name", async () => {
    const { t, uid } = await setup();
    const again = await t.mutation(api.users.upsertApple, { secret, appleSub: "apple-lena", now: 2 });
    expect(again).toMatchObject({ uid, name: "Lena Vogel", created: false });
    expect(await t.query(api.users.get, { secret, uid })).toMatchObject({ name: "Lena Vogel", personalSeq: 0 });
    expect(await t.query(api.users.get, { secret, uid: "not-an-id" })).toBeNull();
  });
});

describe("AI app connected", () => {
  it("doesn't count the Ambient app's own sign-in as an AI app", async () => {
    const { t, uid } = await setup();
    const grant = (clientId: string) => ({ model: "Grant", key: clientId, payload: JSON.stringify({ accountId: uid, clientId }), expiresAt: 9e15 });
    await t.mutation(api.oauth.upsert, { secret, ...grant("ambient-app") });
    expect(await t.mutation(api.users.checkAppConnected, { secret, uid, now: 2 })).toEqual({ connected: false });

    const other = await t.mutation(api.users.upsertApple, { secret, appleSub: "apple-tom", name: "Tom", now: 3 });
    await t.mutation(api.oauth.upsert, { secret, model: "Grant", key: "g2", payload: JSON.stringify({ accountId: other!.uid, clientId: "claude-abc" }), expiresAt: 9e15 });
    expect(await t.mutation(api.users.checkAppConnected, { secret, uid: other!.uid, now: 4 })).toEqual({ connected: true });
  });

  it("lists and disconnects an AI app connected before grants had columns of their own", async () => {
    const { t, uid } = await setup();
    // As the old adapter wrote them: the grant keyed by its id, its tokens carrying the grant id.
    await t.mutation(api.oauth.upsert, { secret, model: "Grant", key: "old-grant", payload: JSON.stringify({ accountId: uid, clientId: "claude-old" }), expiresAt: 9e15 });
    await t.mutation(api.oauth.upsert, { secret, model: "RefreshToken", key: "old-refresh", payload: JSON.stringify({ accountId: uid, grantId: "old-grant" }), expiresAt: 9e15, grantId: "old-grant" });
    expect(await t.query(api.oauth.listGrants, { secret, accountId: uid, now: 1 })).toMatchObject([{ grantId: "old-grant", clientId: "claude-old" }]);
    const stranger = await t.mutation(api.users.upsertApple, { secret, appleSub: "apple-x", name: "X", now: 1 });
    expect(await t.mutation(api.oauth.revokeGrant, { secret, accountId: stranger!.uid, grantId: "old-grant" })).toEqual({ ok: false });
    expect(await t.mutation(api.oauth.revokeGrant, { secret, accountId: uid, grantId: "old-grant" })).toEqual({ ok: true });
    expect(await t.query(api.oauth.listGrants, { secret, accountId: uid, now: 1 })).toEqual([]);
    expect(await t.query(api.oauth.find, { secret, model: "RefreshToken", key: "old-refresh", now: 1 })).toBeNull();
  });
});

describe("OAuth storage", () => {
  it("sweeps expired rows and keeps the rest", async () => {
    const { t } = await setup();
    const row = (key: string, expiresAt: number) => ({ secret, model: "ReplayDetection", key, payload: "{}", expiresAt });
    await t.mutation(api.oauth.upsert, row("old", 1_000));
    await t.mutation(api.oauth.upsert, row("live", 9_000));
    expect(await t.mutation(internal.oauth.sweepExpired, { now: 5_000 })).toEqual({ removed: 1 });
    expect(await t.query(api.oauth.find, { secret, model: "ReplayDetection", key: "live", now: 5_000 })).toMatchObject({ payload: "{}" });
    expect(await t.mutation(internal.oauth.sweepExpired, { now: 5_000 })).toEqual({ removed: 0 });
  });
});

describe("teams and invites", () => {
  it("joins with a valid invite, dedupes people slugs, and refuses spent codes", async () => {
    const { t, uid } = await setup();
    await t.mutation(internal.teams.create, { slug: "acme", name: "Acme", serverUrl: "https://t-acme.example.com" });
    await t.mutation(internal.teams.createInvite, { slug: "acme", codeHash: "h1", uses: 2, days: 1 });

    const first = await t.mutation(api.teams.joinWithInvite, { secret, uid, codeHash: "h1", peopleSlug: "people/lena-vogel", now: Date.now() });
    expect(first).toMatchObject({ ok: true, team: { slug: "acme", role: "member", peopleSlug: "people/lena-vogel" } });

    const other = await t.mutation(api.users.upsertApple, { secret, appleSub: "apple-lena-2", name: "Lena Vogel", now: 1 });
    const second = await t.mutation(api.teams.joinWithInvite, { secret, uid: other!.uid, codeHash: "h1", peopleSlug: "people/lena-vogel", now: Date.now() });
    expect(second).toMatchObject({ ok: true, team: { peopleSlug: "people/lena-vogel-2" } });

    const third = await t.mutation(api.users.upsertApple, { secret, appleSub: "apple-3", name: "X", now: 1 });
    expect(await t.mutation(api.teams.joinWithInvite, { secret, uid: third!.uid, codeHash: "h1", peopleSlug: "people/x", now: Date.now() })).toEqual({
      ok: false,
      error: "invalid_code",
    });

    expect((await t.query(api.teams.ofUser, { secret, uid })).map((x) => x.slug)).toEqual(["acme"]);
    await t.mutation(internal.teams.setStatus, { slug: "acme", status: "canceled" });
    expect(await t.query(api.teams.ofUser, { secret, uid })).toEqual([]);
  });
});

describe("pairing codes", () => {
  it("are single-use, expire, and replace older codes", async () => {
    const { t, uid } = await setup();
    expect(await t.mutation(api.auth.createPairingCode, { secret, uid, codeHash: "c1", expiresAt: 1000, now: 0 })).toBe(true);
    expect(await t.mutation(api.auth.createPairingCode, { secret, uid, codeHash: "c2", expiresAt: 1000, now: 0 })).toBe(true);
    expect(await t.mutation(api.auth.consumePairingCode, { secret, codeHash: "c1", now: 10 })).toBeNull();
    expect(await t.mutation(api.auth.consumePairingCode, { secret, codeHash: "c2", now: 2000 })).toBeNull();
    await t.mutation(api.auth.createPairingCode, { secret, uid, codeHash: "c3", expiresAt: 1000, now: 0 });
    expect(await t.mutation(api.auth.consumePairingCode, { secret, codeHash: "c3", now: 10 })).toBe(uid);
    expect(await t.mutation(api.auth.consumePairingCode, { secret, codeHash: "c3", now: 11 })).toBeNull();
  });
});

describe("personal pages", () => {
  it("applies idempotent upserts and deletes and bumps seq", async () => {
    const { t, uid } = await setup();
    const up = { op: "upsert" as const, path: "wiki/a.md", hash: "h1", iv: "iv", ciphertext: "ct", updated: "2026-10-07" };
    expect(await t.mutation(api.personal.apply, { secret, uid, ops: [up] })).toEqual({ seq: 1, applied: 1 });
    expect(await t.mutation(api.personal.apply, { secret, uid, ops: [up] })).toEqual({ seq: 1, applied: 0 });
    expect(await t.mutation(api.personal.apply, { secret, uid, ops: [{ ...up, hash: "h2" }, { op: "delete", path: "wiki/missing.md" }] })).toEqual({
      seq: 2,
      applied: 1,
    });
    const listed = await t.query(api.personal.list, { secret, uid });
    expect(listed.seq).toBe(2);
    expect(listed.pages).toEqual([{ path: "wiki/a.md", sealedPath: null, hash: "h2", iv: "iv", ciphertext: "ct", updated: "2026-10-07", origin: "phone" }]);
    await t.mutation(api.personal.apply, { secret, uid, ops: [{ op: "delete", path: "wiki/a.md" }] });
    expect((await t.query(api.personal.list, { secret, uid })).pages).toEqual([]);
  });

  it("keeps the first wrapped key", async () => {
    const { t, uid } = await setup();
    expect(await t.mutation(api.personal.putKeyIfAbsent, { secret, uid, masterKeyId: "m1", wrapped: "w1", now: 0 })).toEqual({ masterKeyId: "m1", wrapped: "w1" });
    expect(await t.mutation(api.personal.putKeyIfAbsent, { secret, uid, masterKeyId: "m1", wrapped: "w2", now: 0 })).toEqual({ masterKeyId: "m1", wrapped: "w1" });
  });
});

describe("oauth storage", () => {
  it("finds, consumes, expires and revokes by grant", async () => {
    const { t } = await setup();
    await t.mutation(api.oauth.upsert, { secret, model: "AuthorizationCode", key: "h1:k1", payload: "v1.sealed", expiresAt: 1000, grantId: "g1" });
    expect(await t.query(api.oauth.find, { secret, model: "AuthorizationCode", key: "h1:k1", now: 10 })).toEqual({ key: "h1:k1", payload: "v1.sealed", consumedAt: null });
    await t.mutation(api.oauth.consume, { secret, model: "AuthorizationCode", key: "h1:k1", now: 5000 });
    expect(await t.query(api.oauth.find, { secret, model: "AuthorizationCode", key: "h1:k1", now: 10 })).toMatchObject({ consumedAt: 5000 });
    expect(await t.query(api.oauth.find, { secret, model: "AuthorizationCode", key: "h1:k1", now: 2000 })).toBeNull();
    await t.mutation(api.oauth.revokeByGrantId, { secret, grantId: "g1" });
    expect(await t.query(api.oauth.find, { secret, model: "AuthorizationCode", key: "h1:k1", now: 10 })).toBeNull();
  });

  it("treats a second use of a code or refresh token as reuse: the grant goes", async () => {
    const { t } = await setup();
    await t.mutation(api.oauth.upsert, { secret, model: "RefreshToken", key: "h1:r1", payload: "v1.x", expiresAt: 10_000, grantId: "g2" });
    await t.mutation(api.oauth.upsert, { secret, model: "Grant", key: "h1:g2", payload: "v1.y", expiresAt: 10_000, grantId: "g2" });
    expect(await t.mutation(api.oauth.consume, { secret, model: "RefreshToken", key: "h1:r1", now: 1 })).toEqual({ reused: false });
    expect(await t.mutation(api.oauth.consume, { secret, model: "RefreshToken", key: "h1:r1", now: 2 })).toEqual({ reused: true });
    expect(await t.query(api.oauth.find, { secret, model: "Grant", key: "h1:g2", now: 3 })).toBeNull();
  });

  it("still reads, consumes and replaces rows written before keys were hashed", async () => {
    const { t } = await setup();
    await t.mutation(api.oauth.upsert, { secret, model: "Session", key: "raw-session-id", payload: JSON.stringify({ accountId: "u1" }), expiresAt: 10_000, accountId: undefined });
    expect(await t.query(api.oauth.find, { secret, model: "Session", key: "h1:s", legacyKey: "raw-session-id", now: 1 })).toMatchObject({ key: "raw-session-id" });
    await t.mutation(api.oauth.upsert, { secret, model: "Session", key: "h1:s", legacyKey: "raw-session-id", payload: "v1.z", expiresAt: 10_000, accountId: "u1" });
    expect(await t.query(api.oauth.find, { secret, model: "Session", key: "raw-session-id", now: 1 })).toBeNull();
    expect(await t.query(api.oauth.find, { secret, model: "Session", key: "h1:s", now: 1 })).toMatchObject({ payload: "v1.z" });
    expect((await t.mutation(api.oauth.destroyByAccount, { secret, accountId: "u1" })).removed).toBe(1);
  });

  it("sweeps registered clients nobody connected with, and keeps the ones in use", async () => {
    const { t } = await setup();
    const NEVER = 8_640_000_000_000_000;
    const client = (key: string, clientId?: string) => t.mutation(api.oauth.upsert, { secret, model: "Client", key, payload: "v1.c", expiresAt: NEVER, clientId });
    await client("h1:unused", "app-unused");
    await client("h1:used", "app-used");
    await client("h1:old-row");
    await t.mutation(api.oauth.upsert, { secret, model: "Grant", key: "h1:g-used", payload: "v1.g", expiresAt: 9e15, grantId: "g-used", clientId: "app-used", accountId: "u1" });
    // Not a week old yet: nothing goes.
    expect(await t.mutation(internal.oauth.sweepUnusedClients, {})).toEqual({ removed: 0 });
    const later = Date.now() + 8 * 24 * 60 * 60_000;
    expect(await t.mutation(internal.oauth.sweepUnusedClients, { now: later })).toEqual({ removed: 1 });
    const left = await t.run(async (ctx) => (await ctx.db.query("oauth").collect()).filter((r) => r.model === "Client").map((r) => r.key).sort());
    expect(left).toEqual(["h1:old-row", "h1:used"]);
    expect(await t.query(api.oauth.find, { secret, model: "Client", key: "h1:used", now: later })).toMatchObject({ payload: "v1.c" });
    expect(await t.mutation(internal.oauth.sweepUnusedClients, { now: later })).toEqual({ removed: 0 });
  });

  it("never takes a sealed row's stored key, uid or user code as a raw id", async () => {
    const { t } = await setup();
    await t.mutation(api.oauth.upsert, { secret, model: "RefreshToken", key: "h1:r9", payload: "v1.x", expiresAt: 10_000, uid: "h1:u9", userCode: "h1:c9" });
    expect(await t.query(api.oauth.find, { secret, model: "RefreshToken", key: "h1:of-h1:r9", legacyKey: "h1:r9", now: 1 })).toBeNull();
    expect(await t.query(api.oauth.findByUid, { secret, model: "RefreshToken", uid: "h1:of-h1:u9", legacyUid: "h1:u9", now: 1 })).toBeNull();
    expect(await t.query(api.oauth.findByUserCode, { secret, model: "RefreshToken", userCode: "h1:of-h1:c9", legacyUserCode: "h1:c9", now: 1 })).toBeNull();
    expect(await t.mutation(api.oauth.consume, { secret, model: "RefreshToken", key: "h1:of-h1:r9", legacyKey: "h1:r9", now: 1 })).toEqual({ reused: false });
    await t.mutation(api.oauth.destroy, { secret, model: "RefreshToken", key: "h1:of-h1:r9", legacyKey: "h1:r9" });
    expect(await t.query(api.oauth.find, { secret, model: "RefreshToken", key: "h1:r9", now: 1 })).toEqual({ key: "h1:r9", payload: "v1.x", consumedAt: null });
  });
});

describe("server writes, two-way sync and the personal worker", () => {
  const page = (path: string, hash: string) => ({ op: "upsert" as const, path, hash, iv: "iv", ciphertext: "ct", updated: "2026-10-07" });

  it("hands the phone only what the server wrote after its last seen seq", async () => {
    const { t, uid } = await setup();
    await t.mutation(api.personal.apply, { secret, uid, ops: [page("wiki/notes/a.md", "p1"), page("wiki/people/anna.md", "p2")] });
    await t.mutation(api.personal.apply, { secret, uid, ops: [page("wiki/people/anna.md", "s1"), page("wiki/overview.md", "s2")], origin: "server" });
    const changed = await t.query(api.personal.changedSince, { secret, uid, since: 2 });
    expect(changed.pages.map((c) => [c.path, c.hash])).toEqual([
      ["wiki/people/anna.md", "s1"],
      ["wiki/overview.md", "s2"],
    ]);
    expect(changed.deleted).toEqual([]);
    expect(await t.query(api.personal.changedSince, { secret, uid, since: 4 })).toEqual({ pages: [], deleted: [], through: null });
    const got = await t.query(api.personal.getMany, { secret, uid, paths: ["wiki/people/anna.md", "wiki/notes/a.md", "wiki/none.md"] });
    expect(got.map((g) => [g.path, g.origin])).toEqual([
      ["wiki/people/anna.md", "server"],
      ["wiki/notes/a.md", "phone"],
    ]);
  });

  it("hands each device what the server and the other devices wrote, deletions included", async () => {
    const { t, uid } = await setup();
    await t.mutation(api.personal.apply, { secret, uid, ops: [page("wiki/notes/mac.md", "m1")], origin: "device:mac" });
    await t.mutation(api.personal.apply, { secret, uid, ops: [page("wiki/notes/phone.md", "i1")], origin: "device:iphone-1" });
    await t.mutation(api.personal.apply, { secret, uid, ops: [page("wiki/overview.md", "s1")], origin: "server" });
    await t.mutation(api.personal.apply, { secret, uid, ops: [{ op: "delete", path: "wiki/notes/mac.md" }], origin: "device:mac" });

    const forPhone = await t.query(api.personal.changedSince, { secret, uid, since: 0, device: "device:iphone-1" });
    expect(forPhone.pages.map((p) => p.path)).toEqual(["wiki/overview.md"]);  // mac.md was written, then deleted
    expect(forPhone.deleted.map((d) => d.path)).toEqual(["wiki/notes/mac.md"]);
    const forMac = await t.query(api.personal.changedSince, { secret, uid, since: 0, device: "device:mac" });
    expect(forMac.pages.map((p) => p.path)).toEqual(["wiki/notes/phone.md", "wiki/overview.md"]);
    expect(forMac.deleted).toEqual([]);  // its own deletion

    // Written again: no longer deleted.
    await t.mutation(api.personal.apply, { secret, uid, ops: [page("wiki/notes/mac.md", "m2")], origin: "device:mac" });
    expect((await t.query(api.personal.changedSince, { secret, uid, since: 0, device: "device:iphone-1" })).deleted).toEqual([]);
    // Older builds without a device id: only the server's writes, as before.
    expect((await t.query(api.personal.changedSince, { secret, uid, since: 0 })).pages.map((p) => p.path)).toEqual(["wiki/overview.md"]);
  });

  it("is due only once the user opted in, with new phone input that has settled", async () => {
    const { t, uid } = await setup();
    await t.mutation(api.personal.apply, { secret, uid, ops: [page("wiki/notes/a.md", "p1")] });
    const now = Date.now();
    // Opt-in: not asked yet means off.
    expect(await t.query(api.users.get, { secret, uid })).toMatchObject({ consolidate: false, consolidateAsked: false });
    expect(await t.query(api.work.due, { secret, now: now + 120_000, quietMs: 60_000 })).toEqual([]);
    await t.mutation(api.users.setPrefs, { secret, uid, consolidate: true });
    expect(await t.query(api.users.get, { secret, uid })).toMatchObject({ consolidate: true, consolidateAsked: true });
    expect(await t.query(api.work.due, { secret, now, quietMs: 60_000 })).toEqual([]);
    expect(await t.query(api.work.due, { secret, now: now + 120_000, quietMs: 60_000 })).toEqual([{ uid, seq: 1 }]);

    await t.mutation(api.work.save, { secret, uid, done: ["n1"], lastSeq: 1, status: "ok", lint: { orphan: 2 }, now: now + 130_000 });
    expect(await t.query(api.work.due, { secret, now: now + 200_000, quietMs: 60_000 })).toEqual([]);
    const state = await t.query(api.work.get, { secret, uid });
    expect(state).toMatchObject({ done: ["n1"], lastSeq: 1, lastStatus: "ok" });
    expect(state!.lintHistory).toEqual([{ at: now + 130_000, counts: { orphan: 2 } }]);

    // A failed run is tried again after an hour, new notes or not (a fix on the person's side,
    // like signing Claude in again, shouldn't wait for their next note).
    await t.mutation(api.work.save, { secret, uid, done: ["n1"], lastSeq: 1, status: "failed", result: JSON.stringify({ error: "x" }), now: now + 210_000 });
    expect(await t.query(api.work.due, { secret, now: now + 210_000 + 59 * 60_000, quietMs: 60_000 })).toEqual([]);
    expect(await t.query(api.work.due, { secret, now: now + 210_000 + 60 * 60_000, quietMs: 60_000 })).toEqual([{ uid, seq: 1 }]);
    await t.mutation(api.work.save, { secret, uid, done: ["n1"], lastSeq: 1, status: "ok", now: now + 220_000 });

    // Server writes alone don't make a user due again (no phone input).
    await t.mutation(api.personal.apply, { secret, uid, ops: [page("wiki/overview.md", "s1")], origin: "server" });
    await t.mutation(api.work.save, { secret, uid, done: ["n1"], lastSeq: 2, status: "ok", now: now + 140_000 });
    expect(await t.query(api.work.due, { secret, now: now + 300_000, quietMs: 60_000 })).toEqual([]);

    await t.mutation(api.personal.apply, { secret, uid, ops: [page("wiki/notes/b.md", "p2")] });
    await t.mutation(api.users.setPrefs, { secret, uid, consolidate: false });
    expect(await t.query(api.users.get, { secret, uid })).toMatchObject({ consolidate: false });
    expect(await t.query(api.work.due, { secret, now: Date.now() + 120_000, quietMs: 60_000 })).toEqual([]);
  });
});

describe("teams managed from the app", () => {
  it("creates a team on a pool server, with the creator as owner", async () => {
    const { t, uid } = await setup();
    expect(await t.mutation(api.teams.createOwned, { secret, uid, name: "Ambient Artifacts", peopleSlug: "people/lena-vogel", now: 1 })).toEqual({ ok: false, error: "no_server" });
    await t.mutation(internal.teams.registerServer, { serverId: "srv-1", url: "https://t-pool-1.example.com/" });
    expect(await t.query(api.teams.freeServers, { secret })).toHaveLength(1);
    const made = await t.mutation(api.teams.createOwned, { secret, uid, name: "Ambient Artifacts", peopleSlug: "people/lena-vogel", now: 2 });
    expect(made).toMatchObject({ ok: true, team: { slug: "ambient-artifacts", name: "Ambient Artifacts", role: "owner", serverUrl: "https://t-pool-1.example.com" }, server: { serverId: "srv-1" } });
    expect(await t.query(api.teams.freeServers, { secret })).toHaveLength(0);
    expect((await t.query(api.teams.ofUser, { secret, uid })).map((x) => x.slug)).toEqual(["ambient-artifacts"]);
  });

  it("gives the server back when its claim fails", async () => {
    const { t, uid } = await setup();
    await t.mutation(internal.teams.registerServer, { serverId: "srv-1", url: "https://t-pool-1.example.com" });
    const made = await t.mutation(api.teams.createOwned, { secret, uid, name: "Acme", peopleSlug: "people/lena-vogel", now: 2 });
    if (!made.ok) throw new Error("not created");
    await t.mutation(api.teams.abandonCreate, { secret, teamId: made.team.id });
    expect(await t.query(api.teams.freeServers, { secret })).toHaveLength(1);
    expect(await t.query(api.teams.ofUser, { secret, uid })).toEqual([]);
  });

  it("keeps a server that says it's taken out of the pool, so it can't jam the next team", async () => {
    const { t, uid } = await setup();
    await t.mutation(internal.teams.registerServer, { serverId: "srv-1", url: "https://t-pool-1.example.com" });
    const made = await t.mutation(api.teams.createOwned, { secret, uid, name: "Acme", peopleSlug: "people/lena-vogel", now: 2 });
    if (!made.ok) throw new Error("not created");
    await t.mutation(api.teams.abandonCreate, { secret, teamId: made.team.id, release: false });
    expect(await t.query(api.teams.freeServers, { secret })).toHaveLength(0);
    expect(await t.query(api.teams.ofUser, { secret, uid })).toEqual([]);
    expect(await t.mutation(api.teams.createOwned, { secret, uid, name: "Acme", peopleSlug: "people/lena-vogel", now: 3 })).toEqual({ ok: false, error: "no_server" });
  });

  it("lets owners and admins invite and remove, and only the owner change roles", async () => {
    const { t, uid: owner } = await setup();
    await t.mutation(internal.teams.registerServer, { serverId: "srv-1", url: "https://t-pool-1.example.com" });
    await t.mutation(api.teams.createOwned, { secret, uid: owner, name: "Acme", peopleSlug: "people/lena-vogel", now: 2 });
    const add = async (sub: string, name: string, code: string) => {
      const u = await t.mutation(api.users.upsertApple, { secret, appleSub: sub, name, now: 3 });
      await t.mutation(api.teams.invite, { secret, uid: owner, slug: "acme", codeHash: code, uses: 1, days: 7, now: 3 });
      await t.mutation(api.teams.joinWithInvite, { secret, uid: u!.uid, codeHash: code, peopleSlug: `people/${sub}`, now: 4 });
      return u!.uid;
    };
    const ben = await add("ben", "Ben Koch", "c1");
    const cara = await add("cara", "Cara Lind", "c2");
    expect((await t.query(api.teams.members, { secret, uid: ben, slug: "acme" }))!.map((m) => [m.name, m.role])).toEqual([
      ["Lena Vogel", "owner"],
      ["Ben Koch", "member"],
      ["Cara Lind", "member"],
    ]);
    // A member can't invite or remove; the owner makes Ben an admin, who then can.
    expect(await t.mutation(api.teams.invite, { secret, uid: ben, slug: "acme", codeHash: "c3", uses: 1, days: 7, now: 5 })).toEqual({ ok: false, error: "forbidden" });
    expect(await t.mutation(api.teams.setRole, { secret, uid: ben, slug: "acme", target: cara, role: "admin" })).toEqual({ ok: false, error: "forbidden" });
    expect(await t.mutation(api.teams.setRole, { secret, uid: owner, slug: "acme", target: ben, role: "admin" })).toEqual({ ok: true });
    expect(await t.mutation(api.teams.removeMemberBy, { secret, uid: ben, slug: "acme", target: owner })).toEqual({ ok: false, error: "forbidden" });
    expect(await t.mutation(api.teams.removeMemberBy, { secret, uid: ben, slug: "acme", target: cara })).toEqual({ ok: true, invitesEnded: 0 });
    // The owner can't leave; others can.
    expect(await t.mutation(api.teams.leaveBySlug, { secret, uid: owner, slug: "acme" })).toEqual({ ok: false, error: "owner_cannot_leave" });
    expect(await t.mutation(api.teams.leaveBySlug, { secret, uid: ben, slug: "acme" })).toEqual({ ok: true });
    expect((await t.query(api.teams.members, { secret, uid: owner, slug: "acme" }))!.map((m) => m.name)).toEqual(["Lena Vogel"]);
    expect(await t.query(api.teams.members, { secret, uid: cara, slug: "acme" })).toBeNull();
  });

  it("holds a team to its free size until it's given seats", async () => {
    const { t, uid: owner } = await setup();
    await t.mutation(api.teams.createOwned, { secret, uid: owner, name: "Acme", peopleSlug: "people/lena-vogel", now: 2, pool: false });
    const user = async (sub: string) => (await t.mutation(api.users.upsertApple, { secret, appleSub: sub, name: sub, now: 3 }))!.uid;
    const invite = (codeHash: string, freeSeats?: number) => t.mutation(api.teams.invite, { secret, uid: owner, slug: "acme", codeHash, uses: 10, days: 7, now: 3, freeSeats });
    const join = async (uid: Awaited<ReturnType<typeof user>>, codeHash: string, freeSeats?: number) => t.mutation(api.teams.joinWithInvite, { secret, uid, codeHash, peopleSlug: "people/x", now: 4, freeSeats });
    const [ben, cara, dan, eve] = [await user("ben"), await user("cara"), await user("dan"), await user("eve")];
    // One seat free: the code works once. Two codes out: the second person is still turned away.
    expect(await invite("s1", 2)).toMatchObject({ ok: true, uses: 1 });
    expect(await invite("s2", 2)).toMatchObject({ ok: true, uses: 1 });
    expect(await join(ben, "s1", 2)).toMatchObject({ ok: true });
    expect(await join(cara, "s2", 2)).toEqual({ ok: false, error: "team_full", team: "Acme" });
    expect(await invite("s3", 2)).toEqual({ ok: false, error: "team_full" });
    // Seats, given after the call: the same code works again, up to the new size.
    expect(await t.mutation(api.admin.setSeats, { secret, slug: "acme", seats: 3 })).toEqual({ ok: true });
    expect(await join(cara, "s2", 2)).toMatchObject({ ok: true });
    expect(await invite("s4", 2)).toEqual({ ok: false, error: "team_full" });
    // Fewer seats than people: everyone stays, and opening the link again is still fine.
    expect(await t.mutation(api.admin.setSeats, { secret, slug: "acme", seats: null })).toEqual({ ok: true });
    expect(await t.query(api.teams.members, { secret, uid: owner, slug: "acme" })).toHaveLength(3);
    // No free size (self-hosted): no limit.
    expect(await invite("s5")).toMatchObject({ ok: true, uses: 10 });
    expect(await join(dan, "s5", 2)).toMatchObject({ ok: false, error: "team_full" });
    expect(await join(dan, "s5")).toMatchObject({ ok: true });
    expect(await join(dan, "s5", 2)).toMatchObject({ ok: true });
    expect(await join(eve, "s5")).toMatchObject({ ok: true });
    expect(await t.mutation(api.admin.setSeats, { secret, slug: "acme", seats: 0 })).toEqual({ ok: false, error: "bad_seats" });
    expect(await t.mutation(api.admin.setSeats, { secret, slug: "nope", seats: 3 })).toEqual({ ok: false, error: "no_team" });
  });

  it("lets nobody back in on invites from before a removal, or from someone who no longer manages the team", async () => {
    const { t, uid: owner } = await setup();
    await t.mutation(internal.teams.registerServer, { serverId: "srv-1", url: "https://t-pool-1.example.com" });
    const now = Date.now();
    await t.mutation(api.teams.createOwned, { secret, uid: owner, name: "Acme", peopleSlug: "people/lena-vogel", now });
    const account = async (sub: string) => (await t.mutation(api.users.upsertApple, { secret, appleSub: sub, name: sub, now }))!.uid;
    const invite = (uid: unknown, codeHash: string) => t.mutation(api.teams.invite, { secret, uid: uid as never, slug: "acme", codeHash, uses: 10, days: 7, now });
    const join = (uid: unknown, codeHash: string, peopleSlug = "people/x") => t.mutation(api.teams.joinWithInvite, { secret, uid: uid as never, codeHash, peopleSlug, now: now + 1 });
    const ben = await account("ben");
    await invite(owner, "o1");
    expect((await join(ben, "o1", "people/ben")).ok).toBe(true);
    await t.mutation(api.teams.setRole, { secret, uid: owner, slug: "acme", target: ben, role: "admin" });
    await invite(ben, "b1");

    // Ben is removed: his own codes and the owner's older one are ended, for any account of his.
    expect(await t.mutation(api.teams.removeMemberBy, { secret, uid: owner, slug: "acme", target: ben })).toEqual({ ok: true, invitesEnded: 2 });
    const ben2 = await account("ben-second-account");
    expect(await join(ben2, "b1")).toEqual({ ok: false, error: "invalid_code" });
    expect(await join(ben2, "o1")).toEqual({ ok: false, error: "invalid_code" });
    await new Promise((r) => setTimeout(r, 5));
    await invite(owner, "o2");
    expect((await join(ben2, "o2")).ok).toBe(true);

    // An admin's code stops working once they aren't one.
    const cara = await account("cara");
    expect((await join(cara, "o2", "people/cara")).ok).toBe(true);
    await t.mutation(api.teams.setRole, { secret, uid: owner, slug: "acme", target: cara, role: "admin" });
    await invite(cara, "c1");
    await t.mutation(api.teams.setRole, { secret, uid: owner, slug: "acme", target: cara, role: "member" });
    expect(await join(await account("dan"), "c1")).toEqual({ ok: false, error: "invalid_code" });

    // Someone who leaves keeps their people page: a later "Cara" gets another one.
    await t.mutation(api.teams.leaveBySlug, { secret, uid: cara, slug: "acme" });
    const other = await account("another-cara");
    const joined = await join(other, "o2", "people/cara");
    expect(joined.ok && joined.team.peopleSlug).toBe("people/cara-2");
    // And she gets her own back when she returns.
    const back = await join(cara, "o2", "people/cara");
    expect(back.ok && back.team.peopleSlug).toBe("people/cara");
  });
});

describe("team routines and secrets", () => {
  it("are changed only by someone who manages the team now, whatever the gateway passes", async () => {
    const { t, uid } = await setup();
    const teamId = await t.mutation(internal.teams.create, { slug: "crew", name: "Crew" });
    await t.run(async (ctx) => ctx.db.insert("members", { teamId, userId: uid as never, role: "member", peopleSlug: "people/lena", joinedAt: 0 }));
    const set = () => t.mutation(api.routines.setSecret, { secret, uid: uid as never, teamId, name: "TOKEN", valueIv: "iv", valueCt: "ct", now: 1 });
    expect(await set()).toEqual({ ok: false, error: "admins_only" });
    await t.run(async (ctx) => {
      const m = await ctx.db.query("members").withIndex("by_team", (q) => q.eq("teamId", teamId)).first();
      await ctx.db.patch(m!._id, { role: "admin" });
    });
    expect(await set()).toEqual({ ok: true, paused: [] });
  });
});

describe("voice fingerprints", () => {
  it("keep one per user, refused once the account is going away and deleted with it", async () => {
    const { t, uid } = await setup();
    const put = (n: number) => t.mutation(api.voices.put, { secret, uid: uid as never, model: "m1", iv: `iv${n}`, ciphertext: `ct${n}`, now: n });
    expect(await t.query(api.voices.get, { secret, uid: uid as never })).toBeNull();
    expect(await put(1)).toEqual({ ok: true });
    expect(await put(2)).toEqual({ ok: true });
    expect(await t.query(api.voices.get, { secret, uid: uid as never })).toEqual({ model: "m1", iv: "iv2", ciphertext: "ct2", updatedAt: 2 });
    expect(await t.mutation(api.voices.remove, { secret, uid: uid as never })).toEqual({ removed: 1 });
    expect(await t.mutation(api.voices.remove, { secret, uid: uid as never })).toEqual({ removed: 0 });

    await put(3);
    await t.mutation(api.users.beginDeletion, { secret, uid: uid as never, now: 4 });
    expect(await put(5)).toEqual({ ok: false });
    let done = false;
    while (!done) done = (await t.mutation(api.users.purgeBatch, { secret, uid: uid as never })).done;
    expect(await t.run(async (ctx) => ctx.db.query("voices").collect())).toEqual([]);
  });

  it("go to the members of an active team only, with their names and wrapped keys", async () => {
    const { t, uid: lena } = await setup();
    const user = async (sub: string, name: string) => (await t.mutation(api.users.upsertApple, { secret, appleSub: sub, name, now: 1 }))!.uid;
    const tom = await user("apple-tom", "Tom Brandt");
    const ida = await user("apple-ida", "Ida Kern");
    const ole = await user("apple-ole", "Ole Sand");
    const teamId = await t.mutation(internal.teams.create, { slug: "acme", name: "Acme" });
    for (const [n, u] of [lena, tom, ida, ole].entries()) {
      // Ole is in no team; Ida is in it without a voice.
      if (u !== ole) await t.run(async (ctx) => ctx.db.insert("members", { teamId, userId: u as never, role: n === 0 ? "owner" : "member", peopleSlug: `people/p${n}`, joinedAt: n }));
      await t.mutation(api.personal.putKeyIfAbsent, { secret, uid: u as never, masterKeyId: "mk", wrapped: `wrapped-${n}`, now: 1 });
      if (u !== ida) await t.mutation(api.voices.put, { secret, uid: u as never, model: "m1", iv: `iv${n}`, ciphertext: `ct${n}`, now: n });
    }
    const ofTeam = (uid: string, slug = "acme") => t.query(api.voices.ofTeam, { secret, uid: uid as never, slug });

    const all = await ofTeam(ida);
    expect(all?.map((v) => v.name)).toEqual(["Lena Vogel", "Tom Brandt"]);
    expect(all?.[1]).toEqual({ uid: tom, name: "Tom Brandt", model: "m1", iv: "iv1", ciphertext: "ct1", updatedAt: 1, key: { masterKeyId: "mk", wrapped: "wrapped-1" } });
    expect(await ofTeam(ole)).toBeNull();
    expect(await ofTeam(lena, "nope")).toBeNull();

    // A team that isn't active hands out nothing.
    await t.mutation(internal.teams.setStatus, { slug: "acme", status: "suspended" });
    expect(await ofTeam(lena)).toBeNull();
    await t.mutation(internal.teams.setStatus, { slug: "acme", status: "active" });

    // A disabled account's voice is left out; a removed member's goes, and they get none.
    await t.run(async (ctx) => ctx.db.patch(lena as never, { disabled: true }));
    expect((await ofTeam(tom))?.map((v) => v.name)).toEqual(["Tom Brandt"]);
    await t.run(async (ctx) => ctx.db.patch(lena as never, { disabled: undefined }));
    await t.mutation(internal.teams.removeMember, { slug: "acme", uid: tom as never });
    expect((await ofTeam(lena))?.map((v) => v.name)).toEqual(["Lena Vogel"]);
    expect(await ofTeam(tom)).toBeNull();
  });
});

describe("a personal wiki bigger than one Convex call reads", () => {
  it("is listed a part at a time, and pulled by a device a part at a time", async () => {
    const { t, uid } = await setup();
    // 15 transcripts of 600 KB (about 9 MB) and 3 small pages: more than one part holds.
    const big = "x".repeat(600_000);
    const ops = [
      ...Array.from({ length: 15 }, (_, i) => ({ op: "upsert" as const, path: `raw/2026/12/T${String(i).padStart(4, "0")}.md`, hash: `h${i}`, iv: "iv", ciphertext: big, updated: "2026-12-08" })),
      ...["a", "b", "c"].map((n) => ({ op: "upsert" as const, path: `wiki/topics/${n}.md`, hash: n, iv: "iv", ciphertext: "ct", updated: "2026-12-08" })),
    ];
    for (const o of ops) await t.mutation(api.personal.apply, { secret, uid, ops: [o], origin: "device:A" });
    const first = await t.query(api.personal.listPart, { secret, uid });
    expect(first.next).not.toBeNull();
    expect(first.pages.length).toBeLessThan(18);
    const second = await t.query(api.personal.listPart, { secret, uid, after: first.next! });
    expect(second.next).toBeNull();
    expect([...first.pages, ...second.pages].map((p) => p.path)).toEqual(ops.map((o) => o.path).sort());
    // Paths only: nothing of the pages' contents comes back.
    const bare = await t.query(api.personal.listPart, { secret, uid, contents: false });
    expect(bare.pages.every((p) => p.ciphertext === "")).toBe(true);
    // Another device pulling everything: a part, then the rest from where it stopped.
    const pull = await t.query(api.personal.changedSince, { secret, uid, since: 0, device: "device:B" });
    expect(pull.through).not.toBeNull();
    expect(pull.pages.length).toBeLessThan(18);
    const rest = await t.query(api.personal.changedSince, { secret, uid, since: pull.through!, device: "device:B" });
    expect(rest.through).toBeNull();
    expect(pull.pages.length + rest.pages.length).toBe(18);
  });
});
