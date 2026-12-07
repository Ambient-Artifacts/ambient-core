// A person's wiki moves to a brain on their own computer (docs/design/personal-brain.md), end to
// end: the admin starts the move, the computer's sync is told to run the brain, the runner
// installs it in a slot of its own; the pages are copied and checked, and from the switch on the
// apps' sync, page reads and search go to the brain through the computer's runner; and back.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTeamApp, PersonalBrain, TeamRemote, TeamWiki } from "@brain/team";
import { runAdmin } from "../src/admin.ts";
import { publicJwks } from "../src/auth/bearer.ts";
import { gatewayRelay, relayingFetch } from "../src/relay.ts";
import { backupBrain } from "../src/personal-move.ts";
import { TeamLink } from "../src/teams.ts";
import { checkHealth } from "../src/worker/health.ts";
import { appCall, fixturePersonalOps, signIn, startStack, type AppSession, type Stack } from "./helpers.ts";

const RUNNER = join(import.meta.dirname, "..", "..", "runner", "ambient-runner.mjs");
const info = { hostname: "max-vps", os: "Linux 6.8", runner: "0.21.0", claude: "2.1.337 (Claude Code)" };
const bundle = Buffer.from("// the brain\n");
const bundleSha = createHash("sha256").update(bundle).digest("hex");
const sha = (t: string) => createHash("sha256").update(t).digest("hex");

let s: Stack;
let max: AppSession;
let host: string;
let hostId: string;
let brainId: string;
let runner: ChildProcess | undefined;
let brainServer: Server | undefined;
let brainPort = 0;
let brain: PersonalBrain | undefined;

