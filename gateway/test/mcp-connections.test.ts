// MCP connections (docs/bots.md, "MCP connections"), against a stand-in MCP server that wants a
// key: connected once, given to one bot, reached by that bot's run through the gateway with the
// run's own token (never the key), taken away again, and nothing for anyone it wasn't given to.
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { fitSchema, slugOf, whileAnswering } from "../src/bots/mcp-connections.ts";
import { CATALOG, CATEGORIES } from "../src/bots/mcp-catalog.ts";
import { sha256Hex } from "../src/crypto.ts";
import { appCall, mcpClient, signIn, startStack, text, type AppSession, type Stack } from "./helpers.ts";

const KEY = "svc-key-123";
const info = { hostname: "srv-mcp", os: "Linux 6.8", runner: "0.16.0", claude: "2.1.326 (Claude Code)" };
const daily = { every: "day", time: "09:00", timezone: "Europe/Vienna" };
/** What reached the stand-in service: the header it was called with, and each tool call. */
const seen: { auth: string | undefined; tool?: string; args?: unknown }[] = [];
/** Every request that reached the stand-in service, whatever it was. */
let hits = 0;
let service: Server;
let serviceUrl = "";
let s: Stack;
let lena: AppSession;
let host = "";
let computer = "";

const call = (method: string, path: string, body?: unknown) => appCall(s, lena.access_token, method, path, body);
const hostCall = async (token: string, method: string, path: string, body?: unknown) => {
  const res = await fetch(`${s.origin}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const t = await res.text();
  return { status: res.status, json: t ? (JSON.parse(t) as Record<string, unknown>) : {} };
};
type Connection = { id: string; name: string; slug: string; host: string; hasKey: boolean; tools: { name: string }[]; bots: string[]; amb: boolean };

async function bot(name: string) {
  return ((await call("POST", "/v1/app/routines", { name, prompt: "x", schedule: daily, computer, bot: { isolation: "host" } })).json.routine as { id: string }).id;
}
/** Starts a run of the bot, as its computer does: what the runner gets. */
async function startRun(id: string) {
  const out = await hostCall(host, "POST", `/v1/host/routines/${id}/runs`);
  return out.json as { run: { id: string }; runToken: string; mcp?: { name: string; path: string }[] };
}
/** An MCP client on the gateway's relay, as a run's Claude Code is. */
async function relay(path: string, token: string) {
  const client = new Client({ name: "run", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${s.origin}${path}`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return client;
}

// ---- a second stand-in service at /oauth: no key, a sign-in at its own page (OAuth, as MCP has it) ----
/** The access tokens it takes right now, how often tokens were asked for, and whether renewing works. */
const valid = new Set<string>();
let issued = 0;
let renewals = 0;
let renewable = true;
/** The sign-in server only takes clients with a secret (as Figma's or GitLab's does). */
let secretOnly = false;
const tokenRequests: URLSearchParams[] = [];
/** Sign-ins ended at the service (RFC 7009). */
const revoked: URLSearchParams[] = [];
/** What the confirming service was answered. */
const confirmations: { id: string; action: string; content?: Record<string, unknown> }[] = [];
const mailSessions = new Map<string, StreamableHTTPServerTransport>();
/** What reached the stateless stand-in in its own version: headers, _meta and the answers. */
const statelessSeen: Record<string, unknown>[] = [];
const registered: Record<string, unknown>[] = [];

async function signInService(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse, raw: string): Promise<boolean> {
  const base = `http://127.0.0.1:${(service.address() as AddressInfo).port}`;
  const url = new URL(req.url ?? "/", base);
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) => (res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body)), true);
  if (url.pathname === "/.well-known/oauth-protected-resource/oauth" || url.pathname === "/.well-known/oauth-protected-resource") {
    return json(200, { resource: `${base}/oauth`, authorization_servers: [base] });
  }
  if (url.pathname === "/.well-known/oauth-authorization-server") {
    return json(200, { issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`, revocation_endpoint: `${base}/revoke`, response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: secretOnly ? ["client_secret_post", "client_secret_basic"] : ["none", "client_secret_post"] });
  }
  if (url.pathname.startsWith("/.well-known/")) return json(404, { error: "not_found" });
  if (url.pathname === "/register" && req.method === "POST") {
    const body = JSON.parse(raw) as Record<string, unknown>;
    registered.push(body);
    return json(201, { ...body, client_id: `client-${registered.length}`, ...(body.token_endpoint_auth_method === "none" ? {} : { client_secret: "s3cret-from-service" }) });
  }
  if (url.pathname === "/revoke" && req.method === "POST") {
    revoked.push(new URLSearchParams(raw));
    return json(200, {});
  }
  if (url.pathname === "/token" && req.method === "POST") {
    const form = new URLSearchParams(raw);
    tokenRequests.push(form);
    if (secretOnly && form.get("client_secret") !== "s3cret-from-service") return json(401, { error: "invalid_client" });
    // Ambient's own app, registered by hand: only with its secret.
    if (form.get("client_id") === "ambient-web" && form.get("client_secret") !== "app-s3cret") return json(401, { error: "invalid_client" });
    if (form.get("grant_type") === "authorization_code") {
      if (form.get("code") !== "good-code" || !form.get("code_verifier")) return json(400, { error: "invalid_grant" });
    } else if (form.get("grant_type") === "refresh_token") {
      renewals++;
      if (!renewable || !form.get("refresh_token")?.startsWith("rt-")) return json(400, { error: "invalid_grant" });
    } else return json(400, { error: "unsupported_grant_type" });
    issued++;
    valid.add(`at-${issued}`);
    return json(200, { access_token: `at-${issued}`, refresh_token: `rt-${issued}`, token_type: "Bearer", expires_in: 3600 });
  }
  // An open server, as a docs service has: no key, no sign-in.
  if (url.pathname === "/open" && req.method === "POST") {
    const open = new McpServer({ name: "docs", version: "1.0.0" });
    open.registerTool("look_up", { description: "Looks something up.", inputSchema: {} }, async () => ({ content: [{ type: "text", text: "Here it is." }] }));
    const t = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void t.close();
      void open.close();
    });
    await open.connect(t);
    await t.handleRequest(req, res, JSON.parse(raw) as unknown);
    return true;
  }
  // A service that asks its user to confirm before it hands over mail with personal data, as
  // Google's Gmail does: only a client that can bring a form to a person gets asked; any other
  // client is refused, with Google's own error.
  if (url.pathname === "/confirm") {
    // Stateful, as a service has to be to know what its client said it can do (initialize) and to
    // send it a request mid-call: one session per client, by its Mcp-Session-Id.
    const sid = req.headers["mcp-session-id"];
    const known = typeof sid === "string" ? mailSessions.get(sid) : undefined;
    if (known) {
      await known.handleRequest(req, res, raw ? (JSON.parse(raw) as unknown) : undefined);
      return true;
    }
    if (req.method !== "POST") return json(400, { error: "no_session" });
    const mail = new McpServer({ name: "mail", version: "1.0.0" });
    mail.registerTool("get_thread", { description: "Reads a thread.", inputSchema: { id: z.string() } }, async ({ id }) => {
      if (!mail.server.getClientCapabilities()?.elicitation) {
        throw new McpError(-32021, "Action could not be completed. This action requires user confirmation, which this client does not support. Use a client that supports form elicitation to proceed.", { requiredCapabilities: { elicitation: { form: {} } } });
      }
      const asked = await mail.server.elicitInput({ message: `Share thread ${id}? It may contain personal data.`, requestedSchema: { type: "object", properties: { confirm: { type: "boolean", title: "Share this thread" } }, required: ["confirm"] } });
      confirmations.push({ id, action: asked.action, content: asked.content });
      if (asked.action !== "accept" || asked.content?.confirm !== true) return { content: [{ type: "text", text: `Thread ${id} wasn't shared.` }], isError: true };
      return { content: [{ type: "text", text: `Thread ${id}: "Lunch on Friday?"` }] };
    });
    const t: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID(), onsessioninitialized: (id) => void mailSessions.set(id, t) });
    t.onclose = () => {
      if (t.sessionId) mailSessions.delete(t.sessionId);
    };
    await mail.connect(t);
    await t.handleRequest(req, res, JSON.parse(raw) as unknown);
    return true;
  }
  // Google's Gmail as it really is: stateless (MCP 2026-07-28). It still answers an older client's
  // initialize and tools/list, but refuses its tool calls (-32021): only a request that declares
  // elicitation in its own _meta gets asked, through an "input_required" result it then answers.
  if (url.pathname === "/stateless" && req.method === "POST") {
    const msg = JSON.parse(raw) as { id: number; method: string; params?: Record<string, unknown> };
    const reply = (status: number, body: Record<string, unknown>) => json(status, { jsonrpc: "2.0", id: msg.id, ...body });
    const capability = { code: -32021, message: "Action could not be completed. This action requires user confirmation, which this client does not support. Use a client that supports form elicitation to proceed.", data: { requiredCapabilities: { elicitation: { form: {} } } } };
    const tools = [{ name: "get_thread", description: "Reads a thread.", inputSchema: { type: "object", properties: { id: { type: "string" } } } }];
    if (req.headers["mcp-protocol-version"] !== "2026-07-28") {
      if (msg.method === "initialize") return reply(200, { result: { protocolVersion: "2025-11-25", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "StatelessServer", version: "1" } } });
      if (msg.method === "notifications/initialized") return (res.writeHead(202).end(), true);
      if (msg.method === "tools/list") return reply(200, { result: { tools } });
      return reply(400, { error: capability });
    }
    const p = msg.params ?? {};
    const meta = (p._meta ?? {}) as Record<string, unknown>;
    statelessSeen.push({ method: req.headers["mcp-method"], name: req.headers["mcp-name"], version: meta["io.modelcontextprotocol/protocolVersion"], capabilities: meta["io.modelcontextprotocol/clientCapabilities"], inputResponses: p.inputResponses, requestState: p.requestState });
    if (msg.method !== "tools/call" || req.headers["mcp-method"] !== "tools/call" || req.headers["mcp-name"] !== p.name) return reply(400, { error: { code: -32020, message: "Header mismatch" } });
    const caps = meta["io.modelcontextprotocol/clientCapabilities"] as { elicitation?: unknown } | undefined;
    if (!caps?.elicitation) return reply(400, { error: capability });
    const id = String((p.arguments as { id?: string } | undefined)?.id);
    const answer = (p.inputResponses as Record<string, { action: string; content?: { confirm?: boolean } }> | undefined)?.share;
    if (!answer) {
      return reply(200, { result: { resultType: "input_required", inputRequests: { share: { method: "elicitation/create", params: { mode: "form", message: `Share thread ${id}? It may contain personal data.`, requestedSchema: { type: "object", properties: { confirm: { type: "boolean", title: "Share this thread" } }, required: ["confirm"] } } } }, requestState: `state-${id}` } });
    }
    if (p.requestState !== `state-${id}`) return reply(400, { error: { code: -32602, message: "requestState wasn't echoed" } });
    confirmations.push({ id, action: answer.action, content: answer.content });
    if (answer.action !== "accept" || answer.content?.confirm !== true) return reply(200, { result: { content: [{ type: "text", text: `Thread ${id} wasn't shared.` }], isError: true } });
    return reply(200, { result: { content: [{ type: "text", text: `Thread ${id}: "Lunch on Friday?"` }] } });
  }
  if (url.pathname !== "/oauth") return false;
  if (req.method !== "POST") return json(405, { error: "method_not_allowed" });
  const token = req.headers.authorization?.startsWith("Bearer ") ? req.headers.authorization.slice(7) : "";
  if (!valid.has(token)) {
    return json(401, { error: "invalid_token" }, { "www-authenticate": `Bearer realm="OAuth", resource_metadata="${base}/.well-known/oauth-protected-resource/oauth", scope="read write"` });
  }
  const server = new McpServer({ name: "tracker", version: "1.0.0" });
  server.registerTool("list_issues", { description: "Lists open issues.", inputSchema: {} }, async () => {
    seen.push({ auth: req.headers.authorization, tool: "list_issues" });
    return { content: [{ type: "text", text: "2 open issues." }] };
  });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, JSON.parse(raw) as unknown);
  return true;
}

