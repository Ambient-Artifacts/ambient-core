// What bots do with each other and with people, as events in PostHog (docs/bots.md, "Watching it"):
// each step once, with ids and numbers only.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { appCall, INVITE, mcpClient, signIn, startStack, text, type AppSession, type Stack } from "./helpers.ts";

const needed = { every: "needed", time: "09:00", timezone: "Europe/Vienna" };
const info = { hostname: "srv-events", os: "Linux 6.8", runner: "0.22.1", claude: "2.1.326 (Claude Code)" };
type Json = Record<string, unknown>;
type Run = { token: string; runId: string };
type Event = { api_key: string; event: string; uuid: string; distinct_id: string; timestamp: string; properties: Json };

let s: Stack;
let lena: AppSession;
let jonas: AppSession;
let jonasId: string;
let host: string;
let posthog: Server;
let says = 200;
const got: Event[] = [];
const id: Record<string, string> = {};

const hostCall = async (token: string, method: string, path: string, body?: unknown) => {
  const res = await fetch(`${s.origin}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const t = await res.text();
  return { status: res.status, json: t ? (JSON.parse(t) as Json) : {} };
};
const start = async (name: string): Promise<Run> => {
  const out = await hostCall(host, "POST", `/v1/host/routines/${id[name]}/runs`);
  expect(out.status, JSON.stringify(out.json)).toBe(200);
  return { token: String(out.json.runToken), runId: (out.json.run as { id: string }).id };
};
const finish = (r: Run, summary = "Done.", more: Json = {}) => hostCall(host, "POST", `/v1/host/runs/${r.runId}`, { status: "succeeded", summary, ...more });
const use = async (r: Run, name: string, args: Json) => text(await (await mcpClient(`${s.origin}/mcp`, r.token)).callTool({ name, arguments: args }));
const until = async (ok: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 200 && !(await ok()); i++) await new Promise((r) => setTimeout(r, 15));
};
/** The steps sent so far, once `n` are there and no more come. */
const steps = async (n: number) => {
  await until(() => got.length >= n);
  await new Promise((r) => setTimeout(r, 60));
  return got.map((e) => `${e.properties.kind} ${e.properties.step}`).sort();
};
const one = (step: string) => got.find((e) => e.properties.step === step)!;
const reply = (said: string) => appCall(s, lena.access_token, "POST", `/v1/app/routines/${id.Scout}/thread`, { text: said });

beforeAll(async () => {
  posthog = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      expect(req.url).toBe("/i/v0/e/");
      got.push(JSON.parse(body) as Event);
      res.writeHead(says).end("{}");
    });
  });
  await new Promise<void>((r) => posthog.listen(0, "127.0.0.1", r));
  s = await startStack({ ambient: { noHeartbeat: true } } as never);
  lena = await signIn(s, "apple-lena-events", "Lena Vogel");
  jonas = await signIn(s, "apple-jonas-events", "Jonas Berg");
  for (const who of [lena, jonas]) await appCall(s, who.access_token, "POST", "/v1/app/teams/join", { code: INVITE });
  jonasId = await s.t.run(async (ctx) => String((await ctx.db.query("users").collect()).find((u) => u.name === "Jonas Berg")!._id));
  const code = String((await appCall(s, lena.access_token, "POST", "/v1/app/computers", { name: "Build server" })).json.code);
  host = String((await hostCall("", "POST", "/v1/host/setup", { code, info })).json.token);
  await hostCall(host, "POST", "/v1/host/sync", { info });
  for (const name of ["Scout", "Builder"]) id[name] = ((await appCall(s, lena.access_token, "POST", "/v1/app/routines", { name, prompt: `The job of ${name}.`, schedule: needed, bot: {} })).json.routine as { id: string }).id;
  Object.assign((s.folders.asks as unknown as { d: Json }).d, { waitMs: 20, pollMs: 10 });
});
beforeEach(async () => {
  process.env.BOTS_TOGETHER = `${id.Scout},${id.Builder}`;
  process.env.POSTHOG_KEY = "phc_test";
  process.env.POSTHOG_HOST = `http://127.0.0.1:${(posthog.address() as AddressInfo).port}/`;
  says = 200;
  got.length = 0;
  await s.t.run(async (ctx) => {
    for (const t of ["botAsks", "botHandovers", "botPersonAsks", "routineRuns", "botMessages", "decisions"] as const) for (const x of await ctx.db.query(t).collect()) await ctx.db.delete(x._id);
    for (const r of await ctx.db.query("routines").collect()) await ctx.db.patch(r._id, { runRequestedAt: undefined, pendingMessageId: undefined, askRequestedAt: undefined, handedAt: undefined, openQuestionId: undefined, lastRun: undefined });
  });
});
afterAll(async () => {
  for (const k of ["BOTS_TOGETHER", "POSTHOG_KEY", "POSTHOG_HOST"]) delete process.env[k];
  await s.close();
  posthog.close();
});

