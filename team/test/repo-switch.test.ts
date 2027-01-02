// Connecting a different repo makes that repo the wiki: the pages the old repo brought in leave,
// and what Ambient keeps itself (notes, sessions, transcripts, decisions) stays and goes into the
// new one. Before, the new repo got the old one's pages too (2026-12-09: a personal wiki that had
// been the Ouros wiki pushed it into the person's own repo).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HasContent } from "@brain/wiki";
import { ambientsOwn, fromRepoFallback, TeamRemote } from "../src/remote.ts";
import { TeamWiki } from "../src/wiki.ts";

const tmp = mkdtempSync(join(tmpdir(), "brain-repo-switch-"));
const sh = (args: string[], cwd?: string) =>
  execFileSync("git", cwd ? ["-C", cwd, ...args] : args, {
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "Jonas Berg", GIT_AUTHOR_EMAIL: "jonas@example.com", GIT_COMMITTER_NAME: "Jonas Berg", GIT_COMMITTER_EMAIL: "jonas@example.com", GIT_CONFIG_NOSYSTEM: "1" },
  });

let n = 0;
function theirRepo(files: Record<string, string>) {
  const name = `their-${n++}`;
  const bare = join(tmp, `${name}.git`);
  sh(["init", "-q", "--bare", "-b", "main", bare]);
  const work = join(tmp, `${name}-work`);
  sh(["-c", "protocol.file.allow=always", "clone", "-q", bare, work]);
  const push = (more: Record<string, string>) => {
    if (sh(["ls-remote", "--heads", bare]).trim()) sh(["-c", "protocol.file.allow=always", "pull", "-q", "origin", "main"], work);
    for (const [p, t] of Object.entries(more)) {
      mkdirSync(join(work, p, ".."), { recursive: true });
      writeFileSync(join(work, p), t);
    }
    sh(["add", "-A"], work);
    sh(["commit", "-q", "-m", "theirs"], work);
    sh(["-c", "protocol.file.allow=always", "push", "-q", "origin", "HEAD:main"], work);
  };
  if (Object.keys(files).length) push(files);
  return { url: `file://${bare}`, push };
}
const clone = (url: string) => {
  const d = mkdtempSync(join(tmp, "check-"));
  sh(["-c", "protocol.file.allow=always", "clone", "-q", url, d]);
  return d;
};
const opts = { allowFile: true };
const page = (title: string, type: string, body: string) => `---\ntitle: ${title}\ntype: ${type}\n---\n# ${title}\n\n${body}\n`;
const NOTE = "notes/2026-12/2026-12-05-call-aaaaaa.md";

async function freshWiki() {
  const data = mkdtempSync(join(tmp, "data-"));
  const dir = join(data, "wiki");
  const file = join(data, "remote.json");
  const remote = new TeamRemote(file, dir, opts);
  const wiki = await TeamWiki.open(dir, "team-acme", "Acme", remote);
  return { wiki, remote, dir, file };
}

/** A wiki kept two-way with repo A (two pages of A's), and a note of Ambient's. */
async function onRepoA() {
  const a = theirRepo({ "clients/acme.md": page("Acme", "client", "A client."), "topics/pricing.md": page("Pricing", "topic", "Prices.") });
  const w = await freshWiki();
  await w.remote.connect(a.url, "t", { mode: "two-way", existing: true });
  w.wiki.reload();
  await w.wiki.write(async (put) => {
    await put(NOTE, page("Call", "note", "We talked."));
    await put("topics/onboarding.md", page("Onboarding", "topic", "How people start."));
    return { message: "ingest: call", result: {} };
  });
  return { ...w, a };
}

