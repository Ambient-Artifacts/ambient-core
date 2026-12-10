// The runner's side of three things that go wrong around a run (docs/bots.md): it tells the
// gateway every minute that a run is still going ("A run its computer lost"), it leaves a run the
// gateway holds at Claude's limit alone ("When Claude's limit is reached"), and it runs a bot's
// check before a scheduled run ("A check before the run"). The real runner script against a
// stand-in gateway, a stand-in claude (a run on the computer itself) and a stand-in podman.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const RUNNER = join(import.meta.dirname, "..", "..", "runner", "ambient-runner.mjs");
const HOST_TOKEN = "host-token-test";
const RUN_TOKEN = "run-token-test";

let start: { status: number; body: Record<string, unknown> } = { status: 200, body: {} };
let finished: Record<string, unknown> | null = null;
let patches: Record<string, unknown>[] = [];
let server: Server;
let origin = "";
let dir = "";
let bin = "";
let work = "";
let volume = "";

const result = (text: string) => `echo '{"type":"result","subtype":"success","is_error":false,"result":"${text}","total_cost_usd":0.1,"num_turns":2,"session_id":"sess-1"}'`;

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://x");
      if (req.method === "POST" && /^\/v1\/host\/routines\/[a-z0-9]+\/runs$/.test(url.pathname)) {
        res.writeHead(start.status, { "content-type": "application/json" }).end(JSON.stringify(start.body));
      } else if (req.method === "POST" && url.pathname.startsWith("/v1/host/runs/") && !url.pathname.endsWith("/live")) {
        finished = JSON.parse(body) as Record<string, unknown>;
        res.writeHead(204).end();
      } else if (req.method === "PATCH" && url.pathname.startsWith("/v1/host/runs/")) {
        patches.push(JSON.parse(body || "{}") as Record<string, unknown>);
        res.writeHead(204).end();
      } else if (req.method === "GET" && url.pathname === "/v1/bot/inbox") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ messages: [], cursor: Date.now() }));
      } else {
        res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "not_found" }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  dir = mkdtempSync(join(tmpdir(), "ambient-runner-check-"));
  bin = join(dir, "bin");
  work = join(dir, "work");
  volume = join(dir, "volume");
  mkdirSync(bin);
  mkdirSync(work);
  mkdirSync(volume);
  // Claude Code: notes that it ran and what it was told first.
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo "9.9.9 (Claude Code)"; exit 0; fi
touch "${join(dir, "claude-ran")}"
if echo "$@" | grep -q -- "--input-format"; then head -n 1 | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).message.content[0].text)}catch{process.stdout.write(s)}})' > "${join(dir, "prompt.txt")}"; else cat > "${join(dir, "prompt.txt")}"; fi
sleep \${CLAUDE_SLEEP:-0}
${result("Did it.")}
`,
  );
  chmodSync(join(bin, "claude"), 0o755);
  // Podman: the bot's volume is a folder here; the check runs in it, the run itself is noted.
  writeFileSync(
    join(bin, "podman"),
    `#!/bin/sh
if [ "$1" = "image" ]; then exit 0; fi
if [ "$1" = "volume" ]; then echo "${volume}"; exit 0; fi
case "$*" in
  *ambient-check-*) printf '%s\\n' "$@" > "${join(dir, "podman-check-args.txt")}"; cd "${volume}" && exec sh .ambient/check ;;
