// A team's Amb on a computer (bots/team-amb.ts): the computer gets a token for that team alone, and
// the gateway takes such a token only at the team's /t/<slug>/mcp. The runner has to put that
// address in the session's MCP config; before 0.21.1 it always wrote /mcp, so every team lane got
// "401 token is not valid for this resource" from Ambient's tools.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const RUNNER = join(import.meta.dirname, "..", "..", "runner", "ambient-runner.mjs");

let runner: ChildProcess | undefined;
let server: Server | undefined;
afterEach(() => {
  runner?.kill();
  server?.close();
});

/** A gateway that hands out `jobs` one at a time and collects the replies. */
async function fakeGateway(jobs: object[]) {
  const replies: { id: string; body: { text?: string; error?: string } }[] = [];
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      if (req.method === "GET" && req.url === "/v1/host/ambient/next") {
        const job = jobs.shift();
        if (!job) return setTimeout(() => (res.writeHead(204), res.end()), 200);
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify(job));
      }
      const m = /^\/v1\/host\/ambient\/([0-9a-z-]+)$/.exec(req.url ?? "");
      if (req.method === "POST" && m) {
        replies.push({ id: m[1]!, body: JSON.parse(raw || "{}") });
        res.writeHead(200, { "content-type": "application/json" });
        return res.end("{}");
      }
      // Lanes' session backups and anything else: nothing here.
      res.writeHead(404, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  return { origin: `http://127.0.0.1:${(server!.address() as AddressInfo).port}`, replies };
}

const job = (id: string, over: object) => ({
  id,
  uid: "u-lena",
  name: "Lena",
  text: "what's new?",
  instructions: "You are Ambient.",
  mode: "chat",
  fresh: false,
  history: [],
  ...over,
});

describe("a team's lane on a computer", () => {
  it("points Ambient's tools at the team's MCP address; the person's own chat stays on /mcp", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ambient-team-lane-"));
    const bin = join(dir, "bin");
    mkdirSync(bin);
    // claude: keeps the MCP config it was started with (by session folder), one reply per message.
    writeFileSync(
      join(bin, "claude"),
      `#!/bin/sh
prev=""; for a in "$@"; do if [ "$prev" = "--mcp-config" ]; then cp "$a" mcp-seen.json; fi; prev="$a"; done
while IFS= read -r line; do
  echo "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"is_error\\":false,\\"result\\":\\"ok\\",\\"session_id\\":\\"s-1\\",\\"num_turns\\":1}"
done
`,
    );
    chmodSync(join(bin, "claude"), 0o755);
    const claudeEnv = join(dir, "claude.env");
    writeFileSync(claudeEnv, `CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-${"t".repeat(30)}\n`);
    const lane = "team-0123456789abcdef01234567";
    const gw = await fakeGateway([
      job("job-team", { lane, token: "amb_pat_team", ambient: "/t/acme/mcp" }),
      job("job-own", { token: "amb_pat_own" }),
      // Anything but a team's MCP address falls back to /mcp (the gateway's own paths only).
      job("job-odd", { lane: "team-ffffffffffffffffffffffff", token: "amb_pat_x", ambient: "https://elsewhere.example/mcp" }),
    ]);
    runner = spawn(process.execPath, [RUNNER, "ambient"], {
      env: {
        AMBIENT_CLAUDE_ENV: claudeEnv,
        AMBIENT_CONFIG_DIR: "/nonexistent/ambient-runner",
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        AMBIENT_SYSTEM_PATH: `${bin}:/usr/bin:/bin`,
        HOME: dir,
        AMBIENT_SERVER: gw.origin,
        AMBIENT_HOST_TOKEN: "host-token",
        AMBIENT_CLAUDE: join(bin, "claude"),
        AMBIENT_STATE_DIR: join(dir, "state"),
        AMBIENT_AMBIENT_HOME: dir,
      },
    });
    let out = "";
    runner.stdout?.on("data", (d) => (out += d));
    runner.stderr?.on("data", (d) => (out += d));
    for (let i = 0; i < 100 && gw.replies.length < 3; i++) await new Promise((r) => setTimeout(r, 100));
    expect(gw.replies.map((r) => r.id).sort(), out).toEqual(["job-odd", "job-own", "job-team"]);
    expect(gw.replies.every((r) => r.body.text === "ok"), out).toBe(true);

    const seen = (folder: string) =>
      (JSON.parse(readFileSync(join(folder, "mcp-seen.json"), "utf8")) as { mcpServers: { ambient: { url: string; headers: Record<string, string> } } }).mcpServers.ambient;
    expect(seen(join(dir, "ambient", "lanes", lane))).toEqual({ type: "http", url: `${gw.origin}/t/acme/mcp`, headers: { Authorization: "Bearer amb_pat_team" } });
    expect(seen(join(dir, "ambient", "u-lena"))).toEqual({ type: "http", url: `${gw.origin}/mcp`, headers: { Authorization: "Bearer amb_pat_own" } });
    expect(seen(join(dir, "ambient", "lanes", "team-ffffffffffffffffffffffff")).url).toBe(`${gw.origin}/mcp`);
  }, 20_000);
});

