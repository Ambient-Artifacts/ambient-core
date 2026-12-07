// One sync, two places a personal wiki can be kept (docs/design/personal-brain.md): the encrypted
// store on the gateway and a brain on the person's computer. The same scenarios run against both
// PagePorts and must come out the same; a brain also picks up pages changed in its checkout.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { changesSince, deletePages, syncPages, writePages, type PagePort, type SyncUpsert } from "@brain/wiki";
import { PersonalBrain, TeamWiki } from "@brain/team";
import { fixturePersonalOps, signIn, startStack, type Stack } from "./helpers.ts";

const sha = (t: string) => createHash("sha256").update(t).digest("hex");
const up = (path: string, content: string): SyncUpsert => ({ op: "upsert", path, hash: sha(content), content, updated: "2026-12-07" });
const annaPath = "wiki/people/anna-mueller.md";
const notePath = "wiki/notes/2026/10/2026-10-05-onboarding-review-with-anna-3c9n5q.md";
const raw = "---\nid: 01JBRAWTRANSCRIPT0000000009\nscope: personal\n---\n[00:00:01] Anna: Hallo.\n";
const rawPath = "raw/2026/10/01JBRAWTRANSCRIPT0000000009.md";

let s: Stack;
const tmp = mkdtempSync(join(tmpdir(), "personal-contract-"));
const brains: PersonalBrain[] = [];
let n = 0;

beforeAll(async () => {
  s = await startStack();
});
afterAll(() => {
  for (const b of brains) b.close();
  s.close();
  rmSync(tmp, { recursive: true, force: true });
});

const kinds: { name: string; make: () => Promise<{ port: PagePort; dir?: string; brain?: PersonalBrain }> }[] = [
  {
    name: "the encrypted store",
    make: async () => {
      const session = await signIn(s, `apple-contract-${++n}`, `Contract ${n}`);
      return { port: await s.personal.port(session.user.uid) };
    },
  },
  {
    name: "a brain on the person's computer",
    make: async () => {
      const dir = join(tmp, `brain-${++n}`);
      const wiki = await TeamWiki.open(dir, `brain${n}xxxxxxxx`, "Your brain");
      const brain = new PersonalBrain(wiki, join(tmp, `brain-${n}.db`));
      brains.push(brain);
      return { port: brain, dir, brain };
    },
  },
];