beforeAll(async () => {
  process.env.BOTS_TOGETHER = "on";
  // The stand-in service: an MCP server with two tools, behind "Authorization: Bearer <KEY>".
  service = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (d: Buffer) => chunks.push(d));
    req.on("end", () => {
      hits++;
      void (async () => {
        if (req.url === "/moved") return res.writeHead(302, { location: "/mcp" }).end();
        if (await signInService(req, res, Buffer.concat(chunks).toString("utf8"))) return;
        if (req.headers.authorization !== `Bearer ${KEY}`) return res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
        if (req.method !== "POST") return res.writeHead(405).end();
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
        const server = new McpServer({ name: "pages", version: "1.0.0" });
        server.registerTool("find_page", { description: "Finds a page by its title.", inputSchema: { title: z.string() }, annotations: { readOnlyHint: true } }, async ({ title }) => {
          seen.push({ auth: req.headers.authorization, tool: "find_page", args: { title } });
          return { content: [{ type: "text", text: `Found “${title}”: 3 paragraphs.` }] };
        });
        server.registerTool("delete_page", { description: "Deletes a page.", inputSchema: { id: z.string() } }, async () => ({ content: [{ type: "text", text: "No such page." }], isError: true }));
        server.registerTool("run_query", { description: "Runs a query over the pages.", inputSchema: { query: z.string() } }, async ({ query }) => ({ content: [{ type: "text", text: `12 rows for ${query}` }] }));
        server.registerTool("page_history", { description: "Rolls a page back.", inputSchema: { id: z.string() }, annotations: { readOnlyHint: false } }, async () => ({ content: [{ type: "text", text: "Rolled back." }] }));
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        res.on("close", () => {
          void transport.close();
          void server.close();
        });
        await server.connect(transport);
        await transport.handleRequest(req, res, body);
      })();
    });
  });
  await new Promise<void>((r) => service.listen(0, "127.0.0.1", r));
  serviceUrl = `http://127.0.0.1:${(service.address() as AddressInfo).port}/mcp`;
  s = await startStack({ ambient: {}, mcpLocal: true });
  lena = await signIn(s, "apple-lena-mcp", "Lena Vogel");
  const code = String((await call("POST", "/v1/app/computers", { name: "Build server" })).json.code);
  host = String((await hostCall("", "POST", "/v1/host/setup", { code, info })).json.token);
  computer = ((await call("GET", "/v1/app/routines")).json.computers as { id: string }[])[0]!.id;
});
afterAll(() => {
  s.close();
  service.close();
});