const hostCall = async (token: string, method: string, path: string, body?: unknown) => {
  const res = await fetch(`${s.origin}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const t = await res.text();
  return { status: res.status, json: t ? (JSON.parse(t) as Record<string, unknown>) : {} };
};
const admin = (...args: string[]) => runAdmin(args, { config: s.config, control: s.control, relay: gatewayRelay(s.origin, s.config.serviceSecret) });

beforeAll(async () => {
  s = await startStack({ teamBundle: async () => ({ source: bundle, version: "test-1", sha256: bundleSha }) });
  max = await signIn(s, "apple-max-brain", "Max Guerois");
  await appCall(s, max.access_token, "POST", "/v1/app/personal/sync", { device_id: "iphone-A", ops: fixturePersonalOps(), since_seq: 0 });
  const made = await appCall(s, max.access_token, "POST", "/v1/app/computers", { name: "Max VPS" });
  const setup = await hostCall("", "POST", "/v1/host/setup", { code: String(made.json.code), info });
  host = String(setup.json.token);
  hostId = String((setup.json.computer as { id: string }).id);
});
afterAll(() => {
  runner?.kill();
  brainServer?.close();
  brain?.close();
  s.close();
});

describe("moving a person's wiki to their computer", () => {
  it("starts: the person's computer is told to run their brain, for them only", async () => {
    const said = await admin("personal", "brain", max.user.uid, "--wait", "0");
    expect(said).toContain("Starting Max Guerois's brain on Max VPS.");
    expect(said).toContain("doesn't answer on Max VPS yet");
    const sync = (await hostCall(host, "POST", "/v1/host/sync", { info })).json;
    expect(sync.personalBrain).toMatchObject({ slug: "personal", owner: max.user.uid, version: "test-1", sha256: bundleSha });
    brainId = String((sync.personalBrain as { teamId: string }).teamId);
    // Until it's moved, the apps still sync with the store.
    expect((await appCall(s, max.access_token, "GET", "/v1/app/personal/pages")).json.pages).toHaveLength(fixturePersonalOps().length);
  });

  it("copies every page, checks them, switches, and the apps' sync, reads and search go to the brain", async () => {
    // The brain as the runner runs it on the computer: the team server for one person, on 127.0.0.1.
    const dataDir = mkdtempSync(join(tmpdir(), "max-brain-"));
    const wiki = await TeamWiki.open(join(dataDir, "wiki"), brainId, "Max Guerois's brain", new TeamRemote(join(dataDir, "remote.json"), join(dataDir, "wiki"), { allowFile: true }));
    brain = new PersonalBrain(wiki, join(dataDir, "personal.db"));
    brainServer = createServer(createTeamApp(wiki, { teamId: brainId, gatewayIssuer: s.origin, gatewayJwks: publicJwks(s.config.signingKeys), rawDir: join(dataDir, "raw"), version: "test-1", personal: { owner: max.user.uid, brain } }));
    await new Promise<void>((r) => brainServer!.listen(0, "127.0.0.1", () => r()));
    brainPort = (brainServer.address() as AddressInfo).port;
    // The computer's runner, relaying the gateway's requests to it.
    const dir = mkdtempSync(join(tmpdir(), "max-runner-"));
    mkdirSync(join(dir, "state"));
    runner = spawn(process.execPath, [RUNNER, "ambient"], {
      env: { AMBIENT_CLAUDE_ENV: "/nonexistent/claude.env", AMBIENT_CONFIG_DIR: "/nonexistent/ambient-runner", PATH: process.env.PATH ?? "", HOME: dir, AMBIENT_SERVER: s.origin, AMBIENT_HOST_TOKEN: host, AMBIENT_STATE_DIR: join(dir, "state"), AMBIENT_AMBIENT_HOME: dir, AMBIENT_PERSONAL_PORT: String(brainPort), AMBIENT_TEAM_PORT: "1" },
    });
    await hostCall(host, "POST", "/v1/host/sync", { info: { ...info, personalBrain: { version: "test-1", ok: true } } });
    // Once the runner's long poll is up, the gateway reaches the brain through it.
    const relay = gatewayRelay(s.origin, s.config.serviceSecret);
    for (let i = 0; i < 50; i++) {
      const ok = await relay(hostId, { method: "GET", path: "/health", headers: {}, body: null, brain: "personal" }, 2000).then((r) => r.status === 200, () => false);
      if (ok) break;
      await new Promise((r) => setTimeout(r, 100));
    }

    const said = await admin("personal", "brain", max.user.uid, "--wait", "20");
    expect(said).toContain(`Copied ${fixturePersonalOps().length} pages and transcripts.`);
    expect(said).toContain("Switched: Max Guerois's wiki is on Max VPS now.");
    expect(await admin("personal", "brain", max.user.uid, "--status")).toContain("is in a brain on Max VPS (live)");

    // The device that wrote them is up to date: nothing to pull again.
    const seq = Number((await appCall(s, max.access_token, "POST", "/v1/app/personal/sync", { device_id: "iphone-A", ops: [] })).json.seq);
    expect((await appCall(s, max.access_token, "POST", "/v1/app/personal/sync", { device_id: "iphone-A", ops: [], since_seq: seq })).json.changes).toEqual([]);
    // A new page from the iPhone lands in the brain on the computer, and the Mac pulls it.
    const page = "---\ntitle: Ouros scan\n---\n# Ouros scan\n";
    const up = await appCall(s, max.access_token, "POST", "/v1/app/personal/sync", { device_id: "iphone-A", ops: [{ op: "upsert", path: "wiki/topics/ouros-scan.md", hash: sha(page), content: page, updated: "2026-12-07" }] });
    expect(up.json).toMatchObject({ applied: 1, rejected: [] });
    expect(readFileSync(join(dataDir, "wiki", "topics", "ouros-scan.md"), "utf8")).toBe(page);
    const mac = await appCall(s, max.access_token, "POST", "/v1/app/personal/sync", { device_id: "mac-B", ops: [], since_seq: seq });
    expect((mac.json.changes as { path: string }[]).map((c) => c.path)).toEqual(["wiki/topics/ouros-scan.md"]);
    // Every page through the app, and the wiki's index, come from the brain.
    expect(((await appCall(s, max.access_token, "GET", "/v1/app/personal/pages")).json.pages as { path: string }[]).map((p) => p.path)).toContain("wiki/topics/ouros-scan.md");
    expect(String((await appCall(s, max.access_token, "GET", "/v1/app/wiki/index")).json.markdown)).toContain("Ouros scan");
    // The worker sees there's something new to keep current.
    expect((await s.control.q(s.api.users.get, { uid: max.user.uid }))?.personalSeq).toBeGreaterThanOrEqual(Number(up.json.seq));
  }, 60_000);

  it("connects the person's repo to their brain, through the app's own Repository screen", async () => {
    const bare = join(mkdtempSync(join(tmpdir(), "max-repo-")), "wiki.git");
    const git = (args: string[], cwd?: string) => execFileSync("git", cwd ? ["-C", cwd, ...args] : args, { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "Max", GIT_AUTHOR_EMAIL: "m@x", GIT_COMMITTER_NAME: "Max", GIT_COMMITTER_EMAIL: "m@x", GIT_CONFIG_NOSYSTEM: "1" } });
    git(["init", "-q", "--bare", "-b", "main", bare]);
    const work = join(bare, "..", "work");
    git(["-c", "protocol.file.allow=always", "clone", "-q", `file://${bare}`, work]);
    mkdirSync(join(work, "companies"));
    writeFileSync(join(work, "companies", "ouros.md"), "# Ouros\n\nGLP-1 care.\n");
    git(["add", "-A"], work);
    git(["commit", "-q", "-m", "our wiki"], work);
    git(["-c", "protocol.file.allow=always", "push", "-q", "origin", "HEAD:main"], work);
    // Asked first, then connected two-way, the brain's checkout and the repo merged.
    expect((await appCall(s, max.access_token, "POST", "/v1/app/repo", { url: `file://${bare}`, token: "t" })).json).toMatchObject({ error: "has_content" });
    const r = await appCall(s, max.access_token, "POST", "/v1/app/repo", { url: `file://${bare}`, token: "t", existing: true });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.repo).toMatchObject({ url: `file://${bare}`, status: "ok", layout: "top" });
    const check = join(bare, "..", "check");
    git(["-c", "protocol.file.allow=always", "clone", "-q", `file://${bare}`, check]);
    expect(readFileSync(join(check, "topics", "ouros-scan.md"), "utf8")).toContain("# Ouros scan");
    expect(readFileSync(join(check, "companies", "ouros.md"), "utf8")).toBe("# Ouros\n\nGLP-1 care.\n");
    expect((await appCall(s, max.access_token, "GET", "/v1/app/repo")).json.repo).toMatchObject({ status: "ok" });
    // Its page reaches the apps, as the brain's.
    const pages = ((await appCall(s, max.access_token, "GET", "/v1/app/personal/pages")).json.pages as { path: string }[]).map((p) => p.path);
    expect(pages).toContain("wiki/companies/ouros.md");
    expect((await appCall(s, max.access_token, "DELETE", "/v1/app/repo")).status).toBe(204);
  }, 30_000);

  it("keeps the encrypted store as the backup behind the brain: new pages and deletions, and says when it's old", async () => {
    const moveDeps = { control: s.control, personal: s.personal, teams: new TeamLink(s.origin, s.config.signingKeys[0]!, relayingFetch(gatewayRelay(s.origin, s.config.serviceSecret))) };
    const storePaths = async () => (await s.personal.pages(max.user.uid)).pages.map((p) => p.path);
    expect(await storePaths()).not.toContain("wiki/topics/ouros-scan.md");
    expect(await backupBrain(moveDeps, max.user.uid)).toMatchObject({ pages: 2 });
    expect(await storePaths()).toEqual(expect.arrayContaining(["wiki/topics/ouros-scan.md", "wiki/companies/ouros.md"]));
    // A page deleted in the brain goes from the backup too; and nothing again once it's in.
    await appCall(s, max.access_token, "POST", "/v1/app/personal/sync", { device_id: "iphone-A", ops: [{ op: "delete", path: "wiki/companies/ouros.md" }] });
    expect(await backupBrain(moveDeps, max.user.uid)).toMatchObject({ pages: 0, deleted: 1 });
    expect(await storePaths()).not.toContain("wiki/companies/ouros.md");
    expect(await backupBrain(moveDeps, max.user.uid)).toMatchObject({ pages: 0, deleted: 0 });
    // A day without a backup is the health check's business.
    expect((await checkHealth({ control: s.control, gatewayUrl: s.origin })).problems.map((p) => p.key)).not.toContain("brains:backup");
    expect((await checkHealth({ control: s.control, gatewayUrl: s.origin, now: Date.now() + 25 * 3_600_000 })).problems.map((p) => p.key)).toContain("brains:backup");
    // One more page from the iPhone, after the last backup, for the way back to carry.
    const late = "---\ntitle: Late\n---\n# Late\n";
    await appCall(s, max.access_token, "POST", "/v1/app/personal/sync", { device_id: "iphone-A", ops: [{ op: "upsert", path: "wiki/topics/late.md", hash: sha(late), content: late, updated: "2026-12-07" }] });
  }, 30_000);

  it("goes back to the store with what changed in the brain since its backup", async () => {
    const said = await admin("personal", "brain", max.user.uid, "--back");
    expect(said).toContain("Max Guerois's wiki is in the encrypted store again (1 pages copied back)");
    expect(((await appCall(s, max.access_token, "GET", "/v1/app/personal/pages")).json.pages as { path: string }[]).map((p) => p.path)).toContain("wiki/topics/ouros-scan.md");
    expect((await hostCall(host, "POST", "/v1/host/sync", { info })).json.personalBrain).toBeNull();
  }, 30_000);

  it("refuses for someone without a computer of their own, or one that isn't on or can't run a brain", async () => {
    const lone = await signIn(s, "apple-no-computer", "Nora None");
    await expect(admin("personal", "brain", lone.user.uid)).rejects.toThrow("no computer of their own");
    const old = await signIn(s, "apple-old-runner", "Olaf Old");
    const made = await appCall(s, old.access_token, "POST", "/v1/app/computers", { name: "Old box" });
    const setup = await hostCall("", "POST", "/v1/host/setup", { code: String(made.json.code), info: { ...info, runner: "0.20.0" } });
    await hostCall(String(setup.json.token), "POST", "/v1/host/sync", { info: { ...info, runner: "0.20.0" } });
    await expect(admin("personal", "brain", old.user.uid)).rejects.toThrow("needs 0.21.0 or newer");
    await hostCall(String(setup.json.token), "POST", "/v1/host/sync", { info });
    const later = () => runAdmin(["personal", "brain", old.user.uid], { config: s.config, control: s.control, relay: gatewayRelay(s.origin, s.config.serviceSecret), now: () => Date.now() + 3_600_000 });
    await expect(later()).rejects.toThrow("hasn't been seen in the last 10 minutes");
  });
});

