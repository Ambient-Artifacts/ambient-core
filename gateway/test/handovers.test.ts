// Bots hand work over (docs/bots.md, "Bots hand work over"): nothing starts without the owner's
// plain yes to the whole task, it isn't handed on, and the bot that proposed it hears once.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { handedMessage, saidTo, TASK_MAX } from "../src/bots/handovers.ts";
import { appCall, INVITE, mcpClient, signIn, startStack, text, type AppSession, type Stack } from "./helpers.ts";

const needed = { every: "needed", time: "09:00", timezone: "Europe/Vienna" };
const info = { hostname: "srv-hand", os: "Linux 6.8", runner: "0.22.1", claude: "2.1.326 (Claude Code)" };
const TASK = "The sign-in page says 500 when the email has a plus in it. Fix it and open a draft pull request.";

type Json = Record<string, unknown>;
type Message = { id: string; role: string; kind: string; author: string | null; text: string; lane: string | null; place: { label: string } | null };
type Run = { token: string; runId: string; json: Json };

let s: Stack;
let lena: AppSession;
let host: string;
let scout: string;
let builder: string;
let keeper: string;

const hostCall = async (token: string, method: string, path: string, body?: unknown) => {
  const res = await fetch(`${s.origin}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const t = await res.text();
  return { status: res.status, json: t ? (JSON.parse(t) as Json) : {} };
};
const app = (method: string, path: string, body?: unknown) => appCall(s, lena.access_token, method, path, body);
const start = async (id: string): Promise<Run> => {
  const out = await hostCall(host, "POST", `/v1/host/routines/${id}/runs`);
  expect(out.status, JSON.stringify(out.json)).toBe(200);
  return { token: String(out.json.runToken), runId: (out.json.run as { id: string }).id, json: out.json };
};
const finish = (r: Run, summary = "Done.", more: Json = {}) => hostCall(host, "POST", `/v1/host/runs/${r.runId}`, { status: "succeeded", summary, ...more });
const requested = async () => ((await hostCall(host, "POST", "/v1/host/sync", { info })).json.routines as { name: string; runRequested: boolean }[]).filter((r) => r.runRequested).map((r) => r.name).sort();
const thread = async (id: string) => (await app("GET", `/v1/app/routines/${id}/thread`)).json as { messages: Message[]; openQuestion: { id: string; text: string; choices: string[] } | null };
const brain = (r: Run) => mcpClient(`${s.origin}/mcp`, r.token);
const handOver = async (c: Client, to: string, task = TASK) => text(await c.callTool({ name: "hand_over", arguments: { bot: to, task } }));
const reply = (id: string, said: string, question?: string) => app("POST", `/v1/app/routines/${id}/thread`, { text: said, ...(question ? { question } : {}) });
const states = () => s.t.run(async (ctx) => (await ctx.db.query("botHandovers").collect()).map((h) => h.status));
const messageOf = (r: Run) => (r.json.resume as { message: string }).message;
const tick = () => s.folders.handovers!.tick();
/** Scout proposes it and ends; Lena says yes. */
const given = async () => {
  const run = await start(scout);
  await handOver(await brain(run), "Builder");
  await finish(run, "Found a bug.");
  await reply(scout, "Hand it over");
};

beforeAll(async () => {
  process.env.BOTS_TOGETHER = "on";
  s = await startStack({ ambient: { noHeartbeat: true } } as never);
  lena = await signIn(s, "apple-lena-hand", "Lena Vogel");
  await app("POST", "/v1/app/teams/join", { code: INVITE });
  const code = String((await app("POST", "/v1/app/computers", { name: "Build server" })).json.code);
  host = String((await hostCall("", "POST", "/v1/host/setup", { code, info })).json.token);
  await hostCall(host, "POST", "/v1/host/sync", { info });
  const make = async (name: string, prompt: string) => ((await app("POST", "/v1/app/routines", { name, prompt, schedule: needed, bot: {} })).json.routine as { id: string }).id;
  scout = await make("Scout", "Test the web app every day.");
  builder = await make("Builder", "Fix bugs in the web app.");
  keeper = await make("Keeper", "Keep the wiki tidy.");
});
beforeEach(async () => {
  await s.t.run(async (ctx) => {
    for (const t of ["botAsks", "botHandovers", "routineRuns", "botMessages", "decisions"] as const) for (const x of await ctx.db.query(t).collect()) await ctx.db.delete(x._id);
    for (const r of await ctx.db.query("routines").collect()) await ctx.db.patch(r._id, { runRequestedAt: undefined, runRequestedBy: undefined, pendingMessageId: undefined, askRequestedAt: undefined, handedAt: undefined, openQuestionId: undefined, lastRun: undefined, lastSessionId: undefined, lastResultHash: undefined });
    for (const h of await ctx.db.query("routineHosts").collect()) await ctx.db.patch(h._id, { claudeHeldUntil: undefined });
  });
  await app("PATCH", `/v1/app/routines/${builder}`, { enabled: true, bot: { colleagues: null } });
  await app("PATCH", `/v1/app/routines/${scout}`, { bot: { handovers: "ask" } });
});
afterAll(() => s.close());

describe("the owner decides", () => {
  it("nothing starts before they say yes; then the other bot does exactly what they read, and the first hears once", async () => {
    const run = await start(scout);
    expect(await handOver(await brain(run), "Builder")).toContain("Nothing has started yet");
    const q = (await thread(scout)).openQuestion!;
    expect(q.text).toContain("Hand this to Builder?");
    expect(q.text).toContain(TASK);
    expect(q.choices).toEqual(["Hand it over", "Not now"]);
    await finish(run, "Found a bug.");
    expect(await requested()).toEqual([]);
    expect((await thread(builder)).messages).toEqual([]);

    await reply(scout, "Hand it over");
    // Only the one that does it starts: the first has nothing to do until it's done.
    expect(await requested()).toEqual(["Builder"]);
    const work = await start(builder);
    expect(messageOf(work)).toContain(TASK);
    expect(messageOf(work)).toContain("Your owner read it and said yes");
    const tools = (await (await brain(work)).listTools()).tools.map((t) => t.name);
    // Its own run, with all it has; it can ask, but not hand it on.
    expect(tools).toEqual(expect.arrayContaining(["log_work", "ask_bot"]));
    expect(tools).not.toContain("hand_over");
    await finish(work, "Fixed in https://example.com/pr/12.");
    await tick();
    expect(await states()).toEqual(["done"]);
    expect(await requested()).toEqual(["Scout"]);
    const next = await start(scout);
    expect(messageOf(next)).toContain("Builder finished what you handed over");
    expect(messageOf(next)).toContain("https://example.com/pr/12");
    expect(await tick()).toBe(0);
    // It's the other bot's own work: its result is in its thread, as from that conversation.
    expect((await thread(builder)).messages.map((m) => [m.role, m.place?.label])).toEqual([["user", "From Scout"], ["bot", "From Scout"]]);
  });

  it("no is no: nobody starts, and it isn't proposed again", async () => {
    const run = await start(scout);
    const c = await brain(run);
    await handOver(c, "Builder");
    await reply(scout, "Not now");
    expect(await states()).toEqual(["declined"]);
    expect(await handOver(c, "Builder")).toContain("said no to exactly this");
    await finish(run);
    expect(await requested()).toEqual([]);
  });

  it("a yes with a but isn't a yes to what they read: the bot that asked goes on with it", async () => {
    const run = await start(scout);
    await handOver(await brain(run), "Builder");
    await finish(run);
    await reply(scout, "Yes, but only on staging");
    expect(await states()).toEqual(["answered"]);
    expect(await requested()).toEqual(["Scout"]);
    expect(messageOf(await start(scout))).toContain("only on staging");
  });

  it("Ambient's word isn't the owner's yes", async () => {
    const run = await start(scout);
    await handOver(await brain(run), "Builder");
    await finish(run);
    const uid = await s.t.run(async (ctx) => String((await ctx.db.get(ctx.db.normalizeId("routines", scout)!))!.userId));
    await s.bots.postAsAmbient({ uid, name: "Lena Vogel", personal: true, teams: [], canWritePersonal: true, canWriteTeams: true } as never, scout, "Yes");
    expect(await states()).toEqual(["proposed"]);
    expect(await requested()).not.toContain("Builder");
    // The question is still there for her, by its card too.
    await reply(scout, "ok", (await thread(scout)).openQuestion!.id);
    expect(await states()).toEqual(["given"]);
  });

  it("knows a plain yes from everything else", () => {
    for (const yes of ["Hand it over", "hand it over.", "Yes", "ja", "OK!", "👍"]) expect(saidTo(yes)).toBe("yes");
    for (const no of ["Not now", "Not now.", "no", "Nein", "Don’t"]) expect(saidTo(no)).toBe("no");
    for (const other of ["yes, but later", "Hand it over to Keeper", "ok and also the docs", "What does it cost?", ""]) expect(saidTo(other)).toBe("other");
  });
});

describe("without asking, when the owner set it to", () => {
  const auto = () => app("PATCH", `/v1/app/routines/${scout}`, { bot: { handovers: "auto" } });

  it("the other bot starts at once, knows its owner hasn't read it, and the first hears once", async () => {
    await auto();
    const run = await start(scout);
    expect(await handOver(await brain(run), "Builder")).toContain("Builder has it");
    expect((await thread(scout)).openQuestion).toBeNull();
    expect(await requested()).toEqual(["Builder"]);
    await finish(run, "Handed the bug to Builder.");
    const work = await start(builder);
    expect(messageOf(work)).toContain(TASK);
    expect(messageOf(work)).toContain("they haven't read this");
    expect(messageOf(work)).not.toContain("said yes");
    await finish(work, "Fixed.");
    await tick();
    expect(await states()).toEqual(["done"]);
    expect(messageOf(await start(scout))).toContain("Builder finished what you handed over");
  });

  it("keeps every other limit", async () => {
    await auto();
    const run = await start(scout);
    const c = await brain(run);
    for (const n of [1, 2, 3, 4, 5]) expect(await handOver(c, "Keeper", `Task ${n}.`)).toContain("Keeper has it");
    expect(await handOver(c, "Keeper", "Task 5.")).toContain("proposed exactly this already");
    expect(await handOver(c, "Keeper", "Task 6.")).toContain("5 handovers in the last 24 hours");
    // The one that got it can't hand it on, even when it's set to auto itself.
    await app("PATCH", `/v1/app/routines/${keeper}`, { bot: { handovers: "auto" } });
    const work = await start(keeper);
    expect((await (await brain(work)).listTools()).tools.map((t) => t.name)).not.toContain("hand_over");
    const { api } = await import("../src/control.ts");
    const { sha256Hex } = await import("../src/crypto.ts");
    expect(await s.control.m(api.handovers.propose, { runTokenHash: sha256Hex(work.token), to: builder, iv: "iv", ct: "ct", hash: "h", now: Date.now() })).toEqual({ ok: false, error: "handed" });
    await app("PATCH", `/v1/app/routines/${keeper}`, { bot: { handovers: "ask" } });
  });

  it("is the owner's setting, in the app and over MCP, off by default, and only for the bot it's set on", async () => {
    const setting = async (id: string) => ((await app("GET", "/v1/app/routines")).json.routines as { id: string; bot: { handovers: string } }[]).find((r) => r.id === id)!.bot.handovers;
    expect(await setting(scout)).toBe("ask");
    await auto();
    expect(await setting(scout)).toBe("auto");
    expect(await setting(builder)).toBe("ask");
    // Another setting changed leaves it.
    await app("PATCH", `/v1/app/routines/${scout}`, { bot: { report: "news" } });
    expect(await setting(scout)).toBe("auto");
    expect(await handOver(await brain(await start(builder)), "Scout", "Test the fix.")).toContain("Nothing has started yet");
    const mcp = await mcpClient(`${s.origin}/mcp`, String((await app("POST", "/v1/app/pats", { label: "Claude" })).json.token));
    await mcp.callTool({ name: "update_routine", arguments: { id: scout, bot: { handovers: "ask" } } });
    expect(await setting(scout)).toBe("ask");
    expect(text(await mcp.callTool({ name: "update_routine", arguments: { id: scout, bot: { handovers: "auto" } } }))).toContain("hands work to other bots without asking");
    expect(await setting(scout)).toBe("auto");
  });
});

describe("it stays calm", () => {
  it("work that was handed over isn't handed on, not even after the owner's or a bot's answer", async () => {
    await given();
    const work = await start(builder);
    const { api } = await import("../src/control.ts");
    const { sha256Hex } = await import("../src/crypto.ts");
    const tryOn = async (r: Run) => (await s.control.m(api.handovers.propose, { runTokenHash: sha256Hex(r.token), to: keeper, iv: "iv", ct: "ct", hash: "h", now: Date.now() })) as { ok: boolean; error?: string };
    expect(await tryOn(work)).toEqual({ ok: false, error: "handed" });

    // It asks its owner and ends: the work isn't over, and goes on with the answer.
    await hostCall(work.token, "POST", "/v1/bot/ask", { question: "Main or staging?" });
    await finish(work, "Waiting for you.");
    await tick();
    expect(await states()).toEqual(["running"]);
    await reply(builder, "Staging");
    const more = await start(builder);
    expect(await tryOn(more)).toEqual({ ok: false, error: "handed" });

    // It asks a bot that takes its time, and ends: the same.
    Object.assign((s.folders.asks as unknown as { d: Json }).d, { waitMs: 20, pollMs: 10 });
    expect(text(await (await brain(more)).callTool({ name: "ask_bot", arguments: { bot: "Keeper", question: "Where's the runbook?" } }))).toContain("Keeper is on it");
    await finish(more, "Waiting for Keeper.");
    expect(await states()).toEqual(["running"]);
    await finish(await start(keeper), "In the wiki.");
    await s.t.run(async (ctx) => { for (const a of await ctx.db.query("botAsks").collect()) await ctx.db.patch(a._id, { waitingUntil: 0 }); });
    await s.folders.asks!.tick();
    const last = await start(builder);
    expect(await tryOn(last)).toEqual({ ok: false, error: "handed" });
    await finish(last, "Fixed on staging.");
    await tick();
    expect(await states()).toEqual(["done"]);
    expect((await thread(scout)).messages.at(-1)!.text).toContain("Fixed on staging.");
  });

  it("limits what waits for the owner and what a day brings, and never the same twice", async () => {
    const run = await start(scout);
    const c = await brain(run);
    await handOver(c, "Builder");
    expect(await handOver(c, "Builder")).toContain("proposed exactly this already");
    // Five that wait, from the days before: the day's own limit isn't what stops it.
    const move = (ms: number) => s.t.run(async (ctx) => { for (const h of await ctx.db.query("botHandovers").collect()) await ctx.db.patch(h._id, { createdAt: h.createdAt - ms }); });
    for (const n of [1, 2, 3, 4]) await handOver(c, "Keeper", `Write bug ${n} down.`);
    await move(25 * 60 * 60_000);
    expect(await handOver(c, "Keeper", "Tidy the page on sign-in.")).toContain("5 things you want to hand over already wait for your owner's yes");
    // Left lying for 3 days, they don't hold it up any longer; and it hears what it has left.
    await move(2 * 24 * 60 * 60_000);
    const said = await handOver(c, "Keeper", "Tidy the page on sign-in.");
    expect(said).toContain("Nothing has started yet");
    expect(said).toContain("You can hand work over 4 more times today.");
    await s.t.run(async (ctx) => { for (const h of await ctx.db.query("botHandovers").collect()) await ctx.db.patch(h._id, { status: "done" }); });
    for (const n of [2, 3, 4, 5]) {
      expect(await handOver(c, "Keeper", `Task ${n}.`)).toContain(n === 5 ? "That was the last time you can hand work over today." : "Nothing has started yet");
      await s.t.run(async (ctx) => { for (const h of await ctx.db.query("botHandovers").collect()) await ctx.db.patch(h._id, { status: "done" }); });
    }
    expect(await handOver(c, "Keeper", "Task 6.")).toContain("5 handovers in the last 24 hours");
  });

  it("isn't for a run that only answers, a bot that's off for it, or a task too long to read", async () => {
    Object.assign((s.folders.asks as unknown as { d: Json }).d, { waitMs: 20, pollMs: 10 });
    const c = await brain(await start(scout));
    const long = await c.callTool({ name: "hand_over", arguments: { bot: "Builder", task: "x".repeat(TASK_MAX + 1) } }).then(text, (e: Error) => e.message);
    expect(long).toMatch(/1500|1,500/);
    await c.callTool({ name: "ask_bot", arguments: { bot: "Builder", question: "Is staging up?" } });
    expect((await (await brain(await start(builder))).listTools()).tools.map((t) => t.name)).not.toContain("hand_over");
    await app("PATCH", `/v1/app/routines/${builder}`, { bot: { colleagues: false } });
    expect(await handOver(c, "Builder")).toContain("doesn't take work from you");
    expect(await states()).toEqual([]);
  });
});

describe("the other bot's own work, and what goes wrong", () => {
  it("its owner's message goes first, and a run that's going doesn't take the work in", async () => {
    await reply(builder, "How's it going?");
    const own = await start(builder);
    await given();
    const inbox = await hostCall(own.token, "GET", "/v1/bot/inbox");
    expect(inbox.json.messages).toEqual([]);
    await reply(builder, "One more thing");
    await finish(own, "All fine.");
    expect(messageOf(await start(builder))).toContain("One more thing");
    expect(await states()).toEqual(["given"]);
  });

  it("tells the first bot when it failed or nobody got to it", async () => {
    await given();
    await finish(await start(builder), "No access to the repo.", { status: "failed" });
    await tick();
    expect((await thread(scout)).messages.at(-1)!.text).toContain("couldn't finish what you handed over");
    expect((await thread(scout)).messages.at(-1)!.text).toContain("No access to the repo.");

    await s.t.run(async (ctx) => { for (const h of await ctx.db.query("botHandovers").collect()) await ctx.db.patch(h._id, { status: "given", runId: undefined, expiresAt: 1 }); });
    expect(await tick()).toBe(1);
    expect((await thread(scout)).messages.at(-1)!.text).toContain("within 7 days");
  });

  it("waits out the computer's Claude limit and then goes on", async () => {
    await given();
    const work = await start(builder);
    await finish(work, "You've hit your session limit · resets 11:59pm (UTC)", { status: "failed" });
    await tick();
    expect(await states()).toEqual(["running"]);
    await s.t.run(async (ctx) => { for (const h of await ctx.db.query("routineHosts").collect()) await ctx.db.patch(h._id, { claudeHeldUntil: undefined }); });
    const again = await start(builder);
    expect(messageOf(again)).toContain(TASK);
    await finish(again, "Fixed.");
    await tick();
    expect(await states()).toEqual(["done"]);
  });

  it("says who reads the result when the first bot works in a conversation", () => {
    expect(handedMessage({ from: "Scout", task: TASK, place: "#web in Slack" })).toContain("#web in Slack: people there may read it");
    expect(handedMessage({ from: "Scout", task: TASK, place: null })).not.toContain("people there");
  });
});
