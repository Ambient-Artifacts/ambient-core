// Deleting an account takes everything of the person's with it (control/convex/lib/account.ts says
// what, table by table), whatever a run still going writes afterwards, and without waiting for
// services that don't answer. And the one-time cleanup for accounts deleted before that was so.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { api, internal } from "@brain/control/api";
import { ACCOUNT_DATA } from "../../control/convex/lib/account.js";
import schema from "../../control/convex/schema.js";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { endOutsideAccess } from "../src/account-goodbye.ts";
import { TeamLink } from "../src/teams.ts";
import { checkHealth } from "../src/worker/health.ts";
import { appCall, signIn, startStack, type AppSession, type Stack } from "./helpers.ts";

let s: Stack;
beforeAll(async () => {
  s = await startStack();
});
afterAll(() => s.close());

const TABLES = Object.keys(schema.tables) as (keyof typeof ACCOUNT_DATA)[];
type Rows = Record<string, Record<string, unknown>[]>;

/** Every row of every table that names `uid`, or a bot of theirs. */
const rowsOf = (uid: string, bots: string[]): Promise<Rows> =>
  s.t.run(async (ctx) => {
    const out: Rows = {};
    for (const table of TABLES) {
      const rows = (await ctx.db.query(table).collect()) as Record<string, unknown>[];
      const mine = rows.filter((r) => [uid, ...bots].some((id) => JSON.stringify(r).includes(id)));
      if (mine.length) out[table] = mine;
    }
    return out;
  });

