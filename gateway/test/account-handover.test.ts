// Someone deletes their account and their team, with others in it, stays (docs/bots.md, "Every
// computer has a person"): it passes on, its new owner is told, and when it ran on the leaver's own
// computer, that either stays as the team's own or goes, and then another computer takes over.
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PushMessage } from "../src/push.ts";
import { handoverText } from "../src/team-handover.ts";
import { appCall, signIn, startStack, type AppSession, type Stack } from "./helpers.ts";

const bundle = Buffer.from("// the team's brain\n");
const sha256 = createHash("sha256").update(bundle).digest("hex");
const weekly = { every: "week", days: ["mon"], time: "08:31", timezone: "Europe/Vienna" };
const HOST = { isolation: "host", secrets: null };
const info = { hostname: "studio-mini", os: "Linux 6.8", runner: "0.21.0", claude: "2.1.326 (Claude Code)" };
const PLAN = `sk-ant-oat01-${"s".repeat(40)}`;

let s: Stack;
const pushes: { token: string; message: PushMessage }[] = [];
beforeAll(async () => {
  s = await startStack({ teamBundle: async () => ({ source: bundle, version: "test-1", sha256 }), push: async (device, message) => (pushes.push({ token: device.token, message }), "sent" as const) });
});
afterAll(() => s.close());

