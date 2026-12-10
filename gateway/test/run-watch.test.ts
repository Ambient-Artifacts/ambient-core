// What happens to a bot's run when things outside it go wrong (docs/bots.md): its computer goes
// away mid-run ("A run its computer lost"), the computer's Claude account reaches its plan limit
// ("When Claude's limit is reached"), or its check finds nothing to do ("A check before the run").
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { claudeLimit } from "../src/bots/messages.ts";
import { LOST_AFTER_MS } from "../src/routines/service.ts";
import { appCall, signIn, startStack, type AppSession, type Stack } from "./helpers.ts";

const daily = { every: "day", time: "09:00", timezone: "Europe/Vienna" };
const info = { hostname: "srv-test", os: "Linux 6.8", runner: "0.22.0", claude: "2.1.300 (Claude Code)" };

type R = { id: string; runRequested: boolean; lastRun: { status: string } | null; bot: { state: string } | null };
type Msg = { role: string; kind: string; text: string };

let s: Stack;
let lena: AppSession;
let host: string;

const hostCall = async (token: string, method: string, path: string, body?: unknown) => {
  const res = await fetch(`${s.origin}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const t = await res.text();
  return { status: res.status, json: t ? (JSON.parse(t) as Record<string, unknown>) : {} };
};
const one = async (id: string) => ((await appCall(s, lena.access_token, "GET", "/v1/app/routines")).json.routines as R[]).find((r) => r.id === id)!;
const thread = async (id: string) => ((await appCall(s, lena.access_token, "GET", `/v1/app/routines/${id}/thread`)).json as { messages: Msg[] }).messages;
const makeBot = async (name: string) => {
  const made = await appCall(s, lena.access_token, "POST", "/v1/app/routines", { name, prompt: "Look at the issues.", schedule: daily, bot: {} });
  expect(made.status, JSON.stringify(made.json)).toBe(200);
  return (made.json.routine as R).id;
};
const start = async (id: string) => {
  const out = await hostCall(host, "POST", `/v1/host/routines/${id}/runs`);
  expect(out.status, JSON.stringify(out.json)).toBe(200);
  return (out.json.run as { id: string }).id;
};
/** Moves a run's last sign of life back in time, as if its runner had gone quiet that long ago. */
const quietFor = async (runId: string, ms: number) => {
  await s.t.run(async (ctx) => {
    const run = (await ctx.db.get(runId as never)) as { startedAt: number; routineId: string } | null;
    const at = Date.now() - ms;
    const startedAt = Math.min(run!.startedAt, at - 1000);
    await ctx.db.patch(runId as never, { startedAt, aliveAt: at } as never);
    // The routine's last run is the same run: it's known by when it started.
    await ctx.db.patch(run!.routineId as never, { lastRun: { status: "running", startedAt } } as never);
  });
};

beforeAll(async () => {
  s = await startStack({});
  lena = await signIn(s, "apple-lena-runs", "Lena Vogel");
  const code = String((await appCall(s, lena.access_token, "POST", "/v1/app/computers", { name: "Build server" })).json.code);
  host = String((await hostCall("", "POST", "/v1/host/setup", { code, info })).json.token);
});
afterAll(() => s.close());

describe("a run its computer lost", () => {
  it("is ended with a note once its runner has been quiet for five minutes, and not before", async () => {
    const id = await makeBot("Issue triage");
    const runId = await start(id);
    // The runner's minute call says it's still going.
    expect((await hostCall(host, "PATCH", `/v1/host/runs/${runId}`, { alive: true })).status).toBe(204);
    await quietFor(runId, LOST_AFTER_MS - 60_000);
    expect(await s.routines.endLostRuns()).toBe(0);
    expect((await one(id)).bot?.state).toBe("working");

    await quietFor(runId, LOST_AFTER_MS + 2 * 60_000);
    expect(await s.routines.endLostRuns()).toBe(1);
    expect((await one(id)).bot?.state).toBe("stuck");
    const last = (await thread(id)).at(-1)!;
    expect(last.kind).toBe("failure");
    expect(last.text).toMatch(/stopped reporting 7 minutes ago: Build server went offline, restarted or lost its connection/);
    // Once is enough.
    expect(await s.routines.endLostRuns()).toBe(0);
  });

  it("takes the real result when the runner comes back and reports after all", async () => {
    const id = await makeBot("Late reporter");
    const runId = await start(id);
    await hostCall(host, "PATCH", `/v1/host/runs/${runId}`, { alive: true });
    await quietFor(runId, LOST_AFTER_MS + 60_000);
    expect(await s.routines.endLostRuns()).toBe(1);
    expect((await hostCall(host, "POST", `/v1/host/runs/${runId}`, { status: "succeeded", summary: "Triaged 4 issues.", sessionId: "sess-late" })).status).toBe(204);
    expect((await one(id)).lastRun?.status).toBe("succeeded");
    expect((await thread(id)).map((m) => m.kind)).toEqual(["failure", "result"]);
  });

  it("leaves an older runner's run alone when it sent progress and then went quiet", async () => {
    const id = await makeBot("Long build");
    const runId = await start(id);
    // Runners before 0.22.0 send progress only when their summary changes, never "alive".
    expect((await hostCall(host, "PATCH", `/v1/host/runs/${runId}`, { summary: "· Bash: npm run build" })).status).toBe(204);
    const run = await s.t.run(async (ctx) => ctx.db.get(runId as never));
    expect((run as { aliveAt?: number }).aliveAt).not.toBeGreaterThan((run as { startedAt: number }).startedAt);
    // Long after, still not taken for lost.
    await s.t.run(async (ctx) => {
      const old = Date.now() - (LOST_AFTER_MS + 30 * 60_000);
      await ctx.db.patch(runId as never, { startedAt: old, aliveAt: old } as never);
      await ctx.db.patch(id as never, { lastRun: { status: "running", startedAt: old } } as never);
    });
    expect(await s.routines.endLostRuns()).toBe(0);
    expect((await one(id)).bot?.state).toBe("working");
  });

  it("leaves runs from older runners alone: they never said they're going", async () => {
    const id = await makeBot("Old runner");
    const runId = await start(id);
    await s.t.run(async (ctx) => {
      const old = Date.now() - 60 * 60_000;
      await ctx.db.patch(runId as never, { startedAt: old, aliveAt: old } as never);
    });
    expect(await s.routines.endLostRuns()).toBe(0);
    expect((await one(id)).bot?.state).toBe("working");
  });
});

describe("Claude's limit", () => {
  let first: string;
  let second: string;
  let computerId: string;

  it("holds the run instead of failing it: a note in the thread, asleep, nobody pushed, and it's asked for again", async () => {
    computerId = String(((await appCall(s, lena.access_token, "GET", "/v1/app/routines")).json.computers as { id: string }[])[0]!.id);
    first = await makeBot("Release notes");
    second = await makeBot("Changelog");
    // Lena writes to it: the run that starts with her message hits the limit.
    await appCall(s, lena.access_token, "POST", `/v1/app/routines/${first}/thread`, { text: "Write this week's notes." });
    const runId = await start(first);
    await hostCall(host, "POST", `/v1/host/runs/${runId}`, { status: "failed", summary: "Claude Code ended with exit code 1.\n\nYou've hit your session limit · resets 11pm (UTC)" });
    const r = await one(first);
    expect(r.lastRun?.status).toBe("failed");
    expect(r.bot?.state).toBe("asleep");
    expect(r.runRequested).toBe(true);
    const last = (await thread(first)).at(-1)!;
    expect(last.kind).toBe("result");
    expect(last.text).toMatch(/^Paused: the Claude account on Build server reached its session limit\. I'll carry on by myself when it resets \(/);
  });

  it("keeps the computer's other Claude runs from starting until the reset, and starts them after", async () => {
    // The computer's check-in leaves out what waits, so the runner doesn't keep trying.
    const sync = await hostCall(host, "POST", "/v1/host/sync", { info });
    expect(sync.status).toBe(200);
    const routines = sync.json.routines as { id: string; runRequested: boolean }[];
    expect(routines.find((x) => x.id === first)?.runRequested).toBe(false);
    // A scheduled run of another bot there is refused, and asked for so it isn't lost.
    const refused = await hostCall(host, "POST", `/v1/host/routines/${second}/runs`);
    expect(refused.status).toBe(409);
    expect(refused.json.error).toBe("claude_held");
    expect((await one(second)).runRequested).toBe(true);

    // The reset comes.
    await s.t.run(async (ctx) => ctx.db.patch(computerId as never, { claudeHeldUntil: Date.now() - 1000 } as never));
    const after = (await hostCall(host, "POST", "/v1/host/sync", { info })).json.routines as { id: string; runRequested: boolean }[];
    expect(after.find((x) => x.id === first)?.runRequested).toBe(true);
    // The held run starts again with the message it started with.
    const again = await hostCall(host, "POST", `/v1/host/routines/${first}/runs`);
    expect(again.status).toBe(200);
    expect((again.json.resume as { message: string }).message).toBe("Lena Vogel wrote to you in the Ambient app: Write this week's notes.");
    await hostCall(host, "POST", `/v1/host/runs/${(again.json.run as { id: string }).id}`, { status: "succeeded", summary: "Notes are in PR #12.", sessionId: "sess-1" });
    expect((await one(first)).bot?.state).toBe("done");
  });

  it("is let go early when Claude answers on the computer again", async () => {
    await s.t.run(async (ctx) => ctx.db.patch(computerId as never, { claudeHeldUntil: Date.now() + 3600_000 } as never));
    // A run that started before the hold (it's running already) and works clears it.
    const runId = await s.t.run(async (ctx) => {
      const r = (await ctx.db.get(second as never)) as { userId: string };
      return ctx.db.insert("routineRuns", { routineId: second, userId: r.userId, hostId: computerId, trigger: "manual", status: "running", startedAt: Date.now() } as never);
    });
    await hostCall(host, "POST", `/v1/host/runs/${String(runId)}`, { status: "succeeded", summary: "Changelog updated." });
    const h = await s.t.run(async (ctx) => ctx.db.get(computerId as never));
    expect((h as { claudeHeldUntil?: number }).claudeHeldUntil).toBeUndefined();
  });
});

describe("a run its check skipped", () => {
  it("says nothing in the thread and leaves the bot asleep", async () => {
    const id = await makeBot("Inbox watch");
    const runId = await start(id);
    expect((await hostCall(host, "POST", `/v1/host/runs/${runId}`, { status: "succeeded", quiet: true, summary: "Its check found nothing new." })).status).toBe(204);
    expect(await thread(id)).toEqual([]);
    const r = await one(id);
    expect(r.lastRun?.status).toBe("succeeded");
    expect(r.bot?.state).toBe("asleep");
  });
});

describe("reading Claude's limit", () => {
  // 2026-12-10 10:00 UTC.
  const now = Date.UTC(2026, 11, 10, 10, 0);

  it("reads the reset time Claude Code gives, in its zone", () => {
    expect(claudeLimit("You've hit your session limit · resets 7pm (UTC)", now)).toEqual({ kind: "session", until: Date.UTC(2026, 11, 10, 19, 0) });
    expect(claudeLimit("You've hit your session limit · resets 7:40pm (UTC)", now)).toEqual({ kind: "session", until: Date.UTC(2026, 11, 10, 19, 40) });
    // Vienna is UTC+1 in December.
    expect(claudeLimit("You've hit your session limit · resets 3pm (Europe/Vienna)", now)).toEqual({ kind: "session", until: Date.UTC(2026, 11, 10, 14, 0) });
    // A time that has passed today is tomorrow's.
    expect(claudeLimit("You've hit your session limit · resets 4am (UTC)", now)).toEqual({ kind: "session", until: Date.UTC(2026, 11, 11, 4, 0) });
    expect(claudeLimit("You've hit your weekly limit · resets Dec 14, 4am (UTC)", now)).toEqual({ kind: "weekly", until: Date.UTC(2026, 11, 14, 4, 0) });
    // "Jan 2" read in December is next year's.
    expect(claudeLimit("You've hit your weekly limit · resets Jan 2, 4am (UTC)", Date.UTC(2026, 11, 30, 10, 0))).toEqual({ kind: "weekly", until: Date.UTC(2027, 0, 2, 4, 0) });
    expect(claudeLimit("Claude AI usage limit reached|1796936400", now)).toEqual({ kind: "usage", until: 1796936400_000 });
  });

  it("waits an hour when it can't read when, and isn't fooled by other failures", () => {
    expect(claudeLimit("You've hit your session limit", now)).toEqual({ kind: "session", until: now + 3600_000 });
    expect(claudeLimit("You've hit your session limit · resets soon", now)).toEqual({ kind: "session", until: now + 3600_000 });
    expect(claudeLimit("Failed to authenticate: OAuth token revoked.", now)).toBeNull();
    expect(claudeLimit("Claude Code ended with exit code 1.\n\nError: ENOENT", now)).toBeNull();
    // A misread far in the future isn't a week of waiting.
    expect(claudeLimit("Claude AI usage limit reached|1999999999", now)).toEqual({ kind: "usage", until: now + 3600_000 });
  });
});