/** A row of the person's in every table that can hold one. */
async function fill(uid: string): Promise<{ bots: string[]; files: string[] }> {
  return s.t.run(async (ctx) => {
    const db = ctx.db as unknown as { insert: (table: string, row: Record<string, unknown>) => Promise<string> };
    const at = Date.now();
    const sealed = { iv: "iv", ct: "ct" };
    const mine = { ownerKind: "user", ownerId: uid };
    const file = async () => ctx.storage.store(new Blob(["sealed"]));
    const files = [await file(), await file()];
    const team = await db.insert("teams", { slug: `t-${uid.slice(-6)}`, name: "T", status: "active", createdAt: at });
    await db.insert("members", { teamId: team, userId: uid, role: "member", peopleSlug: "people/x", joinedAt: at });
    await db.insert("repos", { userId: uid, url: "https://git.example.com/x.git", branch: "main", tokenIv: "iv", tokenCt: "ct", status: "ok", createdAt: at });
    await db.insert("personalWork", { userId: uid, done: [], lastSeq: 0, lastRunAt: at, lastStatus: "ok", lintHistory: [] });
    await db.insert("voices", { userId: uid, model: "m", iv: "iv", ciphertext: "ct", updatedAt: at });
    await db.insert("personalPages", { userId: uid, path: "people/x", hash: "h", iv: "iv", ciphertext: "ct", updated: "2026-12-28", seq: 1 });
    await db.insert("personalTombstones", { userId: uid, path: "people/y", seq: 2, origin: "server", at });
    await db.insert("sessionInbox", { userId: uid, sessionId: "s1", iv: "iv", ciphertext: "ct", receivedAt: at, attempts: 0, leaseUntil: 0 });
    await db.insert("sessionNotes", { userId: uid, sessionId: "s1", noteId: "n1", path: "notes/x", title: "T", tool: "claude", createdAt: at, updatedAt: at });
    await db.insert("pairingCodes", { userId: uid, codeHash: `h-${uid}`, expiresAt: at });
    await db.insert("pushDevices", { userId: uid, token: `p-${uid}`, sandbox: false, platform: "ios", updatedAt: at });
    await db.insert("widgetDevices", { userId: uid, token: `w-${uid}`, sandbox: false, updatedAt: at });
    await db.insert("widgetReloads", { userId: uid, urgent: "", news: "", sentAt: at });
    await db.insert("appSessions", { userId: uid, tokenHash: `a-${uid}`, deviceName: "iPhone", expiresAt: at, createdAt: at });
    await db.insert("pats", { userId: uid, hash: `pat-${uid}`, scopes: [], resourceKind: "personal", label: "Claude", createdAt: at });
    const host = await db.insert("routineHosts", { userId: uid, name: "Laptop", createdAt: at });
    const loop = { promptIv: "iv", promptCt: "ct", schedule: { every: "day", time: "09:00", timezone: "Europe/Vienna" }, enabled: true, source: "app", createdAt: at, updatedAt: at };
    const bot = await db.insert("routines", { userId: uid, name: "Chatty", hostId: host, ...loop });
    const run = await db.insert("routineRuns", { routineId: bot, userId: uid, hostId: host, trigger: "manual", status: "succeeded", startedAt: at });
    const message = await db.insert("botMessages", { routineId: bot, role: "bot", kind: "question", ...sealed, runId: run, createdAt: at });
    await db.insert("botWakes", { routineId: bot, at, ...sealed, status: "pending", createdAt: at });
    await db.insert("botAsks", { fromId: bot, toId: bot, fromRunId: run, chain: String(run), hash: "h", status: "queued", createdAt: at, expiresAt: at });
    await db.insert("botHandovers", { fromId: bot, toId: bot, fromRunId: run, chain: String(run), hash: "h", status: "given", ...sealed, createdAt: at, expiresAt: at });
    await db.insert("botPersonAsks", { fromId: bot, toUid: uid, fromRunId: run, chain: String(run), hash: "h", status: "answered", ...sealed, createdAt: at, expiresAt: at });
    // They also read a team's bot, which stays the team's.
    const other = await signedTeamBot(db, team, loop);
    await db.insert("botReads", { routineId: other, userId: uid, at });
    await db.insert("githubApps", { key: `own-${uid}`, role: "bot", slug: "x", appId: "1", name: "X", account: "x", hookId: `k-${uid}`, routineId: bot, keyIv: "iv", keyCt: "ct", secretIv: "iv", secretCt: "ct", createdAt: at });
    await db.insert("approvals", { hostId: host, uid, ...sealed, status: "pending", createdAt: at, expiresAt: at });
    await db.insert("turns", { kind: "amb", ...mine, ...sealed, attempts: 0, createdAt: at });
    await db.insert("sessionBackups", { ...mine, lane: "main", session: "s", storageId: files[0], iv: "iv", size: 6, updatedAt: at });
    await db.insert("attachments", { userId: uid, routineId: bot, storageId: files[1], iv: "iv", metaIv: "iv", metaCt: "ct", size: 6, createdAt: at });
    await db.insert("ambientChat", { userId: uid, role: "user", ...sealed, createdAt: at });
    await db.insert("decisions", { userId: uid, routineId: bot, questionId: message, ...sealed, status: "open", urgent: false, createdAt: at });
    await db.insert("ambientState", { userId: uid, lastBeatAt: at, day: "", sentToday: 0, seen: [] });
    // More than one page of folder files, old versions among them.
    for (let i = 0; i < 120; i++) await db.insert("records", { ...mine, kind: "folder", key: `f${i >> 1}`, version: (i % 2) + 1, latest: i % 2 === 1, ...sealed, size: 2, byKind: "bot", createdAt: at });
    await db.insert("routineSecrets", { userId: uid, name: "GH_TOKEN", valueIv: "iv", valueCt: "ct", updatedBy: uid, updatedAt: at });
    await db.insert("oauth", { model: "Grant", key: `g-${uid}`, payload: "sealed", accountId: uid, expiresAt: at + 3_600_000 });
    return { bots: [bot], files };
  });
}

async function signedTeamBot(db: { insert: (table: string, row: Record<string, unknown>) => Promise<string> }, team: string, loop: Record<string, unknown>): Promise<string> {
  const someone = await db.insert("users", { name: "Someone Else", personalSeq: 0, createdAt: Date.now() });
  await db.insert("members", { teamId: team, userId: someone, role: "owner", peopleSlug: "people/someone", joinedAt: Date.now() });
  return db.insert("routines", { userId: someone, teamId: team, name: "Team bot", ...loop });
}

const key = (who: AppSession) => s.t.mutation(api.personal.putKeyIfAbsent, { secret: process.env.BRAIN_SERVICE_SECRET!, uid: who.user.uid as never, masterKeyId: "m", wrapped: "w", now: Date.now() });
const stored = (files: string[]) => s.t.run(async (ctx) => (await Promise.all(files.map((f) => ctx.storage.get(f as never)))).filter(Boolean).length);