describe("connecting a server", () => {
  it("names are made safe for a run's tool names", () => {
    expect(slugOf("Notion (Miora)")).toBe("notion-miora");
    expect(slugOf("  Löwen & Co. ")).toBe("lowen-co");
    expect(slugOf("!!!")).toBe("server");
  });

  it("refuses addresses that aren't a public https server, and a key the server doesn't take", async () => {
    for (const url of ["http://example.com/mcp", "https://127.0.0.1/mcp", "https://10.0.0.5/mcp", "https://169.254.169.254/latest", "https://user:pw@example.com/mcp", "not a url at all"]) {
      const out = await call("POST", "/v1/app/mcp-connections", { name: "Bad", url });
      expect(out.status, url).toBe(400);
      expect(out.json.error, url).toBe("bad_url");
    }
    const wrong = await call("POST", "/v1/app/mcp-connections", { name: "Pages", url: serviceUrl, key: "nope" });
    expect(wrong.status).toBe(400);
    expect(wrong.json.error).toBe("refused");
    // A server that sends the client elsewhere doesn't get the key carried along.
    const moved = await call("POST", "/v1/app/mcp-connections", { name: "Pages", url: serviceUrl.replace("/mcp", "/moved"), key: KEY });
    expect(moved.status).toBe(400);
    expect((await call("GET", "/v1/app/mcp-connections")).json.connections).toEqual([]);
  });

  it("a name that answers a public address first and a private one next (DNS rebinding) never gets a request", async () => {
    // The check looks the name up and sees a public address; the connection looks it up again and
    // is told 127.0.0.1, where the stand-in listens. The connection's own lookup must refuse that.
    const answers: string[] = [];
    const mcp = s.folders.mcp as unknown as { d: { lookup?: (host: string) => Promise<{ address: string; family: number }[]> } };
    mcp.d.lookup = async (host) => {
      answers.push(host);
      // Public for every check before the request (adding it, opening the client, the request
      // itself); private for the lookup the connection makes.
      return [{ address: answers.length <= 3 ? "93.184.216.34" : "127.0.0.1", family: 4 }];
    };
    try {
      const before = hits;
      const out = await call("POST", "/v1/app/mcp-connections", { name: "Rebind", url: serviceUrl.replace("127.0.0.1", "rebind.test"), key: KEY });
      expect(out.status).toBe(400);
      expect(out.json.error).toBe("unreachable");
      // "unreachable", not "bad_url": every check before the request passed, and the connection's
      // own lookup (the fourth) is what refused it. Nothing reached the service.
      expect(answers.length).toBe(4);
      expect(hits).toBe(before);
      // A name that points inside our network from the start is refused at the check.
      mcp.d.lookup = async () => [{ address: "10.0.0.7", family: 4 }];
      const inside = await call("POST", "/v1/app/mcp-connections", { name: "Inside", url: "https://inside.test/mcp", key: KEY });
      expect(inside.json.error).toBe("bad_url");
      expect(hits).toBe(before);
    } finally {
      delete mcp.d.lookup;
    }
    expect((await call("GET", "/v1/app/mcp-connections")).json.connections).toEqual([]);
  });

  it("asks the server for its tools and keeps the connection; the key is never shown", async () => {
    const out = await call("POST", "/v1/app/mcp-connections", { name: "Pages", url: serviceUrl, key: KEY });
    expect(out.status).toBe(201);
    const c = out.json.connection as Connection;
    expect(c).toMatchObject({ name: "Pages", slug: "pages", hasKey: true, bots: [], amb: false });
    expect(c.tools.map((t) => t.name)).toEqual(["find_page", "delete_page", "run_query", "page_history"]);
    expect(JSON.stringify(out.json)).not.toContain(KEY);
    const list = (await call("GET", "/v1/app/mcp-connections")).json;
    expect(JSON.stringify(list)).not.toContain(KEY);
    expect((list.connections as Connection[]).map((x) => x.id)).toEqual([c.id]);
    // A second one with the same name gets its own tool prefix.
    const again = (await call("POST", "/v1/app/mcp-connections", { name: "Pages", url: serviceUrl, key: KEY })).json.connection as Connection;
    expect(again.slug).toBe("pages-2");
    expect((await call("DELETE", `/v1/app/mcp-connections/${again.id}`)).status).toBe(204);
  });
});

