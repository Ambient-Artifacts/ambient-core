// Health check: invariants on a real stack, and when alerts are sent.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { alerts, checkHealth } from "../src/worker/health.ts";
import { startStack, type Stack } from "./helpers.ts";
import { TeamLink } from "../src/teams.ts";

let s: Stack;
beforeAll(async () => {
  s = await startStack();
});
afterAll(() => s.close());

const H = 3_600_000;

describe("health check", () => {
  it("is green when the gateway and team servers answer and nothing waits", async () => {
    const link = new TeamLink(s.origin, s.config.signingKeys[0]!);
    const { problems, summary } = await checkHealth({
      control: s.control,
      gatewayUrl: s.origin,
      unit: async () => ({ result: "success", lastRunAt: Date.now() - 5 * 60_000 }),
      teamToken: (team) => link.token(team, "health"),
    });
    expect(problems).toEqual([]);
    expect(summary[0]).toBe("gateway ok");
    expect(summary.some((l) => l.startsWith("acme:"))).toBe(true);
  });

  it("flags a dead gateway, a stalled worker and a failed unit", async () => {
    const { problems } = await checkHealth({
      control: s.control,
      gatewayUrl: "http://127.0.0.1:9",
      unit: async () => ({ result: "exit-code", lastRunAt: Date.now() - 2 * H }),
    });
    expect(problems.map((p) => p.key).sort()).toEqual(["gateway", "personal:stalled", "personal:unit"]);
  });
});

describe("health check names who a failure is about", () => {
  it("says which person's upkeep and repo sync failed and why, without what their page says", async () => {
    const uid = await s.t.run(async (ctx) => {
      const id = await ctx.db.insert("users", { name: "Vera Fail", createdAt: 1, personalSeq: 1 } as never);
      await ctx.db.insert("personalWork", { userId: id, done: [], lastSeq: 1, lastRunAt: Date.now() - H, lastStatus: "failed", lastResult: JSON.stringify({ error: "Claude Code couldn't write the page: Not logged in · Please run /login" }), lintHistory: [] });
      await ctx.db.insert("repos", { userId: id, url: "https://example.com/w.git", branch: "main", tokenIv: "i", tokenCt: "c", status: "error", lastError: "Nested mappings are not allowed in compact mappings at line 9, column 10:\n\ncompany: Secret Labs (brand: Hidden)\n", createdAt: 1 });
      return id;
    });
    const { problems, summary } = await checkHealth({ control: s.control, gatewayUrl: s.origin });
    // People's own repos, named as such: a team's repo has its own line.
    expect(summary).toContain("personal repos: 1 connected, 1 failing");
    const upkeep = problems.find((p) => p.key === "personal:failed")!;
    expect(upkeep.text).toBe(`Personal upkeep failed for 1 user(s) in the last 24h: Vera Fail (${uid}) (Claude Code couldn't write the page: Not logged in · Please run /login)`);
    const repo = problems.find((p) => p.key === "repos:error")!;
    expect(repo.text).toBe(`Repo sync failing for 1 user(s): Vera Fail (${uid}) (Nested mappings are not allowed in compact mappings at line 9, column 10:)`);
    expect(repo.text).not.toContain("Secret Labs");
  });
});

describe("alerts", () => {
  const p = { key: "team:acme:down", text: "Team Acme server unreachable" };

  it("alerts once for a new problem, repeats daily, and says when it recovered", () => {
    const first = alerts({ open: {} }, [p], 0, false, []);
    expect(first.messages).toEqual(["🔴 Team Acme server unreachable"]);
    expect(alerts(first.state, [p], 1 * H, false, []).messages).toEqual([]);
    expect(alerts(first.state, [p], 25 * H, false, []).messages).toEqual(["🔴 Still: Team Acme server unreachable"]);
    expect(alerts(first.state, [], 2 * H, false, []).messages).toEqual(["🟢 Recovered: Team Acme server unreachable"]);
  });

  it("posts the daily heartbeat even when all is green", () => {
    expect(alerts({ open: {} }, [], 0, true, ["gateway ok"]).messages).toEqual(["Ambient daily: all green.\ngateway ok"]);
    // Problems already reported are still named, not only counted.
    const open = { open: { "team:acme:down": { since: 0, lastAlert: 0, text: "Team Acme server unreachable" } } };
    expect(alerts(open, [{ key: "team:acme:down", text: "Team Acme server unreachable" }], 1 * H, true, ["gateway ok"]).messages).toEqual([
      "Ambient daily: 1 open problem(s).\n🔴 Team Acme server unreachable\n\ngateway ok",
    ]);
  });
});