describe("deleting an account", () => {
  it("leaves no row of the person's in any table, and nobody else's is touched", async () => {
    const gone = await signIn(s, "apple-all-gone", "Gerda Gone");
    const stays = await signIn(s, "apple-all-stays", "Stefan Stays");
    const uid = gone.user.uid;
    await key(gone);
    await key(stays);
    const mine = await fill(uid);
    const his = await fill(stays.user.uid);

    // A table with a person's rows that this test doesn't fill would pass unseen.
    const deleted = TABLES.filter((t) => ACCOUNT_DATA[t] === "deleted").sort();
    const before = await rowsOf(uid, mine.bots);
    expect(Object.keys(before).sort()).toEqual(deleted);
    const hisBefore = await rowsOf(stays.user.uid, his.bots);

    const del = await appCall(s, gone.access_token, "DELETE", "/v1/app/me", {});
    expect(del.json).toMatchObject({ deleted: true, unfinished: [] });

    // Only what lib/account.ts says stays: their page's name in the team's wiki stays taken.
    expect(Object.keys(await rowsOf(uid, mine.bots))).toEqual(["removals"]);
    expect(await stored(mine.files)).toBe(0);
    expect(await rowsOf(stays.user.uid, his.bots)).toEqual(hisBefore);
    expect(await stored(his.files)).toBe(2);
  });

  it("keeps nothing a run or an answer still going writes afterwards", async () => {
    const who = await signIn(s, "apple-late", "Lara Late");
    const uid = who.user.uid as never;
    const base = { secret: process.env.BRAIN_SERVICE_SECRET!, now: Date.now() };
    expect((await appCall(s, who.access_token, "DELETE", "/v1/app/me", {})).json.deleted).toBe(true);
    const mine = { ownerKind: "user" as const, ownerId: String(uid) };
    await expect(s.t.mutation(api.records.put, { ...base, ...mine, kind: "folder", key: "memory.md", iv: "iv", ct: "ct", size: 2, byKind: "bot", keep: 1 })).rejects.toThrow("deleted");
    await expect(s.t.mutation(api.turns.enqueue, { ...base, ...mine, kind: "amb", iv: "iv", ct: "ct" })).rejects.toThrow("deleted");
    await expect(s.t.action(api.sessionBackups.put, { ...base, ...mine, lane: "main", session: "s", iv: "iv", data: "eA==", size: 1 })).rejects.toThrow("deleted");
    await expect(s.t.mutation(api.personal.putKeyIfAbsent, { ...base, uid, masterKeyId: "m", wrapped: "w" })).rejects.toThrow("deleted");
    expect(await rowsOf(String(uid), [])).toEqual({});
  });
});

