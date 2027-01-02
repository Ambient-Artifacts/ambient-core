// Work sessions end to end: the plugin's real hook script sends a Claude Code session to the
// gateway, the worker summarizes it (with a stand-in model) into a note in the personal wiki,
// and a session in a team's folder reaches the team server only after the 30-minute hold,
// unless the user keeps it personal. Plus `log_work` for AI apps over MCP.
import { spawn } from "node:child_process";
import http from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { createGzip, gzipSync } from "node:zlib";
import type { SessionSummarizer, SessionSummaryInput } from "@brain/team";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parsePage } from "@brain/spec";
import { appCall, INVITE, mcpClient, signIn, startStack, text, type Stack } from "./helpers.ts";
import { MAX_BLOCKS, openMeta } from "../src/sessions/service.ts";
import { MAX_UPLOAD_BYTES } from "../src/sessions/route.ts";
import { ComputerUnavailable } from "../src/bots/computer.ts";

const SCRIPT = join(import.meta.dirname, "..", "..", "integrations", "claude-code", "scripts", "capture.sh");
const HOLD = 30 * 60_000;

let s: Stack;
let app: string;
let token: string;
let home: string;
let project: string;

class StandIn implements SessionSummarizer {
  calls: SessionSummaryInput[] = [];
  async summarize(input: SessionSummaryInput) {
    this.calls.push(input);
    return {
      summary: {
        substantial: !input.transcript.includes("just saying hi"),
        title: "Upload retries",
        summary: "Added retries with backoff to the session upload.",
        workedOn: ["Retry with backoff in the uploader"],
        decisions: ["Three retries, then give up"],
        nextSteps: ["Lena Vogel: watch the error rate"],
        openQuestions: [],
        people: ["Petra Schäfer"],
        projects: ["Platform"],
        language: "en",
      },
      usage: { input_tokens: 1000, output_tokens: 200, cache_read_tokens: 0 },
    };
  }
}
const model = new StandIn();

function transcript(id: string, prompt: string, opts: { cron?: boolean } = {}) {
  const base = { sessionId: id, cwd: join(home, "git", "platform"), gitBranch: "main", entrypoint: opts.cron ? "sdk-cli" : "cli" };
  const lines = [
    { ...base, type: "user", timestamp: "2026-10-08T09:12:00Z", ...(opts.cron ? {} : { origin: { kind: "human" } }), message: { role: "user", content: prompt } },
    { ...base, type: "assistant", timestamp: "2026-10-08T09:12:30Z", message: { role: "assistant", content: [{ type: "text", text: "Adding a retry with backoff." }] } },
    { ...base, type: "assistant", timestamp: "2026-10-08T09:13:00Z", message: { role: "assistant", content: [{ type: "tool_use", name: "Edit", input: { file_path: join(home, "git", "platform", "src", "upload.ts") } }] } },
    { ...base, type: "user", timestamp: "2026-10-08T09:14:20Z", message: { role: "user", content: [{ type: "tool_result", content: "[main 3f2a9c1] Retry uploads\nhttps://github.com/acme/platform/pull/42" }] } },
  ];
  const path = join(project, `${id}.jsonl`);
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return path;
}

/** Run the plugin's hook script the way Claude Code does: hook input on stdin. */
function hook(args: string[], input: unknown, env: Record<string, string> = {}): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const p = spawn("bash", [SCRIPT, ...args], {
      env: { PATH: process.env.PATH ?? "", HOME: home, AMBIENT_TOKEN: token, AMBIENT_SERVER: s.origin, AMBIENT_DATA: join(home, ".ambient"), ...env },
    });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.on("close", (code) => resolve({ code, out }));
    p.stdin.end(JSON.stringify(input));
  });
}

