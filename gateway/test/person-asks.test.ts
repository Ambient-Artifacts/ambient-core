// Bots ask people (docs/bots.md, "Bots ask people"): a teammate gets a bot's question only after its
// owner's plain yes, as a decision of theirs; the one answer goes back to the bot; and nobody is
// asked too much.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { peopleLines } from "../src/bots/person-asks.ts";
import { appCall, INVITE, mcpClient, signIn, startStack, text, type AppSession, type Stack } from "./helpers.ts";

const needed = { every: "needed", time: "09:00", timezone: "Europe/Vienna" };
const info = { hostname: "srv-people", os: "Linux 6.8", runner: "0.22.1", claude: "2.1.326 (Claude Code)" };
const Q = "Did the customer in Graz want invoices monthly or per project? It isn't in the meeting note.";
const WHY = "He led the call with the customer in Graz on 12 December.";
const DAY = 24 * 60 * 60_000;

type Json = Record<string, unknown>;
type Run = { token: string; runId: string; json: Json };
type Decision = { id: string; question: string; details: string | null; options: string[]; from: { kind: string; name?: string } };

let s: Stack;
let lena: AppSession;
let jonas: AppSession;
let mia: AppSession;
let host: string;
let scout: string;
let builder: string;

const hostCall = async (token: string, method: string, path: string, body?: unknown) => {
  const res = await fetch(`${s.origin}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const t = await res.text();
  return { status: res.status, json: t ? (JSON.parse(t) as Json) : {} };
};
const as = (who: AppSession, method: string, path: string, body?: unknown) => appCall(s, who.access_token, method, path, body);
const start = async (id: string): Promise<Run> => {
  const out = await hostCall(host, "POST", `/v1/host/routines/${id}/runs`);
  expect(out.status, JSON.stringify(out.json)).toBe(200);
  return { token: String(out.json.runToken), runId: (out.json.run as { id: string }).id, json: out.json };
};
const finish = (r: Run) => hostCall(host, "POST", `/v1/host/runs/${r.runId}`, { status: "succeeded", summary: "Done." });
const requested = async () => ((await hostCall(host, "POST", "/v1/host/sync", { info })).json.routines as { name: string; runRequested: boolean }[]).filter((r) => r.runRequested).map((r) => r.name);
const brain = (r: Run) => mcpClient(`${s.origin}/mcp`, r.token);
const tools = async (r: Run) => (await (await brain(r)).listTools()).tools.map((t) => t.name);
const ask = async (c: Client, person: string, question = Q, choices?: string[]) => text(await c.callTool({ name: "ask_person", arguments: { person, question, why: WHY, ...(choices ? { choices } : {}) } }));
const reply = (said: string) => as(lena, "POST", `/v1/app/routines/${scout}/thread`, { text: said });
const openQuestion = async () => ((await as(lena, "GET", `/v1/app/routines/${scout}/thread`)).json as { openQuestion: { id: string; text: string; choices: string[]; details?: string | null } | null }).openQuestion;
const waiting = async (who: AppSession) => (await as(who, "GET", "/v1/app/decisions")).json.decisions as Decision[];
const states = () => s.t.run(async (ctx) => (await ctx.db.query("botPersonAsks").collect()).map((a) => a.status));
const messageOf = (r: Run) => (r.json.resume as { message: string }).message;
const tick = () => s.folders.personAsks!.tick();
const settings = (id: string, bot: Json) => as(lena, "PATCH", `/v1/app/routines/${id}`, { bot });
const age = (ms: number) => s.t.run(async (ctx) => {
  for (const a of await ctx.db.query("botPersonAsks").collect()) await ctx.db.patch(a._id, { createdAt: a.createdAt - ms, expiresAt: a.expiresAt - ms, ...(a.sentAt ? { sentAt: a.sentAt - ms } : {}), ...(a.finishedAt ? { finishedAt: a.finishedAt - ms } : {}) });
});
const until = async <T>(get: () => Promise<T>, ok: (v: T) => boolean): Promise<T> => {
  let v = await get();
  for (let i = 0; i < 40 && !ok(v); i++) {
    await new Promise((r) => setTimeout(r, 50));
    v = await get();
  }
  return v;
};
/** Scout asks Jonas, its run ends, Lena says yes; what Jonas then has. */
const sent = async (choices?: string[]) => {
  const run = await start(scout);
  await ask(await brain(run), "Jonas", Q, choices);
  await finish(run);
  await reply("Send it");
  return (await until(() => waiting(jonas), (d) => d.length > 0))[0]!;
};

beforeAll(async () => {
  process.env.BOTS_TOGETHER = "on";
  s = await startStack({ ambient: { noHeartbeat: true } } as never);
  lena = await signIn(s, "apple-lena-people", "Lena Vogel");
  jonas = await signIn(s, "apple-jonas-people", "Jonas Berg");
  mia = await signIn(s, "apple-mia-people", "Mia Outside");
  for (const who of [lena, jonas]) await as(who, "POST", "/v1/app/teams/join", { code: INVITE });
  const code = String((await as(lena, "POST", "/v1/app/computers", { name: "Build server" })).json.code);
  host = String((await hostCall("", "POST", "/v1/host/setup", { code, info })).json.token);
  await hostCall(host, "POST", "/v1/host/sync", { info });
  const make = async (name: string, prompt: string) => ((await as(lena, "POST", "/v1/app/routines", { name, prompt, schedule: needed, bot: {} })).json.routine as { id: string }).id;
  scout = await make("Scout", "Prepare the invoices.");
  builder = await make("Builder", "Fix bugs in the web app.");
});
beforeEach(async () => {
  await s.t.run(async (ctx) => {
    for (const t of ["botAsks", "botHandovers", "botPersonAsks", "routineRuns", "botMessages", "decisions", "ambientChat"] as const) for (const x of await ctx.db.query(t).collect()) await ctx.db.delete(x._id);
    for (const r of await ctx.db.query("routines").collect()) await ctx.db.patch(r._id, { runRequestedAt: undefined, runRequestedBy: undefined, pendingMessageId: undefined, askRequestedAt: undefined, handedAt: undefined, openQuestionId: undefined, lastRun: undefined, lastSessionId: undefined, lastResultHash: undefined });
  });
  await settings(scout, { people: "ask" });
});
afterAll(() => s.close());

describe("a bot asks someone in the team", () => {
  it("knows who they are: teammates by name, not its owner and nobody outside", async () => {
    const run = await start(scout);
    const system = (run.json.workspace as { system: string }).system;
    expect(system).toContain('ask_person tool: "Jonas Berg".');
    expect(system).not.toContain("Mia Outside");
    const c = await brain(run);
    expect(await ask(c, "Mia")).toContain('Nobody called "Mia" is in your owner\'s team. You can ask: Jonas Berg.');
    expect(await ask(c, "Lena Vogel")).toContain("use ask_owner");
    expect(await states()).toEqual([]);
  });

  it("a team's bot can ask that team's members, but its maker through ask_owner", async () => {
    const names = async () => (await s.folders.personAsks!.people(builder)).map((p) => p.name);
    await s.t.run(async (ctx) => {
      const team = await ctx.db.query("teams").first();
      await ctx.db.patch(builder as never, { teamId: team!._id } as never);
    });
    const inTeam = await names();
    await s.t.run(async (ctx) => ctx.db.patch(builder as never, { teamId: undefined } as never));
    expect(inTeam).toEqual(["Jonas Berg"]);
  });

  it("the owner reads it first; then the person gets exactly that, and their answer reaches the bot once", async () => {
    const run = await start(scout);
    expect(await ask(await brain(run), "Jonas", Q, ["Monthly", "Per project"])).toContain("Nothing has been sent yet");
    const q = (await openQuestion())!;
    expect(q.text).toContain("Ask Jonas Berg this?");
    expect(q.text).toContain(Q);
    expect(q.text).toContain("Monthly / Per project");
    expect(q.choices).toEqual(["Send it", "Not now"]);
    // Why him is for her: with the question, not in it (Slack and Teams show that), and not for him.
    expect(q.text).not.toContain(WHY);
    const hers = (await until(() => waiting(lena), (x) => x.length > 0))[0]!;
    expect(hers.details).toBe(`Why Jonas Berg: ${WHY}`);
    await finish(run);
    await tick();
    expect(await waiting(jonas)).toEqual([]);

    await reply("Send it");
    const [d] = await until(() => waiting(jonas), (x) => x.length > 0);
    expect(d).toMatchObject({ question: Q, options: ["Monthly", "Per project"], from: { kind: "bot", name: "Scout" } });
    expect(d!.details).toContain("Lena Vogel's bot");
    expect(d!.details).toContain("Lena Vogel can read it");
    const chat = (await as(jonas, "GET", "/v1/app/ambient/chat")).json.messages as { text: string }[];
    expect(chat.at(-1)!.text).toContain("Scout, Lena Vogel's bot, asks you:");
    expect(JSON.stringify([d, chat])).not.toContain(WHY);
    // A plain yes is dealt with: the bot has nothing to do until the answer.
    expect(await requested()).toEqual([]);

    expect((await as(jonas, "POST", `/v1/app/decisions/${d!.id}`, { option: "Per project" })).status).toBe(200);
    expect(await until(requested, (r) => r.length > 0)).toEqual(["Scout"]);
    const next = await start(scout);
    expect(messageOf(next)).toContain("Jonas Berg answered your question");
    expect(messageOf(next)).toContain("Per project");
    expect(messageOf(next)).toContain("isn't your owner's yes");
    expect(await tick()).toBe(0);
    expect(await states()).toEqual(["answered"]);
    // Answered once: not again, and it's no way into the bot's thread.
    expect((await as(jonas, "POST", `/v1/app/decisions/${d!.id}`, { option: "Monthly" })).status).toBe(409);
    expect((await as(jonas, "GET", `/v1/app/routines/${scout}/thread`)).status).toBe(404);
  });

  it("why this person isn't posted where the bot works (a Slack or Teams thread)", async () => {
    const before = s.bots.onSaid;
    const posted: unknown[] = [];
    s.bots.onSaid = (...a) => void posted.push(a.slice(2));
    try {
      await ask(await brain(await start(scout)), "Jonas");
    } finally {
      s.bots.onSaid = before;
    }
    expect(JSON.stringify(posted)).toContain("Ask Jonas Berg this?");
    expect(JSON.stringify(posted)).not.toContain(WHY);
  });

  it("the owner's no, or a yes with a but, sends nothing", async () => {
    const run = await start(scout);
    const c = await brain(run);
    await ask(c, "Jonas");
    await reply("Not now");
    expect(await ask(c, "Jonas")).toContain("said no to asking them exactly this");
    await ask(c, "Jonas", "Who signs for Graz?");
    await reply("Yes, but ask about Linz too");
    await tick();
    expect(await states()).toEqual(["declined", "changed"]);
    expect(await waiting(jonas)).toEqual([]);
    await finish(run);
    expect(messageOf(await start(scout))).toContain("ask about Linz too");
  });

  it("Ambient's word isn't the owner's yes", async () => {
    const run = await start(scout);
    await ask(await brain(run), "Jonas");
    const actor = { uid: lena.user.uid, name: "Lena Vogel", personal: true, teams: [], canWritePersonal: true, canWriteTeams: true } as never;
    await s.bots.postAsAmbient(actor, scout, "Send it");
    await tick();
    expect(await states()).toEqual(["proposed"]);
    expect(await waiting(jonas)).toEqual([]);
  });

  it('"Not now" from the person ends it, and keeps the bot away for two days', async () => {
    const d = await sent();
    expect((await as(jonas, "POST", `/v1/app/decisions/${d.id}/dismiss`)).status).toBe(200);
    await until(states, (x) => x[0] === "dismissed");
    const next = await start(scout);
    expect(messageOf(next)).toContain('Jonas Berg said "Not now"');
    const c = await brain(next);
    expect(await ask(c, "Jonas", "Something else?")).toContain('said "Not now" to you in the last 2 days');
    await age(2 * DAY + 1000);
    expect(await ask(c, "Jonas", "Something else?")).toContain("Nothing has been sent yet");
  });

  it("nobody answers for 5 days: the card goes, and the bot hears it", async () => {
    await sent();
    await age(4 * DAY);
    await tick();
    expect(await waiting(jonas)).toHaveLength(1);
    await age(DAY + 1);
    await tick();
    expect(await waiting(jonas)).toEqual([]);
    expect(messageOf(await start(scout))).toContain("didn't answer your question");
  });

  it("someone who left the team since doesn't answer the team's bots", async () => {
    const d = await sent();
    const row = await s.t.run(async (ctx) => {
      const m = (await ctx.db.query("members").collect()).find((x) => String(x.userId) === jonas.user.uid)!;
      await ctx.db.delete(m._id);
      const { _id, _creationTime, ...rest } = m;
      return rest;
    });
    try {
      await as(jonas, "POST", `/v1/app/decisions/${d.id}`, { option: "Something about Graz" });
      await until(states, (x) => x[0] === "failed");
      await tick();
      const said = messageOf(await start(scout));
      expect(said).toContain("couldn't be put to");
      expect(said).not.toContain("Something about Graz");
    } finally {
      await s.t.run(async (ctx) => void (await ctx.db.insert("members", row)));
    }
  });
});

describe("the setting", () => {
  it('"auto": it goes to the person at once, and its owner isn\'t asked', async () => {
    await settings(scout, { people: "auto" });
    const run = await start(scout);
    expect(await ask(await brain(run), "Jonas")).toContain("on its way to Jonas Berg");
    expect(await openQuestion()).toBeNull();
    expect((await waiting(jonas)).map((d) => d.question)).toEqual([Q]);
    // She can read in its thread whom it asked what, and why.
    const said = ((await as(lena, "GET", `/v1/app/routines/${scout}/thread`)).json.messages as { role: string; text: string }[]).map((m) => [m.role, m.text]);
    expect(said).toEqual([["bot", `I asked Jonas Berg: ${Q}\n\nWhy Jonas Berg: ${WHY}`]]);
  });

  it('"off": it doesn\'t know them and can\'t ask; turned off after the yes, nothing goes out', async () => {
    const run = await start(scout);
    await ask(await brain(run), "Jonas");
    await s.t.run(async (ctx) => {
      const a = (await ctx.db.query("botPersonAsks").collect())[0]!;
      await ctx.db.patch(a._id, { status: "approved" });
    });
    await settings(scout, { people: "off" });
    expect(((await as(lena, "GET", "/v1/app/routines")).json.routines as { id: string; bot: { people: string } }[]).find((r) => r.id === scout)!.bot.people).toBe("off");
    await tick();
    expect(await waiting(jonas)).toEqual([]);
    expect(await states()).toEqual(["failed"]);
    await finish(run);
    const off = await start(scout);
    expect((off.json.workspace as { system: string }).system).not.toContain("ask_person");
    expect(await tools(off)).not.toContain("ask_person");
  });
});

describe("nobody is asked too much", () => {
  const add = (n: number, more: Json) => s.t.run(async (ctx) => {
    const run = (await ctx.db.query("routineRuns").collect())[0]!;
    for (let i = 0; i < n; i++) await ctx.db.insert("botPersonAsks", { fromId: scout, toUid: lena.user.uid, fromRunId: run._id, chain: "c", hash: `h${i}`, status: "answered", iv: "-", ct: "-", createdAt: Date.now() - 1000, expiresAt: Date.now() + DAY, ...more } as never);
  });

  it("one question to a person at a time, 2 waiting for the owner, 3 with people, 5 a day", async () => {
    const c = await brain(await start(scout));
    await ask(c, "Jonas");
    expect(await ask(c, "Jonas", "And another thing?")).toContain("already waiting");
    // Left lying for 3 days it holds nothing up; and the bot hears what it has left.
    await age(3 * DAY + 1000);
    expect(await ask(c, "Jonas", "And another thing?")).toContain("You can ask people 4 more times today.");
    const clear = () => s.t.run(async (ctx) => { for (const a of await ctx.db.query("botPersonAsks").collect()) await ctx.db.delete(a._id); });
    for (const [n, status, says] of [[2, "proposed", "already wait for your owner's yes"], [3, "sent", "3 people already have a question"], [5, "answered", "5 times in the last 24 hours"]] as const) {
      await clear();
      await add(n, { status });
      expect(await ask(c, "Jonas")).toContain(says);
    }
  });

  it("5 a day to one person, from all bots that aren't theirs", async () => {
    await settings(scout, { people: "auto" });
    const c = await brain(await start(scout));
    await add(5, { toUid: jonas.user.uid, fromId: builder, sentAt: Date.now() - 1000 });
    expect(await ask(c, "Jonas")).toContain("got enough questions from bots today");
    expect(await waiting(jonas)).toEqual([]);
  });

  it("not by a run that answers another bot or does what one handed over", async () => {
    const run = await start(scout);
    expect(await tools(run)).toContain("ask_person");
    const state = (fields: (ctx: any, r: any) => Promise<Json>) => s.t.run(async (ctx) => {
      const r = (await ctx.db.query("routineRuns").collect()).find((x) => String(x._id) === run.runId)!;
      await ctx.db.patch(r._id, (await fields(ctx, r)) as never);
    });
    await state(async (ctx, r) => ({ askId: await ctx.db.insert("botAsks", { fromId: builder, toId: scout, fromRunId: r._id, chain: "c", hash: "h", status: "running", createdAt: 1, expiresAt: 1 }) }));
    expect(await tools(run)).not.toContain("ask_person");
    await state(async (ctx, r) => {
      const h = await ctx.db.insert("botHandovers", { fromId: builder, toId: scout, fromRunId: r._id, chain: "c", hash: "h", status: "running", iv: "-", ct: "-", createdAt: 1, expiresAt: 1 });
      return { askId: undefined, handoverId: h };
    });
    expect(await tools(run)).not.toContain("ask_person");
  });

  it("a bot that's deleted takes its questions with it", async () => {
    const id = ((await as(lena, "POST", "/v1/app/routines", { name: "Shortlived", prompt: "x", schedule: needed, bot: { people: "auto" } })).json.routine as { id: string }).id;
    await ask(await brain(await start(id)), "Jonas");
    expect(await waiting(jonas)).toHaveLength(1);
    await as(lena, "DELETE", `/v1/app/routines/${id}`);
    expect(await waiting(jonas)).toEqual([]);
    expect(await states()).toEqual([]);
  });
});

it("the instructions say who to turn to, and don't list a big team in full", () => {
  const names = Array.from({ length: 34 }, (_, i) => `Person ${i}`);
  expect(peopleLines(names, true)).toContain('"Person 29" and 4 more');
  expect(peopleLines(names, true)).toContain("ask_bot");
  expect(peopleLines(["Jonas Berg"], false)).not.toContain("ask_bot");
});