/** A team only `uid` is in, with a row in every table that can hold a team's, and someone who left it. */
async function fillTeam(uid: string, slug: string, serverUrl?: string) {
  return s.t.run(async (ctx) => {
    const db = ctx.db as unknown as { insert: (table: string, row: Record<string, unknown>) => Promise<string> };
    const at = Date.now();
    const sealed = { iv: "iv", ct: "ct" };
    const files = [await ctx.storage.store(new Blob(["sealed"])), await ctx.storage.store(new Blob(["sealed"]))];
    const team = await db.insert("teams", { slug, name: "Solo", status: "active", ...(serverUrl ? { serverUrl } : {}), createdAt: at });
    const mine = { ownerKind: "team", ownerId: team };
    await db.insert("members", { teamId: team, userId: uid, role: "owner", peopleSlug: "people/solo", joinedAt: at });
    await db.insert("teamKeys", { teamId: team, masterKeyId: "m", wrapped: "w", createdAt: at });
    await db.insert("revisions", { key: `team:${team}`, rev: 3, updatedAt: at });
    await db.insert("invites", { teamId: team, codeHash: `i-${team}`, role: "member", usesLeft: 5, expiresAt: at + 3_600_000, createdAt: at, createdBy: uid });
    const left = await db.insert("users", { name: "Lena Left", personalSeq: 0, createdAt: at });
    await db.insert("removals", { teamId: team, userId: left, at, peopleSlug: "people/lena" });
    const host = await db.insert("routineHosts", { teamId: team, name: "Team server", tokenHash: `t-${team}`, createdAt: at });
    const loop = { promptIv: "iv", promptCt: "ct", schedule: { every: "day", time: "09:00", timezone: "Europe/Vienna" }, enabled: true, source: "app", createdAt: at, updatedAt: at };
    const bot = await db.insert("routines", { userId: left, teamId: team, name: "Team bot", hostId: host, ...loop });
    // Lena's own bot ran on the team's computer: hers, and it stays.
    const hers = await db.insert("routines", { userId: left, name: "Her bot", hostId: host, ...loop });
    const run = await db.insert("routineRuns", { routineId: bot, userId: left, hostId: host, trigger: "manual", status: "succeeded", startedAt: at });
    // More than a batch of messages.
    for (let i = 0; i < 230; i++) await db.insert("botMessages", { routineId: bot, teamId: team, role: "bot", kind: "question", ...sealed, runId: run, createdAt: at + i });
    await db.insert("botWakes", { routineId: bot, teamId: team, at, ...sealed, status: "pending", createdAt: at });
    await db.insert("botAsks", { fromId: bot, toId: bot, fromRunId: run, chain: String(run), hash: "h", status: "queued", createdAt: at, expiresAt: at });
    await db.insert("botHandovers", { fromId: bot, toId: bot, fromRunId: run, chain: String(run), hash: "h", status: "given", ...sealed, createdAt: at, expiresAt: at });
    await db.insert("botPersonAsks", { fromId: bot, toUid: uid, fromRunId: run, chain: String(run), hash: "h", status: "answered", ...sealed, createdAt: at, expiresAt: at });
    await db.insert("botReads", { routineId: bot, userId: left, at });
    await db.insert("githubApps", { key: `own-${team}`, role: "bot", slug: "x", appId: "1", name: "X", account: "x", hookId: `k-${team}`, routineId: bot, keyIv: "iv", keyCt: "ct", secretIv: "iv", secretCt: "ct", createdAt: at });
    await db.insert("approvals", { hostId: host, uid: left, ...sealed, status: "pending", createdAt: at, expiresAt: at });
    await db.insert("attachments", { teamId: team, routineId: bot, storageId: files[0], iv: "iv", metaIv: "iv", metaCt: "ct", size: 6, createdAt: at });
    await db.insert("sessionBackups", { ...mine, lane: "main", session: "s", storageId: files[1], iv: "iv", size: 6, updatedAt: at });
    await db.insert("turns", { kind: "amb", ...mine, ...sealed, attempts: 0, createdAt: at });
    for (let i = 0; i < 60; i++) await db.insert("records", { ...mine, kind: "folder", key: `f${i}`, version: 1, latest: true, ...sealed, size: 2, byKind: "bot", createdAt: at });
    await db.insert("routineSecrets", { teamId: team, name: "GH_TOKEN", valueIv: "iv", valueCt: "ct", updatedBy: uid, updatedAt: at });
    return { team, bot, host, hers, files, left };
  });
}

const base = () => ({ secret: process.env.BRAIN_SERVICE_SECRET!, now: Date.now() });

/** Stands in for a hosted team server; `up` false: it answers 500. */
async function hosted() {
  const calls: string[] = [];
  const state = { up: true, erased: false };
  const server: Server = createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    if (!state.up) return void res.writeHead(500).end();
    if (req.method === "DELETE" && !state.erased) {
      state.erased = true;
      return void res.writeHead(204).end();
    }
    if (req.url === "/health") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(state.erased ? { status: "ok", claimed: false } : { status: "ok" }));
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls, state, close: () => server.close() };
}

