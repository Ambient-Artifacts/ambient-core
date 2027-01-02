// A bot's own Microsoft Teams app (docs/bots.md, "Microsoft Teams"), against a stand-in Microsoft:
// an admin connects the company once (sign-in, Azure subscription, resource group), a bot gets
// its app registration, Azure Bot and Teams app in one call, a message from its owner starts a
// run whose answer goes back to the Teams thread, and news goes to the one channel chosen.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { TeamAmb } from "../src/bots/team-amb.ts";
import { InboundError, type Activity } from "../src/msteams/botframework.ts";
import { pngSize, teamsManifest, unzip, zip } from "../src/bots/teams-package.ts";
import { saidTo, teamsToPlain } from "../src/bots/teams-apps.ts";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appCall, appHeaders, INVITE, mcpClient, signIn, startStack, text, type AppSession, type Stack } from "./helpers.ts";

const info = { hostname: "srv-teams", os: "Linux 6.8", runner: "0.14.0", claude: "2.1.326 (Claude Code)" };
const TENANT = "aaaaaaaa-0000-0000-0000-000000000001";
const ADMIN = "bbbbbbbb-0000-0000-0000-000000000001";
const LENA = "cccccccc-0000-0000-0000-000000000001";
const STRANGER = "dddddddd-0000-0000-0000-000000000001";
const SERVICE = "https://smba.trafficmanager.net/emea/";
const BOT_APP = "eeeeeeee-0000-0000-0000-000000000001";
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4b30000000049454e44ae426082", "hex");
const PDF = Buffer.from("%PDF-1.4\n% a made-up report\n%%EOF\n");

interface Seen {
  method: string;
  url: string;
  auth: string;
  body: string | Buffer | null;
}
const seen: Seen[] = [];
let refreshes = 0;
/** Graph's answer to publishing in the app catalog (403: the admin isn't a Teams admin). */
let catalogStatus = 201;
/** Azure says the new app registration isn't there yet, this many times. */
let armNotYet = 1;
let published: Map<string, Buffer> | null = null;
/** A chat its app was taken out of. */
let gone = "";
let sent: { conv: string; body: Record<string, unknown> }[] = [];
let updated: { conv: string; id: string; body: Record<string, unknown> }[] = [];

/** #ops: a card from a monitoring tool, a person, a join, an old report answered lately, an older alert. */
const OPS: Record<string, unknown>[] = [
  { id: "m-card", messageType: "message", createdDateTime: "2026-11-24T08:00:00Z", from: { application: { id: "other-app", displayName: "Acme Alerts" } }, body: { contentType: "html", content: '<attachment id="1"></attachment>' }, attachments: [{ id: "1", name: null, contentType: "application/vnd.microsoft.card.adaptive", content: JSON.stringify({ type: "AdaptiveCard", body: [{ type: "TextBlock", text: "🔴 Disk full" }, { type: "FactSet", facts: [{ title: "Host", value: "db-1" }] }], actions: [{ type: "Action.OpenUrl", title: "Open", url: "https://x.dev" }] }) }], replies: [] },
  { id: "m-old", messageType: "message", createdDateTime: "2026-11-10T08:00:00Z", from: { user: { displayName: "Klaus Example" } }, body: { content: "<p>Monthly report</p>" }, replies: [{ id: "x1", createdDateTime: "2026-11-24T07:00:00Z", from: { user: { displayName: "Sonja Example" } }, body: { content: "one number is off" } }] },
  { id: "m-join", messageType: "unknownFutureValue", createdDateTime: "2026-11-24T06:00:00Z", body: { content: "<systemEventMessage/>" }, replies: [] },
  { id: "m-person", messageType: "message", createdDateTime: "2026-11-23T09:00:00Z", from: { user: { displayName: "Sonja Example" } }, body: { content: "<p>is this bad?</p>" }, replies: [] },
  { id: "m-deleted", messageType: "message", createdDateTime: "2026-11-23T08:30:00Z", deletedDateTime: "2026-11-23T08:31:00Z", from: { user: { displayName: "Sonja Example" } }, body: { content: "never mind" }, replies: [] },
];

const idToken = (claims: Record<string, unknown>) => `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.y`;
const json = (status: number, v: unknown) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });

/** The stand-in Microsoft: login, Graph, Azure Resource Manager, and Teams' Bot Connector. */
const microsoft: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  const method = init?.method ?? "GET";
  const raw = init?.body;
  const body = raw instanceof Uint8Array ? Buffer.from(raw) : typeof raw === "string" ? raw : null;
  const auth = String((init?.headers as Record<string, string> | undefined)?.authorization ?? "");
  seen.push({ method, url: url.toString(), auth, body });
  if (url.hostname === "login.microsoftonline.com") {
    const form = new URLSearchParams(String(body));
    if (form.get("client_id") === BOT_APP) return json(200, { access_token: "bot-token", expires_in: 3600 });
    if (form.get("grant_type") === "authorization_code") {
      if (form.get("code") !== "good-code" || form.get("client_secret") !== "setup-app-secret") return json(400, { error: "invalid_grant", error_description: "AADSTS70000: bad code" });
      return json(200, { access_token: "graph-1", refresh_token: "refresh-1", expires_in: 3600, id_token: idToken({ tid: TENANT, oid: ADMIN, name: "Heiko Admin", preferred_username: "heiko@aleas.example" }) });
    }
    refreshes++;
    const scope = form.get("scope") ?? "";
    return json(200, { access_token: scope.includes("management.azure.com") ? `arm-${refreshes}` : `graph-r${refreshes}`, refresh_token: `refresh-${refreshes + 1}`, expires_in: 3600 });
  }
  if (url.hostname === "management.azure.com") {
    if (!auth.startsWith("Bearer arm-")) return json(401, { error: { code: "InvalidAuthenticationToken" } });
    if (url.pathname === "/subscriptions" && method === "GET") return json(200, { value: [{ subscriptionId: "sub-off", displayName: "Old", state: "Disabled" }, { subscriptionId: "sub-1", displayName: "ALEAS Production", state: "Enabled" }] });
    if (url.pathname.endsWith("/providers/Microsoft.BotService/register")) return json(200, { registrationState: "Registered" });
    if (/\/resourcegroups\/ambient-bots$/.test(url.pathname)) return json(201, { name: "ambient-bots" });
    if (/\/botServices\/[^/]+$/.test(url.pathname) && method === "PUT") {
      if (armNotYet-- > 0) return json(400, { error: { code: "InvalidBotData", message: "Msa app id not found" } });
      return json(201, { name: url.pathname.split("/").pop() });
    }
    if (/\/botServices\/[^/]+$/.test(url.pathname) && method === "PATCH") return json(200, { name: url.pathname.split("/").pop() });
    if (url.pathname.endsWith("/channels/MsTeamsChannel")) return json(200, {});
    if (method === "DELETE") return json(200, {});
    return json(404, { error: { code: "NotFound" } });
  }
  if (url.hostname === "graph.microsoft.com" && auth === "Bearer bot-token" && url.pathname.endsWith("/messages")) {
    // A channel's threads by their last answer, newest first; two pages of them.
    const channel = decodeURIComponent(url.pathname.split("/")[5]!);
    if (channel === "19:closed@thread.tacv2") return json(403, { error: { code: "Forbidden", message: "Missing role permissions" } });
    if (channel !== "19:ops@thread.tacv2" || !url.pathname.includes("/teams/group-1/")) return json(200, { value: [] });
    const page = url.searchParams.get("$skiptoken") ? OPS.slice(3) : OPS.slice(0, 3);
    const value = page.slice(0, Number(url.searchParams.get("$top"))).map((m) => (url.searchParams.get("$expand") ? m : { ...m, replies: undefined }));
    return json(200, { value, ...(page.length === 3 ? { "@odata.nextLink": `${url.origin}${url.pathname}?$top=50&$expand=replies&$skiptoken=2` } : {}) });
  }
  if (url.hostname === "graph.microsoft.com" && auth === "Bearer bot-token" && /\/messages\/root-[89]/.test(url.pathname)) {
    // The bot's own app reads its channel's thread (resource-specific consent).
    const set = threads[url.pathname.split("/messages/")[1]!.split("/")[0]!];
    if (set) {
      if (!url.pathname.endsWith("/replies")) return json(200, set[0]);
      // Newest first, 50 a page at most.
      const all = set.slice(1).reverse();
      const from = Number(url.searchParams.get("$skiptoken") ?? 0);
      const to = from + Number(url.searchParams.get("$top"));
      return json(200, { value: all.slice(from, to), ...(all.length > to ? { "@odata.nextLink": `${url.origin}${url.pathname}?$top=50&$skiptoken=${to}` } : {}) });
    }
    if (url.pathname.endsWith("/replies")) {
      return json(200, { value: [
        { id: "r2", createdDateTime: "2026-11-23T08:02:00Z", from: { user: { displayName: "Sonja Example" } }, body: { content: "<p>the total is 35, the list has 60</p>" } },
        { id: "r1", createdDateTime: "2026-11-23T08:01:00Z", from: { application: { id: BOT_APP, displayName: "Chatty" } }, body: { content: "I counted 96 rows." } },
        { id: "now", createdDateTime: "2026-11-23T08:03:00Z", from: { user: { id: LENA, displayName: "Lena Vogel" } }, body: { content: '<at id="0">Chatty</at> which is right?' }, mentions: [{ id: 0, mentionText: "Chatty", mentioned: { application: { id: BOT_APP } } }] },
      ] });
    }
    return json(200, { id: "root-9", createdDateTime: "2026-11-23T08:00:00Z", from: { user: { displayName: "Klaus Example" } }, body: { content: "<p>Weihnachtsgeschenke: please check the list</p>" } });
  }
  if (url.hostname === "graph.microsoft.com") {
    if (!auth.startsWith("Bearer graph-")) return json(401, { error: { code: "InvalidAuthenticationToken" } });
    const path = url.pathname.replace(/^\/v1\.0/, "");
    if (path === "/applications" && method === "POST") return json(201, { id: "app-object-1", appId: BOT_APP });
    if (path === "/applications/app-object-1/addPassword") return json(200, { secretText: "bot-secret", endDateTime: "2028-11-23T00:00:00Z" });
    if (path === "/servicePrincipals") return json(201, { id: "sp-1" });
    if (path === "/appCatalogs/teamsApps" && method === "POST") {
      if (catalogStatus !== 201) return json(catalogStatus, { error: { code: "Forbidden", message: "Insufficient privileges" } });
      published = unzip(body as Buffer);
      return json(201, { id: "catalog-1" });
    }
    if (path === "/appCatalogs/teamsApps/catalog-1/appDefinitions") {
      published = unzip(body as Buffer);
      return json(201, { id: "def-2" });
    }
    if (path.startsWith("/users/")) {
      const who = decodeURIComponent(path.slice(7));
      return who === "apple-lena-teams@example.com" ? json(200, { id: LENA, displayName: "Lena Vogel" }) : json(404, { error: { code: "Request_ResourceNotFound" } });
    }
    if (method === "DELETE") return new Response(null, { status: 204 });
    return json(404, { error: { code: "NotFound" } });
  }
  if (url.hostname === "files.example.com") return new Response(new Uint8Array(PDF), { status: 200, headers: { "content-type": "application/pdf" } });
  if (url.origin === new URL(SERVICE).origin && url.pathname.startsWith("/emea/v3/attachments/")) {
    if (auth !== "Bearer bot-token") return json(401, {});
    return new Response(new Uint8Array(PNG), { status: 200, headers: { "content-type": "image/png" } });
  }
  if (url.origin === new URL(SERVICE).origin && url.pathname === "/emea/v3/conversations" && method === "POST") {
    // The one-to-one chat with a team member.
    if (auth !== "Bearer bot-token") return json(401, {});
    const b = JSON.parse(String(body)) as { members: { id: string }[] };
    return json(201, { id: `a:dm-${b.members[0]!.id}` });
  }
  if (url.origin === new URL(SERVICE).origin && url.pathname.startsWith("/emea/v3/teams/")) return json(200, { id: decodeURIComponent(url.pathname.split("/")[4]!), name: "Engineering", aadGroupId: "group-1" });
  if (url.origin === new URL(SERVICE).origin && url.pathname.endsWith("/pagedmembers")) {
    // Who's in the Teams team, with their emails.
    if (auth !== "Bearer bot-token") return json(401, {});
    return json(200, { members: [{ id: "29:max", name: "Max", email: "max@other.example" }, { id: "29:lena", name: "Lena Vogel", email: "Apple-Lena-Teams@example.com", aadObjectId: LENA }] });
  }
  if (url.origin + "/" === new URL(SERVICE).origin + "/" && url.pathname.startsWith("/emea/v3/conversations/")) {
    if (auth !== "Bearer bot-token") return json(401, {});
    const conv = decodeURIComponent(url.pathname.split("/")[4]!);
    // A member of the conversation, with the email Teams knows.
    if (method === "GET" && url.pathname.includes("/members/")) {
      const who = decodeURIComponent(url.pathname.split("/").pop()!);
      if (who === "29:guest") return json(200, { id: who, name: "Gus", userRole: "guest", userPrincipalName: "gus_other.example#EXT#@acme.onmicrosoft.com" });
      return json(200, who === "29:lena" ? { id: who, name: "Lena Vogel", email: "apple-lena-teams@example.com", aadObjectId: LENA } : { id: who, name: "Max", email: "max@other.example", userRole: "user" });
    }
    const b = JSON.parse(String(body)) as Record<string, unknown>;
    if (method === "PUT") {
      updated.push({ conv, id: decodeURIComponent(url.pathname.split("/")[6]!), body: b });
      return json(200, { id: "updated" });
    }
    if (gone && conv === gone) return json(403, { error: { code: "BotNotInConversationRoster" } });
    if (b.type === "message") sent.push({ conv, body: b });
    return json(201, { id: `msg-${sent.length}` });
  }
  return json(404, {});
};

/** Signed for the bot when the header says so (the Bot Framework's JWT is checked in msteams.test.ts). */
const verifier = {
  async verify(authorization: string | undefined, appId: string): Promise<void> {
    if (authorization !== `Bearer bf-for-${appId}`) throw new InboundError("bad token");
  },
};

