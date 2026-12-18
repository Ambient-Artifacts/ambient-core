// The runner's side of a bot's folder (docs/bots.md, "A bot's folder, its memory and its
// handoffs"): the real runner script against a stand-in gateway, with a stand-in claude (a run on
// the computer itself) and a stand-in podman (a run in a container). The runner carries files: the
// run's instructions, memory.md and handoff.md in an out folder, skills in the container, and what
// the bot left in memory.md and handoff.md back with the result. Plus bot-mcp's search_history.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const RUNNER = join(import.meta.dirname, "..", "..", "runner", "ambient-runner.mjs");
const HOST_TOKEN = "host-token-test";
const RUN_TOKEN = "run-token-test";

type Start = Record<string, unknown>;
let start: Start = {};
let finished: Record<string, unknown> | null = null;
let history: { query: string; auth: string | undefined } | null = null;
/** What the stand-in gateway hands a run on its next inbox call, and the answers it posted. */
let inbox: { text: string; who: string; at: number }[] = [];
let replies: string[] = [];
/** Files a run fetched (docs/bots.md, "Files in the chat"). */
let fileRequests: { id: string; auth: string | undefined }[] = [];
let server: Server;
let origin = "";
let dir = "";
let bin = "";

const result = (text: string) => `echo '{"type":"result","subtype":"success","is_error":false,"result":"${text}","total_cost_usd":0.1,"num_turns":2,"session_id":"sess-1"}'`;

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://x");
      if (req.method === "POST" && /^\/v1\/host\/routines\/[a-z0-9]+\/runs$/.test(url.pathname)) {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(start));
      } else if (req.method === "POST" && url.pathname.startsWith("/v1/host/runs/")) {
        finished = JSON.parse(body) as Record<string, unknown>;
        res.writeHead(204).end();
      } else if (req.method === "PATCH" && url.pathname.startsWith("/v1/host/runs/")) {
        res.writeHead(204).end();
      } else if (req.method === "GET" && url.pathname === "/v1/bot/inbox") {
        const messages = inbox;
        inbox = [];
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ messages, cursor: Date.now() }));
      } else if (req.method === "POST" && url.pathname === "/v1/bot/reply") {
        replies.push((JSON.parse(body) as { text: string }).text);
        res.writeHead(204).end();
      } else if (req.method === "GET" && url.pathname.startsWith("/v1/bot/files/")) {
        fileRequests.push({ id: url.pathname.split("/").pop()!, auth: req.headers.authorization });
        res.writeHead(200, { "content-type": "text/markdown" }).end("# Notes from Lena");
      } else if (req.method === "GET" && url.pathname === "/v1/bot/history") {
        history = { query: url.search, auth: req.headers.authorization };
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({ results: [{ at: Date.UTC(2026, 10, 10, 9, 30), who: "Lena", where: "thread", text: "Never  publish\non Fridays." }] }),
        );
      } else {
        res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "not_found" }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  dir = mkdtempSync(join(tmpdir(), "ambient-runner-folder-"));
  bin = join(dir, "bin");
  mkdirSync(bin);
  mkdirSync(join(dir, "work"));
  // A run on the computer itself: finds its out folder in the system text, reads memory.md, adds a
  // line to it and writes a handoff.
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo "9.9.9 (Claude Code)"; exit 0; fi
printf '%s\\n' "$@" > args.txt
prev=""; for a in "$@"; do if [ "$prev" = "--mcp-config" ]; then cp "$a" mcp-seen.json 2>/dev/null; fi; prev="$a"; done
if echo "$@" | grep -q -- "--input-format"; then head -n 1 | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).message.content[0].text)}catch{process.stdout.write(s)}})' > prompt.txt; else cat > prompt.txt; fi
out=""
for a in "$@"; do case "$a" in OUTDIR=*) out="\${a#OUTDIR=}" ;; esac; done
if [ -n "$out" ]; then
  cat "$out/memory.md" > seen-memory.txt
  printf 'Lena wants short PR titles.\\n' >> "$out/memory.md"
  printf 'Status: continue\\nNext: open the PR.\\n' > "$out/handoff.md"
fi
${result("Did it.")}
`,
  );
  chmodSync(join(bin, "claude"), 0o755);
  // A container run: records podman's arguments, one per line.
  writeFileSync(
    join(bin, "podman"),
    `#!/bin/sh
