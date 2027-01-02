// A push that's refused stays the repo's status until a push goes through. Before, the next pull
// that worked cleared it: a token that could only read left a team's commits on the server for a
// month, with the app saying "Connected" and the alert recovering every half hour (2027-01-02).
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { TeamRemote } from "../src/remote.ts";
import { TeamWiki } from "../src/wiki.ts";

const tmp = mkdtempSync(join(tmpdir(), "brain-push-error-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const sh = (args: string[]) => execFileSync("git", args, { encoding: "utf8" });
const opts = { allowFile: true };
const REFUSED = "The token was refused. Check that it can read and write this repo.";

/** A connected wiki, and its repo, which can be told to refuse pushes (a token that may only read). */
async function connected() {
  const data = mkdtempSync(join(tmp, "data-"));
  const bare = join(data, "theirs.git");
  sh(["init", "-q", "--bare", "-b", "main", bare]);
  const hook = join(bare, "hooks", "pre-receive");
  const refuse = (on: boolean) => (on ? writeFileSync(hook, "#!/bin/sh\necho 'HTTP 403' >&2\nexit 1\n", { mode: 0o755 }) : rmSync(hook, { force: true }));
  const dir = join(data, "wiki");
  const file = join(data, "remote.json");
  const remote = new TeamRemote(file, dir, opts);
  const wiki = await TeamWiki.open(dir, "team-acme", "Acme", remote);
  await remote.connect(`file://${bare}`, "token");
  const write = (n: number) =>
    wiki.write(async (put) => {
      await put(`topics/page-${n}.md`, `---\ntitle: Page ${n}\ntype: topic\n---\n# Page ${n}\n`);
      return { message: `ingest: page ${n}`, result: {} };
    });
  const inRepo = () => sh(["-C", bare, "ls-tree", "-r", "--name-only", "main"]);
  return { wiki, remote, file, dir, refuse, write, inRepo };
}

describe("a push the repo refuses", () => {
  it("stays the status while pulls work, and clears once a push goes through", async () => {
    const { remote, refuse, write, inRepo } = await connected();
    refuse(true);
    await write(1);
    expect(remote.status()).toMatchObject({ status: "error", lastError: REFUSED });

    await remote.pull();
    expect(remote.status()).toMatchObject({ status: "error", lastError: REFUSED });

    refuse(false);
    await write(2);
    expect(remote.status()).toMatchObject({ status: "ok", lastError: null });
    expect(inRepo()).toContain("topics/page-1.md");
  });

  it("is still there after a restart, and its parts stay out of the status", async () => {
    const { remote, file, dir, refuse, write } = await connected();
    refuse(true);
    await write(1);
    await remote.pull();
    expect(JSON.parse(readFileSync(file, "utf8")).pushError).toBe(REFUSED);

    const again = new TeamRemote(file, dir, opts);
    await again.load();
    await again.pull();
    expect(again.status()).toMatchObject({ status: "error", lastError: REFUSED });
    expect(again.status()).not.toHaveProperty("pushError");
    expect(again.status()).not.toHaveProperty("pullError");
  });

  it("is tried again at the next check, without waiting for a write", async () => {
    const { wiki, remote, refuse, write, inRepo } = await connected();
    refuse(true);
    await write(1);
    refuse(false);
    await wiki.refresh(0);
    await wiki.exclusive(async () => {});
    expect(remote.status()).toMatchObject({ status: "ok", lastError: null });
    expect(inRepo()).toContain("topics/page-1.md");
  });
});

describe("a pull that fails", () => {
  it("clears with the next one that works, also for an error saved before pushes had their own", async () => {
    const { remote, file, dir } = await connected();
    const saved = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...saved, status: "error", lastError: REFUSED }));
    const again = new TeamRemote(file, dir, opts);
    await again.load();
    expect(again.status()?.status).toBe("error");
    await again.pull();
    expect(again.status()).toMatchObject({ status: "ok", lastError: null });
    expect(remote.connected).toBe(true);
  });
});