let s: Stack;
let lena: AppSession;
let host: string;
let bot = "";
let hook = "";
const call = (method: string, path: string, body?: unknown) => appCall(s, lena.access_token, method, path, body);
const hostCall = async (token: string, method: string, path: string, body?: unknown) => {
  const res = await fetch(`${s.origin}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const t = await res.text();
  return { status: res.status, json: t ? (JSON.parse(t) as Record<string, unknown>) : {} };
};
/** Threads a test sets, by their first message's id: oldest first. */
const threads: Record<string, Record<string, unknown>[]> = {};
const inThread = (id: string, at: string, who: string, content: string, more: Record<string, unknown> = {}) => ({ id, createdDateTime: at, messageType: "message", from: who === "bot" ? { application: { id: BOT_APP, displayName: "Chatty" } } : { user: { id: who, displayName: who === LENA ? "Lena Vogel" : "Klaus Example" } }, body: { content }, ...more });
const askedIt = { mentions: [{ id: 0, mentionText: "Chatty", mentioned: { application: { id: BOT_APP } } }] };
const activity = (a: Partial<Activity> & { text?: string }): Activity => ({
  type: "message",
  id: `act-${Math.random().toString(36).slice(2)}`,
  serviceUrl: SERVICE,
  channelId: "msteams",
  from: { id: "29:lena", name: "Lena Vogel", aadObjectId: LENA },
  conversation: { id: "a:dm-lena", conversationType: "personal", tenantId: TENANT },
  recipient: { id: `28:${BOT_APP}`, name: "Chatty" },
  ...a,
});
const send = async (a: Activity, auth = `Bearer bf-for-${BOT_APP}`, path = hook) => {
  const res = await fetch(`${s.origin}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: auth }, body: JSON.stringify(a) });
  await s.folders.teams!.idle();
  return res.status;
};

beforeAll(async () => {
  s = await startStack({ ambient: {}, teamsApps: { fetchImpl: microsoft, verifier } });
  lena = await signIn(s, "apple-lena-teams", "Lena Vogel");
  const code = String((await call("POST", "/v1/app/computers", { name: "Build server" })).json.code);
  host = String((await hostCall("", "POST", "/v1/host/setup", { code, info })).json.token);
  const computer = ((await call("GET", "/v1/app/routines")).json.computers as { id: string }[])[0]!.id;
  bot = ((await call("POST", "/v1/app/routines", { name: "Chatty", prompt: "Audit the traces.", schedule: { every: "needed", time: "09:00", timezone: "Europe/Vienna" }, computer, bot: {} })).json.routine as { id: string }).id;
});
afterAll(() => s.close());

describe("the package", () => {
  it("is a zip Teams reads: the manifest and two icons of the right sizes", () => {
    const m = teamsManifest({ manifestId: "11111111-2222-3333-4444-555555555555", version: "1.0.1", botAppId: BOT_APP, name: "A bot with a rather long name indeed", website: "https://ambient.example/" });
    expect(m).toMatchObject({ manifestVersion: "1.25", supportsChannelFeatures: "tier1", id: "11111111-2222-3333-4444-555555555555", developer: { privacyUrl: "https://ambient.example/privacy" }, bots: [{ botId: BOT_APP, scopes: ["personal", "team", "groupChat"] }] });
    expect((m.name as { short: string }).short.length).toBeLessThanOrEqual(30);
    const files = unzip(zip([{ name: "a.txt", data: Buffer.from("hello") }]));
    expect(files.get("a.txt")!.toString()).toBe("hello");
  });

  it("reads Teams' HTML as plain text", () => {
    expect(teamsToPlain("<p><at>Chatty</at>&nbsp;what broke? see <a href=\"https://x.dev\">the log</a></p><p>thanks &amp; bye</p>")).toBe("@Chatty what broke? see the log (https://x.dev)\nthanks & bye");
  });

  it("what's written to a bot: its own mention goes, everyone else's stays, and what they quote or pass on comes along", () => {
    const own = { type: "mention", mentioned: { id: `28:${BOT_APP}` }, text: "<at>Chatty</at>" };
    const klaus = { type: "mention", mentioned: { id: "29:klaus" }, text: "<at>Klaus Example</at>" };
    expect(saidTo(activity({ text: "<at>Chatty</at> can you ask <at>Klaus Example</at> to send it?", entities: [own, klaus] }))).toBe("can you ask @Klaus Example to send it?");
    const quoted = activity({ text: '<quoted messageId="1"/> is this right?', entities: [{ type: "quotedReply", quotedReply: { senderName: "Klaus Example", preview: "the total is 35" } }] });
    expect(saidTo(quoted)).toBe("is this right?\n[They quote a message by Klaus Example: the total is 35]");
    // An answer to its question is only what they wrote.
    expect(saidTo(quoted, false)).toBe("is this right?");
    const content = { originalMessageContent: "<p>the list has <b>60</b></p>", originalMessageSender: { user: { displayName: "Sonja Example" } } };
    for (const c of [content, JSON.stringify(content)]) expect(saidTo(activity({ text: "see below", attachments: [{ contentType: "forwardedMessageReference", content: c }] }))).toBe("see below\n[They passed on a message by Sonja Example: the list has 60]");
    expect(saidTo(activity({ text: "hi", attachments: [{ contentType: "messageReference", content: "not json" }, { contentType: "text/html", content: "<p>hi</p>" }] }))).toBe("hi");
  });
});

describe("connecting the company", () => {
  it("needs connecting before a bot can go to Teams", async () => {
    const out = await call("POST", `/v1/app/routines/${bot}/teams`);
    expect(out.status).toBe(400);
    expect(out.json.error).toBe("no_tenant");
  });

  it("an admin signs in once: tenant, the first subscription that's on, a resource group for the bots", async () => {
    const out = await call("POST", "/v1/app/teams/connect");
    expect(out.status, JSON.stringify(out.json)).toBe(200);
    const u = new URL(String(out.json.url));
    expect(u.origin + u.pathname).toBe("https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize");
    expect(u.searchParams.get("redirect_uri")).toBe(`${s.origin}/v1/teams/connected`);
    expect(u.searchParams.get("scope")).toContain("https://management.azure.com/user_impersonation");
    expect(u.searchParams.get("scope")).toContain("AppCatalog.ReadWrite.All");
    const state = u.searchParams.get("state")!;
    expect((await fetch(`${s.origin}/v1/teams/connected?code=bad&state=${encodeURIComponent(state)}`)).status).toBe(400);
    expect((await fetch(`${s.origin}/v1/teams/connected?code=good-code&state=forged.x`)).status).toBe(400);
    const res = await fetch(`${s.origin}/v1/teams/connected?code=good-code&state=${encodeURIComponent(state)}`);
    const page = await res.text();
    expect(res.status, page).toBe(200);
    expect(page).toContain("ALEAS Production");
    expect(seen.some((c) => c.method === "PUT" && c.url.includes("/subscriptions/sub-1/resourcegroups/ambient-bots"))).toBe(true);
    expect(seen.some((c) => c.url.includes("/subscriptions/sub-1/providers/Microsoft.BotService/register"))).toBe(true);
    expect((await call("GET", "/v1/app/teams")).json).toMatchObject({ connected: true, tenantId: TENANT, admin: "Heiko Admin", subscription: { id: "sub-1", name: "ALEAS Production" } });
    const rows = await s.t.run(async (ctx) => ctx.db.query("records").collect());
    expect(JSON.stringify(rows)).not.toContain("refresh-");
  });
});