const end = (path: string, id: string) => hook(["end"], { session_id: id, transcript_path: path, cwd: join(home, "git", "platform"), reason: "prompt_input_exit", hook_event_name: "SessionEnd" });
const log = () => readFileSync(join(home, ".ambient", "capture.log"), "utf8");
const personalNote = async (title: string) => {
  const pages = (await appCall(s, app, "GET", "/v1/app/personal/pages")).json.pages as { path: string; content: string }[];
  return pages.map((p) => ({ path: p.path, page: parsePage(p.content) })).filter((p) => p.page.frontmatter.title === title);
};

beforeAll(async () => {
  s = await startStack();
  app = (await signIn(s, "apple-sessions", "Lena Vogel")).access_token;
  await appCall(s, app, "POST", "/v1/app/teams/join", { code: INVITE });
  token = String((await appCall(s, app, "POST", "/v1/app/pats", { label: "Claude Code", purpose: "claude-code" })).json.token);
  home = mkdtempSync(join(tmpdir(), "brain-sessions-home-"));
  project = join(home, ".claude", "projects", "-git-platform");
  mkdirSync(project, { recursive: true });
});
afterAll(() => s.close());

describe("Claude Code sessions", () => {
  it("the hook sends a finished session; the worker writes a note to the personal wiki", async () => {
    const path = transcript("5f0c2a9e-aaaa-4c4c-8888-000000000001", "Add a retry to the upload. The key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123");
    const run = await end(path, "5f0c2a9e-aaaa-4c4c-8888-000000000001");
    expect(run).toEqual({ code: 0, out: "" });
    expect(log()).toContain("sent 5f0c2a9e-aaaa-4c4c-8888-000000000001 (202)");

    const done = await s.sessions.process(model);
    expect(done).toMatchObject([{ status: "written", team: null }]);
    const input = model.calls.at(-1)!;
    expect(input).toMatchObject({ tool: "Claude Code", person: "Lena Vogel", team: null, branch: "main" });
    expect(input.transcript).toContain("User: Add a retry to the upload");
    expect(input.transcript).toContain("→ edited ~/git/platform/src/upload.ts");
    expect(input.transcript).not.toContain("sk-ant-api03");

    const [note] = await personalNote("Upload retries");
    expect(note!.path).toMatch(/^wiki\/sessions\/2026\/10\/2026-10-08-upload-retries-[a-z0-9]{6}\.md$/);
    expect(note!.page.frontmatter).toMatchObject({ type: "note", kind: "session", scope: "personal", source: "claude-code", work: { tool: "Claude Code", branch: "main" } });
    expect(note!.page.body).toContain("## Decisions\n- Three retries, then give up");
    expect(note!.page.body).toContain("## Action items\n- [ ] Lena Vogel: watch the error rate");
    expect(note!.page.body).toContain("- Pull request: https://github.com/acme/platform/pull/42");
    expect(note!.page.body).toContain("- Commit `3f2a9c1`: Retry uploads");

    // Sending the same session again (unchanged) does nothing.
    await end(path, "5f0c2a9e-aaaa-4c4c-8888-000000000001");
    expect(log().match(/sent 5f0c2a9e-aaaa-4c4c-8888-000000000001/g)).toHaveLength(1);
  });

  it("never sends a session on the hold list", async () => {
    const path = transcript("5f0c2a9e-aaaa-4c4c-8888-000000000099", "Something private");
    writeFileSync(join(home, ".ambient", "hold"), "5f0c2a9e-aaaa-4c4c-8888-000000000099\n");
    await end(path, "5f0c2a9e-aaaa-4c4c-8888-000000000099");
    expect(log()).toContain("held 5f0c2a9e-aaaa-4c4c-8888-000000000099");
    expect(log()).not.toContain("sent 5f0c2a9e-aaaa-4c4c-8888-000000000099");
  });

  it("wait for the person's computer without using up their attempts (upkeep on their computer)", async () => {
    const path = transcript("5f0c2a9e-aaaa-4c4c-8888-0000000000aa", "Rename the upload helper");
    await end(path, "5f0c2a9e-aaaa-4c4c-8888-0000000000aa");
    const offline = { summarize: async () => Promise.reject(new ComputerUnavailable("no_computer")) };
    expect(await s.sessions.process(() => offline as never)).toMatchObject([{ status: "waiting", error: "no_computer" }]);
    // Not stuck on our side, not failed, and not claimed again before it's worth another look.
    const backlog = await s.control.q(s.api.sessions.backlog, { now: Date.now() + 3600_000 });
    expect(backlog).toMatchObject({ stuck: 0, failed: 0 });
    expect(await s.sessions.process(model)).toEqual([]);
    expect(await s.sessions.process(model, { now: Date.now() + 16 * 60_000 })).toMatchObject([{ status: "written" }]);
  });

  it("leaves scheduled runs alone, in the hook and on the server", async () => {
    const path = transcript("cccccccc-0000-4000-8000-000000000001", "Run the nightly audit", { cron: true });
    await end(path, "cccccccc-0000-4000-8000-000000000001");
    expect(log()).toContain("skip cccccccc-0000-4000-8000-000000000001: nobody typed in it");
    const direct = await fetch(`${s.origin}/v1/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-encoding": "gzip" },
      body: gzipSync(`{"session_id":"cccccccc-0000-4000-8000-000000000001"}\n${readFileSync(path, "utf8")}`),
    });
    expect(direct.status).toBe(200);
    expect(await direct.json()).toMatchObject({ status: "skipped" });
    expect(await s.sessions.process(model)).toEqual([]);
  });

  it("refuses uploads without a session token", async () => {
    expect((await fetch(`${s.origin}/v1/sessions`, { method: "POST", body: "{}" })).status).toBe(401);
    const plain = String((await appCall(s, app, "POST", "/v1/app/pats", { label: "Codex" })).json.token);
    expect((await fetch(`${s.origin}/v1/sessions`, { method: "POST", headers: { authorization: `Bearer ${plain}` }, body: "{}" })).status).toBe(403);
  });

  it("a session in a team's folder goes to the team after the hold; Keep personal stops it", async () => {
    expect((await appCall(s, app, "PUT", "/v1/app/sessions/rules", { rules: [{ match: "~/git/platform", team: "nope" }] })).status).toBe(400);
    expect((await appCall(s, app, "PUT", "/v1/app/sessions/rules", { rules: [{ match: "~/git/platform", team: "acme" }] })).status).toBe(200);

    const shared = transcript("5f0c2a9e-aaaa-4c4c-8888-000000000002", "Add a retry to the upload, round two");
    const kept = transcript("5f0c2a9e-aaaa-4c4c-8888-000000000003", "Add a retry to the upload, round three");
    await end(shared, "5f0c2a9e-aaaa-4c4c-8888-000000000002");
    await end(kept, "5f0c2a9e-aaaa-4c4c-8888-000000000003");
    const now = Date.now();
    expect(await s.sessions.process(model, { now })).toMatchObject([
      { status: "written", team: "acme" },
      { status: "written", team: "acme" },
    ]);
    expect(model.calls.at(-1)!.team).toBe("Acme");

    const list = (await appCall(s, app, "GET", "/v1/app/sessions")).json;
    expect(list.rules).toEqual([{ match: "~/git/platform", team: "acme" }]);
    const pending = [...(list.pending as { sessionId: string }[])].sort((a, b) => a.sessionId.localeCompare(b.sessionId));
    expect(pending).toMatchObject([
      { sessionId: expect.stringMatching(/^5f0c2a9e-aaaa-4c4c-8888-000000000002-b\d+$/), title: "Upload retries", team: { slug: "acme", name: "Acme" } },
      { sessionId: expect.stringMatching(/^5f0c2a9e-aaaa-4c4c-8888-000000000003-b\d+$/) },
    ]);
    const [sharedBlock, keptBlock] = pending.map((p) => p.sessionId);
    expect((await appCall(s, app, "POST", `/v1/app/sessions/${keptBlock}/keep`)).status).toBe(204);

    expect(await s.sessions.deliverDue(now + 60_000)).toEqual([]);
    expect(await s.sessions.deliverDue(now + HOLD + 60_000)).toEqual([{ sessionId: sharedBlock, status: "delivered" }]);
    const recent = await appCall(s, app, "POST", "/v1/app/teams/acme/query", { op: "recent", limit: 10, kind: "session" });
    const pages = recent.json.result as { title: string; frontmatter: Record<string, unknown> }[];
    expect(pages.map((p) => p.title)).toEqual(["Upload retries"]);
    expect(pages[0]!.frontmatter).toMatchObject({ kind: "session", scope: "team", recorded_by: "people/lena-vogel", work: { tool: "Claude Code" } });
    expect((await appCall(s, app, "GET", "/v1/app/sessions")).json.pending).toEqual([]);
  });

  it("a long session becomes one note per working block, each routed by its own edits", async () => {
    const id = "5f0c2a9e-bbbb-4c4c-8888-000000000020";
    const base = { sessionId: id, cwd: "/opt/workspace", gitBranch: "main", entrypoint: "sdk-cli" };
    const prompt = (text: string, at: string) => ({ ...base, type: "user", timestamp: at, origin: { kind: "human" }, message: { role: "user", content: text } });
    const edit = (file: string, at: string) => ({ ...base, type: "assistant", timestamp: at, message: { role: "assistant", content: [{ type: "text", text: `Editing ${file}.` }, { type: "tool_use", name: "Edit", input: { file_path: file } }] } });
    const morning = [
      prompt("Build the team page in the app", "2026-10-08T08:00:00Z"),
      edit(join(home, "git", "platform", "src", "teams.ts"), "2026-10-08T08:05:00Z"),
      edit(join(home, "git", "platform", "src", "app.ts"), "2026-10-08T08:20:00Z"),
    ];
    const afternoon = [
      prompt("Now something for the other company", "2026-10-08T13:00:00Z"),
      edit(join(home, "other", "notes.md"), "2026-10-08T13:10:00Z"),
    ];
    const path = join(project, `${id}.jsonl`);
    writeFileSync(path, [...morning, ...afternoon].map((l) => JSON.stringify(l)).join("\n") + "\n");
    const upload = async () => {
      const res = await fetch(`${s.origin}/v1/sessions`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-encoding": "gzip" },
        body: gzipSync(`${JSON.stringify({ session_id: id, cwd: "/opt/workspace", ambient: { home } })}\n${readFileSync(path, "utf8")}`),
      });
      return (await res.json()) as { status: string; blocks: number; queued: number };
    };
    expect(await upload()).toMatchObject({ status: "queued", blocks: 2, queued: 2 });
    const done = await s.sessions.process(model);
    expect(done.map((d) => [d.sessionId.replace(id, "S"), d.team])).toEqual([
      [`S-b${Date.parse("2026-10-08T08:00:00Z") / 1000}`, "acme"],
      [`S-b${Date.parse("2026-10-08T13:00:00Z") / 1000}`, null],
    ]);
    // The morning block is done; only the afternoon, which grew, is summarized again.
    writeFileSync(path, readFileSync(path, "utf8") + JSON.stringify(prompt("And one more thing", "2026-10-08T13:30:00Z")) + "\n");
    expect(await upload()).toMatchObject({ status: "queued", blocks: 2, queued: 1 });
    await s.sessions.process(model);
    expect(await upload()).toMatchObject({ status: "skipped", queued: 0 });
  });

  it("streams an upload: skips a line too long to matter, refuses one too large, and one account's slow uploads don't hold up another's", async () => {
    const id = "5f0c2a9e-bbbb-4c4c-8888-000000000031";
    const base = { sessionId: id, cwd: "/opt/workspace", gitBranch: "main", entrypoint: "sdk-cli" };
    const prompt = { ...base, type: "user", timestamp: "2026-10-09T08:00:00Z", origin: { kind: "human" }, message: { role: "user", content: "Write down why the upload limit is 150 MB and what happens past it." } };
    const screenshot = { ...base, type: "user", timestamp: "2026-10-09T08:01:00Z", message: { role: "user", content: [{ type: "tool_result", content: "x".repeat(9 * 1024 * 1024) }] } };
    const send = (body: Buffer, auth = token) =>
      fetch(`${s.origin}/v1/sessions`, { method: "POST", headers: { authorization: `Bearer ${auth}`, "content-encoding": "gzip" }, body: new Uint8Array(body) });
    const meta = JSON.stringify({ session_id: id, cwd: "/opt/workspace", ambient: { home } });
    const ok = await send(gzipSync(`${meta}\n${JSON.stringify(prompt)}\n${JSON.stringify(screenshot)}\n`));
    expect(ok.status).toBe(202);
    expect(await ok.json()).toMatchObject({ status: "queued", queued: 1 });
    await s.t.run(async (ctx) => {
      for (const r of await ctx.db.query("sessionInbox").collect()) if (r.sessionId.startsWith(id)) await ctx.db.delete(r._id);
    });

    // Past the limit once inflated: refused, without buffering it.
    // Compressed from a stream, a megabyte at a time: the test never holds the inflated size either.
    const mb = Buffer.alloc(1024 * 1024, 0x20);
    const parts: Buffer[] = [];
    const zip = Readable.from((function* () {
      yield Buffer.from(`${meta}\n`);
      for (let i = 0; i <= MAX_UPLOAD_BYTES / mb.length; i++) yield mb;
    })()).pipe(createGzip({ level: 1 }));
    for await (const part of zip) parts.push(part as Buffer);
    const bomb = Buffer.concat(parts);
    expect((await send(bomb)).status).toBe(413);

    // Three other accounts trickle two uploads each (what used to take every shared slot); this
    // one's upload still goes through.
    const others: string[] = [];
    for (const n of [1, 2, 3]) {
      const other = await signIn(s, `apple-trickle-${n}`, `Tara Trickle ${n}`);
      others.push(String((await appCall(s, other.access_token, "POST", "/v1/app/pats", { label: "Claude Code", purpose: "claude-code" })).json.token));
    }
    const otherToken = others[0]!;
    const url = new URL(`${s.origin}/v1/sessions`);
    const trickles = others.flatMap((t) =>
      [0, 1].map(() => {
        const req = http.request({ host: url.hostname, port: url.port, path: url.pathname, method: "POST", headers: { authorization: `Bearer ${t}` } });
        req.on("error", () => undefined);
        req.write(`${meta}\n`);
        return req;
      }),
    );
    await new Promise((r) => setTimeout(r, 200));
    expect((await send(gzipSync(`${meta}\n${JSON.stringify(prompt)}\n`))).status).toBeLessThan(300);
    // Its own third one waits its turn.
    expect((await send(gzipSync(`${meta}\n`), otherToken)).status).toBe(429);
    for (const req of trickles) req.destroy();
    await s.t.run(async (ctx) => {
      for (const r of await ctx.db.query("sessionInbox").collect()) if (r.sessionId.startsWith(id)) await ctx.db.delete(r._id);
    });
  });

  it("queues at most MAX_BLOCKS blocks from one upload, the latest", async () => {
    const id = "5f0c2a9e-bbbb-4c4c-8888-000000000021";
    const base = { sessionId: id, cwd: "/opt/workspace", gitBranch: "main", entrypoint: "sdk-cli" };
    // A prompt every two hours: a block each.
    const lines = Array.from({ length: MAX_BLOCKS + 30 }, (_, i) => ({
      ...base,
      type: "user",
      timestamp: new Date(Date.parse("2026-09-01T00:00:00Z") + i * 2 * 3600_000).toISOString(),
      origin: { kind: "human" },
      message: { role: "user", content: `Step ${i}: write down what changed in the deploy script and why it matters.` },
    }));
    const res = await fetch(`${s.origin}/v1/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-encoding": "gzip" },
      body: gzipSync(`${JSON.stringify({ session_id: id, cwd: "/opt/workspace", ambient: { home } })}\n${lines.map((l) => JSON.stringify(l)).join("\n")}\n`),
    });
    expect(await res.json()).toMatchObject({ status: "queued", blocks: MAX_BLOCKS + 30, queued: MAX_BLOCKS });
    const queued = await s.t.run(async (ctx) => (await ctx.db.query("sessionInbox").collect()).map((r) => r.sessionId).filter((x) => x.startsWith(id)));
    expect(queued).not.toContain(`${id}-b${Date.parse("2026-09-01T00:00:00Z") / 1000}`);
    // Not summarized here: the next tests count what gets written.
    await s.t.run(async (ctx) => {
      for (const r of await ctx.db.query("sessionInbox").collect()) if (r.sessionId.startsWith(id)) await ctx.db.delete(r._id);
    });
  });

  it("a rule written as an absolute path matches, and a rule added later re-routes unchanged blocks when the session is sent again", async () => {
    await appCall(s, app, "PUT", "/v1/app/sessions/rules", { rules: [] });
    const id = "5f0c2a9e-cccc-4c4c-8888-000000000030";
    const path = transcript(id, "Work on the platform before any rule existed");
    const upload = async () => {
      const res = await fetch(`${s.origin}/v1/sessions`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-encoding": "gzip" },
        body: gzipSync(`${JSON.stringify({ session_id: id, cwd: "/opt/workspace", ambient: { home } })}\n${readFileSync(path, "utf8")}`),
      });
      return (await res.json()) as { status: string; queued: number };
    };
    expect(await upload()).toMatchObject({ queued: 1 });
    expect(await s.sessions.process(model)).toMatchObject([{ status: "written", team: null }]);
    // The rule names the folder by its absolute path; the session's files are stored as ~/git/platform/….
    await appCall(s, app, "PUT", "/v1/app/sessions/rules", { rules: [{ match: `${home}/git/*`, team: "acme" }] });
    expect(await upload()).toMatchObject({ queued: 1 });
    expect(await s.sessions.process(model)).toMatchObject([{ status: "written", team: "acme" }]);
    expect(await upload()).toMatchObject({ queued: 0 });
    await appCall(s, app, "PUT", "/v1/app/sessions/rules", { rules: [{ match: "~/git/platform", team: "acme" }] });
  });

  it("the next session start picks up a session that never ended", async () => {
    const data = join(home, ".ambient-catch-up");
    const current = transcript("5f0c2a9e-aaaa-4c4c-8888-000000000010", "Start of a new session");
    // First run: everything already there is left alone.
    await hook(["catch-up-run", current], {}, { AMBIENT_DATA: data });
    expect(readFileSync(join(data, "capture.log"), "utf8")).toMatch(/first run: \d+ earlier sessions left alone/);
    const orphan = transcript("5f0c2a9e-aaaa-4c4c-8888-000000000011", "Work in a terminal that was closed");
    const old = new Date(Date.now() - 40 * 60_000);
    utimesSync(orphan, old, old);
    await hook(["catch-up-run", current], {}, { AMBIENT_DATA: data });
    const catchUpLog = readFileSync(join(data, "capture.log"), "utf8");
    expect(catchUpLog).toContain("sent 5f0c2a9e-aaaa-4c4c-8888-000000000011 (202)");
    expect(catchUpLog).not.toContain("sent 5f0c2a9e-aaaa-4c4c-8888-000000000010");
  });
});

