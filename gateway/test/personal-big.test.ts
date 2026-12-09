// A personal wiki bigger than one Convex call reads (16 MB): a repo brought in can be thousands of
// pages. The store reads it a part at a time, so search, the apps' page list and the repo sync work.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appCall, signIn, startStack, type Stack } from "./helpers.ts";

let s: Stack;
beforeAll(async () => {
  s = await startStack();
});
afterAll(() => s.close());

describe("a big personal wiki", () => {
  it("comes back whole: every page, through the store and the apps' routes", async () => {
    const who = await signIn(s, "apple-big-wiki", "Bea Big");
    const uid = who.user.uid;
    // 15 transcripts of 590 KB: about 12 MB once encrypted, more than one part.
    const pages = Array.from({ length: 15 }, (_, i) => ({ path: `raw/2026/12/BIG${String(i).padStart(4, "0")}.md`, content: `---\nid: BIG${i}\n---\n${"x".repeat(590_000)}\n` }));
    for (const p of pages) await s.personal.serverWrite(uid, [p]);
    await s.personal.serverWrite(uid, [{ path: "wiki/topics/small.md", content: "# Small\n" }]);
    expect((await s.personal.pages(uid)).pages).toHaveLength(16);
    const paths = await appCall(s, who.access_token, "GET", "/v1/app/personal/paths");
    expect(paths.status).toBe(200);
    expect((paths.json.paths as unknown[]).length).toBe(16);
    const list = await appCall(s, who.access_token, "GET", "/v1/app/personal/pages");
    expect((list.json.pages as unknown[]).length).toBe(16);
  }, 60_000);
});