describe("a bot's own Teams app", () => {
  it("is refused with the role the admin lacks when Teams won't take the app", async () => {
    catalogStatus = 403;
    const out = await call("POST", `/v1/app/routines/${bot}/teams`);
    expect(out.status).toBe(403);
    expect(String(out.json.message)).toContain("Teams admin");
    catalogStatus = 201;
  });

  it("goes on where it stopped: app registration, secret, Azure Bot and Teams app made once each", async () => {
    const out = await call("POST", `/v1/app/routines/${bot}/teams`);
    expect(out.status, JSON.stringify(out.json)).toBe(200);
    expect(out.json).toMatchObject({ ready: true, installed: false, installer: "Lena Vogel", chatUrl: `https://teams.microsoft.com/l/chat/0/0?users=28:${BOT_APP}` });
    // The id the company's catalog gave the app (Graph's teamsApp id), not its manifest's: that
    // one opens "app not found" for an app in a company's own catalog.
    expect(String(out.json.url)).toBe(`https://teams.microsoft.com/l/app/catalog-1?tenantId=${TENANT}`);
    expect(seen.filter((c) => c.method === "POST" && c.url.endsWith("/v1.0/applications"))).toHaveLength(1);
    expect(seen.filter((c) => c.url.includes("/addPassword"))).toHaveLength(1);
    // Azure didn't know the new app yet: asked again.
    const botPut = seen.filter((c) => c.method === "PUT" && /\/botServices\/ambient-chatty-[0-9a-f]{8}\?/.test(c.url));
    expect(botPut).toHaveLength(2);
    const props = (JSON.parse(String(botPut[1]!.body)) as { properties: { endpoint: string; msaAppType: string; msaAppTenantId: string; msaAppId: string } }).properties;
    expect(props).toMatchObject({ msaAppType: "SingleTenant", msaAppTenantId: TENANT, msaAppId: BOT_APP });
    hook = new URL(props.endpoint).pathname;
    expect(hook).toMatch(/^\/v1\/hooks\/teams\/[\w-]+\.[\w-]+$/);
    // Its Azure Bot's profile links the app's icon: Teams shows that one next to its messages, else
    // Bot Framework's default (2026-12-20).
    const iconUrl = (JSON.parse(String(botPut[1]!.body)) as { properties: { iconUrl: string } }).properties.iconUrl;
    // Ending in .png, the face's hash in the path: Azure refuses a link that doesn't (400 InvalidBotData).
    expect(iconUrl).toMatch(/^http.*\/v1\/teams\/icon\/[\w-]+\.[\w-]+\/[0-9a-f]{12}\.png$/);
    const icon = await fetch(`${s.origin}${new URL(iconUrl).pathname}${new URL(iconUrl).search}`);
    expect(icon.status).toBe(200);
    expect(icon.headers.get("content-type")).toBe("image/png");
    expect(pngSize(Buffer.from(await icon.arrayBuffer()))).toEqual({ width: 192, height: 192 });
    expect((await fetch(`${s.origin}/v1/teams/icon/forged.token.png`)).status).toBe(404);
    const manifest = JSON.parse(published!.get("manifest.json")!.toString()) as Record<string, unknown>;
    expect(manifest).toMatchObject({ name: { short: "Chatty" }, version: "1.0.1", bots: [{ botId: BOT_APP }] });
    expect(pngSize(published!.get("color.png")!)).toEqual({ width: 192, height: 192 });
    expect(pngSize(published!.get("outline.png")!)).toEqual({ width: 32, height: 32 });
    // Asked again: nothing new is made.
    const before = seen.length;
    expect((await call("POST", `/v1/app/routines/${bot}/teams`)).status).toBe(200);
    expect(seen.slice(before).filter((c) => c.method !== "GET" && !c.url.includes("login."))).toHaveLength(0);
    const rows = await s.t.run(async (ctx) => ctx.db.query("records").collect());
    expect(JSON.stringify(rows)).not.toContain("bot-secret");
  });

  it("takes only activities signed for it, from its own company", async () => {
    expect(await send(activity({ text: "hi" }), "Bearer forged")).toBe(401);
    expect(await send(activity({ text: "hi" }), undefined, "/v1/hooks/teams/forged.sig")).toBe(404);
    expect(await send(activity({ text: "hi", conversation: { id: "a:x", conversationType: "personal", tenantId: "other-tenant" } }))).toBe(403);
  });

  it("says hello when its owner adds it, and counts as installed", async () => {
    sent = [];
    expect(await send(activity({ type: "conversationUpdate", membersAdded: [{ id: `28:${BOT_APP}` }] }))).toBe(200);
    expect(sent[0]).toMatchObject({ conv: "a:dm-lena", body: { textFormat: "markdown" } });
    expect(String(sent[0]!.body.text)).toContain("I'm Chatty");
    expect((await call("GET", `/v1/app/routines/${bot}/teams`)).json).toMatchObject({ tenant: true, app: { ready: true, installed: true, installer: "Lena Vogel" } });
  });

  it("a person's own bot takes instructions from them only, and tells anyone else whose it is, once per chat", async () => {
    const page = (await call("GET", `/v1/app/routines/${bot}/askers`)).json;
    expect(page).toMatchObject({ mode: "selected", people: [], personal: true, owners: [{ via: "teams", name: "Lena Vogel" }], candidates: [] });
    // It can't be opened to others; "only me" from an app that still offers the choice is fine.
    expect(await call("PUT", `/v1/app/routines/${bot}/askers`, { mode: "everyone" })).toMatchObject({ status: 400, json: { error: "personal_bot" } });
    expect((await call("PUT", `/v1/app/routines/${bot}/askers`, { mode: "selected", people: [{ via: "teams", id: STRANGER, name: "Max" }] })).status).toBe(400);
    expect((await call("PUT", `/v1/app/routines/${bot}/askers`, { mode: "selected", people: [] })).status).toBe(200);
    sent = [];
    const other = { from: { id: "29:x", name: "Max", aadObjectId: STRANGER }, conversation: { id: "a:dm-max", conversationType: "personal", tenantId: TENANT } };
    await send(activity({ ...other, text: "do my taxes" }));
    await send(activity({ ...other, text: "please" }));
    expect(sent).toHaveLength(1);
    expect(String(sent[0]!.body.text)).toBe("I'm a personal bot: I only take instructions from Lena Vogel.");
    const thread = (await call("GET", `/v1/app/routines/${bot}/thread`)).json.messages as { text: string }[];
    expect(thread.some((m) => m.text.includes("do my taxes"))).toBe(false);
  });

  it("takes an @mention in a channel from its owner: a run starts, the answer goes back to that thread", async () => {
    sent = [];
    const mention = activity({
      id: "root-1",
      text: "<at>Chatty</at> what broke last night?",
      conversation: { id: "19:chan@thread.tacv2", conversationType: "channel", tenantId: TENANT },
      entities: [{ type: "mention", mentioned: { id: `28:${BOT_APP}` } }],
      channelData: { tenant: { id: TENANT }, team: { id: "19:team@thread.tacv2", name: "Engineering" }, channel: { id: "19:chan@thread.tacv2", name: "anomalies" } },
    });
    expect(await send(mention)).toBe(200);
    // Teams sends it again: taken once.
    expect(await send(mention)).toBe(200);
    const thread = (await call("GET", `/v1/app/routines/${bot}/thread`)).json.messages as { author: string | null; text: string }[];
    const fromTeams = thread.filter((m) => m.author === "Teams");
    expect(fromTeams).toHaveLength(1);
    expect(fromTeams[0]!.text).toContain("Lena Vogel (your owner) wrote to you on Microsoft Teams (in Engineering › anomalies): what broke last night?");
    const start = (await hostCall(host, "POST", `/v1/host/routines/${bot}/runs`)).json as { run: { id: string }; prompt?: string; resume: { message: string } | null };
    expect(JSON.stringify(start)).toContain("You're in Microsoft Teams as Chatty");
    await hostCall(host, "POST", `/v1/host/runs/${start.run.id}`, { status: "succeeded", summary: "**Two things** broke." });
    await s.folders.teams!.idle();
    expect(sent.at(-1)).toMatchObject({ conv: "19:chan@thread.tacv2;messageid=root-1", body: { text: "**Two things** broke.", textFormat: "markdown" } });
    // The next run (nothing from Teams): its result stays out of Teams.
    const before = sent.length;
    const next = (await hostCall(host, "POST", `/v1/host/routines/${bot}/runs`)).json as { run: { id: string } };
    await hostCall(host, "POST", `/v1/host/runs/${next.run.id}`, { status: "succeeded", summary: "Nightly audit done." });
    await s.folders.teams!.idle();
    expect(sent).toHaveLength(before);
  });

  // Pinned for the channel refactor (team wiki product/architecture.md, "Channels"): the exact
  // message a bot gets and every message sent to Teams. A refactor that changes these isn't a refactor.
  it("pinned: a channel mention reaches the bot word for word, and its answer goes back exactly so", async () => {
    sent = [];
    updated = [];
    await send(activity({
      id: "root-pin",
      text: "<at>Chatty</at> is <b>the export</b> ok? <a href=\"https://x.dev/e\">log</a>",
      conversation: { id: "19:chan@thread.tacv2", conversationType: "channel", tenantId: TENANT },
      entities: [{ type: "mention", mentioned: { id: `28:${BOT_APP}` } }],
      channelData: { tenant: { id: TENANT }, team: { id: "19:team@thread.tacv2", name: "Engineering" }, channel: { id: "19:chan@thread.tacv2", name: "anomalies" } },
    }));
    const thread = (await call("GET", `/v1/app/routines/${bot}/thread`)).json.messages as { author: string | null; text: string }[];
    expect(thread.filter((m) => m.author === "Teams").at(-1)!.text).toMatchInlineSnapshot(`"Lena Vogel (your owner) wrote to you on Microsoft Teams (in Engineering › anomalies): is the export ok? log (https://x.dev/e)"`);
    const start = (await hostCall(host, "POST", `/v1/host/routines/${bot}/runs`)).json as { run: { id: string }; resume: { message: string } };
    expect(start.resume.message.replace(/It's now [^,]+, \d\d:\d\d in /, "It's now <time> in ")).toMatchInlineSnapshot(`
      "Lena Vogel (your owner) wrote to you on Microsoft Teams (in Engineering › anomalies): is the export ok? log (https://x.dev/e)

      (Your answer goes back to that Teams thread on its own. Write like a colleague in chat: short, a few lines at most, one message. No headings, no apologies or explanations of your setup unless asked; ask one question if you need something.)

      It's now <time> in Europe/Vienna, where your wake-ups' times are. You have no wake-ups booked."
    `);
    await hostCall(host, "POST", `/v1/host/runs/${start.run.id}`, { status: "succeeded", summary: "**No**: it [failed](https://x.dev/run/7) at 03:10.\n\n- retry at 04:00" });
    await s.folders.teams!.idle();
    expect({ sent, updated }).toMatchInlineSnapshot(`
      {
        "sent": [
          {
            "body": {
              "text": "**No**: it [failed](https://x.dev/run/7) at 03:10.

      - retry at 04:00",
              "textFormat": "markdown",
              "type": "message",
            },
            "conv": "19:chan@thread.tacv2;messageid=root-pin",
          },
        ],
        "updated": [],
      }
    `);
  });

  it("asks with a card: a button answers as its owner, the card shows the answer, others can't", async () => {
    sent = [];
    await send(activity({ text: "can we ship the release?" }));
    const start = (await hostCall(host, "POST", `/v1/host/routines/${bot}/runs`)).json as { run: { id: string }; runToken: string };
    const asked = await hostCall(start.runToken, "POST", "/v1/bot/ask", { question: "Ship 2.3 today?", choices: ["Yes", "Not yet"], details: "PR #12 is green." });
    expect(asked.status, JSON.stringify(asked.json)).toBe(200);
    const q = String(asked.json.id);
    await s.folders.teams!.idle();
    const card = sent.at(-1)!;
    expect(card.conv).toBe("a:dm-lena");
    const content = (card.body.attachments as { contentType: string; content: { body: { text?: string }[]; actions: { title: string; data: Record<string, string> }[] } }[])[0]!;
    expect(content.contentType).toBe("application/vnd.microsoft.card.adaptive");
    expect(content.content.body[0]!.text).toBe("Ship 2.3 today?");
    expect(content.content.body[1]!.text).toBe("PR #12 is green.");
    expect(content.content.actions.map((x) => x.title)).toEqual(["Yes", "Not yet", "Send"]);
    expect(content.content.actions[0]!.data).toEqual({ ambient: "answer", q, o: "Yes" });
    const cardId = `msg-${sent.length}`;
    // Someone else clicks: told who answers, and it stays open.
    await send(activity({ from: { id: "29:x", name: "Max", aadObjectId: STRANGER }, value: { ambient: "answer", q, o: "Yes" }, replyToId: cardId }));
    expect(String(sent.at(-1)!.body.text)).toBe("Only Lena Vogel answers my questions.");
    expect((await hostCall(start.runToken, "GET", `/v1/bot/questions/${q}`)).json).toEqual({ answer: null, author: null });
    // Its owner clicks Yes: the run gets the answer, and the card says so.
    updated = [];
    await send(activity({ value: { ambient: "answer", q, o: "Yes" }, replyToId: cardId }));
    expect((await hostCall(start.runToken, "GET", `/v1/bot/questions/${q}`)).json).toEqual({ answer: "Yes", author: "Lena Vogel" });
    expect(updated[0]).toMatchObject({ conv: "a:dm-lena", id: cardId });
    expect(JSON.stringify(updated[0]!.body)).toContain("✓ Yes");
    expect(JSON.stringify(updated[0]!.body)).not.toContain("Action.Submit");
    // A second click: already answered, nothing posted to the bot.
    await send(activity({ value: { ambient: "answer", q, o: "Not yet" }, replyToId: cardId }));
    expect(JSON.stringify(updated.at(-1)!.body)).toContain("Already answered");
    expect((await hostCall(start.runToken, "GET", `/v1/bot/questions/${q}`)).json).toEqual({ answer: "Yes", author: "Lena Vogel" });
    // A typed reply in the chat answers the next question.
    const again = await hostCall(start.runToken, "POST", "/v1/bot/ask", { question: "Which channel for the notes?", choices: [] });
    const q2 = String(again.json.id);
    await s.folders.teams!.idle();
    await send(activity({ text: "<p>#releases please</p>" }));
    expect((await hostCall(start.runToken, "GET", `/v1/bot/questions/${q2}`)).json).toEqual({ answer: "#releases please", author: "Lena Vogel" });
    await hostCall(host, "POST", `/v1/host/runs/${start.run.id}`, { status: "succeeded", summary: "Shipped." });
    await s.folders.teams!.idle();
    expect(sent.at(-1)).toMatchObject({ conv: "a:dm-lena", body: { text: "Shipped." } });
  });

  // Pinned for the channel refactor (step 4: questions, cards, a run's words and files).
  it("pinned: a run's words and files, its questions as cards, every kind of answer, and its last word", async () => {
    const dm = { id: "a:dm-pinq", conversationType: "personal", tenantId: TENANT };
    let ids: string[] = [];
    const step = async (act: () => Promise<unknown>) => {
      sent = [];
      updated = [];
      await act();
      await s.folders.teams!.idle();
      return JSON.parse(ids.reduce((t, id, i) => t.replaceAll(id, `<q${i + 1}>`), JSON.stringify({ sent, updated })).replace(/\/v1\/teams\/files\/[^"]+/g, "/v1/teams/files/<link>")) as unknown;
    };
    await send(activity({ id: "pinq-0", text: "plan for 2.4?", conversation: dm }));
    const start = (await hostCall(host, "POST", `/v1/host/routines/${bot}/runs`)).json as { run: { id: string }; runToken: string };
    // Mid-run: words and a file.
    expect(await step(() => hostCall(start.runToken, "POST", "/v1/bot/reply", { text: "Looking **now**.", files: [{ name: "chart.png", type: "image/png", data: PNG.toString("base64") }] }))).toMatchInlineSnapshot(`
      {
        "sent": [
          {
            "body": {
              "text": "Looking **now**.",
              "textFormat": "markdown",
              "type": "message",
            },
            "conv": "a:dm-pinq",
          },
          {
            "body": {
              "attachments": [
                {
                  "contentType": "image/png",
                  "contentUrl": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP4//8/AAX+Av6n1qSzAAAAAElFTkSuQmCC",
                  "name": "chart.png",
                },
              ],
              "type": "message",
            },
            "conv": "a:dm-pinq",
          },
        ],
        "updated": [],
      }
    `);
    // A question with choices: a card.
    let q = "";
    const asked = await step(async () => (q = String((await hostCall(start.runToken, "POST", "/v1/bot/ask", { question: "Ship **2.4** today?", choices: ["Yes", "Not yet"], details: "CI is green." })).json.id)));
    ids = [q];
    expect(JSON.parse(JSON.stringify(asked).replaceAll(q, "<q1>"))).toMatchInlineSnapshot(`
      {
        "sent": [
          {
            "body": {
              "attachments": [
                {
                  "content": {
                    "$schema": "http://adaptivecards.io/schemas/adaptive-card.json",
                    "actions": [
                      {
                        "data": {
                          "ambient": "answer",
                          "o": "Yes",
                          "q": "<q1>",
                        },
                        "title": "Yes",
                        "type": "Action.Submit",
                      },
                      {
                        "data": {
                          "ambient": "answer",
                          "o": "Not yet",
                          "q": "<q1>",
                        },
                        "title": "Not yet",
                        "type": "Action.Submit",
                      },
                      {
                        "data": {
                          "ambient": "answer",
                          "q": "<q1>",
                        },
                        "title": "Send",
                        "type": "Action.Submit",
                      },
                    ],
                    "body": [
                      {
                        "text": "Ship **2.4** today?",
                        "type": "TextBlock",
                        "weight": "Bolder",
                        "wrap": true,
                      },
                      {
                        "isSubtle": true,
                        "size": "Small",
                        "text": "CI is green.",
                        "type": "TextBlock",
                        "wrap": true,
                      },
                      {
                        "id": "other",
                        "isMultiline": true,
                        "maxLength": 4000,
                        "placeholder": "Or write something else",
                        "type": "Input.Text",
                      },
                    ],
                    "type": "AdaptiveCard",
                    "version": "1.5",
                  },
                  "contentType": "application/vnd.microsoft.card.adaptive",
                },
              ],
              "summary": "Chatty asks: Ship **2.4** today?",
              "type": "message",
            },
            "conv": "a:dm-pinq",
          },
        ],
        "updated": [],
      }
    `);
    const cardId = "msg-1";
    // Someone else clicks; its owner clicks; its owner clicks again.
    expect(await step(() => send(activity({ id: "pinq-1", from: { id: "29:x", name: "Max", aadObjectId: STRANGER }, value: { ambient: "answer", q, o: "Yes" }, replyToId: cardId, conversation: dm })))).toMatchInlineSnapshot(`
      {
        "sent": [
          {
            "body": {
              "text": "Only Lena Vogel answers my questions.",
              "textFormat": "markdown",
              "type": "message",
            },
            "conv": "a:dm-pinq",
          },
        ],
        "updated": [],
      }
    `);
    expect(await step(() => send(activity({ id: "pinq-2", value: { ambient: "answer", q, o: "Yes" }, replyToId: cardId, conversation: dm })))).toMatchInlineSnapshot(`
      {
        "sent": [],
        "updated": [
          {
            "body": {
              "attachments": [
                {
                  "content": {
                    "$schema": "http://adaptivecards.io/schemas/adaptive-card.json",
                    "body": [
                      {
                        "text": "Ship **2.4** today?",
                        "type": "TextBlock",
                        "weight": "Bolder",
                        "wrap": true,
                      },
                      {
                        "color": "Good",
                        "text": "✓ Yes",
                        "type": "TextBlock",
                        "wrap": true,
                      },
                      {
                        "isSubtle": true,
                        "size": "Small",
                        "text": "Answered by Lena Vogel",
                        "type": "TextBlock",
                        "wrap": true,
                      },
                    ],
                    "type": "AdaptiveCard",
                    "version": "1.5",
                  },
                  "contentType": "application/vnd.microsoft.card.adaptive",
                },
              ],
              "id": "msg-1",
              "type": "message",
            },
            "conv": "a:dm-pinq",
            "id": "msg-1",
          },
        ],
      }
    `);
    expect((await hostCall(start.runToken, "GET", `/v1/bot/questions/${q}`)).json).toEqual({ answer: "Yes", author: "Lena Vogel" });
    expect(await step(() => send(activity({ id: "pinq-3", value: { ambient: "answer", q, o: "Not yet" }, replyToId: cardId, conversation: dm })))).toMatchInlineSnapshot(`
      {
        "sent": [],
        "updated": [
          {
            "body": {
              "attachments": [
                {
                  "content": {
                    "$schema": "http://adaptivecards.io/schemas/adaptive-card.json",
                    "body": [
                      {
                        "isSubtle": true,
                        "text": "Already answered, or no longer asked.",
                        "type": "TextBlock",
                        "wrap": true,
                      },
                    ],
                    "type": "AdaptiveCard",
                    "version": "1.5",
                  },
                  "contentType": "application/vnd.microsoft.card.adaptive",
                },
              ],
              "id": "msg-1",
              "type": "message",
            },
            "conv": "a:dm-pinq",
            "id": "msg-1",
          },
        ],
      }
    `);
    // A question without choices, answered by typing in the chat.
    let q2 = "";
    const asked2 = await step(async () => (q2 = String((await hostCall(start.runToken, "POST", "/v1/bot/ask", { question: "Notes channel?", choices: [] })).json.id)));
    ids = [q, q2];
    expect(JSON.parse(JSON.stringify(asked2).replaceAll(q2, "<q2>"))).toMatchInlineSnapshot(`
      {
        "sent": [
          {
            "body": {
              "attachments": [
                {
                  "content": {
                    "$schema": "http://adaptivecards.io/schemas/adaptive-card.json",
                    "actions": [
                      {
                        "data": {
                          "ambient": "answer",
                          "q": "<q2>",
                        },
                        "title": "Send",
                        "type": "Action.Submit",
                      },
                    ],
                    "body": [
                      {
                        "text": "Notes channel?",
                        "type": "TextBlock",
                        "weight": "Bolder",
                        "wrap": true,
                      },
                      {
                        "id": "other",
                        "isMultiline": true,
                        "maxLength": 4000,
                        "placeholder": "Your answer",
                        "type": "Input.Text",
                      },
                    ],
                    "type": "AdaptiveCard",
                    "version": "1.5",
                  },
                  "contentType": "application/vnd.microsoft.card.adaptive",
                },
              ],
              "summary": "Chatty asks: Notes channel?",
              "type": "message",
            },
            "conv": "a:dm-pinq",
          },
        ],
        "updated": [],
      }
    `);
    expect(await step(() => send(activity({ id: "pinq-4", text: "<p>#releases</p>", conversation: dm })))).toMatchInlineSnapshot(`
      {
        "sent": [],
        "updated": [
          {
            "body": {
              "attachments": [
                {
                  "content": {
                    "$schema": "http://adaptivecards.io/schemas/adaptive-card.json",
                    "body": [
                      {
                        "text": "Notes channel?",
                        "type": "TextBlock",
                        "weight": "Bolder",
                        "wrap": true,
                      },
                      {
                        "color": "Good",
                        "text": "✓ #releases",
                        "type": "TextBlock",
                        "wrap": true,
                      },
                      {
                        "isSubtle": true,
                        "size": "Small",
                        "text": "Answered by Lena Vogel",
                        "type": "TextBlock",
                        "wrap": true,
                      },
                    ],
                    "type": "AdaptiveCard",
                    "version": "1.5",
                  },
                  "contentType": "application/vnd.microsoft.card.adaptive",
                },
              ],
              "id": "msg-1",
              "type": "message",
            },
            "conv": "a:dm-pinq",
            "id": "msg-1",
          },
        ],
      }
    `);
    expect((await hostCall(start.runToken, "GET", `/v1/bot/questions/${q2}`)).json).toEqual({ answer: "#releases", author: "Lena Vogel" });
    // Its last word, and nothing after it.
    expect(await step(() => hostCall(host, "POST", `/v1/host/runs/${start.run.id}`, { status: "succeeded", summary: "Shipped *2.4*." }))).toMatchInlineSnapshot(`
      {
        "sent": [
          {
            "body": {
              "text": "Shipped *2.4*.",
              "textFormat": "markdown",
              "type": "message",
            },
            "conv": "a:dm-pinq",
          },
        ],
        "updated": [],
      }
    `);
    expect(await step(() => hostCall(start.runToken, "POST", "/v1/bot/reply", { text: "late" }))).toEqual({ sent: [], updated: [] });
  });

  it("takes files sent in a chat, names the ones it can't open, and sends its own back", async () => {
    sent = [];
    await send(
      activity({
        text: "<p>here's the report and the error</p>",
        attachments: [
          { contentType: "application/vnd.microsoft.teams.file.download.info", name: "Q3 report.pdf", content: { downloadUrl: "https://files.example.com/dl/q3", fileType: "pdf" } },
          { contentType: "image/png", contentUrl: `${SERVICE}v3/attachments/abc/views/original` },
          { contentType: "reference", name: "Budget.xlsx", contentUrl: "https://aleas.sharepoint.example/Budget.xlsx" },
          { contentType: "text/html", content: "<p>here's the report and the error</p>" },
        ],
      }),
    );
    const thread = (await call("GET", `/v1/app/routines/${bot}/thread`)).json.messages as { author: string | null; text: string; files: { name: string }[] }[];
    const last = thread.filter((m) => m.author === "Teams").at(-1)!;
    expect(last.text).toContain("here's the report and the error");
    expect(last.files.map((f) => f.name)).toEqual(["Q3 report.pdf", "picture.png"]);
    expect(last.text).toContain("Budget.xlsx (Teams kept it in SharePoint)");
    const start = (await hostCall(host, "POST", `/v1/host/routines/${bot}/runs`)).json as { run: { id: string }; runToken: string; resume: { files?: { id: string }[] } | null };
    expect(start.resume?.files).toHaveLength(2);
    // Its own files: a small picture inline, a PDF as a card with a link that works without signing in.
    const reply = await hostCall(start.runToken, "POST", "/v1/bot/reply", { text: "Annotated:", files: [{ name: "marked.png", type: "image/png", data: PNG.toString("base64") }, { name: "summary.pdf", type: "application/pdf", data: PDF.toString("base64") }] });
    expect(reply.status, JSON.stringify(reply.json)).toBe(204);
    await s.folders.teams!.idle();
    const out = sent.slice(-3);
    expect(out[0]!.body).toMatchObject({ text: "Annotated:" });
    expect((out[1]!.body.attachments as { contentType: string; contentUrl: string }[])[0]).toMatchObject({ contentType: "image/png", contentUrl: `data:image/png;base64,${PNG.toString("base64")}` });
    const card = (out[2]!.body.attachments as { content: { actions: { url: string }[] } }[])[0]!.content;
    const link = card.actions[0]!.url;
    expect(link).toMatch(/\/v1\/teams\/files\/[\w-]+\.[\w-]+\/summary\.pdf$/);
    const got = await fetch(link);
    expect(got.status).toBe(200);
    expect(got.headers.get("content-disposition")).toContain("summary.pdf");
    expect(Buffer.from(await got.arrayBuffer()).equals(PDF)).toBe(true);
    expect((await fetch(link.replace(/files\/[^.]+/, "files/forged"))).status).toBe(404);
    await hostCall(host, "POST", `/v1/host/runs/${start.run.id}`, { status: "succeeded", summary: "" });
    await s.folders.teams!.idle();
  });

  it("pinned: a mention in a thread reaches the bot with the thread so far, in that thread's lane, with its card", async () => {
    await send(activity({ id: "pin-thr", text: "<at>Chatty</at> and now?", conversation: { id: "19:chan@thread.tacv2;messageid=root-9", conversationType: "channel", tenantId: TENANT }, entities: [{ type: "mention", mentioned: { id: `28:${BOT_APP}` } }], channelData: { tenant: { id: TENANT }, team: { id: "19:team@thread.tacv2", name: "Engineering", aadGroupId: "group-1" }, channel: { id: "19:chan@thread.tacv2", name: "anomalies" } } }));
    const thread = (await call("GET", `/v1/app/routines/${bot}/thread`)).json.messages as { author: string | null; text: string; lane: string | null; place: unknown }[];
    const m = thread.filter((x) => x.author === "Teams").at(-1)!;
    expect({ text: m.text, lane: m.lane, place: m.place }).toMatchInlineSnapshot(`
      {
        "lane": "teams:19:chan@thread.tacv2;messageid=root-9",
        "place": {
          "label": "Engineering › anomalies › Weihnachtsgeschenke: please check the list",
          "url": "https://teams.microsoft.com/l/message/19%3Achan%40thread.tacv2/root-9?tenantId=aaaaaaaa-0000-0000-0000-000000000001&groupId=group-1&parentMessageId=root-9",
        },
        "text": "Lena Vogel (your owner) wrote to you on Microsoft Teams (in Engineering › anomalies): and now?",
      }
    `);
    const drain = (await hostCall(host, "POST", `/v1/host/routines/${bot}/runs`)).json as { run: { id: string }; resume: { message: string } };
    expect(drain.resume.message.replace(/It's now [^,]+, \d\d:\d\d in /, "It's now <time> in ")).toMatchInlineSnapshot(`
      "Lena Vogel (your owner) wrote to you on Microsoft Teams (in Engineering › anomalies): and now?

      The thread so far (oldest first):
      - Klaus Example: Weihnachtsgeschenke: please check the list
      - you: I counted 96 rows.
      - Sonja Example: the total is 35, the list has 60
      - Lena Vogel: @you which is right?

      (Your answer goes back to that Teams thread on its own. Write like a colleague in chat: short, a few lines at most, one message. No headings, no apologies or explanations of your setup unless asked; ask one question if you need something.)

      It's now <time> in Europe/Vienna, where your wake-ups' times are. You have no wake-ups booked."
    `);
    await hostCall(host, "POST", `/v1/host/runs/${drain.run.id}`, { status: "succeeded", summary: "" });
    await s.folders.teams!.idle();
  });

  it("pinned: the next mention in that thread resumes its session, with only what's new", async () => {
    const mention = (id: string, text: string) => activity({ id, text: `<at>Chatty</at> ${text}`, conversation: { id: "19:chan@thread.tacv2;messageid=root-8", conversationType: "channel", tenantId: TENANT }, entities: [{ type: "mention", mentioned: { id: `28:${BOT_APP}` } }], channelData: { tenant: { id: TENANT }, team: { id: "19:team@thread.tacv2", name: "Engineering", aadGroupId: "group-1" }, channel: { id: "19:chan@thread.tacv2", name: "anomalies" } } });
    await send(mention("pin-lane-1", "and the totals?"));
    let start = (await hostCall(host, "POST", `/v1/host/routines/${bot}/runs`)).json as { run: { id: string }; resume: { sessionId: string | null; message: string } | null };
    await hostCall(host, "POST", `/v1/host/runs/${start.run.id}`, { status: "succeeded", summary: "Totals look right.", sessionId: "teams-thread-1" });
    await s.folders.teams!.idle();
    await send(mention("pin-lane-2", "thanks, and March?"));
    start = (await hostCall(host, "POST", `/v1/host/routines/${bot}/runs`)).json as typeof start;
    expect({ sessionId: start.resume?.sessionId, message: start.resume?.message?.replace(/It's now [^,]+, \d\d:\d\d in /, "It's now <time> in ") }).toMatchInlineSnapshot(`
      {
        "message": "Lena Vogel (your owner) wrote to you on Microsoft Teams (in Engineering › anomalies): thanks, and March?

      (Your answer goes back to that Teams thread on its own. Write like a colleague in chat: short, a few lines at most, one message. No headings, no apologies or explanations of your setup unless asked; ask one question if you need something.)

      It's now <time> in Europe/Vienna, where your wake-ups' times are. You have no wake-ups booked.",
        "sessionId": "teams-thread-1",
      }
    `);
    await hostCall(host, "POST", `/v1/host/runs/${start.run.id}`, { status: "succeeded", summary: "March too.", sessionId: "teams-thread-1" });
    await s.folders.teams!.idle();
  });

  it("pinned: a direct message reaches the bot in its main lane, with no card", async () => {
    await send(activity({ id: "pin-dm", text: "<p>status?</p>" }));
    const thread = (await call("GET", `/v1/app/routines/${bot}/thread`)).json.messages as { author: string | null; text: string; lane: string | null; place: unknown }[];
    const m = thread.filter((x) => x.author === "Teams").at(-1)!;
    expect({ text: m.text, lane: m.lane, place: m.place }).toMatchInlineSnapshot(`
      {
        "lane": null,
        "place": null,
        "text": "Lena Vogel (your owner) wrote to you on Microsoft Teams (in a direct message): status?",
      }
    `);
    const drain = (await hostCall(host, "POST", `/v1/host/routines/${bot}/runs`)).json as { run: { id: string }; resume: { message: string } };
    expect(drain.resume.message.replace(/It's now [^,]+, \d\d:\d\d in /, "It's now <time> in ")).toMatchInlineSnapshot(`
      "Lena Vogel (your owner) wrote to you on Microsoft Teams (in a direct message): status?

      (Your answer goes back to that Teams thread on its own. Write like a colleague in chat: short, a few lines at most, one message. No headings, no apologies or explanations of your setup unless asked; ask one question if you need something.)

      It's now <time> in Europe/Vienna, where your wake-ups' times are. You have no wake-ups booked."
    `);
    await hostCall(host, "POST", `/v1/host/runs/${drain.run.id}`, { status: "succeeded", summary: "" });
    await s.folders.teams!.idle();
  });

  it("pinned: a paused bot says so in the thread", async () => {
    expect((await call("PATCH", `/v1/app/routines/${bot}`, { enabled: false })).status).toBe(200);
    sent = [];
    updated = [];
    await send(activity({ id: "pin-paused", text: "<at>Chatty</at> you there?", conversation: { id: "19:chan@thread.tacv2", conversationType: "channel", tenantId: TENANT }, entities: [{ type: "mention", mentioned: { id: `28:${BOT_APP}` } }], channelData: { tenant: { id: TENANT }, team: { id: "19:team@thread.tacv2", name: "Engineering" }, channel: { id: "19:chan@thread.tacv2", name: "anomalies" } } }));
    expect({ sent, updated }).toMatchInlineSnapshot(`
      {
        "sent": [
          {
            "body": {
              "text": "I'm paused in Ambient right now, so I won't get to this until I'm switched back on.",
              "textFormat": "markdown",
              "type": "message",
            },
            "conv": "19:chan@thread.tacv2;messageid=pin-paused",
          },
        ],
        "updated": [],
      }
    `);
    expect((await call("PATCH", `/v1/app/routines/${bot}`, { enabled: true })).status).toBe(200);
    // Switched back on, its next run takes the message ("until I'm switched back on").
    const drain = (await hostCall(host, "POST", `/v1/host/routines/${bot}/runs`)).json as { run: { id: string } };
    await hostCall(host, "POST", `/v1/host/runs/${drain.run.id}`, { status: "succeeded", summary: "Back." });
    await s.folders.teams!.idle();
  });

  it("posts news in the channel it was mentioned in, and hears replies under that post", async () => {
    const st = (await call("GET", `/v1/app/routines/${bot}/teams`)).json as { news: { channel: { id: string; name: string } } };
    expect(st.news.channel).toMatchObject({ id: "19:chan@thread.tacv2", name: "anomalies" });
    sent = [];
    const start = (await hostCall(host, "POST", `/v1/host/routines/${bot}/runs`)).json as { run: { id: string }; runToken: string; routine: { prompt: string } };
    expect(start.routine.prompt).toContain("post_to_teams");
    expect(start.routine.prompt).toContain("Engineering › anomalies");
    const mcp = await mcpClient(`${s.origin}/mcp`, start.runToken);
    expect(text(await mcp.callTool({ name: "post_to_teams", arguments: { text: "Error rate tripled at 03:10." } }))).toContain("Posted in anomalies");
    await mcp.close();
    await hostCall(host, "POST", `/v1/host/runs/${start.run.id}`, { status: "succeeded", summary: "" });
    await s.folders.teams!.idle();
    expect(sent[0]).toMatchObject({ conv: "19:chan@thread.tacv2", body: { text: "Error rate tripled at 03:10." } });
    const postId = "msg-1";
    await send(activity({ text: "why?", conversation: { id: `19:chan@thread.tacv2;messageid=${postId}`, conversationType: "channel", tenantId: TENANT }, channelData: { tenant: { id: TENANT }, channel: { id: "19:chan@thread.tacv2" } } }));
    const thread = (await call("GET", `/v1/app/routines/${bot}/thread`)).json.messages as { author: string | null; text: string }[];
    expect(thread.filter((m) => m.author === "Teams").at(-1)!.text).toContain("(in the thread under your post in anomalies): why?");
    // Answered, so the next one's run starts with its own message.
    const drain = (await hostCall(host, "POST", `/v1/host/routines/${bot}/runs`)).json as { run: { id: string } };
    await hostCall(host, "POST", `/v1/host/runs/${drain.run.id}`, { status: "succeeded", summary: "" });
    await s.folders.teams!.idle();
    // Only the app: no channel.
    const none = await call("PUT", `/v1/app/routines/${bot}/teams/news`, { channel: null });
    expect(none.json).toMatchObject({ news: { channel: null } });
    const pat = String((await call("POST", "/v1/app/pats", { label: "Claude" })).json.token);
    const mcp2 = await mcpClient(`${s.origin}/mcp`, pat);
    expect(text(await mcp2.callTool({ name: "teams_for_bot", arguments: { bot, news_channel: "19:chan@thread.tacv2" } }))).toContain("posts its news in anomalies");
    await mcp2.close();
  });

  it("reads the channel thread it's tagged in, by name, its own messages as \"you\"", async () => {
    await send(activity({ id: "now", text: "<at>Chatty</at> which is right?", conversation: { id: "19:chan@thread.tacv2;messageid=root-9", conversationType: "channel", tenantId: TENANT }, entities: [{ type: "mention", mentioned: { id: `28:${BOT_APP}` } }], channelData: { tenant: { id: TENANT }, team: { id: "19:team@thread.tacv2", name: "Engineering", aadGroupId: "group-1" }, channel: { id: "19:chan@thread.tacv2", name: "anomalies" } } }));
    // Its thread in Ambient shows what was asked; what was said before it is for its run only.
    expect(await lastMessage()).toMatch(/\(in Engineering › anomalies\): which is right\?$/);
    const drain = (await hostCall(host, "POST", `/v1/host/routines/${bot}/runs`)).json as { run: { id: string }; resume: { message: string } };
    const last = drain.resume.message;
    expect(last).toContain("The thread so far (oldest first):\n- Klaus Example: Weihnachtsgeschenke: please check the list\n- you: I counted 96 rows.\n- Sonja Example: the total is 35, the list has 60");
    expect(last).not.toContain("which is right?\n\n- ");
    await hostCall(host, "POST", `/v1/host/runs/${drain.run.id}`, { status: "succeeded", summary: "" });
    await s.folders.teams!.idle();
  });

  const inChannel = (id: string, said: string, channel: string, over: Record<string, unknown> = {}) =>
    activity({ id, text: `<at>Chatty</at> ${said}`, timestamp: "2026-11-24T09:00:00Z", conversation: { id: `19:${channel}@thread.tacv2`, conversationType: "channel", tenantId: TENANT }, entities: [{ type: "mention", mentioned: { id: `28:${BOT_APP}` } }], channelData: { tenant: { id: TENANT }, team: { id: "19:team@thread.tacv2", name: "Engineering", ...over }, channel: { id: `19:${channel}@thread.tacv2`, name: channel } } });
  const lastMessage = async () => ((await call("GET", `/v1/app/routines/${bot}/thread`)).json.messages as { author: string | null; text: string }[]).filter((m) => m.author === "Teams").at(-1)!.text;
  const startRun = async () => (await hostCall(host, "POST", `/v1/host/routines/${bot}/runs`)).json as { run: { id: string }; runToken: string; resume: { message: string } };
  const endRun = async (id: string) => {
    await hostCall(host, "POST", `/v1/host/runs/${id}`, { status: "succeeded", summary: "" });
    await s.folders.teams!.idle();
  };

  it("tagged at the top of a channel, gets its last messages (cards too), and reads further back with read_channel", async () => {
    // Teams doesn't always say the team's Entra group with a message: then it's asked for.
    await send(inChannel("top-ops", "what do we do about these alerts?", "ops"));
    expect(await lastMessage()).toMatch(/\(in Engineering › ops\): what do we do about these alerts\?$/);
    const start = await startRun();
    const message = start.resume.message;
    expect(message).toContain("(in Engineering › ops): what do we do about these alerts?\n\nLast said in this channel before that");
    expect(message).toContain("- 2026-11-24 08:00 Acme Alerts (app): 🔴 Disk full\n  Host: db-1");
    expect(message).not.toContain("Open");
    expect(message).not.toContain("systemEventMessage");

    const mcp = await mcpClient(`${s.origin}/mcp`, start.runToken);
    const read = async (args: Record<string, unknown> = {}) => (await mcp.callTool({ name: "read_channel", arguments: args })) as { isError?: boolean };
    // Today: the old report too, because someone answered it today; its thread opens by id.
    const today = text(await read({ since: "2026-11-24" }));
    expect(today).toContain("Engineering › ops, oldest first");
    expect(today).toContain("- 2026-11-10 08:00 [m-old] (1 reply, last 2026-11-24 07:00) Klaus Example: Monthly report");
    expect(today).toContain("[m-card] Acme Alerts (app): 🔴 Disk full");
    expect(today).not.toContain("is this bad?");
    // Further back is on Graph's next page.
    const both = text(await read({ since: "2026-11-23" }));
    expect(both).toContain("[m-person] Sonja Example: is this bad?");
    expect(both).not.toContain("never mind");
    expect(text(await read({ channel: "anomalies" }))).toContain("only read a channel you were just asked in");
    await mcp.close();
    await endRun(start.run.id);
  });

  it("opens a message's thread with read_channel", async () => {
    await send(inChannel("top-anomalies", "and the list?", "chan", { aadGroupId: "group-1" }));
    const start = await startRun();
    const mcp = await mcpClient(`${s.origin}/mcp`, start.runToken);
    const out = text(await mcp.callTool({ name: "read_channel", arguments: { thread: "root-9" } }));
    expect(out).toMatch(/Klaus Example: Weihnachtsgeschenke[\s\S]*you: I counted 96 rows\.[\s\S]*Sonja Example: the total is 35/);
    await mcp.close();
    await endRun(start.run.id);
  });

  it("a channel Teams won't let it read: it's told, with what to do about it", async () => {
    await send(inChannel("top-closed", "and these?", "closed", { aadGroupId: "group-1" }));
    const start = await startRun();
    expect(start.resume.message).toContain("in the channel couldn't be read: Teams hasn't allowed you to read this team's messages: an owner of the team removes your app");
    await endRun(start.run.id);
  });

  describe("as a colleague in a thread", () => {
    const channelData = { tenant: { id: TENANT }, team: { id: "19:team@thread.tacv2", name: "Engineering", aadGroupId: "group-1" }, channel: { id: "19:chan@thread.tacv2", name: "anomalies" } };
    const conversation = (root: string) => ({ id: `19:chan@thread.tacv2;messageid=${root}`, conversationType: "channel", tenantId: TENANT });
    const mention = { type: "mention", mentioned: { id: `28:${BOT_APP}` }, text: "<at>Chatty</at>" };
    const said = async () => ((await call("GET", `/v1/app/routines/${bot}/thread`)).json.messages as { author: string | null; text: string }[]).filter((m) => m.author === "Teams").map((m) => m.text);
    const run = async () => (await hostCall(host, "POST", `/v1/host/routines/${bot}/runs`)).json as { run: { id: string }; resume: { message: string } };
    const end = async (id: string, summary: string) => {
      await hostCall(host, "POST", `/v1/host/runs/${id}`, { status: "succeeded", summary, sessionId: "co-t" });
      await s.folders.teams!.idle();
    };

    it("a long thread: its first message and its newest; a name Teams split is one name", async () => {
      threads["root-81"] = [
        inThread("root-81", "2026-11-25T07:00:00Z", "k", "the topic"),
        ...Array.from({ length: 80 }, (_, i) => inThread(`x${i + 1}`, new Date(Date.parse("2026-11-25T08:00:00Z") + i * 60_000).toISOString(), "k", `line ${i + 1}`)),
        inThread("x81", "2026-11-25T10:00:00Z", "k", '<at id="0">Lena</at>&nbsp;<at id="1">Vogel</at> look', { mentions: [0, 1].map((id) => ({ id, mentioned: { user: { id: LENA } } })) }),
      ];
      await send(activity({ id: "co-1", text: "<at>Chatty</at> sum it up", conversation: conversation("root-81"), entities: [mention], channelData }));
      const start = await run();
      expect(start.resume.message).toContain("- Klaus Example: the topic\n(");
      expect(start.resume.message).toContain("in between left out");
      expect(start.resume.message).toContain("- Klaus Example: line 80\n- Klaus Example: @Lena Vogel look");
      expect(start.resume.message).not.toContain("line 30\n");
      await end(start.run.id, "Summed up.");
    });

    it("hears whoever asked it go on without a mention; leaves people alone who talk to each other", async () => {
      threads["root-82"] = [inThread("root-82", "2026-11-25T08:00:00Z", LENA, '<at id="0">Chatty</at> what broke?', askedIt)];
      await send(activity({ id: "root-82", text: "<at>Chatty</at> what broke?", conversation: { ...conversation("x"), id: "19:chan@thread.tacv2" }, entities: [mention], channelData }));
      await end((await run()).run.id, "The export.");
      threads["root-82"].push(inThread("a1", "2026-11-25T08:01:00Z", "bot", "The export."));
      const count = (await said()).length;
      sent = [];
      const reply = (id: string, text: string, over: Partial<Activity> = {}) => send(activity({ id, text, timestamp: "2026-11-25T08:05:00Z", conversation: conversation("root-82"), channelData, ...over }));
      // Someone who never asked it; someone mentioned; another bot; a thread it isn't in.
      await reply("co-2", "I'll fix it", { from: { id: "29:klaus", name: "Klaus Example", aadObjectId: "k" } });
      await reply("co-3", "<at>Klaus</at> can you?", { entities: [{ type: "mention", mentioned: { id: "29:klaus" }, text: "<at>Klaus</at>" }] });
      await reply("co-4", "beep", { from: { id: "28:other", name: "Other", aadObjectId: LENA } });
      await reply("co-5", "hm", { conversation: conversation("root-83") });
      expect(await said()).toHaveLength(count);
      expect(sent).toEqual([]);
      await reply("co-6", "and since when?");
      expect((await said()).at(-1)).toMatch(/\(in a thread you're in, in Engineering › anomalies\): and since when\?$/);
      const start = await run();
      expect(start.resume.message).toContain("They didn't mention you");
      await end(start.run.id, "Since 03:10.");
      expect(sent.map((x) => x.body.text)).toEqual(["Since 03:10."]);
      await reply("co-7", "thanks!");
      await end((await run()).run.id, "NO_ANSWER_NEEDED");
      expect(sent).toHaveLength(1);
      // Someone else spoke since: theirs to go on with, not the bot's.
      threads["root-82"].push(inThread("a2", "2026-11-25T08:04:00Z", "k", "I'll fix it"));
      const now = (await said()).length;
      await reply("co-8", "great");
      expect(await said()).toHaveLength(now);
    });
  });

  it("gets its face as a new version of its app, and only at Teams' size", async () => {
    const { defaultColorIcon } = await import("../src/bots/teams-package.ts");
    const put = async (png: Buffer) => {
      const url = `${s.origin}/v1/app/routines/${bot}/teams/icon`;
      return (await fetch(url, { method: "PUT", headers: { ...(await appHeaders(lena.access_token, "PUT", url)), "content-type": "image/png" }, body: new Uint8Array(png) })).status;
    };
    const small = Buffer.from(defaultColorIcon());
    small.writeUInt32BE(64, 16);
    expect(await put(small)).toBe(400);
    const before = seen.length;
    const face = Buffer.from(defaultColorIcon());
    face.writeUInt8(face.readUInt8(face.length - 20) ^ 1, face.length - 20); // another face than the default tile
    expect(await put(face)).toBe(204);
    expect(JSON.parse(published!.get("manifest.json")!.toString())).toMatchObject({ version: "1.0.2" });
    // Its Azure Bot gets the new face too, under a new link (Teams caches by link).
    const patch = seen.slice(before).filter((c) => c.method === "PATCH" && /\/botServices\//.test(c.url));
    expect(patch).toHaveLength(1);
    const props = (JSON.parse(String(patch[0]!.body)) as { properties: { iconUrl: string; endpoint: string; msaAppId: string } }).properties;
    expect(props).toMatchObject({ msaAppId: BOT_APP });
    expect(new URL(props.endpoint).pathname).toBe(hook);
    const served = await fetch(`${s.origin}${new URL(props.iconUrl).pathname}`);
    expect(Buffer.from(await served.arrayBuffer()).equals(face)).toBe(true);
    // Asked again: the same face, nothing sent.
    const again = seen.length;
    expect((await call("POST", `/v1/app/routines/${bot}/teams`)).status).toBe(200);
    expect(seen.slice(again).filter((c) => c.method === "PATCH")).toHaveLength(0);
  });

  it("a team's bot: everyone in the company can ask it by default; a guest only once picked", async () => {
    // The choice as a team's bot has it (askers.test.ts), on this bot's app.
    const choice = vi.spyOn(s.folders.askers!, "get").mockResolvedValue({ mode: "everyone", people: [] });
    const fromTeams = async () => ((await call("GET", `/v1/app/routines/${bot}/thread`)).json.messages as { author: string | null; text: string }[]).filter((m) => m.author === "Teams").length;
    const before = await fromTeams();
    sent = [];
    await send(activity({ from: { id: "29:max", name: "Max", aadObjectId: STRANGER }, conversation: { id: "a:dm-max2", conversationType: "personal", tenantId: TENANT }, text: "what broke?" }));
    expect(await fromTeams()).toBe(before + 1);
    const guest = { from: { id: "29:guest", name: "Gus", aadObjectId: "guest-oid" }, conversation: { id: "a:dm-gus", conversationType: "personal", tenantId: TENANT } };
    await send(activity({ ...guest, text: "hi" }));
    expect(await fromTeams()).toBe(before + 1);
    expect(String(sent.at(-1)!.body.text)).toContain("only take instructions from Lena Vogel");
    choice.mockResolvedValue({ mode: "everyone", people: [{ via: "teams", id: "guest-oid", name: "Gus" }] });
    await send(activity({ ...guest, text: "now?" }));
    expect(await fromTeams()).toBe(before + 2);
    choice.mockRestore();
  });

  // Where a person's own bot writes to them first (docs/bots.md, "Where a bot writes to you").
  describe("writes to its owner first in Teams, once they chose it", () => {
    const pushes: { url?: string; title: string }[] = [];
    const reach = () => s.folders.botReach! as unknown as { appSeen: Map<string, number>; last: Map<string, Promise<unknown>> };
    /** Its thread isn't open in the app (these tests read it now and then). */
    const appClosed = () => reach().appSeen.clear();
    const begin = async () => (await hostCall(host, "POST", `/v1/host/routines/${bot}/runs`)).json as { run: { id: string }; runToken: string };
    const end = async (run: string, summary: string, status = "succeeded") => {
      expect((await hostCall(host, "POST", `/v1/host/runs/${run}`, { status, summary })).status).toBe(204);
      await quiet();
    };
    /** What goes out after an answer to the runner isn't waited for: give it a moment. */
    const quiet = async () => {
      await new Promise((r) => setTimeout(r, 150));
      await s.folders.teams!.idle();
      await Promise.all(reach().last.values());
    };
    const said = () => sent.map((m) => ({ conv: m.conv, text: m.body.text }));
    const cards = () => sent.filter((m) => m.body.attachments).map((m) => ({ conv: m.conv, card: JSON.stringify(m.body.attachments) }));
    let real: unknown;

    beforeAll(async () => {
      // Whatever the tests before left waiting is answered first.
      await end((await begin()).run.id, "Done.");
      real = s.notifier;
      const spy = async (_uid: string, m: { url?: string; title: string }) => void pushes.push(m);
      if (s.notifier) vi.spyOn(s.notifier, "notify").mockImplementation(spy as never);
    });
    afterAll(() => void vi.restoreAllMocks());

    it("is the app until then: a run of its own says nothing in Teams", async () => {
      expect(real, "the tests' gateway sends pushes").toBeTruthy();
      appClosed();
      expect((await call("GET", `/v1/app/routines/${bot}/reach`)).json).toEqual({ reach: "app", channels: [{ kind: "teams", to: "Lena Vogel" }], personal: true });
      sent = [];
      const r = await begin();
      expect(JSON.stringify(r)).not.toContain("as a direct message from you in Teams");
      await end(r.run.id, "Morning: two invoices came in.");
      expect(sent).toEqual([]);
    });

    it("a result of its own goes to the direct chat, said once, and the bot is told so", async () => {
      expect(await call("PUT", `/v1/app/routines/${bot}/reach`, { reach: "slack" })).toMatchObject({ status: 400 });
      expect((await call("PUT", `/v1/app/routines/${bot}/reach`, { reach: "teams" })).json).toMatchObject({ reach: "teams" });
      appClosed();
      sent = [];
      pushes.length = 0;
      const r = await begin();
      expect(JSON.stringify(r)).toContain("as a direct message from you in Teams");
      // Said while it works, then again as its result.
      expect((await hostCall(r.runToken, "POST", "/v1/bot/reply", { text: "Tuesday: **three** invoices came in." })).status).toBeLessThan(300);
      await quiet();
      await end(r.run.id, "Tuesday: **three** invoices came in.");
      expect(said()).toEqual([{ conv: "a:dm-lena", text: "Tuesday: **three** invoices came in." }]);
      expect(pushes).toEqual([]);
      const thread = (await call("GET", `/v1/app/routines/${bot}/thread`)).json.messages as { text: string }[];
      expect(thread.some((m) => m.text.includes("three"))).toBe(true);
    });

    it("an answer goes back where it was asked, and only there", async () => {
      // In the app.
      appClosed();
      sent = [];
      await call("POST", `/v1/app/routines/${bot}/thread`, { text: "how many this month?" });
      await end((await begin()).run.id, "Eleven this month.");
      expect(sent).toEqual([]);
      // In Teams: once, not again as news.
      await send(activity({ text: "and last month?" }));
      await end((await begin()).run.id, "Nine last month.");
      expect(said()).toEqual([{ conv: "a:dm-lena", text: "Nine last month." }]);
      // In a channel: there, and not in the direct chat too.
      sent = [];
      await send(activity({ id: "root-77", text: "<at>Chatty</at> and this year?", conversation: { id: "19:chan@thread.tacv2", conversationType: "channel", tenantId: TENANT }, entities: [{ type: "mention", mentioned: { id: `28:${BOT_APP}` } }], channelData: { tenant: { id: TENANT }, team: { id: "19:team@thread.tacv2", name: "Engineering" }, channel: { id: "19:chan@thread.tacv2", name: "anomalies" } } }));
      await end((await begin()).run.id, "Ninety this year.");
      expect(said()).toEqual([{ conv: "19:chan@thread.tacv2;messageid=root-77", text: "Ninety this year." }]);
    });

    it("a question of its own is a card there, without a push; answered in the app, the card says so", async () => {
      appClosed();
      sent = [];
      updated = [];
      pushes.length = 0;
      const r = await begin();
      const q = String((await hostCall(r.runToken, "POST", "/v1/bot/ask", { question: "Pay the invoice today?", choices: ["Yes", "Tomorrow"], details: `From the printer. ${"x".repeat(1_600)}` })).json.id);
      await vi.waitFor(() => expect(cards()).toHaveLength(1), { timeout: 5_000 });
      await quiet();
      expect(cards()[0]!.conv).toBe("a:dm-lena");
      expect(cards()[0]!.card).toContain("Pay the invoice today?");
      expect(cards()[0]!.card).toContain("the rest is in my thread in Ambient");
      expect(pushes).toEqual([]);
      const cardId = `msg-${sent.length}`;
      expect((await call("POST", `/v1/app/routines/${bot}/thread`, { text: "Tomorrow", question: q })).status).toBe(200);
      await quiet();
      expect(updated).toHaveLength(1);
      expect(updated[0]).toMatchObject({ conv: "a:dm-lena", id: cardId });
      expect(JSON.stringify(updated[0]!.body)).toContain("✓ Tomorrow");
      // Its result after an answer is still its own work.
      appClosed();
      sent = [];
      await end(r.run.id, "Planned for tomorrow.");
      expect(said()).toEqual([{ conv: "a:dm-lena", text: "Planned for tomorrow." }]);
    });

    it("a click there answers it; a run asked there asks once", async () => {
      appClosed();
      sent = [];
      updated = [];
      await send(activity({ text: "anything to approve?" }));
      const r = await begin();
      const q = String((await hostCall(r.runToken, "POST", "/v1/bot/ask", { question: "Send the reminder?", choices: ["Yes", "No"] })).json.id);
      await vi.waitFor(() => expect(cards().length).toBeGreaterThan(0), { timeout: 5_000 });
      // Brought to its owner after Ambient looked at it: the card is there already, so not again.
      await vi.waitFor(async () => expect(JSON.stringify((await call("GET", "/v1/app/ambient/chat?seen=0")).json)).toContain("Send the reminder?"), { timeout: 5_000 });
      await quiet();
      expect(cards()).toHaveLength(1);
      await send(activity({ value: { ambient: "answer", q, o: "Yes" }, replyToId: `msg-${sent.length}` }));
      expect((await hostCall(r.runToken, "GET", `/v1/bot/questions/${q}`)).json).toEqual({ answer: "Yes", author: "Lena Vogel" });
      await quiet();
      expect(updated).toHaveLength(1);
      sent = [];
      await end(r.run.id, "Reminder sent.");
      expect(said()).toEqual([{ conv: "a:dm-lena", text: "Reminder sent." }]);
    });

    it("a run that failed is said there instead of a push", async () => {
      appClosed();
      sent = [];
      pushes.length = 0;
      await end((await begin()).run.id, "The mail server didn't answer.", "failed");
      expect(said()).toEqual([{ conv: "a:dm-lena", text: "A run of mine failed:\n\nThe mail server didn't answer." }]);
      expect(pushes).toEqual([]);
    });

    it("its thread open in the app: a push, and Teams stays quiet", async () => {
      appClosed();
      await call("GET", `/v1/app/routines/${bot}/thread?seen=0`);
      expect(reach().appSeen.size).toBe(0);
      await call("GET", `/v1/app/routines/${bot}/thread`);
      sent = [];
      pushes.length = 0;
      await end((await begin()).run.id, "Friday: all paid.");
      expect(sent).toEqual([]);
      expect(pushes).toEqual([expect.objectContaining({ title: "Chatty", url: `ambient://routine/${bot}?thread=1` })]);
    });

    it("Teams refuses (its app was taken out of the chat): a push, and the app again until they write there", async () => {
      appClosed();
      sent = [];
      pushes.length = 0;
      gone = "a:dm-lena";
      await end((await begin()).run.id, "Saturday: nothing owed.");
      expect(sent).toEqual([]);
      expect(pushes).toHaveLength(1);
      gone = "";
      expect((await call("GET", `/v1/app/routines/${bot}/reach`)).json).toEqual({ reach: "app", channels: [], personal: true });
      expect(await call("PUT", `/v1/app/routines/${bot}/reach`, { reach: "teams" })).toMatchObject({ status: 400, json: { error: "not_connected" } });
      // Someone else's chat with it is never the one it writes in.
      await send(activity({ from: { id: "29:x", name: "Max", aadObjectId: STRANGER }, conversation: { id: "a:dm-max", conversationType: "personal", tenantId: TENANT }, text: "hello" }));
      expect((await call("GET", `/v1/app/routines/${bot}/reach`)).json).toMatchObject({ channels: [] });
      await send(activity({ text: "back again" }));
      await end((await begin()).run.id, "Welcome back.");
      expect((await call("GET", `/v1/app/routines/${bot}/reach`)).json).toMatchObject({ reach: "teams", channels: [{ kind: "teams", to: "Lena Vogel" }] });
    });

    it("is chosen from the person's AI too, and only for a bot of their own", async () => {
      const pat = String((await call("POST", "/v1/app/pats", { label: "Claude 3" })).json.token);
      const mcp = await mcpClient(`${s.origin}/mcp`, pat);
      expect(text(await mcp.callTool({ name: "where_bot_writes", arguments: { bot } }))).toContain("writes first in Microsoft Teams, to Lena Vogel");
      expect(text(await mcp.callTool({ name: "where_bot_writes", arguments: { bot, reach: "app" } }))).toContain("writes first in the Ambient app.");
      await mcp.close();
      appClosed();
      sent = [];
      await end((await begin()).run.id, "Sunday: quiet.");
      expect(sent).toEqual([]);
      const team = { kind: "team" as const, teamId: s.teamId };
      expect(await s.folders.botReach!.view(team, bot)).toEqual({ reach: "app", channels: [], personal: false });
      await expect(s.folders.botReach!.set(team, { id: bot, name: "Chatty" }, "teams")).rejects.toMatchObject({ code: "team_bot" });
    });
  });

  it("is offered to Ambient's chat and bots as tools", async () => {
    const pat = String((await call("POST", "/v1/app/pats", { label: "Claude 2" })).json.token);
    const mcp = await mcpClient(`${s.origin}/mcp`, pat);
    const names = (await mcp.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["connect_teams", "teams_for_bot"]));
    const status = await mcp.callTool({ name: "connect_teams", arguments: { status: true } });
    expect(text(status)).toContain("Microsoft Teams is connected (by Heiko Admin");
    await mcp.close();
  });

  it("is taken out of Teams: its app, Azure Bot and app registration deleted", async () => {
    const out = await call("DELETE", `/v1/app/routines/${bot}/teams`);
    expect(out.status).toBe(204);
    const deletes = seen.filter((c) => c.method === "DELETE").map((c) => new URL(c.url).pathname);
    expect(deletes).toEqual(expect.arrayContaining(["/v1.0/appCatalogs/teamsApps/catalog-1", "/v1.0/applications/app-object-1"]));
    expect(deletes.some((p) => /\/botServices\/ambient-chatty-/.test(p))).toBe(true);
    expect((await call("GET", `/v1/app/routines/${bot}/teams`)).json).toMatchObject({ app: null });
  });
});

