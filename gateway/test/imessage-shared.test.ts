// Amb on a Shared line (Linq's free tier, docs/bots.md "iMessage"): Linq passes a text on only from
// numbers on the account's contacts, 20 at most. Connecting asks for the number first and puts it
// there; a full line says so before anything changes; disconnecting, or a code that ran out without
// a text, gives the place back.
import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONTACTS_MAX, toE164 } from "../src/channels/imessage.ts";
import { appCall, mcpClient, signIn, startStack, text, type AppSession, type Stack } from "./helpers.ts";

const SECRET_BYTES = Buffer.from("fedcba9876543210fedcba9876543210");
const SECRET = `whsec_${SECRET_BYTES.toString("base64")}`;
const LINE = "+14155550199";
const ORG = "org-shared-1";
const LENA = "+436601234567";
const MAX = "+491701234567";
const CHAT = "5d1e6a51-1f0e-4c11-9b55-2f7a0c1e9a01";

const calls: { method: string; path: string; query: string; auth: string; body: Record<string, unknown> }[] = [];
/** The line's contacts, as Linq keeps them. */
let contacts: string[] = [];
/** Linq refuses to take a number off. */
let stuck = false;
let linq: Server;
let s: Stack;
let lena: AppSession;
let max: AppSession;
let n = 0;

const as = (who: AppSession) => (method: string, path: string, body?: unknown) => appCall(s, who.access_token, method, path, body);

async function inbound(from: string, value: string) {
  const id = `msg-${++n}`;
  const body = JSON.stringify({
    api_version: "v3",
    webhook_version: "2026-02-03",
    event_type: "message.received",
    event_id: `evt-${id}`,
    data: { id, direction: "inbound", chat: { id: CHAT, is_group: false, owner_handle: { handle: LINE, is_me: true } }, sender_handle: { handle: from, is_me: false, service: "iMessage" }, parts: [{ type: "text", value }] },
  });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = createHmac("sha256", SECRET_BYTES).update(`wh-${id}.${ts}.${body}`).digest("base64");
  const res = await fetch(`${s.origin}/v1/hooks/linq`, { method: "POST", headers: { "content-type": "application/json", "webhook-id": `wh-${id}`, "webhook-timestamp": ts, "webhook-signature": `v1,${sig}` }, body });
  await s.folders.imessage!.idle();
  return res.status;
}

/** Fills the line with numbers nobody in Ambient holds (added by hand in Linq's CLI). */
const fill = (from: number) => {
  while (contacts.length < CONTACTS_MAX) contacts.push(`+1555000${String(from++).padStart(4, "0")}`);
};

beforeAll(async () => {
  linq = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (d: Buffer) => chunks.push(d));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const [path, query = ""] = (req.url ?? "").split("?") as [string, string?];
      const body = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
      calls.push({ method: req.method ?? "", path, query, auth: String(req.headers.authorization ?? ""), body });
      const json = (status: number, o: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(o));
      if (path.startsWith("/cli/") && (body.orgId ?? new URLSearchParams(query).get("orgId")) !== ORG) return json(403, { message: "Forbidden" });
      if (req.method === "GET" && path === "/cli/contacts") return json(200, { contacts: contacts.map((c) => ({ contactPhone: c, createdAt: "2026-12-18T10:00:00Z" })) });
      if (req.method === "POST" && path === "/cli/contacts/add") {
        if (contacts.length >= CONTACTS_MAX) return json(400, { message: "Contact limit reached (20)" });
        contacts.push(String(body.contactPhone));
        return json(201, { contactPhone: body.contactPhone });
      }
      if (req.method === "POST" && path === "/cli/contacts/remove") {
        if (stuck) return json(500, { message: "try later" });
        contacts = contacts.filter((c) => c !== body.contactPhone);
        return json(200, { removed: true });
      }
      if (req.method === "POST" && path === "/v3/messages") return json(202, { chat_id: CHAT });
      json(200, { ok: true });
    });
  });
  await new Promise<void>((r) => linq.listen(0, "127.0.0.1", r));
  s = await startStack({ ambient: { apiKey: "sk-test" }, linq: { api: `http://127.0.0.1:${(linq.address() as AddressInfo).port}`, webhookSecret: SECRET, number: LINE, orgId: ORG } });
  lena = await signIn(s, "apple-lena-shared", "Lena Vogel");
  max = await signIn(s, "apple-max-shared", "Max Berger");
});
afterAll(() => {
  s.close();
  linq.close();
});