esac
touch "${join(dir, "claude-ran")}"
if echo "$@" | grep -q -- "--input-format"; then head -n 1 | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).message.content[0].text)}catch{process.stdout.write(s)}})' > "${join(dir, "prompt.txt")}"; else cat > "${join(dir, "prompt.txt")}"; fi
${result("Boxed run done.")}
`,
  );
  chmodSync(join(bin, "podman"), 0o755);
});

afterAll(() => server.close());

beforeEach(() => {
  finished = null;
  patches = [];
  for (const f of ["claude-ran", "prompt.txt", "podman-check-args.txt"]) rmSync(join(dir, f), { force: true });
  rmSync(join(work, ".ambient"), { recursive: true, force: true });
  rmSync(join(volume, ".ambient"), { recursive: true, force: true });
});

const runner = (args: string[], extra: Record<string, string> = {}): Promise<{ code: number | null; out: string }> =>
  new Promise((resolve) => {
    const p = spawn(process.execPath, [RUNNER, ...args], {
      cwd: work,
      env: {
        AMBIENT_CLAUDE_ENV: "/nonexistent/ambient-claude.env",
        AMBIENT_CONFIG_DIR: "/nonexistent/ambient-runner",
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        AMBIENT_SYSTEM_PATH: `${bin}:/usr/bin:/bin`,
        HOME: dir,
        AMBIENT_SERVER: origin,
        AMBIENT_HOST_TOKEN: HOST_TOKEN,
        AMBIENT_CLAUDE: join(bin, "claude"),
        AMBIENT_STATE_DIR: join(dir, "state"),
        AMBIENT_FOLDER: work,
        ...extra,
      },
    });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", (code) => resolve({ code, out }));
  });

const bot = (id: string, trigger: "schedule" | "manual", isolation: "host" | "container" = "host", resume: unknown = null) => ({
  status: 200,
  body: {
    run: { id: `run${id}`, trigger },
    routine: { id: `bot${id}`, name: "Issue triage", prompt: "Triage the new issues.", folder: work },
    env: { LINEAR_KEY: "lin_test" },
    bot: { face: "classic", runtime: "claude-code", isolation, report: "news" },
    resume,
    runToken: RUN_TOKEN,
    workspace: { system: "You're a bot.", skills: [], memory: "" },
  },
});
const check = (where: string, script: string) => {
  mkdirSync(join(where, ".ambient"), { recursive: true });
  writeFileSync(join(where, ".ambient", "check"), script);
};
const ran = () => existsSync(join(dir, "claude-ran"));
const prompt = () => readFileSync(join(dir, "prompt.txt"), "utf8");

describe("a check before a scheduled run", () => {
  it("ends the run before Claude when it says there's nothing to do, quietly", async () => {
    start = bot("00000001", "schedule");
    check(work, 'echo "0 new issues since 09:00"\necho \'{"wake": false}\'\n');
    const out = await runner(["run", "bot00000001"]);
    expect(out.code, out.out).toBe(0);
    expect(ran()).toBe(false);
    expect(finished).toEqual({ status: "succeeded", quiet: true, summary: "Its check found nothing new:\n0 new issues since 09:00" });
    expect(out.out).toContain("Its check found nothing new: no run");
  });

  it("wakes the bot with what it found, first thing in its run", async () => {
    start = bot("00000002", "schedule");
    // The bot's own secrets reach its check.
    check(work, 'echo "3 new issues (key $LINEAR_KEY)"\n');
    const out = await runner(["run", "bot00000002"]);
    expect(out.code, out.out).toBe(0);
    expect(ran()).toBe(true);
    expect(prompt()).toBe("Your check script (.ambient/check) found:\n3 new issues (key lin_test)\n\nTriage the new issues.");
    expect(finished).toMatchObject({ status: "succeeded", summary: "Did it." });
    expect(finished).not.toHaveProperty("quiet");
  });

  it("wakes the bot when the check fails, and says so, so it can fix it", async () => {
    start = bot("00000003", "schedule");
    check(work, 'echo "curl: (6) Could not resolve host" >&2\nexit 2\n');
    const out = await runner(["run", "bot00000003"]);
    expect(out.code, out.out).toBe(0);
    expect(ran()).toBe(true);
    expect(prompt()).toMatch(/^Your check script \(\.ambient\/check\) ended with exit code 2, so this run started anyway\. Fix it or remove it\.\ncurl: \(6\) Could not resolve host\n\nTriage the new issues\.$/);
  });

  it("isn't asked when someone wrote to the bot: a message always starts it", async () => {
    start = bot("00000004", "manual", "host", { sessionId: null, message: "Lena wrote to you in the Ambient app: anything new?" });
    check(work, "echo '{\"wake\": false}'\n");
    const out = await runner(["run", "bot00000004"]);
    expect(out.code, out.out).toBe(0);
    expect(ran()).toBe(true);
    expect(prompt()).not.toContain("check script");
  });

  it("runs as before without a check", async () => {
    start = bot("00000005", "schedule");
    const out = await runner(["run", "bot00000005"]);
    expect(out.code, out.out).toBe(0);
    expect(prompt()).toBe("Triage the new issues.");
  });

  it("runs in the bot's own container, with its home and its secrets, for a bot in one", async () => {
    start = bot("00000006", "schedule", "container");
    check(volume, "echo '{\"wake\": false}'\n");
    const out = await runner(["run", "bot00000006"]);
    expect(out.code, out.out).toBe(0);
    expect(ran()).toBe(false);
    expect(finished).toMatchObject({ status: "succeeded", quiet: true });
    const args = readFileSync(join(dir, "podman-check-args.txt"), "utf8").split("\n");
    expect(args).toContain("ambient-bot-bot00000006:/home/bot:U");
    expect(args).toContain("node");
    expect(args).toContain("LINEAR_KEY");
    expect(args.join(" ")).toContain("--cap-drop all");
    // The value goes through the environment, never the command line.
    expect(args.join(" ")).not.toContain("lin_test");
  });
});

describe("a run that's still going", () => {
  it("tells the gateway so while it runs", async () => {
    start = bot("00000007", "manual", "host", { sessionId: null, message: "Lena wrote: go." });
    const out = await runner(["run", "bot00000007"], { AMBIENT_ALIVE_EVERY_S: "1", CLAUDE_SLEEP: "3" });
    expect(out.code, out.out).toBe(0);
    expect(patches.filter((p) => Object.keys(p).length === 0).length).toBeGreaterThanOrEqual(2);
  });
});

describe("a run held at Claude's limit", () => {
  it("isn't started, and the runner doesn't call it a failure", async () => {
    start = { status: 409, body: { error: "claude_held", message: "This computer's Claude account is over its usage limit. The run starts by itself once the limit resets." } };
    const out = await runner(["run", "bot00000008"]);
    expect(out.code, out.out).toBe(0);
    expect(ran()).toBe(false);
    expect(finished).toBeNull();
    expect(out.out).toContain("Not now: This computer's Claude account is over its usage limit");
  });
});