describe("Ambient itself in Teams", () => {
  let ambHook = "";
  it("is made like a bot's app, under its own name", async () => {
    const before = seen.length;
    const out = await call("POST", "/v1/app/teams/ambient", { name: "Acme Brain" });
    expect(out.status, JSON.stringify(out.json)).toBe(200);
    const botPut = seen.slice(before).filter((c) => c.method === "PUT" && /\/botServices\/ambient-acme-brain-[0-9a-f]{8}\?/.test(c.url)).at(-1)!;
    ambHook = new URL((JSON.parse(String(botPut.body)) as { properties: { endpoint: string } }).properties.endpoint).pathname;
    // Ambient's own words and mark, not a bot's ("takes instructions only from the person who added it").
    expect(JSON.parse(published!.get("manifest.json")!.toString())).toMatchObject({ name: { short: "Acme Brain", full: "Acme Brain (Ambient)" }, description: { short: "Your company's brain in Teams." } });
    expect(published!.get("color.png")!.equals(readFileSync(new URL("../assets/teams/ambient-color.png", import.meta.url)))).toBe(true);
    expect(published!.get("outline.png")!.equals(readFileSync(new URL("../assets/teams/ambient-outline.png", import.meta.url)))).toBe(true);
    expect((await call("GET", "/v1/app/teams/ambient")).json).toMatchObject({ tenant: true, app: { name: "Acme Brain", ready: true } });
  });

  it("takes a direct chat into the writer's own Amb chat and answers there; strangers are told", async () => {
    sent = [];
    expect(await send(activity({ text: "<p>what's waiting on me?</p>", conversation: { id: "a:amb-lena", conversationType: "personal", tenantId: TENANT } }), undefined, ambHook)).toBe(200);
    const chat = (await call("GET", "/v1/app/ambient/chat")).json as { messages: { role: string; text: string }[] };
    expect(chat.messages.some((m) => m.role === "user" && m.text.includes("what's waiting on me?"))).toBe(true);
    expect(sent.some((m) => m.conv === "a:amb-lena")).toBe(true);
    await send(activity({ from: { id: "29:max", name: "Max", aadObjectId: STRANGER }, text: "hi", conversation: { id: "a:amb-max", conversationType: "personal", tenantId: TENANT } }), undefined, ambHook);
    expect(String(sent.at(-1)!.body.text)).toContain("no Ambient account here has the email max@other.example");
    // A channel where Teams is connected for one person: no team brain to answer from.
    await send(activity({ text: "<at>Acme Brain</at> news?", conversation: { id: "19:chan@thread.tacv2", conversationType: "channel", tenantId: TENANT }, entities: [{ type: "mention", mentioned: { id: `28:${BOT_APP}` } }] }), undefined, ambHook);
    expect(String(sent.at(-1)!.body.text)).toContain("connected for one person");
  });

  it("asks a decision as a card, and a click files the answer", async () => {
    const { decisionCard } = await import("../src/bots/teams-apps.ts");
    const card = decisionCard("Chatty asks: ship it?", { decisionId: "dec1", choices: ["Yes", "No"] }) as { actions: { title: string; data: Record<string, string> }[] };
    expect(card.actions.map((a) => a.title)).toEqual(["Yes", "No", "Send"]);
    expect(card.actions[0]!.data).toMatchObject({ ambient: "decision", d: "dec1", o: "Yes" });
    // A click on a decision that doesn't exist: said, not swallowed.
    sent = [];
    updated = [];
    await send(activity({ value: { ambient: "decision", d: "nope", o: "Yes" }, replyToId: "card-1", conversation: { id: "a:amb-lena", conversationType: "personal", tenantId: TENANT } }), undefined, ambHook);
    expect(updated.length + sent.length).toBeGreaterThan(0);
    expect((await call("DELETE", "/v1/app/teams/ambient")).status).toBe(204);
  });

  it("goes with its owner's account, like their bots' apps: deleted at Microsoft, and the tenant forgotten", async () => {
    expect((await call("POST", "/v1/app/teams/ambient", { name: "Acme Brain" })).status).toBe(200);
    const from = seen.length;
    expect(await s.folders.teams!.leave({ kind: "user", uid: lena.user.uid })).toBe(true);
    const deletes = seen.slice(from).filter((c) => c.method === "DELETE").map((c) => new URL(c.url).pathname);
    expect(deletes.some((p) => p.startsWith("/v1.0/appCatalogs/teamsApps/"))).toBe(true);
    expect(deletes.some((p) => p.startsWith("/v1.0/applications/"))).toBe(true);
    expect((await call("GET", "/v1/app/teams/ambient")).json).toMatchObject({ tenant: false, app: null });
  });
});

