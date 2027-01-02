// Personal wikis in the user's own git repo, end to end against local bare repos.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parsePage, splitCompiled } from "@brain/spec";
import { checkout } from "@brain/wiki";
import { readRepo } from "../src/repos/personal.ts";
import { runAdmin } from "../src/admin.ts";
import { appCall, fixturePersonalOps, signIn, startStack, type Stack } from "./helpers.ts";

let s: Stack;
let token: string;
const sha = (t: string) => createHash("sha256").update(t).digest("hex");
const tmp = mkdtempSync(join(tmpdir(), "ambient-repos-"));
const sh = (args: string[], cwd?: string) =>
  execFileSync("git", cwd ? ["-C", cwd, ...args] : args, {
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "Nik", GIT_AUTHOR_EMAIL: "n@x", GIT_COMMITTER_NAME: "Nik", GIT_COMMITTER_EMAIL: "n@x", GIT_CONFIG_NOSYSTEM: "1" },
  });
const bare = (name: string) => {
  const dir = join(tmp, `${name}.git`);
  sh(["init", "-q", "--bare", "-b", "main", dir]);
  return `file://${dir}`;
};
const clone = (url: string, name: string) => {
  const dir = join(tmp, name);
  rmSync(dir, { recursive: true, force: true });
  sh(["-c", "protocol.file.allow=always", "clone", "-q", url, dir]);
  return dir;
};
const raw = "---\nid: 01JBRAWTRANSCRIPT0000000001\nscope: personal\n---\n[00:00:01] Anna: Hallo zusammen.\n";
let url: string;

