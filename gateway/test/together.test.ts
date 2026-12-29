// The switch for what bots do with each other and with people (docs/bots.md, "The switch"): off until
// it's set, for chosen bots or all, and off again at once.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { appCall, INVITE, mcpClient, signIn, startStack, text, type AppSession, type Stack } from "./helpers.ts";

const needed = { every: "needed", time: "09:00", timezone: "Europe/Vienna" };
const info = { hostname: "srv-switch", os: "Linux 6.8", runner: "0.22.1", claude: "2.1.326 (Claude Code)" };
const TOOLS = ["ask_bot", "ask_person", "hand_over", "rate_answer", "wait_for_bot"];
type Json = Record<string, unknown>;
type Run = { token: string; runId: string; json: Json };

let s: Stack;
let lena: AppSession;
let jonas: AppSession;
let host: string;
const id: Record<string, string> = {};

const set = (v: string | undefined) => void (v === undefined ? delete process.env.BOTS_TOGETHER : (process.env.BOTS_TOGETHER = v));
const hostCall = async (token: string, method: string, path: string, body?: unknown) => {
  const res = await fetch(`${s.origin}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const t = await res.text();
  return { status: res.status, json: t ? (JSON.parse(t) as Json) : {} };
};
const start = async (name: string): Promise<Run> => {
  const out = await hostCall(host, "POST", `/v1/host/routines/${id[name]}/runs`);
  expect(out.status, JSON.stringify(out.json)).toBe(200);
  return { token: String(out.json.runToken), runId: (out.json.run as { id: string }).id, json: out.json };
};
const finish = (r: Run) => hostCall(host, "POST", `/v1/host/runs/${r.runId}`, { status: "succeeded", summary: "Done." });
const system = (r: Run) => (r.json.workspace as { system: string }).system;
const brain = (r: Run) => mcpClient(`${s.origin}/mcp`, r.token);
const tools = async (r: Run) => (await (await brain(r)).listTools()).tools.map((t) => t.name).filter((t) => TOOLS.includes(t)).sort();
const use = async (r: Run, name: string, args: Json) => text(await (await brain(r)).callTool({ name, arguments: args }));
const waits = async () => ((await hostCall(host, "POST", "/v1/host/sync", { info })).json.routines as { name: string; runRequested: boolean }[]).filter((r) => r.runRequested).map((r) => r.name);
const cards = async () => ((await appCall(s, jonas.access_token, "GET", "/v1/app/decisions")).json.decisions as Json[]).length;

beforeAll(async () => {
  s = await startStack({ ambient: { noHeartbeat: true } } as never);
  lena = await signIn(s, "apple-lena-switch", "Lena Vogel");
  jonas = await signIn(s, "apple-jonas-switch", "Jonas Berg");
  for (const who of [lena, jonas]) await appCall(s, who.access_token, "POST", "/v1/app/teams/join", { code: INVITE });
  const code = String((await appCall(s, lena.access_token, "POST", "/v1/app/computers", { name: "Build server" })).json.code);
  host = String((await hostCall("", "POST", "/v1/host/setup", { code, info })).json.token);
  await hostCall(host, "POST", "/v1/host/sync", { info });
  for (const name of ["Scout", "Builder", "Keeper"]) id[name] = ((await appCall(s, lena.access_token, "POST", "/v1/app/routines", { name, prompt: `The job of ${name}.`, schedule: needed, bot: { handovers: "auto", people: "auto" } })).json.routine as { id: string }).id;
  Object.assign((s.folders.asks as unknown as { d: Json }).d, { waitMs: 20, pollMs: 10 });
});
beforeEach(async () => {
  await s.t.run(async (ctx) => {
    for (const t of ["botAsks", "botHandovers", "botPersonAsks", "routineRuns", "botMessages", "decisions"] as const) for (const x of await ctx.db.query(t).collect()) await ctx.db.delete(x._id);
    for (const r of await ctx.db.query("routines").collect()) await ctx.db.patch(r._id, { runRequestedAt: undefined, pendingMessageId: undefined, askRequestedAt: undefined, handedAt: undefined, openQuestionId: undefined, lastRun: undefined });
  });
});
afterAll(async () => {
  set(undefined);
  await s.close();
});

describe("the switch", () => {
  it.each([undefined, "", "off", "true", "ON please"])("is off when it's %j: no tools, no word of it", async (v) => {
    set(v);
    const run = await start("Scout");
    expect(await tools(run)).toEqual([]);
    expect(system(run)).not.toMatch(/ask_bot|hand_over|ask_person/);
  });

  it("on: every bot, all of it", async () => {
    set("on");
    const run = await start("Scout");
    expect(await tools(run)).toEqual(TOOLS);
    expect(system(run)).toContain('"Builder"');
    expect(system(run)).toContain('"Jonas Berg"');
  });

  it("a list: only these bots, and only among themselves", async () => {
    set(`${id.Scout}, ${id.Builder}`);
    const run = await start("Scout");
    expect(await tools(run)).toEqual(TOOLS);
    expect(system(run)).toContain('"Builder"');
    expect(system(run)).not.toContain('"Keeper"');
    expect(await use(run, "ask_bot", { bot: "Keeper", question: "Where's the runbook?" })).toContain('None of your owner\'s other bots is called "Keeper"');
    expect(await tools(await start("Keeper"))).toEqual([]);
  });

  it("off in the middle stops what hasn't started; on again, it goes on", async () => {
    set("on");
    const run = await start("Scout");
    const c = await brain(run);
    const call = async (name: string, args: Json) => text(await c.callTool({ name, arguments: args }));
    await call("ask_bot", { bot: "Builder", question: "Is staging up?" });
    await call("hand_over", { bot: "Keeper", task: "Write the bug down." });
    expect((await waits()).sort()).toEqual(["Builder", "Keeper"]);
    set("off");
    expect(await waits()).toEqual([]);
    // A question on its way to a person when it's switched off.
    const pid = await s.t.run(async (ctx) => {
      const r = (await ctx.db.query("routineRuns").collect()).find((x) => String(x._id) === run.runId)!;
      const { sealMessage } = await import("../src/bots/messages.ts");
      const m = await sealMessage(s.routines.keys, { kind: "user", uid: lena.user.uid }, { text: "Monthly?" });
      return ctx.db.insert("botPersonAsks", { fromId: r.routineId, toUid: jonas.user.uid as never, fromRunId: r._id, chain: "c", hash: "h", status: "approved", ...m, createdAt: Date.now(), expiresAt: Date.now() + 60_000 });
    });
    await s.folders.personAsks!.tick();
    expect(await cards()).toBe(0);
    // Its tools from before are refused too.
    const { sha256Hex } = await import("../src/crypto.ts");
    const { api } = await import("../src/control.ts");
    const base = { runTokenHash: sha256Hex(run.token), iv: "iv", ct: "ct", hash: "new", now: Date.now() };
    for (const out of [await s.control.m(api.asks.create, { ...base, to: id.Builder! }), await s.control.m(api.handovers.propose, { ...base, to: id.Builder! }), await s.control.m(api.personAsks.propose, { ...base, to: jonas.user.uid as never })]) expect(out).toMatchObject({ ok: false, error: "together_off" });
    await finish(run);

    set("on");
    expect((await waits()).sort()).toEqual(["Builder", "Keeper"]);
    await s.folders.personAsks!.tick();
    expect(await cards()).toBe(1);
    expect(pid).toBeTruthy();
  });
});