describe("Ambient for a team in Teams", () => {
  const PAGE = "projects/website-relaunch";
  const mention = { type: "mention", mentioned: { id: `28:${BOT_APP}` } };
  /** Every correction note the team server has, as text. */
  const correctionNotes = () => {
    const dir = join(s.dataDir, "wiki", "corrections");
    try {
      return readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith(".md")).map((f) => readFileSync(join(dir, String(f)), "utf8"));
    } catch {
      return [];
    }
  };

  it("posts for the team in its channel, asks a page's owner with a card, and files the owner's click as their correction", async () => {
    await call("POST", "/v1/app/teams/join", { code: INVITE });
    await s.t.run(async (ctx) => {
      for (const m of await ctx.db.query("members").collect()) await ctx.db.patch(m._id, { role: "admin" });
    });
    // The company is connected for the team, and Ambient gets its app there.
    const state = new URL(String((await call("POST", "/v1/app/teams/connect?team=acme")).json.url)).searchParams.get("state")!;
    expect((await fetch(`${s.origin}/v1/teams/connected?code=good-code&state=${encodeURIComponent(state)}`)).status).toBe(200);
    const before = seen.length;
    const made = await call("POST", "/v1/app/teams/ambient?team=acme", {});
    expect(made.status, JSON.stringify(made.json)).toBe(200);
    const botPut = seen.slice(before).filter((c) => c.method === "PUT" && /\/botServices\/[^/?]+\?/.test(c.url)).at(-1)!;
    const hook = new URL((JSON.parse(String(botPut.body)) as { properties: { endpoint: string } }).properties.endpoint).pathname;

    // The team's loop works on a token for the team, made by an admin.
    const pat = String((await call("POST", "/v1/app/pats", { label: "Brain loops", team: "acme" })).json.token);
    const mcp = await mcpClient(`${s.origin}/t/acme/mcp`, pat);
    // Adding it and choosing its language in one call (adding again finds the app that's there): its
    // description in the catalog is German now, as a new version of the app.
    const definitions = () => seen.filter((c) => c.method === "POST" && c.url.endsWith("/appDefinitions")).length;
    const before2 = definitions();
    expect(text(await mcp.callTool({ name: "connect_teams", arguments: { team: "acme", ambient: "add", ambient_language: "de" } }))).toContain("[Open Ambient in Teams]");
    expect(definitions()).toBe(before2 + 1);
    expect(JSON.parse(published!.get("manifest.json")!.toString())).toMatchObject({ description: { short: "Das Brain deiner Firma in Teams." } });
    // Nothing changed: adding again publishes nothing.
    await mcp.callTool({ name: "connect_teams", arguments: { team: "acme", ambient: "add", ambient_language: "de" } });
    expect(definitions()).toBe(before2 + 1);
    const status = await mcp.callTool({ name: "connect_teams", arguments: { team: "acme", ambient: "status" } });
    expect(JSON.parse(text(status))).toMatchObject({ app: { name: "Ambient", language: "de", channel: null } });
    // Not mentioned in any channel yet: nowhere to post, and no one to find.
    expect(text(await mcp.callTool({ name: "teams_post", arguments: { team: "acme", text: "Morgenbericht" } }))).toContain("no channel to post in");

    // Mentioned once in the brain's channel: it's kept, with its Teams team.
    await send(activity({
      text: "<at>Ambient</at> hallo",
      conversation: { id: "19:brain@thread.tacv2;messageid=m1", conversationType: "channel", tenantId: TENANT },
      channelData: { tenant: { id: TENANT }, team: { id: "19:team@thread.tacv2", name: "ALEAS nAIxt" }, channel: { id: "19:brain@thread.tacv2", name: "Brain Updates" } },
      entities: [mention],
    }), undefined, hook);
    sent = [];
    expect(text(await mcp.callTool({ name: "teams_post", arguments: { team: "acme", text: "**Morgenbericht**: alles ruhig." } }))).toBe("Posted in Brain Updates.");
    expect(sent).toEqual([expect.objectContaining({ conv: "19:brain@thread.tacv2", body: expect.objectContaining({ text: "**Morgenbericht**: alles ruhig." }) })]);

    // A correction waits for Lena on a page of the team wiki.
    const file = join(s.dataDir, "wiki", `${PAGE}.md`);
    writeFileSync(file, `${readFileSync(file, "utf8")}\n## Open questions\n- Ben Weber says the threshold is 25 seats (correction of 2026-12-01); pricing.pdf says 20 seats. Lena Vogel to decide.\n`);
    s.teamWiki.reload();
    sent = [];
    const asked = await mcp.callTool({ name: "teams_ask_owner", arguments: { team: "acme", ref: PAGE, corrector: "Ben Weber", date: "2026-12-01", message: "Ben sagt 25 Plätze, das PDF sagt 20.", page_url: "https://dev.azure.com/acme/wiki?path=/projects/website-relaunch.md" } });
    expect(text(asked)).toBe("Lena Vogel got the question in Teams.");
    const card = sent.at(-1)!;
    expect(card.conv).toBe("a:dm-29:lena");
    const content = (card.body.attachments as { content: { body: { text: string }[]; actions: { title: string; data?: Record<string, string> }[] } }[])[0]!.content;
    expect(content.body.map((b) => b.text)).toEqual(["Korrektur wartet auf dich: Website relaunch", "Ben sagt 25 Plätze, das PDF sagt 20."]);
    expect(content.actions.map((a) => a.title)).toEqual(["Ben hat recht", "Das Dokument stimmt", "Seite öffnen"]);
    // Only what the page says is asked: another date isn't a question there.
    expect(text(await mcp.callTool({ name: "teams_ask_owner", arguments: { team: "acme", ref: PAGE, corrector: "Ben Weber", date: "2026-12-02" } }))).toContain("no open question");

    // Lena clicks "Ben hat recht": her own correction, and the card says it's done.
    updated = [];
    await send(activity({ value: content.actions[0]!.data, replyToId: "card-9", conversation: { id: "a:dm-29:lena", conversationType: "personal", tenantId: TENANT } }), undefined, hook);
    expect(String(updated.at(-1)?.body.text)).toContain("Erledigt: Du hast die Korrektur von Ben Weber bestätigt");
    const notes = correctionNotes();
    expect(notes.some((n) => n.includes("Lena Vogel decides for this page") && n.includes("Ben Weber is right"))).toBe(true);
    // A second click on the same card: already answered, nothing filed again.
    await send(activity({ value: content.actions[0]!.data, replyToId: "card-9", conversation: { id: "a:dm-29:lena", conversationType: "personal", tenantId: TENANT } }), undefined, hook);
    expect(String(updated.at(-1)?.body.text)).toBe("Diese Frage ist schon beantwortet.");
    expect(correctionNotes().length).toBe(notes.length);
    await mcp.close();
  });
});