describe("log_work for AI apps over MCP", () => {
  it("logs to the personal wiki, and only with team:write to a team", async () => {
    const codex = String((await appCall(s, app, "POST", "/v1/app/pats", { label: "ChatGPT" })).json.token);
    const client = await mcpClient(`${s.origin}/mcp`, codex);
    expect((await client.listTools()).tools.map((t) => t.name)).toContain("log_work");
    const res = await client.callTool({ name: "log_work", arguments: { title: "Pricing page draft", summary: "Drafted the team pricing page.", decisions: ["$19 per seat"], app: "ChatGPT" } });
    expect(text(res)).toContain('Logged "Pricing page draft"');
    const [note] = await personalNote("Pricing page draft");
    expect(note!.page.frontmatter).toMatchObject({ kind: "session", work: { tool: "ChatGPT" } });
    const toTeam = await client.callTool({ name: "log_work", arguments: { title: "Shared draft", summary: "x", share_with_team: "acme" } });
    expect(text(toTeam)).toContain("can't send work to the team");
    await client.close();
  });

  it("work shared with the team on request goes there at once, and stays in the personal wiki", async () => {
    const uid = ((await appCall(s, app, "GET", "/v1/app/me")).json.user as { uid: string }).uid;
    const team = (await s.directory.teamsOf(uid)).find((t) => t.slug === "acme")!;
    const out = await s.sessions.writeNote(uid, {
      sessionId: `mcp-shared-${Date.now()}`,
      tool: "Claude",
      source: "ai:claude",
      summary: { substantial: true, title: "Rollout plan", summary: "Planned the rollout.", workedOn: [], decisions: [], nextSteps: [], openQuestions: [], people: [], projects: [], orgs: [], language: "en" },
      startedAt: null,
      endedAt: null,
      place: { cwd: null, repo: null, files: [] },
      branch: null,
      prs: [],
      commits: [],
      personal: true,
      team,
      immediate: true,
    });
    expect(out.share).toBe("delivered");
    expect(out.teamPath).toMatch(/sessions\/.*rollout-plan/);
    expect(out.path).toMatch(/^wiki\/sessions\//);
    const pending = (await appCall(s, app, "GET", "/v1/app/sessions")).json.pending as { title: string }[];
    expect(pending.filter((p) => p.title === "Rollout plan")).toEqual([]);
  });

  it("the Claude Code plugin's connection doesn't get log_work (its sessions arrive whole)", async () => {
    const client = await mcpClient(`${s.origin}/mcp`, token);
    expect((await client.listTools()).tools.map((t) => t.name)).not.toContain("log_work");
    await client.close();
  });

  it("a team-only connection (Copilot) logs to the team right away: there's nothing personal to hold it in", async () => {
    const copilot = String((await appCall(s, app, "POST", "/v1/app/pats", { label: "Copilot", team: "acme" })).json.token);
    const client = await mcpClient(`${s.origin}/t/acme/mcp`, copilot);
    const res = await client.callTool({ name: "log_work", arguments: { title: "Quarterly plan", summary: "Outlined the Q4 plan.", app: "Copilot", project: "none", about: "work" } });
    expect(text(res)).toMatch(/^Logged "Quarterly plan" to the Acme team wiki as .*sessions\/.*quarterly-plan.*\.md; it can be found there now/);
    const id = (res.structuredContent as { id: string }).id;
    const back = (await client.callTool({ name: "fetch", arguments: { id } })).structuredContent as { title: string };
    expect(back.title).toBe("Quarterly plan");
    const pending = (await appCall(s, app, "GET", "/v1/app/sessions")).json.pending as { title: string }[];
    expect(pending.filter((p) => p.title === "Quarterly plan")).toEqual([]);
    await client.close();
  });

  it("moves work-session notes filed under notes/ (before they had their own folder) and tells devices", async () => {
    const uid = ((await appCall(s, app, "GET", "/v1/app/me")).json.user as { uid: string }).uid;
    const old = "wiki/notes/2026/10/2026-10-07-old-session-abcdef.md";
    const text = "---\ntype: note\nkind: session\ntitle: Old session\nsummary: Filed before sessions/ existed.\n---\n\n# Old session\n";
    await s.personal.serverWrite(uid, [{ path: old, content: text }]);
    await s.control.m(s.api.sessions.saveNote, { uid: uid as never, sessionId: "legacy-session-0001", noteId: "LEGACYNOTE0001", path: old, title: "Old session", tool: "Claude Code", now: Date.now() });
    const before = (await appCall(s, app, "POST", "/v1/app/personal/sync", { device_id: "iphone-test-1", ops: [], since_seq: 0 })).json as { seq: number };
    expect(await s.sessions.moveLegacyNotes()).toBe(1);
    const after = (await appCall(s, app, "POST", "/v1/app/personal/sync", { device_id: "iphone-test-1", ops: [], since_seq: before.seq })).json as { changes: { path: string; deleted?: boolean }[] };
    expect(after.changes.map((c) => [c.path, Boolean(c.deleted)]).sort()).toEqual([
      [old, true],
      ["wiki/sessions/2026/10/2026-10-07-old-session-abcdef.md", false],
    ]);
    expect(await s.sessions.moveLegacyNotes()).toBe(0);
  });

  it("no note's title or path is in the clear in the database, and a changed session keeps its page", async () => {
    const uid = ((await appCall(s, app, "GET", "/v1/app/me")).json.user as { uid: string }).uid;
    const spec = {
      sessionId: "sealed-session-0001",
      tool: "Claude",
      source: "ai:claude",
      startedAt: null,
      endedAt: null,
      place: { cwd: null, repo: null, files: [] },
      branch: null,
      prs: [],
      commits: [],
      personal: true,
      team: null,
    };
    const summary = { substantial: true, title: "Pricing for Brightfield", summary: "Worked on prices.", workedOn: [], decisions: [], nextSteps: [], openQuestions: [], people: [], projects: [], orgs: [], language: "en" };
    const first = await s.sessions.writeNote(uid, { ...spec, summary });
    expect(first.path).toMatch(/pricing-for-brightfield/);
    const row = await s.control.q(s.api.sessions.noteFor, { uid: uid as never, sessionId: spec.sessionId });
    expect(row).toMatchObject({ title: "", path: "", meta: { iv: expect.any(String), ciphertext: expect.any(String) } });
    expect(JSON.stringify(row).toLowerCase()).not.toContain("brightfield");
    const again = await s.sessions.writeNote(uid, { ...spec, summary: { ...summary, title: "Prices, second pass" } });
    expect(again.path).toBe(first.path);
  });

  it("seals the titles of notes from before, except one that changed meanwhile or still has to move", async () => {
    const uid = ((await appCall(s, app, "GET", "/v1/app/me")).json.user as { uid: string }).uid;
    await s.sessions.sealOldNotes();
    const save = (sessionId: string, title: string, path: string) =>
      s.control.m(s.api.sessions.saveNote, { uid: uid as never, sessionId, noteId: sessionId, path, title, tool: "Claude Code", now: Date.now() });
    const row = (sessionId: string) => s.control.q(s.api.sessions.noteFor, { uid: uid as never, sessionId });
    await save("plain-1", "Old title", "wiki/sessions/2026/10/old-title.md");
    await save("plain-2", "Not moved yet", "wiki/notes/2026/10/not-moved-yet.md");
    await save("plain-3", "", "");
    expect(await s.sessions.sealOldNotes()).toBe(1);
    expect(await s.sessions.sealOldNotes()).toBe(0);
    const sealed = (await row("plain-1"))!;
    expect(sealed).toMatchObject({ title: "", path: "" });
    expect(await openMeta(s.personal, uid, sealed)).toEqual({ title: "Old title", path: "wiki/sessions/2026/10/old-title.md" });
    expect(await row("plain-2")).toMatchObject({ title: "Not moved yet", meta: null });
    expect(await row("plain-3")).toMatchObject({ title: "", meta: null });

    await save("plain-4", "First title", "wiki/sessions/2026/10/first.md");
    const read = (await s.control.q(s.api.sessions.unsealed, { limit: 100 })).find((r) => r.sessionId === "plain-4")!;
    await save("plain-4", "Second title", "wiki/sessions/2026/10/first.md");
    expect(await s.control.m(s.api.sessions.sealNote, { id: read.id, title: read.title, path: read.path, meta: { iv: "x", ciphertext: "x" } })).toBe(false);
    expect(await row("plain-4")).toMatchObject({ title: "Second title", meta: null });
  });
});
