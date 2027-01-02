// The paths of personal pages are sealed in Convex (personal.ts, crypto.ts pathKey): what an
// account from before goes through, before, while and after `admin pages seal`.
import { createHash } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runAdmin } from "../src/admin.ts";
import { encryptPage, newDataKey, pathKey, unwrapDataKey } from "../src/crypto.ts";
import { PersonalStore } from "../src/personal.ts";
import { signIn, startStack, type Stack } from "./helpers.ts";

let s: Stack;
let uid: string;
beforeAll(async () => {
  s = await startStack();
  await signIn(s, "apple-lena", "Lena Vogel");
  uid = await s.t.run(async (ctx) => String((await ctx.db.query("users").first())!._id));
});
afterAll(() => s.close());

const page = (title: string, body = "") => `---\ntitle: ${title}\ntype: topic\n---\n\n# ${title}\n\n${body}\n`;
const rows = () => s.t.run(async (ctx) => ({ pages: await ctx.db.query("personalPages").collect(), tombstones: await ctx.db.query("personalTombstones").collect() }));
const stored = async () => JSON.stringify(Object.values(await rows()).flat().map((r) => r.path));
/** As an account from before: its rows are written with the path in the clear. */
const before = async () => {
  await s.personal.seal(uid, "x", "x"); // their data key, which an account from before has
  await s.t.run((ctx) => ctx.db.patch(uid as never, { sealPaths: undefined } as never));
};

it("the key of a path is the same every time, and another person's is different", () => {
  const dek = newDataKey();
  expect(pathKey(dek, "u1", "wiki/a.md")).toBe(pathKey(dek, "u1", "wiki/a.md"));
  expect(pathKey(dek, "u1", "wiki/a.md")).not.toBe(pathKey(dek, "u2", "wiki/a.md"));
  expect(pathKey(newDataKey(), "u1", "wiki/a.md")).not.toBe(pathKey(dek, "u1", "wiki/a.md"));
  expect(pathKey(dek, "u1", "wiki/a.md") > "wiki/zzz").toBe(true);
});

it("seals an account's readable paths without a device noticing", async () => {
  await before();
  const names = Array.from({ length: 230 }, (_, i) => `wiki/topics/topic-${String(i).padStart(3, "0")}.md`);
  await s.personal.serverWrite(uid, [...names.map((path) => ({ path, content: page(path) })), { path: "wiki/people/petra-schaefer.md", content: page("Petra Schäfer") }]);
  await s.personal.serverDelete(uid, ["wiki/people/petra-schaefer.md"]);
  expect(await stored()).toMatch(/topic-000.*petra-schaefer/);
  const was = { pages: await s.personal.pages(uid), pull: await s.personal.changesSince(uid, 0, undefined, "device:a") };

  // A wiki reads the same with half of it sealed: a page written after the switch, the rest not yet.
  await s.control.m(s.api.personal.startSealingPaths, { uid: uid as never });
  await s.personal.serverWrite(uid, [{ path: names[3]!, content: page(names[3]!, "Changed.") }]);
  const half = await s.personal.pages(uid);
  expect(half.pages.map((p) => p.path)).toEqual(names);
  expect(half.pages[3]!.content).toContain("Changed.");
  expect((await rows()).pages.length).toBe(names.length);
  expect(await s.personal.readPage(uid, names[4]!)).toContain("topic-004");

  expect(await runAdmin(["pages", "seal", "--all"], { config: s.config, control: s.control })).toMatch(/1 account\(s\) have no readable path left\.\n.*230 path/);
  expect(await stored()).not.toMatch(/topic|petra|wiki/);
  const now = { pages: await s.personal.pages(uid), pull: await s.personal.changesSince(uid, half.seq, undefined, "device:a") };
  expect(now.pages).toEqual(half);
  expect(now.pages.pages.length).toBe(was.pages.pages.length);
  // Nothing to pull: no seq moved.
  expect(now.pull).toEqual({ changes: [], through: null });
  const all = await s.personal.changesSince(uid, 0, undefined, "device:a");
  expect(all.changes.map((c) => c.path).sort()).toEqual(was.pull.changes.map((c) => c.path).sort());
  expect(all.changes.find((c) => c.path.includes("petra"))).toMatchObject({ path: "wiki/people/petra-schaefer.md", deleted: true });
  expect(await runAdmin(["pages", "seal", uid], { config: s.config, control: s.control })).toMatch(/ 0 path/);
});

it("writing, deleting and writing again finds the same row, sealed or from before", async () => {
  const path = "wiki/topics/pricing.md";
  const count = async () => { const r = await rows(); return [r.pages.length, r.tombstones.length]; };
  const [pages, tombstones] = (await count()) as [number, number];
  await before();
  await s.personal.serverWrite(uid, [{ path, content: page("Pricing") }]);
  expect(await stored()).toContain("pricing");
  await s.control.m(s.api.personal.startSealingPaths, { uid: uid as never });
  await s.personal.serverDelete(uid, [path]);
  expect(await count()).toEqual([pages, tombstones + 1]);
  expect(await stored()).not.toContain("pricing");
  await s.personal.serverWrite(uid, [{ path, content: page("Pricing", "Again.") }]);
  expect(await count()).toEqual([pages + 1, tombstones]);
  await s.personal.serverWrite(uid, [{ path, content: page("Pricing", "Once more.") }]);
  expect(await count()).toEqual([pages + 1, tombstones]);
  expect(await s.personal.readPage(uid, path)).toContain("Once more.");
});

it("a page an older gateway wrote meanwhile isn't lost or doubled", async () => {
  const path = "wiki/topics/overlap.md";
  await s.personal.serverWrite(uid, [{ path, content: page("Overlap", "First.") }]);
  // The older gateway doesn't know the sealed row: it adds one with the path in the clear.
  const content = page("Overlap", "Second.");
  const key = await s.control.q(s.api.personal.getKey, { uid: uid as never });
  const dek = unwrapDataKey(s.config.masterKey, uid, key!.wrapped);
  const { iv, ciphertext } = encryptPage(dek, uid, path, content);
  await s.control.m(s.api.personal.apply, { uid: uid as never, origin: "server", ops: [{ op: "upsert", path, hash: createHash("sha256").update(content).digest("hex"), iv, ciphertext, updated: "2026-12-30" }] });
  expect(await s.personal.readPage(uid, path)).toContain("Second.");
  expect(await new PersonalStore(s.control, s.config.masterKey).sealPaths(uid)).toBe(1);
  const mine = (await s.personal.pages(uid)).pages.filter((p) => p.path === path);
  expect(mine).toHaveLength(1);
  expect(mine[0]!.content).toContain("Second.");
  expect(await stored()).not.toContain("overlap");
});