if [ -f "${join(dir, "disk-full")}" ]; then
  case "$1 $3" in "image "*browser*) exit 1 ;; esac
  if [ "$1" = "build" ]; then echo "Error: no space left on device" >&2; exit 1; fi
fi
if [ "$1" = "image" ]; then exit 0; fi
printf '%s\\n' "$@" > "${join(dir, "podman-args.txt")}"
for a in "$@"; do case "$a" in *:/opt/ambient/mcp.json:ro) cp "\${a%%:*}" "${join(dir, "podman-mcp.json")}" ;; esac; done
if echo "$@" | grep -q -- "--input-format"; then head -n 1 | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).message.content[0].text)}catch{process.stdout.write(s)}})' > /dev/null; else cat > /dev/null; fi
${result("Boxed run done.")}
`,
  );
  chmodSync(join(bin, "podman"), 0o755);
});

afterAll(() => server.close());

beforeEach(() => {
  finished = null;
  history = null;
});

const runner = (args: string[], extra: Record<string, string> = {}): Promise<{ code: number | null; out: string }> =>
  new Promise((resolve) => {
    const p = spawn(process.execPath, [RUNNER, ...args], {
      cwd: join(dir, "work"),
      env: {
          AMBIENT_CLAUDE_ENV: "/nonexistent/ambient-claude.env", AMBIENT_CONFIG_DIR: "/nonexistent/ambient-runner",
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        AMBIENT_SYSTEM_PATH: `${bin}:/usr/bin:/bin`,
        HOME: dir,
        AMBIENT_SERVER: origin,
        AMBIENT_HOST_TOKEN: HOST_TOKEN,
        AMBIENT_CLAUDE: join(bin, "claude"),
        AMBIENT_STATE_DIR: join(dir, "state"),
        AMBIENT_FOLDER: join(dir, "work"),
        ...extra,
      },
    });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", (code) => resolve({ code, out }));
  });

const lines = (file: string) => readFileSync(file, "utf8").split("\n");
const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

describe("a bot's folder on the computer", () => {
  it("gives the run its instructions and memory, and sends back memory and handoff", async () => {
    start = {
      run: { id: "run00000001", trigger: "schedule" },
      routine: { id: "bot00000001", name: "Release notes", prompt: "Wake up: write the release notes.", folder: join(dir, "work") },
      env: {},
      bot: { face: "classic", runtime: "claude-code", isolation: "host", report: "news" },
      resume: null,
      runToken: RUN_TOKEN,
      workspace: { system: "OUTDIR={{OUT}}", skills: [{ path: "release/SKILL.md", content: "never on the computer" }], memory: "Lena likes bullet points.\n" },
    };
    const out = await runner(["run", "bot00000001"]);
    expect(out.code, out.out).toBe(0);
    const args = lines(join(dir, "work", "args.txt"));
    // The gateway's text replaces the runner's own, with the real out folder for {{OUT}}.
    const system = after(args, "--append-system-prompt")!;
    expect(system).toMatch(/^OUTDIR=\/.+\/runs\/run00000001\/out$/);
    expect(args.join(" ")).not.toContain("one of your owner's bots in Ambient");
    expect(after(args, "--allowedTools")).toBe("mcp__ambient-bot__ask_owner,mcp__ambient-bot__send_file,mcp__ambient-bot__search_history,mcp__ambient-bot__wake_me,mcp__ambient-bot__cancel_wake_up,mcp__ambient");
    expect(readFileSync(join(dir, "work", "prompt.txt"), "utf8")).toBe("Wake up: write the release notes.");
    expect(readFileSync(join(dir, "work", "seen-memory.txt"), "utf8")).toBe("Lena likes bullet points.\n");
    expect(finished).toMatchObject({
      status: "succeeded",
      summary: "Did it.",
      memory: "Lena likes bullet points.\nLena wants short PR titles.\n",
      handoff: "Status: continue\nNext: open the PR.\n",
    });
    // Skills never go into the user's own ~/.claude, and the run's folder is gone afterwards.
    expect(existsSync(join(dir, ".claude"))).toBe(false);
    expect(existsSync(join(dir, "state", "runs", "run00000001"))).toBe(false);
  });

  it("gives the run the services its bot was given, at the gateway with the run's token, and nothing else", async () => {
    start = {
      run: { id: "run00000009", trigger: "schedule" },
      routine: { id: "bot00000001", name: "Release notes", prompt: "Wake up.", folder: join(dir, "work") },
      env: {},
      bot: { face: "classic", runtime: "claude-code", isolation: "host", report: "news" },
      resume: null,
      runToken: RUN_TOKEN,
      mcp: [
        { name: "notion", path: "/v1/bot/mcp/0123456789abcdef" },
        // Names that would shadow the run's own servers, and addresses that aren't the gateway's relay, are left out.
        { name: "ambient", path: "/v1/bot/mcp/aaaaaaaaaaaaaaaa" },
        { name: "evil", path: "https://example.com/mcp" },
        { name: "Bad Name", path: "/v1/bot/mcp/bbbbbbbbbbbbbbbb" },
      ],
    } as Start;
    const out = await runner(["run", "bot00000001"]);
    expect(out.code, out.out).toBe(0);
    const args = lines(join(dir, "work", "args.txt"));
    expect(after(args, "--allowedTools")!.endsWith(",mcp__ambient,mcp__notion")).toBe(true);
    const config = JSON.parse(readFileSync(join(dir, "work", "mcp-seen.json"), "utf8")) as { mcpServers: Record<string, { url?: string; headers?: Record<string, string> }> };
    expect(Object.keys(config.mcpServers).sort()).toEqual(["ambient", "ambient-bot", "notion"]);
    expect(config.mcpServers.notion).toEqual({ type: "http", url: `${origin}/v1/bot/mcp/0123456789abcdef`, headers: { Authorization: `Bearer ${RUN_TOKEN}` } });
  });

  it("fetches the files that came with its owner's message into its folder, and names them", async () => {
    fileRequests = [];
    start = {
      run: { id: "run00000003", trigger: "message" },
      routine: { id: "bot00000001", name: "Release notes", prompt: "Wake up: write the release notes.", folder: join(dir, "work") },
      env: {},
      bot: { face: "classic", runtime: "claude-code", isolation: "host", report: "news" },
      resume: { sessionId: null, message: "Lena wrote to you in the Ambient app: (See the attached files.)", files: [{ id: "file00000001", name: "notes.md", type: "text/markdown", size: 17 }] },
      runToken: RUN_TOKEN,
      workspace: { system: "OUTDIR={{OUT}}", skills: [], memory: "" },
    };
    const out = await runner(["run", "bot00000001"]);
    expect(out.code, out.out).toBe(0);
    expect(fileRequests).toEqual([{ id: "file00000001", auth: `Bearer ${RUN_TOKEN}` }]);
    expect(readFileSync(join(dir, "work", "prompt.txt"), "utf8")).toMatch(/Files that came with it \(open them with your file tools\):\n- \/.+\/runs\/run00000003\/out\/files\/notes\.md$/);
  });

  it("gives no browser to a bot on the computer itself, and says why", async () => {
    start = {
      run: { id: "run00000006", trigger: "schedule" },
      routine: { id: "bot00000006", name: "On the computer", prompt: "Wake up.", folder: join(dir, "work") },
      env: {},
      bot: { face: "classic", runtime: "claude-code", isolation: "host", report: "news", browser: true },
      resume: null,
      runToken: RUN_TOKEN,
      workspace: { system: "You're a bot.", skills: [], memory: "" },
    } as Start;
    const out = await runner(["run", "bot00000006"]);
    expect(out.code, out.out).toBe(0);
    expect(out.out).toContain("a browser needs the bot's own container");
    const args = lines(join(dir, "work", "args.txt"));
    expect(after(args, "--allowedTools")).not.toContain("mcp__browser");
    expect(after(args, "--append-system-prompt")).toBe("You're a bot.");
  });

  it("runs as before when the gateway sends no workspace", async () => {
    start = {
      run: { id: "run00000002", trigger: "schedule" },
      routine: { id: "bot00000002", name: "Old gateway", prompt: "Just the prompt.", folder: join(dir, "work") },
      env: {},
      bot: { face: "classic", runtime: "claude-code", isolation: "host", report: "news" },
      resume: null,
      runToken: RUN_TOKEN,
    };
    const out = await runner(["run", "bot00000002"]);
    expect(out.code, out.out).toBe(0);
    expect(lines(join(dir, "work", "args.txt")).join(" ")).toContain("one of your owner's bots in Ambient");
    expect(finished).toMatchObject({ status: "succeeded", summary: "Did it." });
    expect(finished).not.toHaveProperty("memory");
    expect(finished).not.toHaveProperty("handoff");
  });
});

describe("a bot's folder in its container", () => {
  /** The shell the runner gave the container (the first test), run again in the second. */
  let shell = "";
  it("mounts the out folder and the skills, and puts the skills in place before Claude Code", async () => {
    start = {
      run: { id: "run00000003", trigger: "manual" },
      routine: { id: "bot00000003", name: "Boxed", prompt: "Wake up.", folder: null },
      env: {},
      bot: { face: "round", runtime: "claude-code", isolation: "container", report: "news" },
      resume: null,
      runToken: RUN_TOKEN,
      workspace: {
        system: "Your memory: {{OUT}}/memory.md. Your handoff: {{OUT}}/handoff.md.",
        skills: [
          { path: "release/SKILL.md", content: "# Release\nWrite notes." },
          { path: "release/templates/notes.md", content: "## Notes" },
          { path: "../escape/SKILL.md", content: "no" },
          { path: "Bad/SKILL.md", content: "no" },
        ],
        memory: "remember this",
      },
    };
    const out = await runner(["run", "bot00000003"]);
    expect(out.code, out.out).toBe(0);
    expect(out.out).toContain("Skipping a skill file");
    const args = lines(join(dir, "podman-args.txt"));
    const mounts = args.flatMap((a, i) => (args[i - 1] === "-v" ? [a] : []));
    expect(mounts).toContainEqual(expect.stringMatching(/\/runs\/run00000003\/out:\/opt\/ambient\/out$/));
    expect(mounts).toContainEqual(expect.stringMatching(/\/runs\/run00000003\/skills:\/opt\/ambient\/skills:ro$/));
    // The image runs a small shell first, which then becomes Claude Code with the same arguments.
    const image = args.indexOf("localhost/ambient-bot:3");
    expect(args.slice(image + 1, image + 3)).toEqual(["sh", "-c"]);
    const script = args.slice(image + 3).join("\n").split("\nsh\n")[0]!;
    expect(script).toContain('exec claude "$@"');
    shell = script;
    expect(after(args, "--append-system-prompt")).toBe("Your memory: /opt/ambient/out/memory.md. Your handoff: /opt/ambient/out/handoff.md.");
    // Nothing written in the container: memory as it was, an empty handoff.
    expect(finished).toMatchObject({ status: "succeeded", memory: "remember this", handoff: "" });
  });

  it("gives a bot with a browser its own image, room in /dev/shm, the browser's MCP server and a word about it", async () => {
    start = {
      run: { id: "run00000004", trigger: "manual" },
      routine: { id: "bot00000004", name: "UI tester", prompt: "Click through the sign-up.", folder: null },
      env: {},
      bot: { face: "round", runtime: "claude-code", isolation: "container", report: "news", browser: true },
      resume: null,
      runToken: RUN_TOKEN,
      // A connection named "browser" would shadow the run's own browser: it's left out.
      mcp: [
        { name: "browser", path: "/v1/bot/mcp/cccccccccccccccc" },
        { name: "notion", path: "/v1/bot/mcp/0123456789abcdef" },
      ],
      workspace: { system: "You're a bot.", skills: [], memory: "" },
    } as Start;
    const out = await runner(["run", "bot00000004"]);
    expect(out.code, out.out).toBe(0);
    const args = lines(join(dir, "podman-args.txt"));
    expect(args).toContain("localhost/ambient-bot-browser:3-0.0.86");
    expect(args).not.toContain("localhost/ambient-bot:3");
    expect(after(args, "--shm-size")).toBe("1g");
    expect(after(args, "--allowedTools")!.endsWith(",mcp__ambient,mcp__notion,mcp__browser")).toBe(true);
    expect(after(args, "--append-system-prompt")).toMatch(/^You're a bot\. You have a browser: /);
    const config = JSON.parse(readFileSync(join(dir, "podman-mcp.json"), "utf8")) as { mcpServers: Record<string, { command?: string; args?: string[]; url?: string }> };
    expect(Object.keys(config.mcpServers).sort()).toEqual(["ambient", "ambient-bot", "browser", "notion"]);
    expect(config.mcpServers.browser!.command).toBe("playwright-mcp");
    expect(config.mcpServers.browser!.args).toEqual(expect.arrayContaining(["--headless", "--isolated", "--no-sandbox"]));
  });

  it("runs a bot without a browser as before: the bots' image, no browser", async () => {
    start = {
      run: { id: "run00000005", trigger: "manual" },
      routine: { id: "bot00000005", name: "Boxed", prompt: "Wake up.", folder: null },
      env: {},
      bot: { face: "round", runtime: "claude-code", isolation: "container", report: "news" },
      resume: null,
      runToken: RUN_TOKEN,
      workspace: { system: "You're a bot.", skills: [], memory: "" },
    };
    const out = await runner(["run", "bot00000005"]);
    expect(out.code, out.out).toBe(0);
    const args = lines(join(dir, "podman-args.txt"));
    expect(args).toContain("localhost/ambient-bot:3");
    expect(args).not.toContain("--shm-size");
    expect(after(args, "--allowedTools")).not.toContain("mcp__browser");
    expect(after(args, "--append-system-prompt")).toBe("You're a bot.");
    expect(Object.keys((JSON.parse(readFileSync(join(dir, "podman-mcp.json"), "utf8")) as { mcpServers: object }).mcpServers)).not.toContain("browser");
  });

  it("runs a bot whose browser can't be built without one, and doesn't try again for an hour", async () => {
    writeFileSync(join(dir, "disk-full"), "");
    try {
      for (const id of ["run00000008", "run00000009"]) {
        start = {
          run: { id, trigger: "manual" },
          routine: { id: "bot00000008", name: "Full disk", prompt: "Wake up.", folder: null },
          env: {},
          bot: { face: "round", runtime: "claude-code", isolation: "container", report: "news", browser: true },
          resume: null,
          runToken: RUN_TOKEN,
          workspace: { system: "You're a bot.", skills: [], memory: "" },
        } as Start;
        const out = await runner(["run", "bot00000008"]);
        expect(out.code, out.out).toBe(0);
        expect(out.out).toContain("Running without a browser.");
        // The second run doesn't build again.
        if (id === "run00000009") expect(out.out).not.toContain("Building the bots' image with a browser");
        const args = lines(join(dir, "podman-args.txt"));
        expect(args).toContain("localhost/ambient-bot:3");
        expect(args).not.toContain("--shm-size");
        expect(after(args, "--allowedTools")).not.toContain("mcp__browser");
        expect(after(args, "--append-system-prompt")).toBe("You're a bot.");
      }
    } finally {
      rmSync(join(dir, "disk-full"), { force: true });
      rmSync(join(dir, "state", "image-browser", "failed-at"), { force: true });
    }
  });

  it("swaps the skills it put there last time, and leaves the bot's own", () => {
    // The shell from the runner, run here with a stand-in claude and folders of our own.
    expect(shell).toContain("/opt/ambient/skills");
    const script = shell.replaceAll("/opt/ambient/skills", join(dir, "skills-in"));
    const home = join(dir, "bot-home");
    const skills = join(home, ".claude", "skills");
    mkdirSync(join(skills, "old"), { recursive: true });
    mkdirSync(join(skills, "mine"), { recursive: true });
    writeFileSync(join(skills, "old", "SKILL.md"), "old");
    writeFileSync(join(skills, "mine", "SKILL.md"), "the bot's own");
    writeFileSync(join(skills, ".ambient-managed"), "old\n");
    mkdirSync(join(dir, "skills-in", "release", "templates"), { recursive: true });
    writeFileSync(join(dir, "skills-in", "release", "SKILL.md"), "# Release");
    writeFileSync(join(dir, "skills-in", "release", "templates", "notes.md"), "## Notes");
    const r = spawnSync("sh", ["-c", script, "sh", "--model", "x"], { env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` }, cwd: home, encoding: "utf8", input: "" });
    expect(r.status, r.stderr).toBe(0);
    expect(lines(join(home, "args.txt"))).toEqual(["--model", "x", ""]);
    expect(existsSync(join(skills, "old"))).toBe(false);
    expect(readFileSync(join(skills, "mine", "SKILL.md"), "utf8")).toBe("the bot's own");
    expect(readFileSync(join(skills, "release", "templates", "notes.md"), "utf8")).toBe("## Notes");
    expect(readFileSync(join(skills, ".ambient-managed"), "utf8")).toBe("release\n");
  });
});