for (const kind of kinds) {
  describe(`personal sync, ${kind.name}`, () => {
    it("a device's pages reach the other devices, never back to itself; older builds get only the server's", async () => {
      const { port } = await kind.make();
      const first = await syncPages(port, [...fixturePersonalOps(), up(rawPath, raw)], 0, "iphone-A");
      expect(first).toMatchObject({ applied: fixturePersonalOps().length + 1, rejected: [], devices: true });
      expect((await syncPages(port, [], 0, "iphone-A")).changes).toEqual([]);
      const mac = await syncPages(port, [], 0, "mac-B");
      expect(mac.changes.map((c) => c.path).sort()).toEqual([...fixturePersonalOps().map((o) => o.path), rawPath].sort());
      expect(mac.changes.find((c) => c.path === rawPath)!.content).toBe(raw);
      // An app build from before device ids pulls only what the server wrote.
      expect((await syncPages(port, [], 0, "iphone")).changes).toEqual([]);
      // Idempotent on (path, hash).
      expect((await syncPages(port, fixturePersonalOps(), undefined, "iphone-A")).applied).toBe(0);
    });

    it("refuses what can't go in: a wrong hash, a bad path, a team note", async () => {
      const { port } = await kind.make();
      const team = "---\ntitle: T\nscope: team\n---\n# T\n";
      const r = await syncPages(port, [{ ...up("wiki/x.md", "a"), hash: sha("b") }, up("wiki/.hidden/x.md", "a"), up("wiki/notes/t.md", team)], undefined, "iphone-A");
      expect(r.rejected.map((x) => x.reason).sort()).toEqual(["bad_path", "hash_mismatch", "team_scope"]);
      expect(r.applied).toBe(0);
    });

    it("the server's writes reach every device, and a living page changed on both keeps both sides' lines", async () => {
      const { port } = await kind.make();
      await syncPages(port, fixturePersonalOps(), 0, "iphone-A");
      const anna = (await port.get([annaPath])).get(annaPath)!.content;
      const serverAnna = anna.replace("- Product designer at Nordlicht.", "- Lead designer at Nordlicht.");
      const w = await writePages(port, [{ path: annaPath, content: serverAnna }]);
      expect(w.applied).toBe(1);
      const pulled = await syncPages(port, [], 0, "mac-B");
      expect(pulled.changes.find((c) => c.path === annaPath)!.content).toBe(serverAnna);
      // The iPhone, from its older copy, adds a timeline line: merged into the server's head.
      const phoneAnna = anna.replace(/\n*$/, "\n- 2026-12-07: Called about pricing ([note](../notes/x.md))\n");
      const r = await syncPages(port, [up(annaPath, phoneAnna)], undefined, "iphone-A");
      expect(r.rejected).toEqual([]);
      const now = (await port.get([annaPath])).get(annaPath)!.content;
      expect(now).toContain("- Lead designer at Nordlicht.");
      expect(now).toContain("Called about pricing");
    });

    it("a deleted recording goes everywhere, with its lines on the pages that named it", async () => {
      const { port } = await kind.make();
      await syncPages(port, fixturePersonalOps(), 0, "iphone-A");
      const before = await port.seq();
      await syncPages(port, [{ op: "delete", path: notePath }], undefined, "iphone-A");
      const mac = await changesSince(port, before, "mac-B");
      expect(mac.changes.filter((c) => c.deleted).map((c) => c.path)).toContain(notePath);
      const anna = (await port.get([annaPath])).get(annaPath)!.content;
      expect(anna).not.toContain("2026-10-05-onboarding-review-with-anna-3c9n5q");
      expect(anna).toContain("2026-10-01-preisgespraech-mit-anna-1xq7zk");
      // Older builds aren't sent deletions.
      expect((await changesSince(port, before, undefined)).changes.some((c) => c.deleted)).toBe(false);
    });

    it("server deletions and a page someone else wrote: deleted everywhere; merged without a line lost", async () => {
      const { port } = await kind.make();
      const theirs = "---\ntitle: Max\ncompany: Acme Labs (brand: Acmeo)\n---\n# Max\nFounder.\n";
      await syncPages(port, [up("wiki/people/max.md", theirs), up("wiki/topics/old.md", "# Old\n")], 0, "iphone-A");
      const before = await port.seq();
      await deletePages(port, ["wiki/topics/old.md"]);
      expect((await changesSince(port, before, "iphone-A")).changes).toEqual([{ path: "wiki/topics/old.md", hash: "", content: "", deleted: true }]);
      // Their page, written last by the server; a device that only added a line merges in.
      await writePages(port, [{ path: "wiki/people/max.md", content: theirs }]);
      const added = theirs + "Lives in Paris.\n";
      expect((await syncPages(port, [up("wiki/people/max.md", added)], undefined, "mac-B")).rejected).toEqual([]);
      expect((await port.get(["wiki/people/max.md"])).get("wiki/people/max.md")!.content).toBe(added);
    });

    if (kind.name.startsWith("a brain")) {
      it("picks up pages changed in its checkout (a repo pull, upkeep, an edit on the computer) as the server's", async () => {
        const { port, dir } = await kind.make();
        await syncPages(port, fixturePersonalOps(), 0, "iphone-A");
        const before = await port.seq();
        const git = (args: string[]) => execFileSync("git", ["-C", dir!, ...args], { env: { ...process.env, GIT_AUTHOR_NAME: "Max", GIT_AUTHOR_EMAIL: "m@x", GIT_COMMITTER_NAME: "Max", GIT_COMMITTER_EMAIL: "m@x" } });
        writeFileSync(join(dir!, "topics/new-idea.md"), "---\ntitle: New idea\n---\n# New idea\n");
        writeFileSync(join(dir!, "people/anna-mueller.md"), readFileSync(join(dir!, "people/anna-mueller.md"), "utf8") + "\nEdited on the computer.\n");
        rmSync(join(dir!, "projects/onboarding-redesign.md"));
        git(["add", "-A"]);
        git(["commit", "-q", "-m", "edits on the computer"]);
        const got = await changesSince(port, before, "iphone-A");
        expect(got.changes.find((c) => c.path === "wiki/topics/new-idea.md")?.content).toContain("# New idea");
        expect(got.changes.find((c) => c.path === annaPath)?.content).toContain("Edited on the computer.");
        expect(got.changes.find((c) => c.path === "wiki/projects/onboarding-redesign.md")).toMatchObject({ deleted: true });
        // And nothing again once read.
        expect((await changesSince(port, await port.seq(), "iphone-A")).changes).toEqual([]);
      });

      it("keeps pages at the top of its checkout and transcripts under raw/, one commit per sync", async () => {
        const { port, dir } = await kind.make();
        await syncPages(port, [...fixturePersonalOps(), up(rawPath, raw)], 0, "iphone-A");
        expect(existsSync(join(dir!, "people/anna-mueller.md"))).toBe(true);
        expect(readFileSync(join(dir!, rawPath), "utf8")).toBe(raw);
        expect(existsSync(join(dir!, "wiki"))).toBe(false);
        const log = execFileSync("git", ["-C", dir!, "log", "--format=%s"], { encoding: "utf8" });
        expect(log).toContain("sync: ");
      });
    }
  });
}