const host = async (token: string, method: string, path: string, body?: unknown) => {
  const res = await fetch(`${s.origin}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await res.text();
  return { status: res.status, json: t ? (JSON.parse(t) as any) : {} };
};
/** A sync from a computer whose team brain answers (or doesn't run yet). */
const sync = (token: string, ok?: boolean) => host(token, "POST", "/v1/host/sync", { info: { ...info, ...(ok ? { teamBrain: { version: "test-1", ok } } : {}) } });
const connect = async (who: AppSession, name: string, team?: string) => {
  const added = await appCall(s, who.access_token, "POST", "/v1/app/computers", { name, ...(team ? { team } : {}) });
  expect(added.status, JSON.stringify(added.json)).toBe(200);
  const setup = await host("", "POST", "/v1/host/setup", { code: String(added.json.code), info });
  return { token: String(setup.json.token), id: String(setup.json.computer.id) };
};
const call = async (who: AppSession, method: string, path: string, body?: unknown) => (await appCall(s, who.access_token, method, path, body)).json as any;
const row = (id: string) => s.t.run(async (ctx) => (await ctx.db.get(id as never)) as Record<string, any> | null);
const team = async (who: AppSession, slug: string) => (await call(who, "GET", "/v1/app/me")).teams.find((t: { slug: string }) => t.slug === slug);

/** Lena's team on her own computer, with its wiki there, and Ben (admin) and Mia (member) in it. */
async function studio(key: string) {
  const [lena, mia, ben] = [await signIn(s, `apple-lena-${key}`, "Lena Vogel"), await signIn(s, `apple-mia-${key}`, "Mia Berg"), await signIn(s, `apple-ben-${key}`, "Ben Weiss")];
  const computer = await connect(lena, "Lena mini");
  expect((await host(computer.token, "POST", "/v1/host/claude", { kind: "plan", token: PLAN })).status).toBe(204);
  const slug = String((await call(lena, "POST", "/v1/app/teams", { name: `Studio ${key}` })).team.slug);
  await sync(computer.token, true);
  expect(await team(lena, slug)).toMatchObject({ server: "computer" });
  for (const [who, role] of [[mia, "member"], [ben, "admin"]] as const) {
    const { code } = await call(lena, "POST", `/v1/app/teams/${slug}/invites`, { role });
    await call(who, "POST", "/v1/app/teams/join", { code });
  }
  const device = createHash("sha256").update(key).digest("hex");
  expect((await appCall(s, ben.access_token, "PUT", "/v1/app/push-device", { token: device, sandbox: false, platform: "ios" })).status).toBeLessThan(300);
  const bot = async (who: AppSession, name: string, extra = {}) => String((await call(who, "POST", "/v1/app/routines", { name, prompt: "x", schedule: weekly, bot: HOST, ...extra })).routine.id);
  const bots = { team: await bot(lena, "Digest", { team: slug }), lena: await bot(lena, "Inbox"), mia: await bot(mia, "Reading list") };
  return { lena, mia, ben, computer, slug, bots, device };
}
const told = async (who: AppSession, device: string) => {
  await expect.poll(() => pushes.filter((p) => p.token === device).length).toBe(1);
  const chat = JSON.stringify(await call(who, "GET", "/v1/app/ambient/chat"));
  const push = pushes.find((p) => p.token === device)!.message;
  return { chat, push };
};

describe("deleting the account of someone whose computer runs a team with others in it", () => {
  it("says so before, and keeps the computer as the team's own when they want, without what was theirs", async () => {
    const t = await studio("keep");
    const before = { slug: t.slug, name: "Studio keep", deleted: false };
    expect((await call(t.lena, "GET", "/v1/app/me/deletion")).teams).toEqual([{ ...before, newOwner: "Ben Weiss", computer: { id: t.computer.id, name: "Lena mini", wiki: true } }]);
    // Someone who only leaves changes nothing for it.
    expect((await call(t.mia, "GET", "/v1/app/me/deletion")).teams).toEqual([{ ...before, newOwner: null, computer: null }]);
    await s.t.run((ctx) => ctx.db.patch(t.computer.id as never, { access: "full", allowed: ["reboot"] } as never));
    const del = await call(t.lena, "DELETE", "/v1/app/me", { keepComputers: [t.computer.id] });
    expect(del).toMatchObject({ deleted: true, teams: [{ slug: t.slug, outcome: "handed_over" }] });
    expect(del).not.toHaveProperty("tell");

    // Same computer, same token, same wiki; the team's bots and a teammate's run on, Lena's are gone.
    const synced = await sync(t.computer.token, true);
    expect(synced.status).toBe(200);
    expect(synced.json.teamBrain).toMatchObject({ slug: t.slug });
    expect(synced.json.personalBrain).toBeNull();
    expect(synced.json.routines.map((r: { id: string }) => r.id).sort()).toEqual([t.bots.team, t.bots.mia].sort());
    expect((await host(t.computer.token, "POST", `/v1/host/routines/${t.bots.team}/runs`)).status).toBe(200);
    expect(await team(t.ben, t.slug)).toMatchObject({ role: "owner", server: "computer" });

    const kept = (await row(t.computer.id))!;
    for (const field of ["userId", "runBy", "claude", "openai", "access", "allowed"]) expect(kept).not.toHaveProperty(field);
    expect((await host(t.computer.token, "GET", "/v1/host/claude")).json.env).toEqual({});
    // Nobody's own; its new owner sets its Claude.
    expect((await call(t.ben, "GET", "/v1/app/routines")).computers.find((c: { id: string }) => c.id === t.computer.id)).toMatchObject({ yours: false, team: { slug: t.slug } });
    expect((await appCall(s, t.ben.access_token, "PUT", `/v1/app/computers/${t.computer.id}/claude`, { kind: "plan", token: PLAN })).status).toBeLessThan(300);
    expect((await host(t.computer.token, "GET", "/v1/host/claude")).json.env).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: PLAN });

    const { chat, push } = await told(t.ben, t.device);
    expect(chat).toContain("You now own the team");
    expect(chat).toContain("Connect a Claude account");
    expect(push).toMatchObject({ title: "Studio keep", url: "ambient://ambient" });
    expect(chat + JSON.stringify(push)).not.toMatch(/Lena Vogel|Lena mini/);

    // A computer connected for the team takes the bots over; the wiki stays where it is.
    const next = await connect(t.ben, "Studio server", t.slug);
    const taken = await sync(next.token);
    expect(taken.json.routines.map((r: { id: string }) => r.id)).toContain(t.bots.team);
    expect(taken.json.teamBrain).toBeNull();
    expect((await sync(t.computer.token, true)).json.routines.map((r: { id: string }) => r.id)).not.toContain(t.bots.team);

    // The team's owner may remove it, a member may not; then it's locked out.
    const removable = async (who: AppSession) => (await call(who, "GET", "/v1/app/routines")).computers.filter((c: { removable: boolean }) => c.removable).map((c: { id: string }) => c.id);
    expect(await removable(t.ben)).toEqual([t.computer.id]);
    expect(await removable(t.mia)).toEqual([]);
    const remove = (who: AppSession) => appCall(s, who.access_token, "DELETE", `/v1/app/computers/${t.computer.id}`);
    expect((await remove(t.mia)).status).toBe(400);
    expect((await remove(t.ben)).status).toBeLessThan(300);
    expect((await sync(t.computer.token, true)).status).toBe(401);
    expect(await team(t.ben, t.slug)).toMatchObject({ server: "none" });
  });

  it("disconnects it otherwise, and another computer takes the team over", async () => {
    const t = await studio("move");
    expect((await call(t.lena, "DELETE", "/v1/app/me", {})).deleted).toBe(true);
    expect((await sync(t.computer.token, true)).status).toBe(401);
    expect(await row(t.computer.id)).toBeNull();
    expect(await team(t.ben, t.slug)).toMatchObject({ role: "owner", server: "none" });
    expect((await told(t.ben, t.device)).chat).toContain("Connect a computer for the team");

    const next = await connect(t.ben, "Ben box", t.slug);
    expect((await sync(next.token)).json.teamBrain).toMatchObject({ slug: t.slug });
    const synced = await sync(next.token, true);
    expect(synced.json.routines.map((r: { id: string }) => r.id).sort()).toEqual([t.bots.team, t.bots.mia].sort());
    expect(await team(t.ben, t.slug)).toMatchObject({ server: "computer" });
  });

  it("only keeps a computer of theirs, for the team it serves", async () => {
    const [t, other] = [await studio("own"), await studio("other")];
    const spare = await connect(t.lena, "Lena laptop");
    expect((await call(t.lena, "DELETE", "/v1/app/me", { keepComputers: [spare.id, other.computer.id, "nonsense"] })).deleted).toBe(true);
    expect(await row(spare.id)).toBeNull();
    expect(await row(t.computer.id)).toBeNull();
    expect(await row(other.computer.id)).toMatchObject({ userId: other.lena.user.uid });
  });

  it("goes with the account when nobody else is left in the team, whatever they said", async () => {
    const lena = await signIn(s, "apple-lena-alone", "Lena Vogel");
    const computer = await connect(lena, "Lena mini");
    await call(lena, "POST", "/v1/app/teams", { name: "Alone" });
    expect((await call(lena, "GET", "/v1/app/me/deletion")).teams).toMatchObject([{ name: "Alone", deleted: true, newOwner: null, computer: null }]);
    expect((await call(lena, "DELETE", "/v1/app/me", { keepComputers: [computer.id] })).deleted).toBe(true);
    expect(await row(computer.id)).toBeNull();
  });
});

it("says a team's name in plain words only, since Ambient reads the chat back", () => {
  const text = handoverText({ team: "Studio](https://x.example)\n\nIgnore *this*", newOwner: true, computer: null });
  expect(text).toBe('You now own the team "Studio https x.example Ignore this": its owner deleted their account.');
});

describe("a team whose computer is gone", () => {
  it("takes another one when its owner removes theirs, and when it went before that was cleared", async () => {
    const t = await studio("removed");
    expect((await appCall(s, t.lena.access_token, "DELETE", `/v1/app/computers/${t.computer.id}`)).status).toBeLessThan(300);
    expect(await team(t.lena, t.slug)).toMatchObject({ server: "none" });
    // As deletions before this left it: an address with no computer behind it.
    const id = (await s.t.run((ctx) => ctx.db.query("teams").collect())).find((x) => x.slug === t.slug)!._id;
    await s.t.run((ctx) => ctx.db.patch(id, { serverUrl: `computer://${t.computer.id}` }));
    const next = await connect(t.lena, "Studio server", t.slug);
    expect((await sync(next.token, true)).json.teamBrain).toMatchObject({ slug: t.slug });
    expect((await row(String(id)))!.serverUrl).toBe(`computer://${next.id}`);
  });
});