describe("what PostHog hears", () => {
  it("a question between bots: asked, the run that answers and its cost, answered, whether it helped", async () => {
    const run = await start("Scout");
    await use(run, "ask_bot", { bot: "Builder", question: "Which branch has the login fix?" });
    expect(await use(run, "rate_answer", { from: "Builder", helped: "yes" })).toContain("no answer");
    const answering = await start("Builder");
    await finish(answering, "It's on fix/login.", { costUsd: 0.12, turns: 4 });
    const ask = await s.t.run(async (ctx) => String((await ctx.db.query("botAsks").first())!._id));
    expect(await use(run, "wait_for_bot", { id: ask })).toContain("fix/login");
    expect(await use(run, "rate_answer", { from: "builder", helped: "partly" })).toBe("Noted.");
    // Once: what it says later doesn't count again.
    await use(run, "rate_answer", { from: "Builder", helped: "no" });
    expect(await steps(4)).toEqual(["bot answered", "bot asked", "bot rated", "bot run"]);
    for (const e of got) {
      expect(e).toMatchObject({ api_key: "phc_test", event: "bot_help", distinct_id: id.Scout, properties: { request: ask, to_bot: id.Builder, $process_person_profile: false, $geoip_disable: true } });
      expect(Math.abs(Date.parse(e.timestamp) - Date.now())).toBeLessThan(60_000);
    }
    expect(new Set(got.map((e) => e.uuid)).size).toBe(4);
    expect(one("run").properties).toMatchObject({ ok: true, cost_usd: 0.12, turns: 4 });
    expect(one("rated").properties.helped).toBe("partly");
    expect(JSON.stringify(got)).not.toMatch(/login|branch|Scout|Builder|Lena/);
  });

  it("what a bot wasn't let do, and why, also when the gateway turned it down itself", async () => {
    const run = await start("Scout");
    await use(run, "ask_bot", { bot: "Nobody", question: "Hello?" });
    await use(run, "ask_person", { person: "Someone Else", question: "Hello?", why: "A guess." });
    await use(run, "hand_over", { bot: "Builder", task: "Fix the login." });
    await reply("Hand it over");
    await use(run, "hand_over", { bot: "Builder", task: "Fix the login." });
    expect(await steps(5)).toEqual(["bot refused", "handover approved", "handover asked", "handover refused", "person refused"]);
    expect(got.filter((e) => e.properties.step === "refused").map((e) => e.properties.reason).sort()).toEqual(["already_proposed", "no_such_bot", "no_such_person"]);
    expect(JSON.stringify(got)).not.toMatch(/Nobody|Someone|login/);
  });

  it("work handed over: the owner's yes and how it went; their no", async () => {
    const run = await start("Scout");
    await use(run, "hand_over", { bot: "Builder", task: "Write the bug down." });
    await reply("Not now");
    await use(run, "hand_over", { bot: "Builder", task: "Fix the login." });
    await reply("Hand it over");
    await finish(run);
    await finish(await start("Builder"), "Fixed.", { costUsd: 0.5 });
    expect(await steps(6)).toEqual(["handover approved", "handover asked", "handover asked", "handover declined", "handover done", "handover run"]);
    expect(one("approved").properties).toMatchObject({ auto: false, to_bot: id.Builder });
    expect(one("run").properties.cost_usd).toBe(0.5);
  });

  it("a question to a person, and nothing that says who it was", async () => {
    await appCall(s, lena.access_token, "PATCH", `/v1/app/routines/${id.Scout}`, { bot: { people: "auto" } });
    const run = await start("Scout");
    await use(run, "ask_person", { person: "Jonas Berg", question: "Monthly invoices?", why: "He led the call." });
    await finish(run);
    const cards = async () => (await appCall(s, jonas.access_token, "GET", "/v1/app/decisions")).json.decisions as { id: string }[];
    await until(async () => (await cards()).length > 0);
    const said = await appCall(s, jonas.access_token, "POST", `/v1/app/decisions/${(await cards())[0]!.id}`, { text: "Yes, monthly." });
    expect(said.status, JSON.stringify(said.json)).toBe(200);
    await s.folders.personAsks!.tick();
    expect(await use(await start("Scout"), "rate_answer", { from: "Jonas Berg", helped: "yes" })).toBe("Noted.");
    expect(await steps(4)).toEqual(["person answered", "person asked", "person rated", "person sent"]);
    expect(one("asked").properties.auto).toBe(true);
    expect(JSON.stringify(got)).not.toContain(jonasId);
    expect(JSON.stringify(got)).not.toMatch(/Jonas|onthly|call/);
  });
});

