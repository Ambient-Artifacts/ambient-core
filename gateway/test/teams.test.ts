// Teams managed from the app: create one (it claims a free pool server), invite people,
// change roles, remove someone, leave.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkHealth } from "../src/worker/health.ts";
import { appCall, INVITE, signIn, startStack, type Stack } from "./helpers.ts";

let s: Stack;
let owner: string;
let ownerUid: string;

beforeAll(async () => {
  // These tests are about Ambient's pool of hosted servers (self-hosting with spare servers); new
  // teams otherwise run on their own computer (team-computer.test.ts).
  process.env.BRAIN_TEAM_POOL = "true";
  s = await startStack();
  const signedIn = await signIn(s, "apple-owner", "Lena Vogel");
  owner = signedIn.access_token;
  ownerUid = signedIn.user.uid;
});
afterAll(() => {
  delete process.env.BRAIN_TEAM_POOL;
  s.close();
});

describe("teams from the app", () => {
  let code: string;
  let mayaUid: string;
  let maya: string;

  it("creates a team on the free pool server, which then serves it", async () => {
    const health = await checkHealth({ control: s.control, gatewayUrl: s.origin, unit: async () => ({ result: "success", lastRunAt: Date.now() }), poolInUse: true });
    expect(health.problems).toEqual([]);

    const made = await appCall(s, owner, "POST", "/v1/app/teams", { name: "Ambient Artifacts" });
    expect(made.status).toBe(200);
    expect(made.json.team).toMatchObject({ slug: "ambient-artifacts", name: "Ambient Artifacts", role: "owner", peopleSlug: "people/lena-vogel" });
    expect(JSON.parse(readFileSync(join(s.poolDir, "team.json"), "utf8"))).toMatchObject({ teamName: "Ambient Artifacts" });

    const me = await appCall(s, owner, "GET", "/v1/app/me");
    expect((me.json.teams as { slug: string }[]).map((t) => t.slug)).toContain("ambient-artifacts");
    // The claimed server answers team queries now.
    const q = await appCall(s, owner, "POST", "/v1/app/teams/ambient-artifacts/query", { op: "recent", limit: 5 });
    expect(q.status).toBe(200);
  });

  it("keeps a person to one team: a second is refused, with what to do", async () => {
    const again = await appCall(s, owner, "POST", "/v1/app/teams", { name: "Second Team" });
    expect(again.status).toBe(409);
    expect(again.json).toMatchObject({ error: "one_team" });
    expect(String(again.json.message)).toContain("You're in Ambient Artifacts already");
  });

  it("says so when the pool is empty, and the health check flags it", async () => {
    const other = (await signIn(s, "apple-second-owner", "Jonas Berg")).access_token;
    const again = await appCall(s, other, "POST", "/v1/app/teams", { name: "Second Team" });
    expect(again.status).toBe(503);
    expect(again.json.error).toBe("no_server");
    const health = await checkHealth({ control: s.control, gatewayUrl: s.origin, unit: async () => ({ result: "success", lastRunAt: Date.now() }), poolInUse: true });
    expect(health.problems.map((p) => p.key)).toContain("pool:empty");
  });

  it("invites someone, who joins as a member", async () => {
    const invite = await appCall(s, owner, "POST", "/v1/app/teams/ambient-artifacts/invites", { uses: 3 });
    expect(invite.status).toBe(200);
    code = invite.json.code as string;
    expect(code).toMatch(/^AMBI-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    const joined = await signIn(s, "apple-maya", "Maya Stein");
    maya = joined.access_token;
    mayaUid = joined.user.uid;
    // The team and who invites her, before she joins; looking joins nothing and uses nothing up.
    const look = (with_: string) => appCall(s, maya, "POST", "/v1/app/teams/join/preview", { code: with_ });
    expect(await look(code.toLowerCase())).toMatchObject({ status: 200, json: { team: { name: "Ambient Artifacts" }, invitedBy: "Lena Vogel", role: "member", joinedAt: null } });
    expect(await look("AMBI-XXXX-XXXX")).toMatchObject({ status: 400, json: { error: "invalid_code" } });
    expect((await appCall(s, maya, "GET", "/v1/app/me")).json.teams).toEqual([]);
    expect((await appCall(s, "", "POST", "/v1/app/teams/join/preview", { code })).status).toBe(401);
    const join = await appCall(s, maya, "POST", "/v1/app/teams/join", { code: code.toLowerCase() });
    expect(join.json.team).toMatchObject({ slug: "ambient-artifacts", role: "member" });

    const list = await appCall(s, maya, "GET", "/v1/app/teams/ambient-artifacts/members");
    expect((list.json.members as { name: string; role: string }[]).map((m) => [m.name, m.role])).toEqual([
      ["Lena Vogel", "owner"],
      ["Maya Stein", "member"],
    ]);
    // Opened again, the invite says since when she's in.
    const since = (list.json.members as { name: string; joinedAt: number }[]).find((m) => m.name === "Maya Stein")!.joinedAt;
    expect((await look(code)).json.joinedAt).toBe(since);
  });

  it("only owners and admins invite; only the owner changes roles", async () => {
    expect((await appCall(s, maya, "POST", "/v1/app/teams/ambient-artifacts/invites", {})).status).toBe(403);
    expect((await appCall(s, maya, "POST", `/v1/app/teams/ambient-artifacts/members/${ownerUid}/role`, { role: "member" })).status).toBe(403);
    expect((await appCall(s, owner, "POST", `/v1/app/teams/ambient-artifacts/members/${mayaUid}/role`, { role: "admin" })).status).toBe(204);
    expect((await appCall(s, maya, "POST", "/v1/app/teams/ambient-artifacts/invites", {})).status).toBe(200);
    // An admin can't remove the owner; nobody can be removed with a made-up id.
    expect((await appCall(s, maya, "DELETE", `/v1/app/teams/ambient-artifacts/members/${ownerUid}`)).status).toBe(403);
    expect((await appCall(s, owner, "DELETE", "/v1/app/teams/ambient-artifacts/members/not-an-id")).status).toBe(403);
  });

  it("the owner can't leave; a member can, and loses access", async () => {
    const stay = await appCall(s, owner, "POST", "/v1/app/teams/ambient-artifacts/leave");
    expect(stay.status).toBe(400);
    expect(stay.json.error).toBe("owner_cannot_leave");
    expect((await appCall(s, maya, "POST", "/v1/app/teams/ambient-artifacts/leave")).status).toBe(204);
    expect((await appCall(s, maya, "GET", "/v1/app/teams/ambient-artifacts/members")).status).toBe(403);
  });

  it("the owner removes someone", async () => {
    const again = await appCall(s, maya, "POST", "/v1/app/teams/join", { code });
    expect(again.status).toBe(200);
    expect((await appCall(s, owner, "DELETE", `/v1/app/teams/ambient-artifacts/members/${mayaUid}`)).status).toBe(204);
    const list = await appCall(s, owner, "GET", "/v1/app/teams/ambient-artifacts/members");
    expect((list.json.members as unknown[]).length).toBe(1);

    // The code she kept (it has a use left) doesn't bring her back; a new invite does.
    const back = await appCall(s, maya, "POST", "/v1/app/teams/join", { code });
    expect(back.json.error).toBe("invalid_code");
    expect((await appCall(s, maya, "POST", "/v1/app/teams/join/preview", { code })).json).toEqual({ error: "invalid_code" });
    const fresh = String((await appCall(s, owner, "POST", "/v1/app/teams/ambient-artifacts/invites", {})).json.code);
    expect((await appCall(s, maya, "POST", "/v1/app/teams/join", { code: fresh })).json.team).toMatchObject({ slug: "ambient-artifacts", role: "member" });
  });

  it("stores invite codes keyed, never as a plain hash someone with the database could reverse", async () => {
    const rows = await s.t.run(async (ctx) => ctx.db.query("invites").collect());
    const made = rows.filter((r) => r.codeHash.startsWith("h1:"));
    expect(made.length).toBeGreaterThanOrEqual(2);
  });
});

describe("one team per person", () => {
  it("joining another team is refused; joining your own again is fine", async () => {
    // The owner is in Ambient Artifacts; ACME's invite is for another team.
    const other = await appCall(s, owner, "POST", "/v1/app/teams/join", { code: INVITE });
    expect(other.status).toBe(409);
    expect(other.json).toMatchObject({ error: "one_team" });
    // Looking at the invite refuses the same way.
    expect(await appCall(s, owner, "POST", "/v1/app/teams/join/preview", { code: INVITE })).toEqual(other);
    const fresh = (await signIn(s, "apple-one-team", "Ida Kern")).access_token;
    // ACME's invite was made by us, not by anyone in the app.
    expect((await appCall(s, fresh, "POST", "/v1/app/teams/join/preview", { code: INVITE })).json).toMatchObject({ invitedBy: null, role: "member" });
    expect((await appCall(s, fresh, "POST", "/v1/app/teams/join", { code: INVITE })).status).toBe(200);
    expect((await appCall(s, fresh, "POST", "/v1/app/teams/join", { code: INVITE })).status).toBe(200);
    expect((await appCall(s, fresh, "POST", "/v1/app/teams", { name: "Ida's Team" })).json).toMatchObject({ error: "one_team" });
  });
});