// Pinned for the channel refactor (team wiki product/architecture.md, "Channels"): what Teams hands
// a team's Amb (who, which conversation, the text, the thread) and every message sent after. Runs
// after "Ambient for a team in Teams", which made the team's Ambient app (in German).
describe("pinned: a team's Ambient in a Teams channel", () => {
  let ambHook = "";
  let teamId = "";
  const asked: unknown[][] = [];
  const norm = (v: unknown) => JSON.parse(JSON.stringify(v).replaceAll(teamId, "<team>").replaceAll(lena.user.uid, "<lena>")) as unknown;
  const mention = { type: "mention", mentioned: { id: `28:${BOT_APP}` } };
  const channelData = { tenant: { id: TENANT }, team: { id: "19:team@thread.tacv2", name: "ALEAS nAIxt", aadGroupId: "group-1" }, channel: { id: "19:brain@thread.tacv2", name: "Brain Updates" } };

  beforeAll(async () => {
    const botPut = seen.filter((c) => c.method === "PUT" && /\/botServices\/[^/?]+\?/.test(c.url)).at(-1)!;
    ambHook = new URL((JSON.parse(String(botPut.body)) as { properties: { endpoint: string } }).properties.endpoint).pathname;
    teamId = String(await s.t.run(async (ctx) => (await ctx.db.query("teams").first())!._id));
  });

  const answerWith = (answer: () => Promise<{ text: string }>) => {
    asked.length = 0;
    sent = [];
    updated = [];
    return vi.spyOn(TeamAmb.prototype, "turn").mockImplementation(async (...args: unknown[]) => {
      asked.push(args);
      return answer();
    });
  };

  it("a mention in a thread: the team's Amb gets the asker, the thread's lane, the text and the thread so far; its answer goes into the thread", async () => {
    let during = -1;
    const spy = answerWith(async () => {
      during = (await s.t.run(async (ctx) => ctx.db.query("turns").collect())).length;
      return { text: "**Klaus** hat abgelehnt: [Seite](https://x.dev/p)." };
    });
    try {
      await send(activity({ id: "pin-now", text: "<at>Ambient</at> hast du <i>ihre</i> Antworten aufgenommen?", conversation: { id: "19:brain@thread.tacv2;messageid=root-9", conversationType: "channel", tenantId: TENANT }, entities: [mention], channelData }), undefined, ambHook);
      expect(norm(asked)).toMatchInlineSnapshot(`
        [
          [
            "<team>",
            {
              "name": "Lena Vogel",
              "uid": "<lena>",
            },
            "teams:19:brain@thread.tacv2;messageid=root-9",
            "hast du ihre Antworten aufgenommen?",
            [],
            [
              {
                "at": 1795420800000,
                "text": "Weihnachtsgeschenke: please check the list",
                "who": "Klaus Example",
              },
              {
                "at": 1795420860000,
                "text": "I counted 96 rows.",
                "who": "you",
              },
              {
                "at": 1795420920000,
                "text": "the total is 35, the list has 60",
                "who": "Sonja Example",
              },
              {
                "at": 1795420980000,
                "text": "@you which is right?",
                "who": "Lena Vogel",
              },
            ],
          ],
        ]
      `);
      expect({ sent, updated }).toMatchInlineSnapshot(`
        {
          "sent": [
            {
              "body": {
                "text": "**Klaus** hat abgelehnt: [Seite](https://x.dev/p).",
                "textFormat": "markdown",
                "type": "message",
              },
              "conv": "19:brain@thread.tacv2;messageid=root-9",
            },
          ],
          "updated": [],
        }
      `);
      // Written down while it ran (a restart answers it after all), gone once answered.
      expect(during).toBe(1);
      expect((await s.t.run(async (ctx) => ctx.db.query("turns").collect())).length).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it("a mention whose thread Graph won't give: the Amb is told it couldn't be read, and why (2026-12-14: it got an empty thread)", async () => {
    const spy = answerWith(async () => ({ text: "Welche Antworten meinst du?" }));
    try {
      await send(activity({ id: "now-2", text: "<at>Ambient</at> hast du die Antworten aufgenommen?", conversation: { id: "19:brain@thread.tacv2;messageid=root-gone", conversationType: "channel", tenantId: TENANT }, entities: [mention], channelData }), undefined, ambHook);
      expect(norm(asked)).toMatchInlineSnapshot(`
        [
          [
            "<team>",
            {
              "name": "Lena Vogel",
              "uid": "<lena>",
            },
            "teams:19:brain@thread.tacv2;messageid=root-gone",
            "hast du die Antworten aufgenommen?",
            [],
            [],
            "

        (What was said before this in the thread couldn't be read: Microsoft refused it (401 InvalidAuthenticationToken). If the message refers to it, say that you can't see it and why, rather than guessing.)",
            true,
          ],
        ]
      `);
    } finally {
      spy.mockRestore();
    }
  });

  it("a mention at the top of a channel: its own thread, nothing before it", async () => {
    const spy = answerWith(async () => ({ text: "Nichts Neues." }));
    try {
      await send(activity({ id: "top-1", text: "<at>Ambient</at> was gibt's Neues?", conversation: { id: "19:brain@thread.tacv2", conversationType: "channel", tenantId: TENANT }, entities: [mention], channelData }), undefined, ambHook);
      expect(norm(asked)).toMatchInlineSnapshot(`
        [
          [
            "<team>",
            {
              "name": "Lena Vogel",
              "uid": "<lena>",
            },
            "teams:19:brain@thread.tacv2;messageid=top-1",
            "was gibt's Neues?",
            [],
            [],
          ],
        ]
      `);
      expect({ sent, updated }).toMatchInlineSnapshot(`
        {
          "sent": [
            {
              "body": {
                "text": "Nichts Neues.",
                "textFormat": "markdown",
                "type": "message",
              },
              "conv": "19:brain@thread.tacv2;messageid=top-1",
            },
          ],
          "updated": [],
        }
      `);
    } finally {
      spy.mockRestore();
    }
  });

  it("a reply that mentions nobody: answered when it goes on with it, silent when it has nothing to say", async () => {
    let answer = "Seit 03:10.";
    const spy = answerWith(async () => ({ text: answer }));
    const known = vi.spyOn(TeamAmb.prototype, "inThread").mockImplementation(async (_t, c) => c.endsWith("messageid=root-84"));
    try {
      threads["root-84"] = [inThread("root-84", "2026-11-25T08:00:00Z", LENA, '<at id="0">Ambient</at> was ist kaputt?', askedIt), inThread("a1", "2026-11-25T08:01:00Z", "bot", "Der Export.")];
      const reply = (id: string, text: string, over: Partial<Activity> = {}) => send(activity({ id, text, timestamp: "2026-11-25T08:05:00Z", conversation: { id: "19:brain@thread.tacv2;messageid=root-84", conversationType: "channel", tenantId: TENANT }, channelData, ...over }), undefined, ambHook);
      await reply("amb-f1", "seit wann?");
      expect(asked).toHaveLength(1);
      expect(asked[0]![3]).toBe("seit wann?");
      expect(String(asked[0]![6])).toContain("They didn't mention you");
      expect(sent.map((x) => x.body.text)).toEqual(["Seit 03:10."]);
      answer = "NO_ANSWER_NEEDED";
      await reply("amb-f2", "danke");
      expect(asked).toHaveLength(2);
      expect(sent).toHaveLength(1);
      await reply("amb-f3", "ok", { from: { id: "29:klaus", name: "Klaus Example", aadObjectId: "k" } });
      expect(asked).toHaveLength(2);
      expect(sent).toHaveLength(1);
    } finally {
      known.mockRestore();
      spy.mockRestore();
    }
  });

  it("an answer that fails is said in the thread, in the app's language", async () => {
    const spy = answerWith(async () => {
      throw new Error("the computer is offline");
    });
    try {
      await send(activity({ id: "now-3", text: "<at>Ambient</at> hallo?", conversation: { id: "19:brain@thread.tacv2;messageid=root-9", conversationType: "channel", tenantId: TENANT }, entities: [mention], channelData }), undefined, ambHook);
      expect({ sent, updated }).toMatchInlineSnapshot(`
        {
          "sent": [
            {
              "body": {
                "text": "Das hat gerade nicht geklappt (the computer is offline).",
                "textFormat": "markdown",
                "type": "message",
              },
              "conv": "19:brain@thread.tacv2;messageid=root-9",
            },
          ],
          "updated": [],
        }
      `);
    } finally {
      spy.mockRestore();
    }
  });

  it("a turn a restart left unanswered: answered again and posted in its thread", async () => {
    const spy = answerWith(async () => ({ text: "Sorry, spät: ja." }));
    try {
      const owner = { kind: "team" as const, teamId };
      const conv = "19:brain@thread.tacv2;messageid=root-9";
      const payload = { teamId, asker: { uid: lena.user.uid, name: "Lena Vogel" }, conversation: `teams:${conv}`, text: "noch da?", thread: [{ who: "Max", text: "jemand?", at: 1795420990000 }], to: { teams: { serviceUrl: SERVICE, conv } } };
      await s.turns.enqueue(owner, "team-amb", payload);
      await s.t.run(async (ctx) => {
        for (const r of await ctx.db.query("turns").collect()) await ctx.db.patch(r._id, { createdAt: r.createdAt - 60_000 });
      });
      expect(await s.turns.recover()).toBe(1);
      expect(norm(asked)).toMatchInlineSnapshot(`
        [
          [
            "<team>",
            {
              "name": "Lena Vogel",
              "uid": "<lena>",
            },
            "teams:19:brain@thread.tacv2;messageid=root-9",
            "noch da?",
            [],
            [
              {
                "at": 1795420990000,
                "text": "jemand?",
                "who": "Max",
              },
            ],
          ],
        ]
      `);
      expect({ sent, updated }).toMatchInlineSnapshot(`
        {
          "sent": [
            {
              "body": {
                "text": "Sorry, spät: ja.",
                "textFormat": "markdown",
                "type": "message",
              },
              "conv": "19:brain@thread.tacv2;messageid=root-9",
            },
          ],
          "updated": [],
        }
      `);
      expect((await s.t.run(async (ctx) => ctx.db.query("turns").collect())).length).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it("Amb's decision as a card in the person's direct chat; a click files the answer and the card says so", async () => {
    // Lena's direct chat with it is her Teams door, and Amb reaches her there first.
    await send(activity({ id: "dm-pin", text: "hallo", conversation: { id: "a:amb-dp", conversationType: "personal", tenantId: TENANT } }), undefined, ambHook);
    // Only MCP sets a Slack or Teams reach today; the app's route takes app or imessage (REACH in amb-settings.ts).
    const pat = String((await call("POST", "/v1/app/pats", { label: "pin reach" })).json.token);
    const mcp = await mcpClient(`${s.origin}/mcp`, pat);
    expect(text(await mcp.callTool({ name: "ambient_settings", arguments: { reach: "teams" } }))).toContain("first in Microsoft Teams");
    sent = [];
    updated = [];
    // Out of the app's 90 seconds (an earlier test had Amb's chat open there), so Teams hears of it.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 120_000 });
    let d: { id: string };
    try {
      d = await s.decisions.propose(lena.user.uid, { routineId: bot, bot: "Chatty", settings: { enabled: false }, why: "It's noisy." });
      for (let i = 0; i < 50 && !sent.some((m) => m.conv === "a:amb-dp"); i++) await new Promise((r) => setTimeout(r, 20));
    } finally {
      vi.useRealTimers();
    }
    const ids = (v: unknown) => JSON.parse(JSON.stringify(v).replaceAll(String(d.id), "<decision>")) as unknown;
    expect(ids(sent)).toMatchInlineSnapshot(`
      [
        {
          "body": {
            "attachments": [
              {
                "content": {
                  "$schema": "http://adaptivecards.io/schemas/adaptive-card.json",
                  "actions": [
                    {
                      "data": {
                        "ambient": "decision",
                        "d": "<decision>",
                        "o": "Apply",
                        "q": "Should I change Chatty's settings (enabled)? It's noisy.

      {"enabled":false}",
                      },
                      "title": "Apply",
                      "type": "Action.Submit",
                    },
                    {
                      "data": {
                        "ambient": "decision",
                        "d": "<decision>",
                        "o": "Not now",
                        "q": "Should I change Chatty's settings (enabled)? It's noisy.

      {"enabled":false}",
                      },
                      "title": "Not now",
                      "type": "Action.Submit",
                    },
                    {
                      "data": {
                        "ambient": "decision",
                        "d": "<decision>",
                        "q": "Should I change Chatty's settings (enabled)? It's noisy.

      {"enabled":false}",
                      },
                      "title": "Send",
                      "type": "Action.Submit",
                    },
                  ],
                  "body": [
                    {
                      "text": "Should I change Chatty's settings (enabled)? It's noisy.

      {"enabled":false}",
                      "type": "TextBlock",
                      "wrap": true,
                    },
                    {
                      "id": "other",
                      "isMultiline": true,
                      "maxLength": 4000,
                      "placeholder": "Or write something else",
                      "type": "Input.Text",
                    },
                  ],
                  "type": "AdaptiveCard",
                  "version": "1.5",
                },
                "contentType": "application/vnd.microsoft.card.adaptive",
              },
            ],
            "summary": "Should I change Chatty's settings (enabled)? It's noisy.

      {"enabled":false}",
            "type": "message",
          },
          "conv": "a:amb-dp",
        },
      ]
    `);
    const card = (sent.find((m) => m.conv === "a:amb-dp")!.body.attachments as { content: { actions: { title: string; data?: Record<string, string> }[] } }[])[0]!.content;
    sent = [];
    await send(activity({ id: "click-pin", value: card.actions.find((a) => a.title === "Not now")!.data, replyToId: "card-pin", conversation: { id: "a:amb-dp", conversationType: "personal", tenantId: TENANT } }), undefined, ambHook);
    expect(ids({ sent, updated })).toMatchInlineSnapshot(`
      {
        "sent": [],
        "updated": [
          {
            "body": {
              "attachments": [
                {
                  "content": {
                    "$schema": "http://adaptivecards.io/schemas/adaptive-card.json",
                    "body": [
                      {
                        "text": "Should I change Chatty's settings (enabled)? It's noisy.

      {"enabled":false}",
                        "type": "TextBlock",
                        "weight": "Bolder",
                        "wrap": true,
                      },
                      {
                        "color": "Good",
                        "text": "✓ Not now",
                        "type": "TextBlock",
                        "wrap": true,
                      },
                      {
                        "isSubtle": true,
                        "size": "Small",
                        "text": "Answered by Lena Vogel",
                        "type": "TextBlock",
                        "wrap": true,
                      },
                    ],
                    "type": "AdaptiveCard",
                    "version": "1.5",
                  },
                  "contentType": "application/vnd.microsoft.card.adaptive",
                },
              ],
              "id": "card-pin",
              "type": "message",
            },
            "conv": "a:amb-dp",
            "id": "card-pin",
          },
        ],
      }
    `);
    expect((await s.decisions.list(lena.user.uid)).find((x) => x.id === d.id)).toBeUndefined();
    await mcp.callTool({ name: "ambient_settings", arguments: { reach: "app" } });
    await mcp.close();
  });

  it("says hello in a direct chat when it's added there", async () => {
    sent = [];
    await send(activity({ type: "conversationUpdate", conversation: { id: "a:amb-hello", conversationType: "personal", tenantId: TENANT }, membersAdded: [{ id: `28:${BOT_APP}` }] } as never), undefined, ambHook);
    expect(sent).toMatchInlineSnapshot(`
      [
        {
          "body": {
            "text": "Hallo, ich bin Ambient. Schreib mir hier wie in der Ambient-App: Es ist dieselbe Unterhaltung. In einem Channel erwähnst du mich, dann antworte ich aus dem Brain deines Teams.",
            "textFormat": "markdown",
            "type": "message",
          },
          "conv": "a:amb-hello",
        },
      ]
    `);
  });

  // Last here: its computer stays connected, and Amb's own chat would be answered there from then on.
  it("reads the channel it's answering in, on the team's computer, and only while it answers there", async () => {
    await s.t.mutation(s.internal.routines.staffAddHost, { team: "acme", name: "Team server", codeHash: createHash("sha256").update("host-setup:TEAM-READ").digest("hex"), expiresAt: Date.now() + 60_000 });
    const teamHost = String((await hostCall("", "POST", "/v1/host/setup", { code: "TEAM-READ", info })).json.token);
    await hostCall(teamHost, "POST", "/v1/host/sync", { info });
    const waiting = hostCall(teamHost, "GET", "/v1/host/ambient/next");
    await new Promise((r) => setTimeout(r, 100));
    const ops = { ...channelData, channel: { id: "19:ops@thread.tacv2", name: "ops" } };
    const sending = send(activity({ id: "top-read", text: "<at>Ambient</at> was ist mit diesen?", conversation: { id: "19:ops@thread.tacv2", conversationType: "channel", tenantId: TENANT }, entities: [mention], channelData: ops }), undefined, ambHook);
    const job = (await waiting).json as { id: string; text: string; token: string; ambient: string };
    expect(job.text).toContain("Acme Alerts (app): 🔴 Disk full");
    const mcp = await mcpClient(`${s.origin}${job.ambient}`, job.token);
    expect(text(await mcp.callTool({ name: "read_channel", arguments: { since: "2026-11-23" } }))).toContain("Sonja Example: is this bad?");
    await hostCall(teamHost, "POST", `/v1/host/ambient/${job.id}`, { text: "Platte voll." });
    await sending;
    expect(sent.at(-1)).toMatchObject({ conv: "19:ops@thread.tacv2;messageid=top-read", body: { text: "Platte voll." } });
    expect(((await mcp.callTool({ name: "read_channel", arguments: {} })) as { isError?: boolean }).isError).toBe(true);
    await mcp.close();
  });
});