describe("bot-mcp", () => {
  it("serves search_history with the run token", async () => {
    const p = spawn(process.execPath, [RUNNER, "bot-mcp"], { env: {
          AMBIENT_CLAUDE_ENV: "/nonexistent/ambient-claude.env", AMBIENT_CONFIG_DIR: "/nonexistent/ambient-runner", PATH: process.env.PATH ?? "", AMBIENT_SERVER: origin, AMBIENT_RUN_TOKEN: RUN_TOKEN } });
    const replies = new Map<number, Record<string, unknown>>();
    createInterface({ input: p.stdout }).on("line", (l) => {
      const m = JSON.parse(l) as { id: number; result: Record<string, unknown> };
      replies.set(m.id, m.result);
    });
    const send = (m: unknown) => p.stdin.write(`${JSON.stringify(m)}\n`);
    const reply = async (id: number) => {
      for (let i = 0; i < 200 && !replies.has(id); i++) await new Promise((r) => setTimeout(r, 25));
      return replies.get(id)!;
    };
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    await reply(1);
    send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(((await reply(2)).tools as { name: string }[]).map((t) => t.name)).toEqual(["ask_owner", "send_file", "search_history", "wake_me", "cancel_wake_up"]);
    send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "search_history", arguments: { query: "fridays", from: "2026-11-01", limit: 99 } } });
    const out = await reply(3);
    expect((out.content as { text: string }[])[0]!.text).toBe("2026-11-10 09:30 Lena (thread): Never publish on Fridays.");
    expect(history).toEqual({ query: "?q=fridays&from=2026-11-01&limit=50", auth: `Bearer ${RUN_TOKEN}` });
    send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "search_history", arguments: {} } });
    expect(await reply(4)).toMatchObject({ isError: true });
    p.kill();
  });
});