describe("a team nobody else is in", () => {
  it("goes with the account: every row, its files, its server's data", async () => {
    const who = await signIn(s, "apple-solo", "Sola Solo");
    const srv = await hosted();
    const t = await fillTeam(who.user.uid, "solo-gone", srv.url);
    const before = Object.keys(await rowsOf(t.team, [t.bot])).sort();
    // Every table whose rows can be a team's, so a new one is noticed here.
    const canHoldTeams = TABLES.filter((table) => /"(teamId|ownerKind)"/.test(JSON.stringify((schema.tables[table] as unknown as { validator: { fields: object } }).validator.fields, (_k, v) => v)) || ["revisions", "teams", "botReads", "githubApps", "routineRuns"].includes(table));
    expect(canHoldTeams.filter((table) => !before.includes(table)).sort()).toEqual(["pats", "sessionNotes", "teamServers"]);

    const del = await appCall(s, who.access_token, "DELETE", "/v1/app/me", {});
    expect(del.json).toMatchObject({ deleted: true, unfinished: [], teams: [{ slug: "solo-gone", outcome: "canceled" }] });
    expect(srv.calls).toEqual(["DELETE /v1/team"]);

    // Only the note of which machine to take down; Lena's own bot lives on, without that computer.
    expect(Object.keys(await rowsOf(t.team, [t.bot, t.host]))).toEqual(["teamServers"]);
    expect(await stored(t.files)).toBe(0);
    expect(await s.t.run(async (ctx) => (await ctx.db.get(t.hers as never)) as { name: string; hostId?: string } | null)).toMatchObject({ name: "Her bot" });
    expect(await s.t.query(api.teams.retiredServers, { secret: base().secret })).toMatchObject([{ teamId: t.team, erased: true }]);

    // Nothing written late is kept, and the machine isn't given to a new team.
    const mine = { ownerKind: "team" as const, ownerId: t.team };
    await expect(s.t.mutation(api.records.put, { ...base(), ...mine, kind: "folder", key: "memory.md", iv: "iv", ct: "ct", size: 2, byKind: "bot", keep: 1 })).rejects.toThrow("deleted");
    await expect(s.t.mutation(api.turns.enqueue, { ...base(), ...mine, kind: "amb", iv: "iv", ct: "ct" })).rejects.toThrow("deleted");
    expect((await s.t.query(api.teams.freeServers, { secret: base().secret })).map((f) => f.url)).not.toContain(srv.url);

    // Once it's taken down, staff forget it.
    const { serverId } = (await s.t.query(api.teams.retiredServers, { secret: base().secret }))[0]!;
    await s.t.mutation(internal.teams.removeServer, { serverId });
    expect(await rowsOf(t.team, [t.bot, t.host])).toEqual({});
    srv.close();
  });

  it("is deleted when its server is off; the health check has it erased later", async () => {
    const who = await signIn(s, "apple-solo-off", "Otto Off");
    const srv = await hosted();
    srv.state.up = false;
    const t = await fillTeam(who.user.uid, "solo-off", srv.url);
    const del = await appCall(s, who.access_token, "DELETE", "/v1/app/me", {});
    expect(del.json).toMatchObject({ deleted: true, unfinished: ["team:server"] });
    expect(Object.keys(await rowsOf(t.team, [t.bot]))).toEqual(["teamServers"]);

    const link = new TeamLink(s.origin, s.config.signingKeys[0]!);
    const check = async () => (await checkHealth({ control: s.control, gatewayUrl: s.origin, eraseTeam: (team) => link.erase(team) })).problems.filter((p) => p.key.startsWith("retired:")).map((p) => p.key);
    const id = `retired:team-${t.team}`;
    expect(await check()).toEqual([`${id}:data`]);
    // Erased, but the answer got lost: its health says it's empty.
    srv.state.up = true;
    srv.state.erased = true;
    expect(await check()).toEqual([id]);
    const asked = srv.calls.length;
    expect(await check()).toEqual([id]);
    expect(srv.calls.length).toBe(asked);
    srv.close();
  });

  it("can't be joined once it's closing, and a team with someone else in it is never touched", async () => {
    const who = await signIn(s, "apple-solo-join", "Jana Join");
    const late = await signIn(s, "apple-solo-joiner", "Joe Joiner");
    const own = await fillTeam(who.user.uid, "solo-join");
    const srv = await hosted();
    const shared = await fillTeam(who.user.uid, "shared", srv.url);
    const invite = (team: string) => s.t.mutation(api.teams.joinWithInvite, { ...base(), uid: late.user.uid as never, codeHash: `i-${team}`, peopleSlug: "people/joe" });
    expect((await invite(shared.team)).ok).toBe(true);

    expect((await s.t.mutation(api.users.closeOwnTeams, { secret: base().secret, uid: who.user.uid as never })).map((t) => t.slug)).toEqual(["solo-join"]);
    expect(await invite(own.team)).toMatchObject({ ok: false, error: "team_unavailable" });

    const before = await rowsOf(shared.team, [shared.bot]);
    const del = await appCall(s, who.access_token, "DELETE", "/v1/app/me", {});
    expect(del.json.teams).toEqual(expect.arrayContaining([{ slug: "solo-join", outcome: "canceled" }, { slug: "shared", outcome: "handed_over" }]));
    expect(await rowsOf(own.team, [own.bot])).toEqual({});
    const after = await rowsOf(shared.team, [shared.bot]);
    for (const table of ["botMessages", "records", "teamKeys", "sessionBackups", "routines", "routineSecrets"]) expect(after[table]).toEqual(before[table]);
    expect(await stored(shared.files)).toBe(2);
    expect(srv.calls).toEqual([]);
    srv.close();
  });

  it("on its own computer: the files there stay, nobody asks for them to be erased", async () => {
    const asked: string[] = [];
    const link = new TeamLink(s.origin, s.config.signingKeys[0]!, async (url) => (asked.push(String(url)), new Response(null, { status: 204 })));
    expect(await link.erase({ id: "t1", slug: "x", serverUrl: "computer://h1" })).toBe(true);
    expect(asked).toEqual([]);
  });
});