describe("connecting a different repo", () => {
  it("after a disconnect: the old repo's pages leave, Ambient's own stay and go to the new one", async () => {
    const { wiki, remote, dir, a } = await onRepoA();
    // A's commit after connecting: also A's.
    a.push({ "clients/beta.md": page("Beta", "client", "Another client.") });
    expect(await remote.pull()).toBe(true);
    await remote.disconnect();

    const b = theirRepo({ "projects/x.md": page("X", "project", "Their project.") });
    const asked = await remote.connect(b.url, "t", { mode: "two-way" }).catch((e: unknown) => e);
    expect(asked).toBeInstanceOf(HasContent);
    expect((asked as Error).message).toContain("The 3 pages from");
    expect(existsSync(join(dir, "clients/acme.md"))).toBe(true);

    await remote.connect(b.url, "t", { mode: "two-way", existing: true });
    wiki.reload();
    for (const gone of ["clients/acme.md", "clients/beta.md", "topics/pricing.md"]) expect(existsSync(join(dir, gone))).toBe(false);
    for (const here of [NOTE, "topics/onboarding.md", "projects/x.md"]) expect(existsSync(join(dir, here))).toBe(true);

    const pushed = clone(b.url);
    expect(existsSync(join(pushed, NOTE))).toBe(true);
    expect(existsSync(join(pushed, "clients/acme.md"))).toBe(false);
    expect(existsSync(join(pushed, "topics/pricing.md"))).toBe(false);
    // A still has all of its own: nothing is lost.
    expect(existsSync(join(clone(a.url), "clients/beta.md"))).toBe(true);
  });

  it("over a connected one, without a disconnect in between", async () => {
    const { wiki, remote, dir } = await onRepoA();
    const b = theirRepo({ "projects/x.md": page("X", "project", "Their project.") });
    await remote.connect(b.url, "t", { mode: "two-way", existing: true });
    wiki.reload();
    expect(existsSync(join(dir, "clients/acme.md"))).toBe(false);
    expect(existsSync(join(dir, NOTE))).toBe(true);
    expect(remote.status()).toMatchObject({ url: b.url, mode: "two-way" });
    expect(JSON.stringify(remote.status())).not.toContain("fromRepo");
  });

  it("reconnecting the same repo, or a first repo, takes nothing out", async () => {
    const { wiki, remote, dir, a } = await onRepoA();
    await remote.disconnect();
    await remote.connect(a.url, "t", { mode: "two-way", existing: true });
    wiki.reload();
    expect(existsSync(join(dir, "clients/acme.md"))).toBe(true);
    // Its pages are still known as A's: a different repo later replaces them.
    const b = theirRepo({ "projects/x.md": page("X", "project", "Theirs.") });
    await remote.connect(b.url, "t", { mode: "two-way", existing: true });
    expect(existsSync(join(dir, "clients/acme.md"))).toBe(false);

    const first = await freshWiki();
    await first.wiki.write(async (put) => {
      await put("topics/onboarding.md", page("Onboarding", "topic", "How people start."));
      return { message: "upkeep", result: {} };
    });
    await first.remote.connect(theirRepo({ "projects/y.md": page("Y", "project", "Theirs.") }).url, "t", { mode: "two-way", existing: true });
    expect(existsSync(join(first.dir, "topics/onboarding.md"))).toBe(true);
  });

  it("reconnecting after sync was off: both sides' changes stay, the wiki's win the same lines", async () => {
    const { wiki, remote, dir, a } = await onRepoA();
    await remote.disconnect();
    // While the token was refused: Ambient edited a page of the repo's, and so did someone in the repo.
    await wiki.write(async (put) => {
      await put("topics/pricing.md", page("Pricing", "topic", "Prices, from the wiki."));
      return { message: "upkeep", result: {} };
    });
    a.push({ "topics/pricing.md": page("Pricing", "topic", "Prices, from the repo."), "clients/beta.md": page("Beta", "client", "Another client.") });
    await remote.connect(a.url, "t", { mode: "two-way", existing: true });
    expect(readFileSync(join(dir, "topics/pricing.md"), "utf8")).toContain("from the wiki");
    expect(existsSync(join(dir, "clients/beta.md"))).toBe(true);
    expect(existsSync(join(dir, NOTE))).toBe(true);
    const check = clone(a.url);
    expect(readFileSync(join(check, "topics/pricing.md"), "utf8")).toContain("from the wiki");
    expect(existsSync(join(check, NOTE))).toBe(true);
    expect(remote.status()).toMatchObject({ status: "ok" });
  });

  it("connected before the repo's pages were known: everything but Ambient's own leaves", async () => {
    const { wiki, remote, dir, file } = await onRepoA();
    const stored = JSON.parse(readFileSync(file, "utf8"));
    delete stored.fromRepo;
    writeFileSync(file, JSON.stringify(stored));
    await remote.load();
    const b = theirRepo({ "projects/x.md": page("X", "project", "Theirs.") });
    await remote.connect(b.url, "t", { mode: "two-way", existing: true });
    wiki.reload();
    expect(existsSync(join(dir, "clients/acme.md"))).toBe(false);
    expect(existsSync(join(dir, "topics/onboarding.md"))).toBe(false);
    expect(existsSync(join(dir, NOTE))).toBe(true);
  });

  it("knows Ambient's own files", () => {
    expect(["notes/a.md", "sessions/b.md", "raw/2026/12/x.md", "decisions/0001-x.md", "me.md", "AGENTS.md"].every(ambientsOwn)).toBe(true);
    expect(["people/max.md", "index.md", "wiki/notes.md"].some(ambientsOwn)).toBe(false);
    expect(fromRepoFallback(["people/max.md", "notes/a.md", ".gitignore"])).toEqual(["people/max.md"]);
  });
});