describe("numbers", () => {
  it("with a country code, in any spelling, become E.164; without one, nothing", () => {
    expect(toE164("+43 660 123-4567")).toBe(LENA);
    expect(toE164("0043 (660) 1234567")).toBe(LENA);
    expect(toE164("0660 1234567")).toBe(null);
    expect(toE164("hello")).toBe(null);
  });
});

describe("connecting on a Shared line", () => {
  let code = "";

  it("asks for the number first", async () => {
    const st = await as(lena)("GET", "/v1/app/imessage");
    expect(st.json).toMatchObject({ connected: false, needsNumber: true, code: null, number: LINE });
    const none = await as(lena)("POST", "/v1/app/imessage");
    expect(none.status).toBe(400);
    expect(none.json.error).toBe("number_needed");
    const bad = await as(lena)("POST", "/v1/app/imessage", { phone: "0660 1234567" });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toBe("bad_number");
    expect(contacts).toEqual([]);
  });

  it("puts the number on the line's contacts and opens Messages with a hello and the code", async () => {
    const st = await as(lena)("POST", "/v1/app/imessage", { phone: "+43 660 1234567" });
    expect(st.status).toBe(200);
    code = String(st.json.code);
    expect(code).toMatch(/^AMB-[A-Z2-9]{6}$/);
    expect(st.json).toMatchObject({ needsNumber: true, phone: "+43 ••• 4567", link: `sms:${LINE}&body=${encodeURIComponent(`Hi Ambient 👋 ${code}`)}` });
    expect(contacts).toEqual([LENA]);
    expect(calls.find((c) => c.path === "/cli/contacts/add")).toMatchObject({ auth: "Bearer linq-test-key", body: { orgId: ORG, contactPhone: LENA } });
    // Asked again: the same code, no second add.
    const again = await as(lena)("POST", "/v1/app/imessage", {});
    expect(again.json.code).toBe(code);
    expect(calls.filter((c) => c.path === "/cli/contacts/add")).toHaveLength(1);
  });

  it("another number swaps the place: the old one comes off", async () => {
    const st = await as(lena)("POST", "/v1/app/imessage", { phone: "+43 660 7654321" });
    expect(st.json.code).not.toBe(code);
    expect(contacts).toEqual(["+436607654321"]);
    code = String((await as(lena)("POST", "/v1/app/imessage", { phone: LENA })).json.code);
    expect(contacts).toEqual([LENA]);
  });

  it("the hello with the code links the number", async () => {
    expect(await inbound(LENA, `Hi Ambient 👋 ${code}`)).toBe(200);
    expect((await as(lena)("GET", "/v1/app/imessage")).json).toMatchObject({ connected: true, needsNumber: false, handle: "+43 ••• 4567" });
  });

  it("a number linked before the switch is put back on the line when the app next asks", async () => {
    contacts = contacts.filter((c) => c !== LENA);
    (s.folders.imessage as unknown as { kept: Set<string> }).kept.clear();
    const st = await as(lena)("GET", "/v1/app/imessage");
    expect(st.json.connected).toBe(true);
    expect(contacts).toEqual([LENA]);
  });

  it("a full line first gives back the places nobody holds", async () => {
    fill(1);
    const st = await as(max)("POST", "/v1/app/imessage", { phone: MAX });
    // Places nobody holds were given back for Max.
    expect(st.status).toBe(200);
    expect(contacts).toEqual([LENA, MAX]);
  });

  it("when every place is held, Max hears why", async () => {
    await as(max)("DELETE", "/v1/app/imessage");
    expect(contacts).toEqual([LENA]);
    // 19 people each with a code still waiting.
    for (let i = 0; i < CONTACTS_MAX - 1; i++) {
      const who = await signIn(s, `apple-filler-${i}`, `Filler ${i}`);
      expect((await as(who)("POST", "/v1/app/imessage", { phone: `+4366099${String(i).padStart(5, "0")}` })).status).toBe(200);
    }
    expect(contacts).toHaveLength(CONTACTS_MAX);
    const st = await as(max)("POST", "/v1/app/imessage", { phone: MAX });
    expect(st.status).toBe(409);
    expect(st.json.error).toBe("line_full");
    expect(st.json.message).toContain("full");
    expect((await as(max)("GET", "/v1/app/imessage")).json).toMatchObject({ connected: false, code: null });
    expect(contacts).not.toContain(MAX);
  });

  it("disconnecting gives the place back", async () => {
    await as(lena)("DELETE", "/v1/app/imessage");
    expect(contacts).not.toContain(LENA);
    expect((await as(max)("POST", "/v1/app/imessage", { phone: MAX })).status).toBe(200);
    expect(contacts).toContain(MAX);
  });

  it("an AI app is told to ask for the number, then gets the code", async () => {
    const who = await signIn(s, "apple-ai-shared", "Ida Kern");
    await as(who)("DELETE", "/v1/app/imessage");
    const ai = await mcpClient(`${s.origin}/mcp`, String((await as(who)("POST", "/v1/app/pats", { label: "Claude" })).json.token));
    const first = await ai.callTool({ name: "connect_imessage", arguments: {} });
    expect(text(first)).toContain("mobile number");
    const full = await ai.callTool({ name: "connect_imessage", arguments: { phone: "+43 699 1112223" } });
    expect(text(full)).toContain("full");
  });

  it("deleting the account takes the number off the line, and no row about it is left", async () => {
    await as(max)("DELETE", "/v1/app/imessage");
    const rows = async () => (await s.t.run(async (ctx) => (await ctx.db.query("records").collect()).filter((r) => r.ownerId === "_imessage" && r.ct !== "-" && Buffer.from(r.ct, "base64url").toString("utf8").includes(max.user.uid)))).length;
    const st = await as(max)("POST", "/v1/app/imessage", { phone: MAX });
    expect(await inbound(MAX, `Hello ${String(st.json.code)}`)).toBe(200);
    expect((await as(max)("GET", "/v1/app/imessage")).json).toMatchObject({ connected: true });
    expect(contacts).toContain(MAX);
    expect(await rows()).toBeGreaterThan(0);
    expect((await as(max)("DELETE", "/v1/app/me", {})).json).toMatchObject({ deleted: true, unfinished: [] });
    expect(contacts).not.toContain(MAX);
    expect(await rows()).toBe(0);
  });

  it("when Linq doesn't take it off, that's said, the account goes anyway, and a full line gives the place back later", async () => {
    contacts = [];
    const tom = await signIn(s, "apple-tom-shared", "Tom Stuck");
    const TOM = "+491709999999";
    expect((await as(tom)("POST", "/v1/app/imessage", { phone: TOM })).status).toBe(200);
    stuck = true;
    try {
      expect((await as(tom)("DELETE", "/v1/app/me", {})).json).toMatchObject({ deleted: true, unfinished: ["imessage"] });
    } finally {
      stuck = false;
    }
    expect(contacts).toEqual([TOM]);
    fill(500);
    expect((await as(lena)("POST", "/v1/app/imessage", { phone: LENA })).status).toBe(200);
    expect(contacts).toEqual([LENA]);
  });
});