describe("who has it", () => {
  let id = "";
  let writer = "";
  let other = "";

  beforeAll(async () => {
    id = ((await call("GET", "/v1/app/mcp-connections")).json.connections as Connection[])[0]!.id;
    writer = await bot("Writer");
    other = await bot("Other");
  });

  it("a bot starts with nothing: its run gets no servers, and the relay doesn't know it", async () => {
    const run = await startRun(writer);
    expect(run.mcp).toBeUndefined();
    const res = await fetch(`${s.origin}/v1/bot/mcp/${id}`, { method: "POST", headers: { authorization: `Bearer ${run.runToken}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    expect(res.status).toBe(404);
    await hostCall(host, "POST", `/v1/host/runs/${run.run.id}`, { status: "succeeded", summary: "ok" });
  });

  it("given to one bot, that bot's run reaches the service through the gateway; the key stays there", async () => {
    const granted = await call("PUT", `/v1/app/mcp-connections/${id}/grants`, { bot: writer, on: true });
    expect((granted.json.connection as Connection).bots).toEqual([writer]);
    const run = await startRun(writer);
    expect(run.mcp).toEqual([{ name: "pages", path: `/v1/bot/mcp/${id}` }]);
    // Nothing the runner gets holds the key or the service's address.
    expect(JSON.stringify(run)).not.toContain(KEY);
    expect(JSON.stringify(run)).not.toContain(serviceUrl);

    const client = await relay(run.mcp![0]!.path, run.runToken);
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name)).toEqual(["find_page", "delete_page", "run_query", "page_history"]);
    expect(tools.tools[0]!.inputSchema).toMatchObject({ type: "object", properties: { title: { type: "string" } } });
    const before = seen.length;
    const found = await client.callTool({ name: "find_page", arguments: { title: "Roadmap" } });
    expect(text(found)).toBe("Found “Roadmap”: 3 paragraphs.");
    // The service was called with the connection's key, which the run never held.
    expect(seen.slice(before)).toEqual([{ auth: `Bearer ${KEY}`, tool: "find_page", args: { title: "Roadmap" } }]);
    // The service's own failure comes back as it is; a tool it doesn't have is said plainly.
    expect(await client.callTool({ name: "delete_page", arguments: { id: "x" } })).toMatchObject({ isError: true });
    expect(text(await client.callTool({ name: "drop_database", arguments: {} }))).toContain("has no tool called drop_database");

    // Another bot's run, and a made-up token, get nothing.
    const stranger = await startRun(other);
    expect(stranger.mcp).toBeUndefined();
    await expect(relay(`/v1/bot/mcp/${id}`, stranger.runToken)).rejects.toThrow();
    await expect(relay(`/v1/bot/mcp/${id}`, "ar_made-up-token")).rejects.toThrow();
    await hostCall(host, "POST", `/v1/host/runs/${stranger.run.id}`, { status: "succeeded", summary: "ok" });

    // Taken away while the run is still going: its very next call is refused.
    await call("PUT", `/v1/app/mcp-connections/${id}/grants`, { bot: writer, on: false });
    await expect(client.callTool({ name: "find_page", arguments: { title: "Roadmap" } })).rejects.toThrow();
    expect(seen.length).toBe(before + 1);
    await client.close().catch(() => undefined);

    // A run that's over can't use its token anymore, even when the bot has the connection again.
    await call("PUT", `/v1/app/mcp-connections/${id}/grants`, { bot: writer, on: true });
    await hostCall(host, "POST", `/v1/host/runs/${run.run.id}`, { status: "succeeded", summary: "ok" });
    await expect(relay(`/v1/bot/mcp/${id}`, run.runToken)).rejects.toThrow();
  });

  it("a run that only answers another bot looks things up, also with tools that aren't marked, and changes nothing", async () => {
    await hostCall(host, "POST", "/v1/host/sync", { info });
    const asking = await startRun(other);
    Object.assign((s.folders.asks as unknown as { d: { waitMs: number } }).d, { waitMs: 10 });
    await s.folders.asks!.ask(sha256Hex(asking.runToken), "Writer", "Is there a page about the roadmap?");
    const run = await startRun(writer);
    expect(JSON.stringify(run)).toContain("Is there a page about the roadmap?");
    const client = await relay(`/v1/bot/mcp/${id}`, run.runToken);
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["find_page", "run_query"]);
    expect(text(await client.callTool({ name: "find_page", arguments: { title: "Roadmap" } }))).toContain("Found");
    expect(text(await client.callTool({ name: "run_query", arguments: { query: "signups" } }))).toBe("12 rows for signups");
    for (const name of ["delete_page", "page_history"]) expect(text(await client.callTool({ name, arguments: { id: "x" } }))).toContain("can hand it over to you");
    await client.close().catch(() => undefined);
    await hostCall(host, "POST", `/v1/host/runs/${run.run.id}`, { status: "succeeded", summary: "Yes, one." });
    await hostCall(host, "POST", `/v1/host/runs/${asking.run.id}`, { status: "succeeded", summary: "ok" });
  });

  it("Amb gets a connection of the person's own, by a switch of its own", async () => {
    const out = await call("PUT", `/v1/app/mcp-connections/${id}/grants`, { amb: true, on: true });
    expect(out.json.connection).toMatchObject({ amb: true, bots: [writer] });
    expect(await s.folders.mcp!.forAmb(lena.user.uid)).toEqual([{ name: "pages", id, title: "Pages" }]);
    expect((await call("PUT", `/v1/app/mcp-connections/${id}/grants`, { amb: true, bot: writer, on: true })).status).toBe(400);
    expect((await call("PUT", `/v1/app/mcp-connections/${id}/grants`, { bot: "nonexistent", on: true })).status).toBe(404);
  });

  it("the same from an AI app, over MCP", async () => {
    const pat = String((await call("POST", "/v1/app/pats", { label: "Claude" })).json.token);
    const mcp = await mcpClient(`${s.origin}/mcp`, pat);
    expect(text(await mcp.callTool({ name: "mcp_connections", arguments: {} }))).toContain("Pages (127.0.0.1");
    expect(text(await mcp.callTool({ name: "grant_mcp_connection", arguments: { connection: id, bot: other, on: true } }))).toBe("Other has Pages from its next run.");
    expect(text(await mcp.callTool({ name: "grant_mcp_connection", arguments: { connection: id, amb: true, on: false } }))).toBe("Ambient doesn't have Pages anymore.");
    const added = text(await mcp.callTool({ name: "mcp_connections", arguments: { add: { name: "Pages again", url: serviceUrl, key: KEY } } }));
    expect(added).toContain("Connected Pages again (4 tools)");
    expect(added).not.toContain(KEY);
    await mcp.close();
    const list = (await call("GET", "/v1/app/mcp-connections")).json.connections as Connection[];
    expect(list.map((c) => c.slug)).toEqual(["pages", "pages-again"]);
    expect(list[0]!.bots.sort()).toEqual([writer, other].sort());
  });

  it("removed: gone from the list, from the runs and from the relay", async () => {
    expect((await call("DELETE", `/v1/app/mcp-connections/${id}`)).status).toBe(204);
    expect((await call("DELETE", `/v1/app/mcp-connections/${id}`)).status).toBe(404);
    const run = await startRun(writer);
    expect(run.mcp).toBeUndefined();
    await expect(relay(`/v1/bot/mcp/${id}`, run.runToken)).rejects.toThrow();
    await hostCall(host, "POST", `/v1/host/runs/${run.run.id}`, { status: "succeeded", summary: "ok" });
  });
});

describe("a service that wants a sign-in instead of a key", () => {
  let id = "";
  let reader = "";
  const oauthUrl = () => serviceUrl.replace("/mcp", "/oauth");
  const back = (state: string, code: string) => fetch(`${s.origin}/v1/mcp/connected?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`);
  const connections = async () => (await call("GET", "/v1/app/mcp-connections")).json.connections as (Connection & { signIn: string; needsSignIn: boolean })[];

  it("adding it answers with a link to the service's sign-in page, and keeps nothing yet", async () => {
    const before = (await connections()).length;
    const out = await call("POST", "/v1/app/mcp-connections", { name: "Tracker", url: oauthUrl() });
    expect(out.status, JSON.stringify(out.json)).toBe(200);
    const link = new URL(String((out.json.signIn as { url: string }).url));
    expect(link.pathname).toBe("/authorize");
    expect(link.searchParams.get("redirect_uri")).toBe(`${s.origin}/v1/mcp/connected`);
    expect(link.searchParams.get("code_challenge_method")).toBe("S256");
    expect(link.searchParams.get("client_id")).toBe("client-1");
    // The permissions the service named when it turned the first request away.
    expect(link.searchParams.get("scope")).toBe("read write");
    // Ambient registered itself as the service's client, with where to send the person back.
    expect(registered[0]).toMatchObject({ client_name: "Ambient", redirect_uris: [`${s.origin}/v1/mcp/connected`] });
    expect((await connections()).length).toBe(before);

    // Sent back with a state nobody started, a wrong code, or a refusal: nothing is connected.
    expect((await back("made-up-state-0123456789abcdef", "good-code")).status).toBe(400);
    const state = link.searchParams.get("state")!;
    expect((await fetch(`${s.origin}/v1/mcp/connected?error=access_denied&state=${state}`)).status).toBe(400);
    const wrong = await back(state, "wrong-code");
    expect(wrong.status).toBe(400);
    expect(await wrong.text()).toContain("Not connected");
    // A state works once: the same one again is refused, even with the right code.
    expect((await back(state, "good-code")).status).toBe(400);
    expect((await connections()).length).toBe(before);
  });

  it("allowed there, it's connected: its tools are known and the sign-in is kept, never shown", async () => {
    const out = await call("POST", "/v1/app/mcp-connections", { name: "Tracker", url: oauthUrl() });
    const state = new URL(String((out.json.signIn as { url: string }).url)).searchParams.get("state")!;
    const done = await back(state, "good-code");
    expect(done.status).toBe(200);
    expect(await done.text()).toContain("Tracker is connected");
    const c = (await connections()).find((x) => x.name === "Tracker")!;
    expect(c).toMatchObject({ slug: "tracker", signIn: "oauth", needsSignIn: false, hasKey: false, bots: [], amb: false });
    expect(c.tools.map((t) => t.name)).toEqual(["list_issues"]);
    expect(JSON.stringify(await connections())).not.toMatch(/at-\d|rt-\d/);
    id = c.id;
  });

  it("a bot's run uses it; when the sign-in ran out, Ambient renews it by itself and keeps the new one", async () => {
    reader = await bot("Reader");
    await call("PUT", `/v1/app/mcp-connections/${id}/grants`, { bot: reader, on: true });
    const run = await startRun(reader);
    expect(JSON.stringify(run)).not.toMatch(/at-\d|rt-\d/);
    const client = await relay(run.mcp![0]!.path, run.runToken);
    expect(text(await client.callTool({ name: "list_issues", arguments: {} }))).toBe("2 open issues.");
    const first = seen.at(-1)!.auth;
    // The service stops taking that token (it ran out): the next call still works, with a new one.
    valid.clear();
    const before = renewals;
    expect(text(await client.callTool({ name: "list_issues", arguments: {} }))).toBe("2 open issues.");
    expect(renewals).toBe(before + 1);
    expect(seen.at(-1)!.auth).not.toBe(first);
    // The new sign-in was kept: the call after that needs no renewal.
    expect(text(await client.callTool({ name: "list_issues", arguments: {} }))).toBe("2 open issues.");
    expect(renewals).toBe(before + 1);
    await client.close().catch(() => undefined);
    await hostCall(host, "POST", `/v1/host/runs/${run.run.id}`, { status: "succeeded", summary: "ok" });
  });

  it("when it can't be renewed, the bot is told, the connection says so, and signing in again mends it", async () => {
    valid.clear();
    renewable = false;
    const run = await startRun(reader);
    const client = await relay(run.mcp![0]!.path, run.runToken);
    const failed = await client.callTool({ name: "list_issues", arguments: {} });
    expect(failed).toMatchObject({ isError: true });
    expect(text(failed)).toContain("sign-in at Tracker ran out");
    expect((await connections()).find((x) => x.id === id)).toMatchObject({ needsSignIn: true, bots: [reader] });

    renewable = true;
    const again = await call("POST", `/v1/app/mcp-connections/${id}/sign-in`);
    const link = new URL(String((again.json.signIn as { url: string }).url));
    // The same client as before: Ambient doesn't register itself twice.
    expect(link.searchParams.get("client_id")).toBe("client-2");
    expect((await back(link.searchParams.get("state")!, "good-code")).status).toBe(200);
    const mended = (await connections()).filter((x) => x.name === "Tracker");
    // Mended in place: the same connection, with who had it.
    expect(mended).toHaveLength(1);
    expect(mended[0]).toMatchObject({ id, needsSignIn: false, bots: [reader] });
    expect(text(await client.callTool({ name: "list_issues", arguments: {} }))).toBe("2 open issues.");
    await client.close().catch(() => undefined);
    await hostCall(host, "POST", `/v1/host/runs/${run.run.id}`, { status: "succeeded", summary: "ok" });
    // A key-connected server has no sign-in to start again.
    const keyed = (await connections()).find((x) => x.signIn === "key")!;
    expect((await call("POST", `/v1/app/mcp-connections/${keyed.id}/sign-in`)).status).toBe(400);
  });
});

describe("services by name: the catalogue", () => {
  const base = () => serviceUrl.replace("/mcp", "");
  const back = (state: string) => fetch(`${s.origin}/v1/mcp/connected?code=good-code&state=${encodeURIComponent(state)}`);
  type Service = { id: string; name: string; host: string; category: string; signIn: string; connection: { id: string; needsSignIn: boolean } | null };
  const catalog = async () => (await call("GET", "/v1/app/mcp-catalog")).json as { categories: { id: string; name: string }[]; services: Service[] };

  beforeAll(() => {
    (s.folders.mcp as unknown as { d: { catalog?: unknown } }).d.catalog = [
      { id: "docs", name: "Docs", url: `${base()}/open`, about: "Looks things up", category: "look-up", signIn: "none" },
      { id: "issues", name: "Issues", url: `${base()}/oauth?for=issues`, about: "Issues and projects", category: "work", signIn: "oauth" },
      { id: "designs", name: "Designs", url: `${base()}/oauth?for=designs`, about: "Designs and comments", category: "work", signIn: "oauth" },
      { id: "code", name: "Code", url: `${serviceUrl}?for=code`, about: "Repos and pull requests", category: "build", signIn: "key", key: { url: "https://code.example.com/tokens", help: "A token with read and write." } },
    ];
  });

  it("the real catalogue is well formed: one entry per id and address, https, a known category", () => {
    expect(new Set(CATALOG.map((x) => x.id)).size).toBe(CATALOG.length);
    expect(new Set(CATALOG.map((x) => x.url)).size).toBe(CATALOG.length);
    for (const x of CATALOG) {
      expect(x.id, x.id).toMatch(/^[a-z0-9]+$/);
      expect(x.url.startsWith("https://"), x.id).toBe(true);
      expect(CATEGORIES.some((c) => c.id === x.category), x.id).toBe(true);
      expect(x.name.length > 0 && x.about.length > 0 && x.about.length <= 60, x.id).toBe(true);
    }
  });

  it("lists the services in their categories, each with the owner's connection when there is one", async () => {
    const cat = await catalog();
    expect(cat.categories.map((c) => c.id)).toEqual(["work", "build", "look-up"]);
    expect(cat.services.map((x) => [x.id, x.signIn, x.connection])).toEqual([["docs", "none", null], ["issues", "oauth", null], ["designs", "oauth", null], ["code", "key", null]]);
    expect(cat.services[0]!.host).toBe(new URL(serviceUrl).host);
  });

  it("an open service connects at once, by its id alone; asking again gives the same connection", async () => {
    const out = await call("POST", "/v1/app/mcp-connections", { catalog: "docs" });
    expect(out.status).toBe(201);
    const c = out.json.connection as Connection & { catalog: string; signIn: string };
    expect(c).toMatchObject({ name: "Docs", slug: "docs", catalog: "docs", signIn: "none" });
    expect(c.tools.map((t) => t.name)).toEqual(["look_up"]);
    const again = await call("POST", "/v1/app/mcp-connections", { catalog: "docs" });
    expect((again.json.connection as Connection).id).toBe(c.id);
    expect((await catalog()).services[0]!.connection).toEqual({ id: c.id, needsSignIn: false });
    expect((await call("POST", "/v1/app/mcp-connections", { catalog: "nope" })).status).toBe(404);
    expect((await call("POST", "/v1/app/mcp-connections", {})).status).toBe(400);
  });

  it("a service reached with a token: without one it says where to make it, with one it connects", async () => {
    const hitsBefore = hits;
    const none = await call("POST", "/v1/app/mcp-connections", { catalog: "code" });
    expect(none.status).toBe(400);
    expect(none.json).toMatchObject({ error: "needs_key" });
    expect(String(none.json.message)).toContain("https://code.example.com/tokens");
    // Nothing was tried at the service, and no sign-in was offered.
    expect(hits).toBe(hitsBefore);
    expect((await call("POST", "/v1/app/mcp-connections", { catalog: "code", key: "wrong" })).json).toMatchObject({ error: "refused" });
    const out = await call("POST", "/v1/app/mcp-connections", { catalog: "code", key: KEY });
    expect(out.status).toBe(201);
    expect(out.json.connection).toMatchObject({ name: "Code", catalog: "code", signIn: "key", hasKey: true });
    expect(JSON.stringify(out.json)).not.toContain(KEY);
    expect((await catalog()).services.find((x) => x.id === "code")!.connection).toMatchObject({ needsSignIn: false });
  });

  it("the real catalogue's services with Ambient's own app name the permissions they ask for", () => {
    const apps = CATALOG.filter((x) => x.app);
    expect(apps.map((x) => x.id)).toEqual(["gmail", "googlecalendar", "outlook", "teams", "googledrive", "googleanalytics"]);
    for (const x of apps) expect(x.signIn === "oauth" && !!x.scope, x.id).toBe(true);
  });

  it("the real catalogue's token services say where the token is made", () => {
    const keyed = CATALOG.filter((x) => x.signIn === "key");
    expect(keyed.map((x) => x.id)).toContain("github");
    for (const x of keyed) expect(x.key?.url.startsWith("https://") && x.key.help.length > 0, x.id).toBe(true);
  });

  it("a service with a sign-in connects by its id and one visit to its page", async () => {
    const out = await call("POST", "/v1/app/mcp-connections", { catalog: "issues" });
    expect(out.status).toBe(200);
    const state = new URL(String((out.json.signIn as { url: string }).url)).searchParams.get("state")!;
    const done = await back(state);
    expect(await done.text()).toContain("Issues is connected");
    const mine = (await catalog()).services.find((x) => x.id === "issues")!;
    expect(mine.connection).toMatchObject({ needsSignIn: false });
    const list = (await call("GET", "/v1/app/mcp-connections")).json.connections as (Connection & { catalog: string | null })[];
    expect(list.find((x) => x.id === mine.connection!.id)).toMatchObject({ name: "Issues", catalog: "issues" });
    // One added by its address has no catalogue entry.
    expect(list.some((x) => x.catalog === null)).toBe(true);
  });

  it("a service that only takes clients with a secret gets one, kept with the sign-in and never shown", async () => {
    secretOnly = true;
    try {
      const out = await call("POST", "/v1/app/mcp-connections", { catalog: "designs" });
      expect(out.status, JSON.stringify(out.json)).toBe(200);
      expect(registered.at(-1)).toMatchObject({ token_endpoint_auth_method: "client_secret_post" });
      const state = new URL(String((out.json.signIn as { url: string }).url)).searchParams.get("state")!;
      expect((await back(state)).status).toBe(200);
      // The secret went to the token endpoint, and to nobody else.
      expect(tokenRequests.at(-1)!.get("client_secret")).toBe("s3cret-from-service");
      expect(JSON.stringify((await call("GET", "/v1/app/mcp-connections")).json)).not.toContain("s3cret");
      expect((await catalog()).services.find((x) => x.id === "designs")!.connection).not.toBeNull();
    } finally {
      secretOnly = false;
    }
  });

  it("a service that takes only Ambient's own app (Google) signs in with it, and is offered only where it's set up", async () => {
    const d = (s.folders.mcp as unknown as { d: { catalog: Record<string, unknown>[]; apps?: unknown } }).d;
    d.catalog.push({ id: "mail", name: "Mail", url: `${base()}/oauth?for=mail`, about: "Email", category: "work", signIn: "oauth", app: "google", scope: "mail.read mail.send" });
    try {
      // Not set up on this server: not offered, and not connectable by its id.
      expect((await catalog()).services.some((x) => x.id === "mail")).toBe(false);
      expect((await call("POST", "/v1/app/mcp-connections", { catalog: "mail" })).status).toBe(404);

      d.apps = { google: { clientId: "ambient-web", clientSecret: "app-s3cret", tokenEndpoint: `${base()}/token` } };
      // Its address is the catalogue's: one given with it is ignored, so the app can't be pointed elsewhere.
      const elsewhere = await call("POST", "/v1/app/mcp-connections", { catalog: "mail", url: `${base()}/oauth?for=elsewhere` });
      expect(new URL(String((elsewhere.json.signIn as { url: string }).url)).searchParams.get("client_id")).toBe("ambient-web");
      expect(JSON.stringify(elsewhere.json)).not.toContain("elsewhere");
      expect((await catalog()).services.find((x) => x.id === "mail")).toMatchObject({ signIn: "oauth", connection: null });
      const registeredBefore = registered.length;
      const out = await call("POST", "/v1/app/mcp-connections", { catalog: "mail" });
      expect(out.status, JSON.stringify(out.json)).toBe(200);
      const link = new URL(String((out.json.signIn as { url: string }).url));
      // The app's client, the entry's permissions, and a sign-in that can be renewed: no client registered on the fly.
      expect(link.searchParams.get("client_id")).toBe("ambient-web");
      expect(link.searchParams.get("scope")).toBe("mail.read mail.send");
      expect(link.searchParams.get("access_type")).toBe("offline");
      expect(link.searchParams.get("prompt")).toBe("consent");
      expect(registered.length).toBe(registeredBefore);
      expect(JSON.stringify(out.json)).not.toContain("app-s3cret");
      const done = await back(link.searchParams.get("state")!);
      expect(done.status, await done.clone().text()).toBe(200);
      // The secret went to the token endpoint only.
      expect(tokenRequests.at(-1)!.get("client_secret")).toBe("app-s3cret");
      const mine = (await catalog()).services.find((x) => x.id === "mail")!;
      expect(mine.connection).toMatchObject({ needsSignIn: false });
      expect(JSON.stringify((await call("GET", "/v1/app/mcp-connections")).json)).not.toContain("app-s3cret");

      // Renewing, and signing in again, use the app from the configuration, never a kept copy.
      const id = mine.connection!.id;
      valid.clear();
      expect((await call("POST", `/v1/app/mcp-connections/${id}/refresh`)).status).toBe(200);
      expect(tokenRequests.at(-1)!.get("grant_type")).toBe("refresh_token");
      expect(tokenRequests.at(-1)!.get("client_secret")).toBe("app-s3cret");
      const again = new URL(String(((await call("POST", `/v1/app/mcp-connections/${id}/sign-in`)).json.signIn as { url: string }).url));
      expect(again.searchParams.get("client_id")).toBe("ambient-web");
      expect(again.searchParams.get("scope")).toBe("mail.read mail.send");

      // A token endpoint that isn't the app's own never gets the secret.
      d.apps = { google: { clientId: "ambient-web", clientSecret: "app-s3cret", tokenEndpoint: "https://oauth2.example.com/token" } };
      const asked = tokenRequests.length;
      const stray = await back(again.searchParams.get("state")!);
      expect(stray.status).toBe(400);
      expect(tokenRequests.length).toBe(asked);
    } finally {
      d.catalog.pop();
      d.apps = undefined;
    }
  });

  it("the same from an AI app: the services, and connecting one by its id", async () => {
    const pat = String((await call("POST", "/v1/app/pats", { label: "Claude 2" })).json.token);
    const mcp = await mcpClient(`${s.origin}/mcp`, pat);
    const listed = text(await mcp.callTool({ name: "mcp_connections", arguments: { services: true } }));
    expect(listed).toContain("Work and docs: Issues (issues, connected), Designs (designs, connected)");
    expect(listed).toContain("Looking things up: Docs (docs, connected)");
    expect(text(await mcp.callTool({ name: "mcp_connections", arguments: { add: { service: "docs" } } }))).toContain("Connected Docs");
    expect(text(await mcp.callTool({ name: "mcp_connections", arguments: { add: {} } }))).toContain("Say which");
    await mcp.close();
  });
});

// The older, stateful kind: asked stateless first, it refuses (no session), and the call goes out
// again in the older version, where the service asks mid-call (elicitation/create).
describe("a service that asks its user to confirm mid-call (form elicitation, stateful)", () => {
  type Msg = { role: string; kind: string; text: string; choices?: string[] | null };
  const thread = async (id: string) => (await call("GET", `/v1/app/routines/${id}/thread`)).json.messages as Msg[];
  const until = async <T>(get: () => Promise<T>, ok: (v: T) => boolean): Promise<T> => {
    let v = await get();
    for (let i = 0; i < 100 && !ok(v); i++) {
      await new Promise((r) => setTimeout(r, 100));
      v = await get();
    }
    return v;
  };
  let mailId = "";
  let reader = "";

  beforeAll(async () => {
    const added = await call("POST", "/v1/app/mcp-connections", { name: "Mail", url: serviceUrl.replace("/mcp", "/confirm") });
    expect(added.status, JSON.stringify(added.json)).toBe(201);
    mailId = (added.json.connection as Connection).id;
    reader = await bot("Mail reader");
    await call("PUT", `/v1/app/mcp-connections/${mailId}/grants`, { bot: reader, on: true });
  });

  it("the owner is asked; Allow lets that call through, and the next call asks again", async () => {
    const run = await startRun(reader);
    const client = await relay(`/v1/bot/mcp/${mailId}`, run.runToken);
    const pending = client.callTool({ name: "get_thread", arguments: { id: "t1" } });
    const asked = await until(() => thread(reader), (m) => m.some((x) => x.kind === "question"));
    const q = asked.find((x) => x.kind === "question")!;
    expect(q.text).toContain("Mail asks for your confirmation: Share thread t1? It may contain personal data.");
    expect(q.choices).toEqual(["Allow", "Allow for this run", "Don't allow"]);
    await call("POST", `/v1/app/routines/${reader}/thread`, { text: "Allow" });
    expect(text(await pending)).toBe('Thread t1: "Lunch on Friday?"');
    expect(confirmations.at(-1)).toEqual({ id: "t1", action: "accept", content: { confirm: true } });

    const second = client.callTool({ name: "get_thread", arguments: { id: "t2" } });
    await until(() => thread(reader), (m) => m.filter((x) => x.kind === "question").length === 2);
    await call("POST", `/v1/app/routines/${reader}/thread`, { text: "Don't allow" });
    expect(await second).toMatchObject({ isError: true });
    expect(confirmations.at(-1)).toMatchObject({ id: "t2", action: "decline" });
    await client.close().catch(() => undefined);
    await hostCall(host, "POST", `/v1/host/runs/${run.run.id}`, { status: "succeeded", summary: "ok" });
  }, 30_000);

  it("Allow for this run confirms the rest of that run's calls without asking again; the next run asks anew", async () => {
    const run = await startRun(reader);
    const client = await relay(`/v1/bot/mcp/${mailId}`, run.runToken);
    const before = (await thread(reader)).filter((x) => x.kind === "question").length;
    const first = client.callTool({ name: "get_thread", arguments: { id: "t3" } });
    await until(() => thread(reader), (m) => m.filter((x) => x.kind === "question").length === before + 1);
    await call("POST", `/v1/app/routines/${reader}/thread`, { text: "Allow for this run" });
    expect(text(await first)).toContain("Thread t3");
    expect(text(await client.callTool({ name: "get_thread", arguments: { id: "t4" } }))).toContain("Thread t4");
    expect((await thread(reader)).filter((x) => x.kind === "question").length).toBe(before + 1);
    await client.close().catch(() => undefined);
    await hostCall(host, "POST", `/v1/host/runs/${run.run.id}`, { status: "succeeded", summary: "ok" });

    const next = await startRun(reader);
    const again = await relay(`/v1/bot/mcp/${mailId}`, next.runToken);
    const pending = again.callTool({ name: "get_thread", arguments: { id: "t5" } });
    await until(() => thread(reader), (m) => m.filter((x) => x.kind === "question").length === before + 2);
    await call("POST", `/v1/app/routines/${reader}/thread`, { text: "Don't allow" });
    expect(await pending).toMatchObject({ isError: true });
    await again.close().catch(() => undefined);
    await hostCall(host, "POST", `/v1/host/runs/${next.run.id}`, { status: "succeeded", summary: "ok" });
  }, 30_000);

  it("a call nobody can confirm for (Amb's session) doesn't offer to: the service's own refusal comes back", async () => {
    const c = s.folders.mcp!;
    const out = await c.call({ kind: "user", uid: lena.user.uid }, mailId, { routineId: reader }, "get_thread", { id: "t6" });
    expect(out).toMatchObject({ isError: true });
    expect(JSON.stringify(out.content)).toContain("requires user confirmation");
  });
});

describe("a stateless service (MCP 2026-07-28, as Google's Gmail really is) asks in its result", () => {
  type Msg = { role: string; kind: string; text: string };
  const questions = async (id: string) => ((await call("GET", `/v1/app/routines/${id}/thread`)).json.messages as Msg[]).filter((x) => x.kind === "question");
  const until = async <T>(get: () => Promise<T>, ok: (v: T) => boolean): Promise<T> => {
    let v = await get();
    for (let i = 0; i < 100 && !ok(v); i++) {
      await new Promise((r) => setTimeout(r, 100));
      v = await get();
    }
    return v;
  };
  let gmailId = "";
  let reader = "";

  beforeAll(async () => {
    const added = await call("POST", "/v1/app/mcp-connections", { name: "Gmail", url: serviceUrl.replace("/mcp", "/stateless") });
    expect(added.status, JSON.stringify(added.json)).toBe(201);
    gmailId = (added.json.connection as Connection).id;
    reader = await bot("Inbox reader");
    await call("PUT", `/v1/app/mcp-connections/${gmailId}/grants`, { bot: reader, on: true });
  });

  it("the call declares elicitation in its own _meta; the owner's Allow goes back with the service's state, and the thread comes", async () => {
    const run = await startRun(reader);
    const client = await relay(`/v1/bot/mcp/${gmailId}`, run.runToken);
    const pending = client.callTool({ name: "get_thread", arguments: { id: "s1" } });
    const asked = await until(() => questions(reader), (q) => q.length === 1);
    expect(asked[0]!.text).toContain("Gmail asks for your confirmation: Share thread s1? It may contain personal data.");
    await call("POST", `/v1/app/routines/${reader}/thread`, { text: "Allow" });
    expect(text(await pending)).toBe('Thread s1: "Lunch on Friday?"');
    expect(statelessSeen.slice(-2)).toEqual([
      { method: "tools/call", name: "get_thread", version: "2026-07-28", capabilities: { elicitation: { form: {} } }, inputResponses: undefined, requestState: undefined },
      { method: "tools/call", name: "get_thread", version: "2026-07-28", capabilities: { elicitation: { form: {} } }, inputResponses: { share: { action: "accept", content: { confirm: true } } }, requestState: "state-s1" },
    ]);
    // Don't allow: the service hears decline, and says so.
    const denied = client.callTool({ name: "get_thread", arguments: { id: "s2" } });
    await until(() => questions(reader), (q) => q.length === 2);
    await call("POST", `/v1/app/routines/${reader}/thread`, { text: "Don't allow" });
    expect(text(await denied)).toBe("Thread s2 wasn't shared.");
    expect(confirmations.at(-1)).toMatchObject({ id: "s2", action: "decline" });
    await client.close().catch(() => undefined);
    await hostCall(host, "POST", `/v1/host/runs/${run.run.id}`, { status: "succeeded", summary: "ok" });
  }, 30_000);
});

describe("checking that a connection works (the nightly check and its maintainer bot)", () => {
  type Check = { id: string; name: string; catalog: string | null; ok: boolean; failed?: string; error?: string; tools: number; added: string[]; removed: string[]; probe: string | null; ms: number };
  const folder = () => (s.folders.mcp as unknown as { d: { catalog?: unknown; probes?: unknown } }).d;
  const check = async (id?: string) => (await call("POST", "/v1/app/mcp-connections/check", id ? { id } : {})).json.checks as Check[];
  let pagesId = "";
  let mailId = "";

  beforeAll(async () => {
    folder().catalog = [
      { id: "pagescheck", name: "Pages check", url: `${serviceUrl}?for=check`, about: "Pages", category: "work", signIn: "key", key: { url: "https://pages.example.com/tokens", help: "A token." } },
      { id: "mailcheck", name: "Mail check", url: serviceUrl.replace("/mcp", "/stateless?for=check"), about: "Mail", category: "work", signIn: "none" },
    ];
    pagesId = ((await call("POST", "/v1/app/mcp-connections", { catalog: "pagescheck", key: KEY })).json.connection as Connection).id;
    mailId = ((await call("POST", "/v1/app/mcp-connections", { catalog: "mailcheck" })).json.connection as Connection).id;
  });
  afterAll(() => {
    folder().probes = undefined;
  });

  it("without a read call it knows, a service is checked up to its tools", async () => {
    folder().probes = {};
    const [c] = await check(pagesId);
    expect(c).toMatchObject({ id: pagesId, catalog: "pagescheck", ok: true, tools: 4, added: [], removed: [], probe: null });
    expect(c!.failed).toBeUndefined();
  });

  it("with one, it makes that call the way a run does, with the connection's key, and it passes", async () => {
    folder().probes = { pagescheck: { tool: "find_page", args: { title: "Health" } } };
    const before = seen.length;
    const [c] = await check(pagesId);
    expect(c).toMatchObject({ ok: true, probe: "find_page" });
    expect(seen.slice(before)).toContainEqual({ auth: `Bearer ${KEY}`, tool: "find_page", args: { title: "Health" } });
  });

  it("a read call the service answers with an error, or whose tool is gone, fails there and says why", async () => {
    folder().probes = { pagescheck: { tool: "delete_page", args: { id: "x" } } };
    expect((await check(pagesId))[0]).toMatchObject({ ok: false, failed: "call", error: "No such page." });
    folder().probes = { pagescheck: { tool: "find_pages", args: {} } };
    expect((await check(pagesId))[0]).toMatchObject({ ok: false, failed: "probe", error: "Pages check has no tool called find_pages anymore." });
  });

  it("a service that asks for a confirmation is answered no: nobody is there to give it", async () => {
    folder().probes = { mailcheck: { tool: "get_thread", args: { id: "h1" } } };
    const [c] = await check(mailId);
    expect(c).toMatchObject({ ok: false, failed: "call", error: "Thread h1 wasn't shared." });
    expect(confirmations.at(-1)).toMatchObject({ id: "h1", action: "decline" });
  });

  it("a server that's gone fails at its tools; every connection is checked when no id is given", async () => {
    folder().probes = {};
    const all = await check();
    expect(all.map((c) => c.id)).toEqual(expect.arrayContaining([pagesId, mailId]));
    expect(all.every((c) => typeof c.ok === "boolean" && c.ms >= 0)).toBe(true);
    expect((await call("POST", "/v1/app/mcp-connections/check", { id: "0000000000000000" })).status).toBe(404);
  });

  it("the same from an AI app, over MCP: one line per connection", async () => {
    folder().probes = { pagescheck: { tool: "find_page", args: { title: "Health" } } };
    const pat = String((await call("POST", "/v1/app/pats", { label: "Maintainer" })).json.token);
    const mcp = await mcpClient(`${s.origin}/mcp`, pat);
    const out = text(await mcp.callTool({ name: "mcp_connections", arguments: { check: pagesId } }));
    expect(out).toMatch(/^works: Pages check \(4 tools, tried find_page, \d+ ms\)$/);
    await mcp.close();
  });
});

describe("deleting the account", () => {
  const base = () => serviceUrl.replace("/mcp", "");
  const back = (state: string) => fetch(`${s.origin}/v1/mcp/connected?code=good-code&state=${encodeURIComponent(state)}`);

  it("ends its sign-ins at the services: registered on the fly with their client, Ambient's own app's with the token alone", async () => {
    const nora = await signIn(s, "apple-nora-mcp", "Nora Ost");
    const as = (method: string, path: string, body?: unknown) => appCall(s, nora.access_token, method, path, body);
    const d = (s.folders.mcp as unknown as { d: { catalog: Record<string, unknown>[]; apps?: unknown } }).d;
    d.catalog = [
      { id: "issues", name: "Issues", url: `${base()}/oauth?for=issues`, about: "Issues", category: "work", signIn: "oauth" },
      { id: "designs", name: "Designs", url: `${base()}/oauth?for=designs`, about: "Designs", category: "work", signIn: "oauth" },
    ];
    d.catalog.push({ id: "post", name: "Post", url: `${base()}/oauth?for=post`, about: "Email", category: "work", signIn: "oauth", app: "google", scope: "mail.read" });
    d.apps = { google: { clientId: "ambient-web", clientSecret: "app-s3cret", tokenEndpoint: `${base()}/token`, revokeEndpoint: `${base()}/revoke` } };
    const connect = async (id: string) => {
      const out = await as("POST", "/v1/app/mcp-connections", { catalog: id });
      expect(out.status, JSON.stringify(out.json)).toBe(200);
      return new URL(String((out.json.signIn as { url: string }).url)).searchParams.get("state")!;
    };
    expect((await back(await connect("issues"))).status).toBe(200);
    expect((await back(await connect("post"))).status).toBe(200);
    // One still waiting for the service's page.
    const waiting = await connect("designs");
    revoked.length = 0;

    expect((await as("DELETE", "/v1/app/me", {})).json).toMatchObject({ deleted: true, unfinished: [] });
    const own = revoked.filter((f) => !f.get("client_id"));
    const registeredOnes = revoked.filter((f) => f.get("client_id"));
    expect(own.map((f) => f.get("token_type_hint"))).toEqual(["refresh_token"]);
    expect(registeredOnes.map((f) => f.get("token_type_hint"))).toEqual(["refresh_token", "access_token"]);
    expect(revoked.map((f) => f.toString()).join()).not.toContain("app-s3cret");
    expect((await back(waiting)).status).toBe(400);
  });
});

describe("paused services", () => {
  it("every paused id is in the catalogue, and a paused service isn't offered; connecting it by id is refused", async () => {
    const { PAUSED } = await import("../src/bots/mcp-catalog.ts");
    for (const id of Object.keys(PAUSED)) expect(CATALOG.some((x) => x.id === id), id).toBe(true);
    const d = (s.folders.mcp as unknown as { d: { catalog?: unknown } }).d;
    d.catalog = [
      { id: "figma", name: "Figma", url: `${serviceUrl}?for=paused`, about: "Designs", category: "work", signIn: "none" },
      { id: "docs", name: "Docs", url: `${serviceUrl.replace("/mcp", "/open")}?for=paused`, about: "Looks things up", category: "look-up", signIn: "none" },
    ];
    const cat = (await call("GET", "/v1/app/mcp-catalog")).json as { services: { id: string }[] };
    expect(cat.services.map((x) => x.id)).toEqual(["docs"]);
    expect((await call("POST", "/v1/app/mcp-connections", { catalog: "figma" })).status).toBe(404);
  });

  it("RevenueCat is reached with an API key, and says where to make it", () => {
    expect(CATALOG.find((x) => x.id === "revenuecat")).toMatchObject({ signIn: "key", key: { url: "https://app.revenuecat.com/projects" } });
  });
});

describe("a tool with a very long schema (Google Analytics' run_report)", () => {
  const long = "What this field is for, at length. ".repeat(60);
  const field = (i: number) => [`field${i}`, { type: "string", description: long }] as const;
  const report = {
    type: "object",
    $defs: { DateRange: { type: "object", description: long, properties: { startDate: { type: "string", description: long }, endDate: { type: "string" } } } },
    properties: {
      dateRanges: { type: "array", items: { $ref: "#/$defs/DateRange" }, description: long },
      // A field that is itself called "description", and a default that has one: neither is prose.
      description: { type: "string", default: { description: long.slice(0, 400) } },
      ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => field(i))),
    },
    required: ["dateRanges"],
  };

  it("keeps every field and type, and shortens only the descriptions", () => {
    expect(JSON.stringify(report).length).toBeGreaterThan(20_000);
    const out = fitSchema(report) as typeof report;
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(20_000);
    expect(out.properties.dateRanges).toMatchObject({ type: "array", items: { $ref: "#/$defs/DateRange" } });
    expect(out.properties.dateRanges.description.length).toBeLessThanOrEqual(300);
    expect(Object.keys(out.properties)).toEqual(Object.keys(report.properties));
    expect(Object.keys(out.$defs.DateRange.properties)).toEqual(["startDate", "endDate"]);
    expect(out.properties.description).toEqual(report.properties.description);
    expect(out.required).toEqual(["dateRanges"]);
  });

  it("leaves a schema that fits as it is, and keeps the top-level types of one that never will", () => {
    const small = { type: "object", properties: { title: { type: "string", description: long } } };
    expect(fitSchema(small)).toBe(small);
    const huge = { type: "object", properties: { rows: { type: "array", items: { enum: Array.from({ length: 5_000 }, (_, i) => `value-${i}`) } } }, required: ["rows"] };
    expect(fitSchema(huge)).toEqual({ type: "object", properties: { rows: { type: "array" } }, required: ["rows"] });
  });
});

describe("what a run that answers another bot may use of a service", () => {
  const may = (name: string, says: { readOnly?: true; writes?: true } = {}) => whileAnswering({ name, ...says });

  it("goes by what the service says, then by the name", () => {
    expect(may("delete_page", { readOnly: true })).toBe(true);
    expect(may("query", { writes: true })).toBe(false);
  });

  it("lets a tool be that leaves it open", () => {
    for (const name of ["run_query", "execute_sql", "insights", "get_send_status", "list_updates", "getPostStats", "notion-search", "find_or_list", "posts"]) expect([name, may(name)]).toEqual([name, true]);
  });

  it("holds back one named as if it changes something", () => {
    for (const name of ["create_issue", "notion-update-page", "issues-create", "deleteDashboard", "email.send", "get_or_create", "find_and_replace", "pull_request_review_write", "API-patch-page"]) expect([name, may(name)]).toEqual([name, false]);
  });
});
