// The Wiki tab shows index.md and each folder's _index.md: the gateway renders them from the
// pages with the same code that writes them into the git repos.
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { renderIndexFiles, WikiStore } from "@brain/wiki";
import { appCall, fixturePersonalOps, INVITE, signIn, startStack, type Stack } from "./helpers.ts";

let s: Stack;
let token: string;

beforeAll(async () => {
  s = await startStack();
  token = (await signIn(s, "apple-index", "Ida Index")).access_token;
  await appCall(s, token, "POST", "/v1/app/personal/sync", { device_id: "mac-index", ops: fixturePersonalOps(), since_seq: 0 });
  await appCall(s, token, "POST", "/v1/app/teams/join", { code: INVITE });
});
afterAll(() => s.close());

describe("index files in the app", () => {
  it("renders the personal index.md and a folder's _index.md exactly like the repo files", async () => {
    const pages = (await appCall(s, token, "GET", "/v1/app/personal/pages")).json.pages as { path: string; content: string }[];
    const store = new WikiStore("personal");
    for (const p of pages) if (p.path.startsWith("wiki/")) store.upsert(p.path, p.content);
    const files = renderIndexFiles(store.entries(), "Ambient wiki");

    const top = await appCall(s, token, "GET", "/v1/app/wiki/index");
    expect(top.json.path).toBe("index.md");
    expect(String(top.json.markdown)).toContain("# Ambient wiki");
    const people = await appCall(s, token, "GET", "/v1/app/wiki/index?folder=people");
    expect(people.json).toEqual({ path: "people/_index.md", markdown: files.get("people/_index.md") });
  });

  it("renders a team wiki's index, only for members, and says when a folder doesn't exist", async () => {
    const team = await appCall(s, token, "GET", "/v1/app/wiki/index?team=acme");
    expect(String(team.json.markdown)).toContain("# Acme wiki");
    expect((await appCall(s, token, "GET", "/v1/app/wiki/index?team=other")).status).toBe(403);
    expect((await appCall(s, token, "GET", "/v1/app/wiki/index?folder=nothing-here")).status).toBe(404);
    expect((await appCall(s, token, "GET", "/v1/app/wiki/index?folder=../x")).status).toBe(400);
  });
});

describe("the personal wiki's links for the app's graph", () => {
  it("are the server's, including a wiki's own fields and text links, to pages that exist", async () => {
    const sha = (t: string) => createHash("sha256").update(t).digest("hex");
    const own = await signIn(s, "apple-own-links", "Lou Links");
    const pages: Record<string, string> = {
      "wiki/companies/ouros.md": "---\ntitle: Ouros\n---\n# Ouros\n",
      "wiki/people/max.md": "---\ntitle: Max\ncompanies: [ouros, nowhere]\n---\n# Max\nSee [the plan](../strategy/plan.md) and [[strategy/vision]].\n",
      "wiki/strategy/plan.md": "# Plan\n",
      "wiki/strategy/vision.md": "# Vision\n",
    };
    await appCall(s, own.access_token, "POST", "/v1/app/personal/sync", {
      device_id: "mac",
      ops: Object.entries(pages).map(([path, content]) => ({ op: "upsert", path, hash: sha(content), content, updated: "2026-12-07" })),
      since_seq: 0,
    });
    const r = await appCall(s, own.access_token, "GET", "/v1/app/personal/links");
    expect(r.status).toBe(200);
    expect(new Set((r.json.links as { src: string; dst: string }[]).map((l) => `${l.src}>${l.dst}`))).toEqual(new Set(["people/max>companies/ouros", "people/max>strategy/plan", "people/max>strategy/vision"]));
  });
});