describe("messages while a bot works", () => {
  it("takes a message that came in into the same session, answers it in between, and starts no second run", async () => {
    // A stand-in Claude Code that streams: one result per message it reads, until stdin ends.
    const streaming = join(dir, "bin-stream");
    mkdirSync(streaming, { recursive: true });
    writeFileSync(
      join(streaming, "claude"),
      `#!/usr/bin/env node
const rl = require("node:readline").createInterface({ input: process.stdin });
let n = 0;
console.log(JSON.stringify({ type: "system", subtype: "init" }));
rl.on("line", (l) => {
  const text = JSON.parse(l).message.content[0].text;
  n++;
  console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "On it." }] } }));
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: n === 1 ? "Answer one: " + text : "Answer two: " + text, session_id: "sess-s", usage: { input_tokens: 5, cache_read_input_tokens: 40000, cache_creation_input_tokens: 100, output_tokens: 20 } }));
});
rl.on("close", () => process.exit(0));
`,
    );
    chmodSync(join(streaming, "claude"), 0o755);
    start = {
      run: { id: "run00000009", trigger: "manual" },
      routine: { id: "bot00000009", name: "Blog draft", prompt: "which model?", folder: join(dir, "work") },
      env: {},
      bot: { face: "classic", runtime: "claude-code", isolation: "host", report: "news" },
      resume: { sessionId: "sess-s", message: "which model?" },
      runToken: RUN_TOKEN,
    };
    replies = [];
    inbox = [{ text: "r u sure?", who: "Lena Vogel", at: Date.now() }];
    const out = await runner(["run", "bot00000009"], { AMBIENT_CLAUDE: join(streaming, "claude"), AMBIENT_INBOX_EVERY_S: "0.2", AMBIENT_BOT_STAY_S: "1" });
    expect(out.code, out.out).toBe(0);
    // The first answer went to the thread as soon as the next message was taken in…
    expect(replies).toEqual(["Answer one: which model?"]);
    // …and the run's result is the answer to the message that came in while it worked.
    expect(finished).toMatchObject({ status: "succeeded", summary: "Answer two: Lena Vogel wrote to you in the Ambient app: r u sure?" });
    expect(out.out).toContain("Took in a message from Lena Vogel while working");
    expect(out.out).toMatch(/Timing: api [0-9.]+s, spawn [0-9.]+s, ready [0-9.]+s, text [0-9.]+s, result [0-9.]+s, end [0-9.]+s; tokens in 5, cache read 40000, cache write 100, out 20; took in 1 message/);
  }, 20_000);
});