describe("a session started again while its old one is still ending", () => {
  it("answers the new turn: the old session's end isn't taken for the new one's failure", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ambient-restart-"));
    const bin = join(dir, "bin");
    mkdirSync(bin);
    // claude: answers after 2 s; told to stop, it takes 1 s to end, with 143 (as Claude Code does).
    writeFileSync(
      join(bin, "claude"),
      `#!/bin/bash
trap 'sleep 1; exit 143' TERM
while IFS= read -r line; do
  sleep 2
  echo "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"is_error\\":false,\\"result\\":\\"answer from $$\\",\\"session_id\\":\\"s-1\\",\\"num_turns\\":1}"
done
`,
    );
    chmodSync(join(bin, "claude"), 0o755);
    const claudeEnv = join(dir, "claude.env");
    writeFileSync(claudeEnv, `CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-${"t".repeat(30)}\n`);
    // The same lane twice; the second with a new token (as after a gateway restart): its session starts again.
    const lane = "team-0123456789abcdef01234567";
    const gw = await fakeGateway([
      job("first", { lane, token: "amb_pat_old", ambient: "/t/acme/mcp" }),
      job("second", { lane, token: "amb_pat_new", ambient: "/t/acme/mcp" }),
    ]);
    runner = spawn(process.execPath, [RUNNER, "ambient"], {
      env: {
        AMBIENT_CLAUDE_ENV: claudeEnv,
        AMBIENT_CONFIG_DIR: "/nonexistent/ambient-runner",
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        AMBIENT_SYSTEM_PATH: `${bin}:/usr/bin:/bin`,
        HOME: dir,
        AMBIENT_SERVER: gw.origin,
        AMBIENT_HOST_TOKEN: "host-token",
        AMBIENT_CLAUDE: join(bin, "claude"),
        AMBIENT_STATE_DIR: join(dir, "state"),
        AMBIENT_AMBIENT_HOME: dir,
      },
    });
    let out = "";
    runner.stdout?.on("data", (d) => (out += d));
    runner.stderr?.on("data", (d) => (out += d));
    for (let i = 0; i < 120 && gw.replies.length < 2; i++) await new Promise((r) => setTimeout(r, 100));
    await new Promise((r) => setTimeout(r, 1_500));
    const second = gw.replies.find((r) => r.id === "second");
    expect(second?.body.error, out).toBeUndefined();
    expect(second?.body.text, out).toMatch(/^answer from \d+$/);
    // Why it started again, and the old one's end, are in the log.
    expect(out).toContain("Closed the session of team-0123456 to start it again: a new token");
    expect(out).toMatch(/The closed session of team-0123456 ended \(exit 143\)/);
  }, 30_000);
});