describe("the runner on a person's computer", () => {
  it("installs their brain in its own slot: own unit, port, data and secret, for them only, no nightly job", async () => {
    // Moving again, so the computer's sync names the brain (its last report: no brain answers there).
    await hostCall(host, "POST", "/v1/host/sync", { info });
    await admin("personal", "brain", max.user.uid, "--wait", "0");
    const dir = mkdtempSync(join(tmpdir(), "max-sync-"));
    const bin = join(dir, "bin");
    for (const d of ["bin", "units", "config", "install", "data", "state"]) mkdirSync(join(dir, d));
    writeFileSync(join(bin, "systemctl"), `#!/bin/sh\necho "$@" >> "${join(dir, "systemctl.log")}"\n[ "$1" = "is-active" ] && echo inactive\nexit 0\n`);
    writeFileSync(join(bin, "claude"), `#!/bin/sh\n[ "$1" = "--version" ] && echo "9.9.9 (Claude Code)"\nexit 0\n`);
    chmodSync(join(bin, "systemctl"), 0o755);
    chmodSync(join(bin, "claude"), 0o755);
    const health = createServer((_q, r) => r.end('{"status":"ok"}'));
    await new Promise<void>((r) => health.listen(0, "127.0.0.1", () => r()));
    const env = {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      AMBIENT_SYSTEM_PATH: `${bin}:/usr/bin:/bin`,
      HOME: dir,
      USER: "root",
      AMBIENT_SERVER: s.origin,
      AMBIENT_HOST_TOKEN: host,
      AMBIENT_CLAUDE: join(bin, "claude"),
      AMBIENT_CLAUDE_ENV: join(dir, "config", "claude.env"),
      AMBIENT_CONFIG_DIR: join(dir, "config"),
      AMBIENT_UNIT_DIR: join(dir, "units"),
      AMBIENT_INSTALL_DIR: join(dir, "install"),
      AMBIENT_STATE_DIR: join(dir, "state"),
      AMBIENT_PERSONAL_DATA: join(dir, "data"),
      AMBIENT_PERSONAL_PORT: String((health.address() as AddressInfo).port),
      // Tests run as root here: no system user is made for the brain.
      AMBIENT_PERSONAL_USER: "root",
      AMBIENT_FOLDER: dir,
    };
    const run = await new Promise<{ code: number | null; out: string }>((resolve) => {
      const p = spawn(process.execPath, [RUNNER, "sync"], { env });
      let out = "";
      p.stdout.on("data", (d) => (out += d));
      p.stderr.on("data", (d) => (out += d));
      p.on("close", (code) => resolve({ code, out }));
    });
    try {
      expect(run.code, run.out).toBe(0);
      expect(run.out).toContain("Installed your own brain test-1 for Max Guerois's brain");
      const personalEnv = readFileSync(join(dir, "config", "personal.env"), "utf8");
      expect(personalEnv).toContain(`BRAIN_PERSONAL_OWNER=${max.user.uid}`);
      expect(personalEnv).toContain(`PORT=${(health.address() as AddressInfo).port}`);
      expect(personalEnv).toMatch(/BRAIN_TEAM_SECRET=\S{40,}/);
      const unit = readFileSync(join(dir, "units", "ambient-brain-personal.service"), "utf8");
      expect(unit).toContain(`EnvironmentFile=${join(dir, "config", "personal.env")}`);
      expect(unit).toContain(`Environment=HOME=${join(dir, "data")}`);
      expect(readFileSync(join(dir, "systemctl.log"), "utf8")).toContain("restart ambient-brain-personal.service");
      expect(JSON.parse(readFileSync(join(dir, "state", "state.json"), "utf8")).personalBrain).toEqual({ version: "test-1", ok: true });
    } finally {
      health.close();
    }
  }, 30_000);
});