describe("ending access elsewhere", () => {
  it("ends a team's connections too, named as the team's", async () => {
    const left: unknown[] = [];
    const leave = async (o: unknown) => (left.push(o), true);
    const folders = { mcp: { leave }, slack: { leave: async (o: { kind: string }) => o.kind === "user" } };
    expect(await endOutsideAccess(folders as never, "u1", [{ id: "t1", slug: "x", erase: async () => false }])).toEqual(["team:slack", "team:server"]);
    expect(left).toEqual([{ kind: "user", uid: "u1" }, { kind: "team", teamId: "t1" }]);
  });

  it("names what failed or didn't answer in time, and doesn't wait for it", async () => {
    const folders = {
      imessage: { disconnect: async () => true },
      mcp: { leave: () => new Promise<boolean>(() => undefined) },
      githubApp: { leave: async () => false },
      slack: { leave: async () => Promise.reject(new Error("unreachable")) },
    };
    const from = Date.now();
    expect(await endOutsideAccess(folders as never, "u1", [], 50)).toEqual(["connections", "github", "slack"]);
    expect(Date.now() - from).toBeLessThan(2_000);
    expect(await endOutsideAccess(undefined, "u1")).toEqual([]);
  });
});

describe("what earlier deletions left behind", () => {
  it("is counted first, and deleted only when asked; living accounts keep theirs", async () => {
    const old = await signIn(s, "apple-old-gone", "Otto Old");
    const uid = old.user.uid;
    const mine = await fill(uid);
    const point = Buffer.from(JSON.stringify({ u: uid })).toString("base64url");
    await s.t.run(async (ctx) => {
      await ctx.db.insert("records", { ownerKind: "team", ownerId: "_imessage", kind: "imessage:contact", key: "k", version: 1, latest: true, iv: "-", ct: point, size: 1, byKind: "user", createdAt: 1 });
      // As it was: the account and the bot went, the rest stayed.
      await ctx.db.delete(mine.bots[0] as never);
      await ctx.db.delete(uid as never);
    });
    const stays = (await s.t.run(async (ctx) => (await ctx.db.query("users").collect()).find((u) => u.name === "Stefan Stays")!))._id;
    const hisBefore = await rowsOf(stays, []);

    const counted = await s.t.action(internal.leftovers.clean, {});
    expect(counted).toMatchObject({ removed: false, found: { ambientChat: 1, decisions: 1, approvals: 1, records: 121, sessionBackups: 1, turns: 1, attachments: 1, botMessages: 1, botWakes: 1, botAsks: 1, botHandovers: 1, botPersonAsks: 1, githubApps: 1 } });
    expect(await stored(mine.files)).toBe(2);

    expect(await s.t.action(internal.leftovers.clean, { remove: true })).toEqual({ ...counted, removed: true });
    expect(await stored(mine.files)).toBe(0);
    expect(Object.values((await s.t.action(internal.leftovers.clean, {})).found).every((n) => n === 0)).toBe(true);
    expect(await rowsOf(stays, [])).toEqual(hisBefore);
  });
});
