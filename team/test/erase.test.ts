// A deleted team's hosted server: it erases everything it keeps, only when the gateway asks for
// exactly that, and nothing that was waiting writes afterwards.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createTeamApp } from "../src/app.ts";
import { TeamWiki } from "../src/wiki.ts";

const ISSUER = "https://mcp.example.test";
let privateKey: CryptoKey;
let jwk: JWK;
const servers: Server[] = [];
beforeAll(async () => {
  const kp = await generateKeyPair("ES256", { extractable: true });
  privateKey = kp.privateKey;
  jwk = { ...(await exportJWK(kp.publicKey)), kid: "k1", alg: "ES256", use: "sig" };
});
afterAll(() => servers.forEach((s) => s.close()));

const token = (purpose: string, team = "t1") =>
  new SignJWT({ purpose }).setProtectedHeader({ alg: "ES256", kid: "k1", typ: "brain-team+jwt" }).setIssuer(ISSUER).setAudience(`team:${team}`).setSubject("gateway").setIssuedAt().setExpirationTime("60s").sign(privateKey);

async function team(erasable: boolean) {
  const dataDir = mkdtempSync(join(tmpdir(), "brain-erase-"));
  const wiki = await TeamWiki.open(join(dataDir, "wiki"), "t1", "Acme");
  mkdirSync(join(dataDir, "raw"));
  for (const f of ["raw/a.json", "team.json", "remote.json", "settings.json"]) writeFileSync(join(dataDir, f), "{}");
  let erased = 0;
  const app = createTeamApp(wiki, { teamId: "t1", gatewayIssuer: ISSUER, gatewayJwks: { keys: [jwk] }, rawDir: join(dataDir, "raw"), version: "test", ...(erasable ? { erase: { dataDir, onErased: () => void erased++ } } : {}) });
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const ask = async (t: string) => (await fetch(`${url}/v1/team`, { method: "DELETE", headers: { authorization: `Bearer ${t}` } })).status;
  return { dataDir, wiki, ask, erased: () => erased };
}

it("erases everything, on the gateway's word for this team only", async () => {
  const t = await team(true);
  for (const wrong of [await token("query"), await token("repo"), await token("erase", "t2"), "x"]) expect(await t.ask(wrong)).toBe(401);
  expect(readdirSync(t.dataDir).length).toBeGreaterThan(4);

  expect(await t.ask(await token("erase"))).toBe(204);
  expect(readdirSync(t.dataDir)).toEqual([]);
  expect(t.erased()).toBe(1);
  let wrote = false;
  void t.wiki.exclusive(async () => void (wrote = true));
  await new Promise((r) => setTimeout(r, 50));
  expect(wrote).toBe(false);
});

it("doesn't exist on a team's own computer", async () => {
  const t = await team(false);
  expect(await t.ask(await token("erase"))).toBe(404);
  expect(existsSync(join(t.dataDir, "team.json"))).toBe(true);
});