beforeAll(async () => {
  s = await startStack();
  token = (await signIn(s, "apple-repo-user", "Repo User")).access_token;
  await appCall(s, token, "POST", "/v1/app/personal/sync", {
    device_id: "iphone",
    ops: [...fixturePersonalOps(), { op: "upsert", path: "raw/2026/10/01JBRAWTRANSCRIPT0000000001.md", hash: sha(raw), content: raw, updated: "2026-10-07" }],
    since_seq: 0,
  });
  url = bare("wiki");
});
afterAll(() => {
  s.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("personal repo", () => {
  it("refuses http, private addresses and repos with other content", async () => {
    // Also loopback and cloud metadata written as IPv6 (URL parsing turns them into ::ffff:7f00:1 etc.).
    for (const bad of ["http://github.com/x/y.git", "https://10.0.0.5/x.git", "https://127.0.0.1/x.git", "https://[::ffff:127.0.0.1]/x.git", "https://[::ffff:169.254.169.254]/x.git", "https://[::1]/x.git", "https://[2002:a9fe:a9fe::1]/x.git", "https://[64:ff9b::a9fe:a9fe]/x.git", "https://[fec0::1]/x.git"]) {
      const r = await appCall(s, token, "POST", "/v1/app/repo", { url: bad, token: "t" });
      expect(r.status, bad).toBe(400);
      expect(r.json.error).toBe("bad_url");
    }
    const foreign = bare("foreign");
    const work = clone(foreign, "foreign-work");
    writeFileSync(join(work, "README.md"), "my code\n");
    sh(["add", "-A"], work);
    sh(["commit", "-q", "-m", "init"], work);
    sh(["-c", "protocol.file.allow=always", "push", "-q", "origin", "HEAD:main"], work);
    const r = await appCall(s, token, "POST", "/v1/app/repo", { url: foreign, token: "t" });
    expect(r).toMatchObject({ status: 409, json: { error: "has_content", files: 1, sample: ["README.md"] } });
  });

  it("connects a repo with files of its own once asked to, and leaves its own AGENTS.md alone", async () => {
    const theirs = bare("theirs");
    const work = clone(theirs, "theirs-work");
    writeFileSync(join(work, "README.md"), "my notes\n");
    writeFileSync(join(work, "AGENTS.md"), "# My agent rules\n");
    sh(["add", "-A"], work);
    sh(["commit", "-q", "-m", "init"], work);
    sh(["-c", "protocol.file.allow=always", "push", "-q", "origin", "HEAD:main"], work);
    const other = await signIn(s, "apple-existing-repo", "Erik Existing");
    expect((await appCall(s, other.access_token, "POST", "/v1/app/repo", { url: theirs, token: "t" })).status).toBe(409);
    await appCall(s, other.access_token, "POST", "/v1/app/personal/sync", { device_id: "iphone", ops: fixturePersonalOps() });
    const r = await appCall(s, other.access_token, "POST", "/v1/app/repo", { url: theirs, token: "t", existing: true });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    // No wiki/ in it: its pages are read from the top level, and Ambient's go there too.
    expect(r.json.repo).toMatchObject({ layout: "top" });
    const after = clone(theirs, "theirs-check");
    expect(readFileSync(join(after, "AGENTS.md"), "utf8")).toBe("# My agent rules\n");
    expect(readFileSync(join(after, "README.md"), "utf8")).toBe("my notes\n");
    expect(existsSync(join(after, "people/anna-mueller.md"))).toBe(true);
    expect(existsSync(join(after, ".ambient/AGENTS.md"))).toBe(true);
    expect(existsSync(join(after, "wiki"))).toBe(false);
    // And on the next sync too.
    expect((await appCall(s, other.access_token, "POST", "/v1/app/repo/sync")).status).toBe(200);
    expect(readFileSync(join(clone(theirs, "theirs-check2"), "AGENTS.md"), "utf8")).toBe("# My agent rules\n");
  });

  it("reads a wiki of its own from the top level: any names, folders and capitals, and says what it left out", async () => {
    const own = bare("own-layout");
    const work = clone(own, "own-work");
    const page = (title: string, body: string) => `---\ntitle: ${title}\n---\n# ${title}\n\n${body}\n`;
    const files: Record<string, string> = {
      "People/Max Guerois.md": page("Max Guerois", "Founder of Ouros."),
      "companies/ouros.md": page("Ouros", "GLP-1 telemedicine."),
      "Über uns.md": page("Über uns", "Wer wir sind."),
      // Hand-written front matter that isn't YAML (a colon inside a value): it comes in all the same.
      "People/Vera Vesal.md": "---\ntitle: Vera Vesal\ncompany: Acme Longevity Labs (brand: Acmeo)\n---\n# Vera Vesal\n",
      "notes/2026-12-01 Kickoff.md": page("Kickoff", "We started."),
      "index.md": "# Index\n- [Ouros](companies/ouros.md)\n",
      "companies/_index.md": "# Companies\n",
      "Readme.md": page("Readme", "Lower case readme."),
      "README.md": page("README", "Upper case readme."),
      ".obsidian/workspace.md": "editor state\n",
      "assets/logo.png": "png",
      "AGENTS.md": "# Our own agent rules\n",
    };
    for (const [p, t] of Object.entries(files)) {
      mkdirSync(join(work, p, ".."), { recursive: true });
      writeFileSync(join(work, p), t);
    }
    sh(["add", "-A"], work);
    sh(["commit", "-q", "-m", "our wiki"], work);
    sh(["-c", "protocol.file.allow=always", "push", "-q", "origin", "HEAD:main"], work);

    const max = await signIn(s, "apple-own-layout", "Max Layout");
    await appCall(s, max.access_token, "POST", "/v1/app/personal/sync", {
      device_id: "mac",
      ops: [...fixturePersonalOps(), { op: "upsert", path: "raw/2026/10/01JBRAWTRANSCRIPT0000000001.md", hash: sha(raw), content: raw, updated: "2026-10-07" }],
    });
    const r = await appCall(s, max.access_token, "POST", "/v1/app/repo", { url: own, token: "t", existing: true });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.repo).toMatchObject({ status: "ok", layout: "top", lastSync: { imported: 7, skipped: 3 } });
    const reasons = Object.fromEntries(((r.json.repo as { lastSync: { examples: { path: string; reason: string }[] } }).lastSync.examples).map((e) => [e.path, e.reason]));
    expect(reasons["index.md"]).toMatch(/own index/);
    expect(reasons["companies/_index.md"]).toMatch(/starting with _/);
    expect(reasons["Readme.md"]).toBe("same name as README.md apart from capitals");

    // The phone gets the repo's pages under wiki/, named as the repo names them.
    const pulled = await appCall(s, max.access_token, "POST", "/v1/app/personal/sync", { device_id: "mac", ops: [], since_seq: 0 });
    const paths = (pulled.json.changes as { path: string }[]).map((c) => c.path);
    for (const p of ["wiki/People/Vera Vesal.md", "wiki/People/Max Guerois.md", "wiki/companies/ouros.md", "wiki/Über uns.md", "wiki/notes/2026-12-01 Kickoff.md", "wiki/README.md", "wiki/AGENTS.md"]) expect(paths).toContain(p);
    expect(paths).not.toContain("wiki/.obsidian/workspace.md");

    // Ambient's pages sit next to theirs, its own files under .ambient/; theirs are untouched.
    const after = clone(own, "own-check");
    expect(existsSync(join(after, "people/anna-mueller.md"))).toBe(true);
    expect(readFileSync(join(after, ".ambient/raw/2026/10/01JBRAWTRANSCRIPT0000000001.md"), "utf8")).toBe(raw);
    expect(existsSync(join(after, ".ambient/AGENTS.md"))).toBe(true);
    for (const [p, t] of Object.entries(files)) if (!p.startsWith(".obsidian")) expect(readFileSync(join(after, p), "utf8"), p).toBe(t);
    expect(existsSync(join(after, "wiki"))).toBe(false);
    expect(existsSync(join(after, "people/_index.md"))).toBe(false);

    // An edit made in the repo comes back to the app; one made in the app goes out to the same file.
    const edit = clone(own, "own-edit");
    writeFileSync(join(edit, "companies/ouros.md"), page("Ouros", "GLP-1 telemedicine and support program."));
    sh(["commit", "-qam", "edit"], edit);
    sh(["-c", "protocol.file.allow=always", "push", "-q", "origin", "HEAD:main"], edit);
    expect((await appCall(s, max.access_token, "POST", "/v1/app/repo/sync")).json.result).toMatchObject({ imported: 1 });
    const bad = "---\ntitle: Notiz\nfirma: Acme (Marke: X)\n---\n# Notiz\n";
    const up = await appCall(s, max.access_token, "POST", "/v1/app/personal/sync", { device_id: "mac", ops: [{ op: "upsert", path: "wiki/Ideen/Notiz.md", hash: sha(bad), content: bad, updated: "2026-12-07" }] });
    expect(up.json).toMatchObject({ applied: 1, rejected: [] });
    const phone = page("Neue Idee", "Aus der App.");
    await appCall(s, max.access_token, "POST", "/v1/app/personal/sync", { device_id: "mac", ops: [{ op: "upsert", path: "wiki/Ideen/Neue Idee.md", hash: sha(phone), content: phone, updated: "2026-12-07" }] });
    expect((await appCall(s, max.access_token, "POST", "/v1/app/repo/sync")).json.result).toMatchObject({ exported: 2, imported: 0 });
    expect(readFileSync(join(clone(own, "own-check2"), "Ideen/Neue Idee.md"), "utf8")).toBe(phone);
    // And then it's quiet.
    expect((await appCall(s, max.access_token, "POST", "/v1/app/repo/sync")).json.result).toMatchObject({ exported: 0, imported: 0, commit: null });
  });

  it("moves a repo connected under wiki/ to its own top level: Ambient's files move, the person's stay", async () => {
    // Connected the old way: Ambient wrote wiki/, raw/ and AGENTS.md; the person's wiki sits at the top, unread.
    const old = bare("old-layout");
    const nina = await signIn(s, "apple-old-layout", "Nina Old");
    await appCall(s, nina.access_token, "POST", "/v1/app/personal/sync", {
      device_id: "mac",
      ops: [...fixturePersonalOps(), { op: "upsert", path: "raw/2026/10/01JBRAWTRANSCRIPT0000000001.md", hash: sha(raw), content: raw, updated: "2026-10-07" }],
    });
    expect((await appCall(s, nina.access_token, "POST", "/v1/app/repo", { url: old, token: "t" })).json.repo).toMatchObject({ layout: "wiki" });
    const work = clone(old, "old-work");
    mkdirSync(join(work, "Projects"), { recursive: true });
    writeFileSync(join(work, "Projects/Launch.md"), "# Launch\n\nOur plan.\n");
    writeFileSync(join(work, "README.md"), "# Our wiki\n");
    // A page Ambient wrote, edited in the repo since: it isn't taken away.
    const annaPath = "wiki/people/anna-mueller.md";
    writeFileSync(join(work, annaPath), readFileSync(join(work, annaPath), "utf8") + "\nEdited by hand.\n");
    sh(["add", "-A"], work);
    sh(["commit", "-q", "-m", "our pages"], work);
    sh(["-c", "protocol.file.allow=always", "push", "-q", "origin", "HEAD:main"], work);
    const before = await appCall(s, nina.access_token, "POST", "/v1/app/repo/sync");
    const report = (before.json.repo as { lastSync: { skipped: number; examples: unknown[] } }).lastSync;
    expect(report).toMatchObject({ skipped: 2 });
    expect(report.examples).toContainEqual({ path: "Projects/Launch.md", reason: "outside wiki/ and raw/" });

    // Edited again after that sync: this copy is the only one with the change, so it stays put.
    const late = clone(old, "old-late");
    const topicPath = "wiki/topics/preisstrategie.md";
    writeFileSync(join(late, topicPath), readFileSync(join(late, topicPath), "utf8") + "\nEdited after the last sync.\n");
    sh(["commit", "-qam", "late edit"], late);
    sh(["-c", "protocol.file.allow=always", "push", "-q", "origin", "HEAD:main"], late);

    const uid = await s.t.run(async (ctx) => (await ctx.db.query("users").collect()).find((u) => u.name === "Nina Old")!._id);
    const said = await runAdmin(["repo", "layout", uid, "top"], { config: s.config, control: s.control });
    expect(said).toMatch(/^Nina Old's repo .+ is read from its top level now\. \d+ pages in step, \d+ brought in, 0 left out\.$/);
    await expect(runAdmin(["repo", "layout", uid, "wiki"], { config: s.config, control: s.control })).rejects.toThrow(/can only become `top`/);

    const after = clone(old, "old-check");
    expect(readFileSync(join(after, "Projects/Launch.md"), "utf8")).toBe("# Launch\n\nOur plan.\n");
    expect(existsSync(join(after, "people/anna-mueller.md"))).toBe(true);
    expect(existsSync(join(after, ".ambient/raw/2026/10/01JBRAWTRANSCRIPT0000000001.md"))).toBe(true);
    expect(existsSync(join(after, ".ambient/AGENTS.md"))).toBe(true);
    expect(existsSync(join(after, "AGENTS.md"))).toBe(false);
    expect(existsSync(join(after, "raw"))).toBe(false);
    expect(existsSync(join(after, "wiki/index.md"))).toBe(false);
    expect(existsSync(join(after, "wiki/people/_index.md"))).toBe(false);
    // The edit synced before moved with the page; the one made since stays where it was (and
    // comes in as a page of its own); nothing else is left under wiki/.
    expect(readFileSync(join(after, "people/anna-mueller.md"), "utf8")).toContain("Edited by hand.");
    expect(readFileSync(join(after, topicPath), "utf8")).toContain("Edited after the last sync.");
    expect(sh(["ls-files", "wiki"], after).trim().split("\n")).toEqual([topicPath]);

    const pulled = await appCall(s, nina.access_token, "POST", "/v1/app/personal/sync", { device_id: "mac", ops: [], since_seq: 0 });
    const paths = (pulled.json.changes as { path: string }[]).map((c) => c.path);
    expect(paths).toContain("wiki/Projects/Launch.md");
    expect(paths).toContain("wiki/README.md");
    expect(paths).toContain(`wiki/${topicPath}`);
    expect((await appCall(s, nina.access_token, "POST", "/v1/app/repo/sync")).json.result).toMatchObject({ exported: 0, imported: 0, commit: null });
  });

  it("connects and pushes the whole wiki: pages, transcripts, indexes and AGENTS.md", async () => {
    const r = await appCall(s, token, "POST", "/v1/app/repo", { url, token: "secret-token" });
    expect(r.status).toBe(200);
    expect(r.json.repo).toMatchObject({ url, branch: "main", status: "ok" });
    const dir = clone(url, "check1");
    expect(readFileSync(join(dir, "AGENTS.md"), "utf8")).toContain("Start with `wiki/index.md`");
    expect(existsSync(join(dir, "wiki/index.md"))).toBe(true);
    expect(existsSync(join(dir, "wiki/people/_index.md"))).toBe(true);
    expect(existsSync(join(dir, "wiki/people/anna-mueller.md"))).toBe(true);
    expect(readFileSync(join(dir, "raw/2026/10/01JBRAWTRANSCRIPT0000000001.md"), "utf8")).toBe(raw);
    expect(sh(["log", "--format=%an"], dir).trim()).toBe("Ambient Bot");
    expect(readFileSync(join(dir, ".git/config"), "utf8")).not.toContain("secret-token");
    expect((await appCall(s, token, "GET", "/v1/app/repo")).json.repo).toMatchObject({ status: "ok" });
  });

  it("brings edits made in the repo back, merges a page changed on both sides, and pushes phone changes", async () => {
    // An agent edits the repo: a note, a new page, and a person's current truth.
    const dir = clone(url, "agent");
    const notePath = "wiki/notes/2026/10/2026-10-01-preisgespraech-mit-anna-1xq7zk.md";
    writeFileSync(join(dir, notePath), readFileSync(join(dir, notePath), "utf8") + "\nAdded by Claude Code.\n");
    writeFileSync(join(dir, "wiki/topics/pricing-ideas.md"), "---\ntitle: Pricing ideas\ntype: topic\nsummary: Ideas for pricing.\nupdated: 2026-10-08\n---\n# Pricing ideas\n\n- Annual billing from 10 seats.\n\n## Timeline\n");
    const annaPath = "wiki/people/anna-mueller.md";
    const anna = readFileSync(join(dir, annaPath), "utf8");
    const { currentTruth } = splitCompiled(parsePage(anna).body);
    writeFileSync(join(dir, annaPath), anna.replace(currentTruth.split("\n").find((l) => l.startsWith("- "))!, "- Edited in the repo: leads pricing."));
    sh(["add", "-A"], dir);
    sh(["commit", "-q", "-m", "agent edits"], dir);
    sh(["-c", "protocol.file.allow=always", "push", "-q", "origin", "HEAD:main"], dir);

    // Meanwhile the phone adds a timeline line to the same person.
    const phoneAnna = fixturePersonalOps().find((o) => o.path === annaPath)!.content.replace(/\n*$/, "\n- 2026-10-08: Sent the draft ([note](../notes/2026/10/x.md))\n");
    await appCall(s, token, "POST", "/v1/app/personal/sync", { device_id: "iphone", ops: [{ op: "upsert", path: annaPath, hash: sha(phoneAnna), content: phoneAnna, updated: "2026-10-08" }] });

    const res = await appCall(s, token, "POST", "/v1/app/repo/sync");
    expect(res.status).toBe(200);
    expect(res.json.result).toMatchObject({ imported: 3, merged: 1 });

    // The phone pulls the repo's edits and the merged page.
    const pulled = await appCall(s, token, "POST", "/v1/app/personal/sync", { device_id: "iphone", ops: [], since_seq: 0 });
    const changes = new Map((pulled.json.changes as { path: string; content: string }[]).map((c) => [c.path, c.content]));
    expect(changes.get(notePath)).toContain("Added by Claude Code.");
    expect(changes.get("wiki/topics/pricing-ideas.md")).toContain("Annual billing from 10 seats.");
    const merged = splitCompiled(parsePage(changes.get(annaPath)!).body);
    expect(merged.currentTruth).toContain("Edited in the repo: leads pricing.");
    expect(merged.timeline).toContain("- 2026-10-08: Sent the draft ([note](../notes/2026/10/x.md))");

    // The repo has the merged page too, and the new page is in the generated index.
    const after = clone(url, "check2");
    expect(readFileSync(join(after, annaPath), "utf8")).toContain("Sent the draft");
    expect(readFileSync(join(after, "wiki/topics/_index.md"), "utf8")).toContain("[Pricing ideas](pricing-ideas.md)");

    // Nothing changed since: the next sync is quiet.
    const quiet = await appCall(s, token, "POST", "/v1/app/repo/sync");
    expect(quiet.json.result).toMatchObject({ exported: 0, imported: 0, commit: null });
  });

  it("removes pages deleted on the phone and restores files deleted only in the repo", async () => {
    await appCall(s, token, "POST", "/v1/app/personal/sync", { device_id: "iphone", ops: [{ op: "delete", path: "wiki/topics/preisstrategie.md" }] });
    const dir = clone(url, "agent2");
    rmSync(join(dir, "wiki/projects/onboarding-redesign.md"));
    sh(["add", "-A"], dir);
    sh(["commit", "-q", "-m", "oops"], dir);
    sh(["-c", "protocol.file.allow=always", "push", "-q", "origin", "HEAD:main"], dir);

    await appCall(s, token, "POST", "/v1/app/repo/sync");
    const after = clone(url, "check3");
    expect(existsSync(join(after, "wiki/topics/preisstrategie.md"))).toBe(false);
    expect(existsSync(join(after, "wiki/projects/onboarding-redesign.md"))).toBe(true);
  });

  it("doesn't import a file too large to be one of Ambient's pages", async () => {
    const dir = clone(url, "agent-huge");
    writeFileSync(join(dir, "wiki/topics/huge.md"), `---\ntitle: Huge\ntype: topic\n---\n${"x".repeat(700_000)}\n`);
    sh(["add", "-A"], dir);
    sh(["commit", "-q", "-m", "huge"], dir);
    sh(["-c", "protocol.file.allow=always", "push", "-q", "origin", "HEAD:main"], dir);
    expect((await appCall(s, token, "POST", "/v1/app/repo/sync")).status).toBe(200);
    const { paths } = (await appCall(s, token, "GET", "/v1/app/personal/paths")).json as { paths: { path: string }[] };
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.map((p) => p.path)).not.toContain("wiki/topics/huge.md");
  });

  it("never follows a symlink committed to the repo out of the checkout", async () => {
    // A link to a file of the server's own (the gateway's env file, in real life) must not land in
    // the wiki: git checks it out as a plain file holding the link's target, and only that comes in.
    const secret = join(tmp, "gateway.env");
    writeFileSync(secret, "BRAIN_MASTER_KEY=top-secret-value\n");
    const dir = clone(url, "agent3");
    symlinkSync(secret, join(dir, "wiki/topics/leak.md"));
    symlinkSync(tmp, join(dir, "wiki/linked-dir"));
    sh(["add", "-A"], dir);
    sh(["commit", "-q", "-m", "links"], dir);
    sh(["-c", "protocol.file.allow=always", "push", "-q", "origin", "HEAD:main"], dir);

    expect((await appCall(s, token, "POST", "/v1/app/repo/sync")).status).toBe(200);
    const pulled = await appCall(s, token, "POST", "/v1/app/personal/sync", { device_id: "iphone", ops: [], since_seq: 0 });
    const contents = (pulled.json.changes as { path: string; content: string }[]).map((c) => c.content ?? "").join("\n");
    expect(contents).not.toContain("top-secret-value");
    expect(readFileSync(secret, "utf8")).toBe("BRAIN_MASTER_KEY=top-secret-value\n");
  });

  it("stops a clone that takes more disk than allowed", async () => {
    const bigUrl = bare("big");
    const work = clone(bigUrl, "big-work");
    // Random bytes don't compress: the clone takes about what the file is.
    writeFileSync(join(work, "blob.bin"), randomBytes(2 * 1024 * 1024));
    sh(["add", "-A"], work);
    sh(["commit", "-q", "-m", "big"], work);
    sh(["push", "-q", "origin", "HEAD:main"], work);
    const into = mkdtempSync(join(tmpdir(), "ambient-big-"));
    await expect(checkout({ url: bigUrl, token: "t" }, join(into, "c"), { allowFile: true, maxCloneBytes: 512 * 1024 })).rejects.toMatchObject({ code: "too_large" });
    await expect(checkout({ url: bigUrl, token: "t" }, join(into, "d"), { allowFile: true })).resolves.toMatchObject({ branch: "main" });
    rmSync(into, { recursive: true, force: true });
  });

  it("stops reading a checkout whose pages come to more than allowed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ambient-read-"));
    mkdirSync(join(dir, "wiki", "topics"), { recursive: true });
    for (const name of ["a", "b"]) writeFileSync(join(dir, "wiki", "topics", `${name}.md`), "x".repeat(400));
    await expect(readRepo(dir, 500)).rejects.toMatchObject({ code: "too_large" });
    expect((await readRepo(dir, 1000)).size).toBe(2);
    rmSync(dir, { recursive: true, force: true });
  });

  it("stops a clone with more files than allowed, even empty ones", async () => {
    const manyUrl = bare("many");
    const work = clone(manyUrl, "many-work");
    for (let i = 0; i < 300; i++) writeFileSync(join(work, `f${i}`), "");
    sh(["add", "-A"], work);
    sh(["commit", "-q", "-m", "many"], work);
    sh(["-c", "protocol.file.allow=always", "push", "-q", "origin", "HEAD:main"], work);
    const into = mkdtempSync(join(tmpdir(), "ambient-many-"));
    await expect(checkout({ url: manyUrl, token: "t" }, join(into, "c"), { allowFile: true, maxCloneFiles: 100 })).rejects.toMatchObject({ code: "too_large" });
    rmSync(into, { recursive: true, force: true });
  });

  it("keeps both sides of a living page it can't merge, and one odd file never keeps the others out", async () => {
    const annaPath = "wiki/people/anna-mueller.md";
    // In the repo: Anna's front matter gets a line that isn't YAML, and her head is edited; a
    // page too large for the wiki and an ordinary new page come along.
    const dir = clone(url, "agent-yaml");
    const theirs = readFileSync(join(dir, annaPath), "utf8").replace(/^---\n/, "---\ncompany: Acme Labs (brand: Acmeo)\n").replace(/^(# .+)$/m, "$1\n\nEdited in the repo.");
    writeFileSync(join(dir, annaPath), theirs);
    writeFileSync(join(dir, "wiki/topics/long.md"), `---\ntitle: Long\n---\n${"x".repeat(250_000)}\n`);
    writeFileSync(join(dir, "wiki/topics/short.md"), "---\ntitle: Short\n---\n# Short\n");
    sh(["add", "-A"], dir);
    sh(["commit", "-q", "-m", "hand edits"], dir);
    sh(["-c", "protocol.file.allow=always", "push", "-q", "origin", "HEAD:main"], dir);
    // Meanwhile the phone adds a timeline line to Anna.
    const pulled = await appCall(s, token, "POST", "/v1/app/personal/sync", { device_id: "iphone", ops: [], since_seq: 0 });
    const stored = (pulled.json.changes as { path: string; content: string }[]).find((c) => c.path === annaPath)!.content;
    const ours = stored.replace(/\n*$/, "\n- 2026-12-07: Called about the offer\n");
    await appCall(s, token, "POST", "/v1/app/personal/sync", { device_id: "iphone", ops: [{ op: "upsert", path: annaPath, hash: sha(ours), content: ours, updated: "2026-12-07" }] });
    const ambients = ((await appCall(s, token, "POST", "/v1/app/personal/sync", { device_id: "mac", ops: [], since_seq: 0 })).json.changes as { path: string; content: string }[]).find((c) => c.path === annaPath)!.content;

    const res = await appCall(s, token, "POST", "/v1/app/repo/sync");
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const examples = (res.json.repo as { lastSync: { examples: { path: string; reason: string }[] } }).lastSync.examples;
    expect(examples).toContainEqual({ path: annaPath, reason: expect.stringContaining("can't both be kept") });
    expect(examples).toContainEqual({ path: "wiki/topics/long.md", reason: "larger than 200 KB" });
    // Neither side lost anything: the repo keeps its text, Ambient its own; the ordinary page came in.
    const after = clone(url, "check-yaml");
    expect(readFileSync(join(after, annaPath), "utf8")).toBe(theirs);
    const now = (await appCall(s, token, "POST", "/v1/app/personal/sync", { device_id: "mac", ops: [], since_seq: 0 })).json.changes as { path: string; content: string }[];
    expect(now.find((c) => c.path === annaPath)!.content).toBe(ambients);
    expect(now.map((c) => c.path)).toContain("wiki/topics/short.md");
    expect(now.map((c) => c.path)).not.toContain("wiki/topics/long.md");

    // Fixed in the repo: the next sync merges both sides.
    const fix = clone(url, "agent-yaml-fix");
    writeFileSync(join(fix, annaPath), theirs.replace("company: Acme Labs (brand: Acmeo)\n", 'company: "Acme Labs (brand: Acmeo)"\n'));
    sh(["commit", "-qam", "fix yaml"], fix);
    sh(["-c", "protocol.file.allow=always", "push", "-q", "origin", "HEAD:main"], fix);
    const fixed = await appCall(s, token, "POST", "/v1/app/repo/sync");
    expect(fixed.json.result).toMatchObject({ merged: 1 });
    const merged = readFileSync(join(clone(url, "check-yaml-fix"), annaPath), "utf8");
    expect(merged).toContain("Edited in the repo.");
    expect(merged).toContain("- 2026-12-07: Called about the offer");

    // A phone sending such a page that only adds to the server's copy: every line of both is kept,
    // so it comes in. One missing a line of the server's changes nothing: the server keeps it all,
    // and the phone gets that on its next pull.
    const current = ((await appCall(s, token, "POST", "/v1/app/personal/sync", { device_id: "mac", ops: [], since_seq: 0 })).json.changes as { path: string; content: string }[]).find((c) => c.path === annaPath)!.content;
    const broken = current.replace(/^---\n/, "---\ncompany: Acme Labs (brand: Acmeo)\n").replace(/\n*$/, "\n- 2026-12-08: Another call\n");
    const up = await appCall(s, token, "POST", "/v1/app/personal/sync", { device_id: "ipad", ops: [{ op: "upsert", path: annaPath, hash: sha(broken), content: broken, updated: "2026-12-08" }] });
    expect(up.json).toMatchObject({ rejected: [] });
    const lossy = broken.replace("- 2026-12-07: Called about the offer\n", "");
    const down = await appCall(s, token, "POST", "/v1/app/personal/sync", { device_id: "ipad", ops: [{ op: "upsert", path: annaPath, hash: sha(lossy), content: lossy, updated: "2026-12-08" }] });
    expect(down.json).toMatchObject({ applied: 0, rejected: [] });
    const kept = ((await appCall(s, token, "POST", "/v1/app/personal/sync", { device_id: "mac", ops: [], since_seq: 0 })).json.changes as { path: string; content: string }[]).find((c) => c.path === annaPath)!.content;
    expect(kept).toContain("Edited in the repo.");
    expect(kept).toContain("- 2026-12-08: Another call");
  });

  it("disconnects", async () => {
    expect((await appCall(s, token, "DELETE", "/v1/app/repo")).status).toBe(204);
    expect((await appCall(s, token, "GET", "/v1/app/repo")).json.repo).toBeNull();
  });
});