describe("when it hears nothing", () => {
  const ask = async () => use(await start("Scout"), "ask_bot", { bot: "Builder", question: `Anything new? ${Math.random()}` });
  const shares = (on: boolean | undefined, name = "Lena Vogel") => s.t.run(async (ctx) => ctx.db.patch((await ctx.db.query("users").collect()).find((u) => u.name === name)!._id, { diagnostics: on }));

  it("someone who doesn't share diagnostics, or whose app hasn't said, with the switch on for every bot", async () => {
    process.env.BOTS_TOGETHER = "on";
    for (const on of [undefined, false]) {
      await shares(on);
      await ask();
    }
    expect(await steps(1)).toEqual([]);
    await shares(true);
    await ask();
    expect(await steps(1)).toEqual(["bot asked"]);
    // Off is off, also for a bot the switch names.
    process.env.BOTS_TOGETHER = `${id.Scout},${id.Builder}`;
    got.length = 0;
    await shares(false);
    await use(await start("Scout"), "ask_bot", { bot: "Nobody", question: "Hello?" });
    expect(await steps(1)).toEqual([]);
    await shares(undefined);
  });

  it("a teammate's bot is asked, and they don't share", async () => {
    process.env.BOTS_TOGETHER = "on";
    const makerIs = (name: string) => s.t.run(async (ctx) => ctx.db.patch(ctx.db.normalizeId("routines", id.Builder!)!, { userId: (await ctx.db.query("users").collect()).find((u) => u.name === name)!._id }));
    const team = await s.t.run(async (ctx) => (await ctx.db.query("teams").first())!._id);
    await s.t.run(async (ctx) => {
      for (const x of ["Scout", "Builder"]) await ctx.db.patch(ctx.db.normalizeId("routines", id[x]!)!, { teamId: team });
    });
    await shares(true);
    await makerIs("Jonas Berg");
    const run = () => s.t.run(async (ctx) => {
      const { track } = await import("../../control/convex/lib/helpEvents.ts");
      const [fromId, toId] = ["Scout", "Builder"].map((x) => ctx.db.normalizeId("routines", id[x]!)!);
      await track(ctx as never, "bot", "answered", fromId!, { _id: "x", createdAt: Date.now(), toId } as never, Date.now());
    });
    await run();
    expect(await steps(1)).toEqual([]);
    await shares(true, "Jonas Berg");
    await run();
    expect(await steps(1)).toEqual(["bot answered"]);
    await makerIs("Lena Vogel");
    await s.t.run(async (ctx) => {
      for (const x of ["Scout", "Builder"]) await ctx.db.patch(ctx.db.normalizeId("routines", id[x]!)!, { teamId: undefined });
    });
    for (const n of ["Lena Vogel", "Jonas Berg"]) await shares(undefined, n);
  });

  it("without a key", async () => {
    delete process.env.POSTHOG_KEY;
    expect(await ask()).toContain("Builder is on it");
    expect(await steps(1)).toEqual([]);
    expect(await s.t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f) => f.state.kind === "pending").length)).toBe(0);
  });

  it("PostHog is down: the bot goes on, and the same event is sent again later", async () => {
    says = 503;
    expect(await use(await start("Scout"), "ask_bot", { bot: "Builder", question: "Anything new?" })).toContain("Builder is on it");
    await steps(1);
    const later = await s.t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f) => f.state.kind === "pending"));
    expect(later).toHaveLength(1);
    expect(later[0]!.args[0]).toMatchObject({ attempt: 1, uuid: got[0]!.uuid, properties: { step: "asked" } });
    expect(later[0]!.scheduledTime - Date.now()).toBeGreaterThan(50_000);
    await s.t.run(async (ctx) => ctx.scheduler.cancel(later[0]!._id));
  });
});
