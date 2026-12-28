// The read-only status for whoever looks after a server (gateway/src/ops-status.ts).
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { describe, expect, it } from "vitest";
import { masked, opsStatusRouter, RecentErrors } from "../src/ops-status.ts";

describe("masked", () => {
  it("keeps what went wrong and drops who and with which key", () => {
    expect(masked("[push] apns refused: 403 BadEnvironmentKeyInToken")).toBe("[push] apns refused: 403 BadEnvironmentKeyInToken");
    expect(masked("no account for lena.vogel+a@mail.example.com\nquoted page")).toBe("no account for <email>");
    expect(masked("GET https://api.example.com/v1/x?token=abc failed")).toBe("GET https://api.example.com/v1/x?<…> failed");
    // Made up here, so no scanner takes them for real ones.
    const fake = ["xoxb", "1234567890", "abcdefgh"].join("-");
    expect(masked(`slack said no to ${fake}`)).toBe("slack said no to <key>");
    expect(masked(`Authorization: Bearer ${"a1".repeat(12)}`)).toBe("Authorization: Bearer <key>");
    expect(masked(`key ${"a1b2".repeat(12)} refused`)).toBe("key <key> refused");
    expect(masked("x ".repeat(400))).toHaveLength(300);
  });
});

describe("recent errors", () => {
  it("counts the same line once, newest first, and still prints", () => {
    const printed: unknown[][] = [];
    const c = { warn: (...a: unknown[]) => void printed.push(a), error: (...a: unknown[]) => void printed.push(a) };
    const errors = new RecentErrors();
    errors.watch(c);
    c.warn("[sync] %s failed", "acme");
    c.error("[gateway]", new Error("boom"));
    c.warn("[sync] acme failed");
    expect(printed).toHaveLength(3);
    expect(errors.list().map((l) => [l.level, l.count, l.text])).toEqual([
      ["warn", 2, "[sync] acme failed"],
      ["error", 1, "[gateway] Error: boom"],
    ]);
  });

  it("keeps the last 100 different lines", () => {
    const errors = new RecentErrors();
    for (let i = 0; i < 130; i++) errors.add("warn", `line ${i}`, i);
    expect(errors.list()).toHaveLength(100);
    expect(errors.list()[0]!.text).toBe("line 129");
  });
});

describe("GET /v1/ops/status", () => {
  it("answers only the ops token, with the open problems and recent errors", async () => {
    const stateFile = join(await mkdtemp(join(tmpdir(), "ops-")), "state.json");
    await writeFile(stateFile, JSON.stringify({ open: { "team:acme:repo": { since: 0, lastAlert: 0, text: "Team Acme: repo sync failing" } } }));
    await utimes(stateFile, 60, 60);
    const errors = new RecentErrors();
    errors.add("error", "boom", 0);
    const widgetPushes = { people: 1, days: [{ day: "2026-12-28", urgent: 2, news: 3, failed: 0, gone: 0, held: 1, busiest: 5 }] };
    const server = express().use(opsStatusRouter({ token: "right-token", errors, stateFile, version: "1", startedAt: 0, widgets: () => widgetPushes })).listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const get = (authorization?: string) => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/ops/status`, { headers: authorization ? { authorization } : {} });
    try {
      expect((await get()).status).toBe(401);
      expect((await get("Bearer wrong")).status).toBe(401);
      const ok = await get("Bearer right-token");
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({
        version: "1",
        startedAt: "1970-01-01T00:00:00.000Z",
        widgetPushes,
        checkedAt: "1970-01-01T00:01:00.000Z",
        problems: [{ key: "team:acme:repo", text: "Team Acme: repo sync failing", since: "1970-01-01T00:00:00.000Z" }],
        errors: [{ text: "boom", level: "error", first: "1970-01-01T00:00:00.000Z", last: "1970-01-01T00:00:00.000Z", count: 1 }],
      });
      // Without the health check's file the problems are unknown, not none.
      await rm(stateFile);
      expect(await (await get("Bearer right-token")).json()).toMatchObject({ checkedAt: null, problems: null });
    } finally {
      server.close();
    }
  });
});
