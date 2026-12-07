// A person's own brain over HTTP (docs/design/personal-brain.md): only the gateway, on behalf of
// its owner, reaches it; the apps' sync and the server's writes go through /v1/personal/*.
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTeamApp } from "../src/app.ts";
import { PersonalBrain } from "../src/personal-brain.ts";
import { TeamWiki } from "../src/wiki.ts";

const ISSUER = "https://mcp.example.test";
const BRAIN = "brainmaxxxxxxxxx";
let privateKey: CryptoKey;
let base: string;
let close: () => void;
let brain: PersonalBrain;
const dir = mkdtempSync(join(tmpdir(), "personal-brain-"));

const token = (purpose: string, sub = "u_max") =>
  new SignJWT({ purpose })
    .setProtectedHeader({ alg: "ES256", kid: "k1", typ: "brain-team+jwt" })
    .setIssuer(ISSUER)
    .setAudience(`team:${BRAIN}`)
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime("60s")
    .sign(privateKey);

const call = async (method: string, path: string, bearer: string, body?: unknown) => {
  const res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${bearer}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, json: (await res.json().catch(() => null)) as Record<string, unknown> };
};
const sha = (t: string) => createHash("sha256").update(t).digest("hex");
const page = "---\ntitle: Idea\n---\n# Idea\n";

beforeAll(async () => {
  const kp = await generateKeyPair("ES256", { extractable: true });
  privateKey = kp.privateKey;
  const jwk = { ...(await exportJWK(kp.publicKey)), kid: "k1", alg: "ES256", use: "sig" };
  const wiki = await TeamWiki.open(join(dir, "wiki"), BRAIN, "Your brain");
  brain = new PersonalBrain(wiki, join(dir, "personal.db"));
  const app = createTeamApp(wiki, { teamId: BRAIN, gatewayIssuer: ISSUER, gatewayJwks: { keys: [jwk] }, rawDir: join(dir, "raw"), version: "test", personal: { owner: "u_max", brain } });
  const server = createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => server.close();
});
afterAll(() => {
  close();
  brain.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("a person's own brain", () => {
  it("answers only the gateway on behalf of its owner", async () => {
    const sync = { device_id: "iphone-A", ops: [], since_seq: 0 };
    expect((await call("POST", "/v1/personal/sync", "nope", sync)).status).toBe(401);
    expect((await call("POST", "/v1/personal/sync", await token("personal", "u_someone_else"), sync)).status).toBe(401);
    expect((await call("POST", "/v1/personal/sync", await token("query"), sync)).status).toBe(401);
    // Its search too: someone else's token for it gets nothing.
    expect((await call("POST", "/v1/query", await token("query", "u_someone_else"), { op: "recent" })).status).toBe(401);
    expect((await call("POST", "/v1/query", await token("query"), { op: "recent" })).status).toBe(200);
    // And it has no team inbox.
    expect((await call("POST", "/v1/inbox", await token("inbox"), {})).status).toBe(403);
  });

  it("syncs the apps, takes the server's writes and deletions, reads pages and transcripts", async () => {
    const t = await token("personal");
    const first = await call("POST", "/v1/personal/sync", t, { device_id: "iphone-A", ops: [{ op: "upsert", path: "wiki/topics/idea.md", hash: sha(page), content: page, updated: "2026-12-07" }], since_seq: 0 });
    expect(first).toMatchObject({ status: 200, json: { applied: 1, rejected: [], devices: true } });
    const mac = await call("POST", "/v1/personal/changes", t, { since: 0, device_id: "mac-B" });
    expect((mac.json.changes as { path: string }[]).map((c) => c.path)).toEqual(["wiki/topics/idea.md"]);
    expect((await call("POST", "/v1/personal/write", t, { pages: [{ path: "wiki/me.md", content: "---\ntitle: Max\nupdate_mode: compiled\n---\n# Max\n" }] })).json).toMatchObject({ applied: 1 });
    expect((await call("POST", "/v1/personal/write", t, { pages: [{ path: "wiki/.hidden.md", content: "x" }] })).status).toBe(400);
    expect((await call("POST", "/v1/personal/read", t, { path: "wiki/me.md" })).json.content).toContain("# Max");
    expect((await call("POST", "/v1/personal/read", t, { path: "wiki/nothing.md" })).json.content).toBeNull();
    expect((await call("GET", "/v1/personal/paths", t)).json.paths).toHaveLength(2);
    const seq = (await call("GET", "/v1/personal/seq", t)).json.seq as number;
    expect((await call("POST", "/v1/personal/delete", t, { paths: ["wiki/topics/idea.md"] })).json).toMatchObject({ applied: 1 });
    const gone = await call("POST", "/v1/personal/changes", t, { since: seq, device_id: "iphone-A" });
    expect(gone.json.changes).toEqual([{ path: "wiki/topics/idea.md", hash: "", content: "", deleted: true }]);
    expect(((await call("GET", "/v1/personal/pages", t)).json.pages as { path: string }[]).map((p) => p.path)).toEqual(["wiki/me.md"]);
  });
});
