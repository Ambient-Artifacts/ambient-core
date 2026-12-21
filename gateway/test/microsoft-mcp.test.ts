// Ambient's own Microsoft 365 server (bots/microsoft-mcp.ts) and the Outlook connection: signed in
// at Microsoft with Ambient's Microsoft app (no `resource` parameter, which Microsoft's v2 sign-in
// refuses), checked, renewed when the token ran out, and its tools calling Graph as the person.
// Stand-ins for Graph and for Microsoft's sign-in run on 127.0.0.1.
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MICROSOFT_MCP_PATH } from "../src/bots/microsoft-mcp.ts";
import { appCall, signIn, startStack, text, type AppSession, type Stack } from "./helpers.ts";

let ms: Server;
let base = "";
let s: Stack;
let lena: AppSession;
/** The Graph tokens that work right now, and every request Graph and the sign-in got. */
const valid = new Set<string>();
const graphSeen: { method: string; path: string; auth?: string; body?: unknown }[] = [];
const tokenRequests: URLSearchParams[] = [];
let issued = 0;
let forbid = false;

const call = (method: string, path: string, body?: unknown) => appCall(s, lena.access_token, method, path, body);
const read = (req: IncomingMessage) => new Promise<string>((r) => {
  const chunks: Buffer[] = [];
  req.on("data", (d: Buffer) => chunks.push(d));
  req.on("end", () => r(Buffer.concat(chunks).toString("utf8")));
});

beforeAll(async () => {
  ms = createServer((req, res) => {
    void (async () => {
      const raw = await read(req);
      const url = new URL(req.url ?? "/", base);
      const json = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      // Microsoft's sign-in: its OpenID document under the authority, and its token endpoint.
      if (url.pathname === "/common/v2.0/.well-known/openid-configuration") {
        return json(200, { issuer: `${base}/common/v2.0`, authorization_endpoint: `${base}/common/oauth2/v2.0/authorize`, token_endpoint: `${base}/token`, response_types_supported: ["code"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"], jwks_uri: `${base}/keys`, subject_types_supported: ["pairwise"], id_token_signing_alg_values_supported: ["RS256"] });
      }
      if (url.pathname === "/token") {
        const p = new URLSearchParams(raw);
        tokenRequests.push(p);
        if (p.get("client_secret") !== "ms-s3cret") return json(401, { error: "invalid_client" });
        const access = `graph-${++issued}`;
        valid.add(access);
        return json(200, { access_token: access, token_type: "Bearer", expires_in: 3600, refresh_token: `refresh-${issued}`, scope: "Mail.ReadWrite" });
      }
      // Graph.
      if (url.pathname.startsWith("/v1.0/")) {
        const path = url.pathname.slice(5) + url.search;
        const auth = req.headers.authorization;
        graphSeen.push({ method: req.method ?? "GET", path, auth, ...(raw ? { body: JSON.parse(raw) as unknown } : {}) });
        if (!valid.has(auth?.slice(7) ?? "")) return json(401, { error: { code: "InvalidAuthenticationToken", message: "Access token has expired." } });
        if (forbid) return json(403, { error: { code: "ErrorAccessDenied", message: "Access is denied." } });
        if (url.pathname === "/v1.0/me") return json(200, { id: "u1", displayName: "Lena Vogel", mail: "lena@example.com", jobTitle: "COO" });
        if (url.pathname === "/v1.0/me/messages" && req.method === "GET") {
          return json(200, { value: [{ id: "m1", subject: "Offer", from: { emailAddress: { name: "Max", address: "max@example.com" } }, toRecipients: [{ emailAddress: { address: "lena@example.com" } }], receivedDateTime: "2026-12-20T09:00:00Z", bodyPreview: "Here's the offer", conversationId: "c1", isRead: false, webLink: "https://outlook/m1" }] });
        }
        if (url.pathname === "/v1.0/me/messages" && req.method === "POST") return json(201, { id: "d1", webLink: "https://outlook/d1" });
        if (url.pathname === "/v1.0/me/calendarView") return json(200, { value: [] });
        return json(404, { error: { message: "Not here." } });
      }
      res.writeHead(404).end();
    })();
  });
  await new Promise<void>((r) => ms.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(ms.address() as AddressInfo).port}`;
  s = await startStack({ ambient: {}, mcpLocal: true, microsoftMcp: { graph: `${base}/v1.0`, authority: `${base}/common/v2.0` } });
  lena = await signIn(s, "apple-lena-ms", "Lena Vogel");
});
afterAll(() => {
  s.close();
  ms.close();
});

/** An MCP client on Ambient's Microsoft server, with a Graph token, as the gateway is. */
async function direct(token: string) {
  const client = new Client({ name: "t", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${s.origin}${MICROSOFT_MCP_PATH}`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return client;
}

describe("Ambient's Microsoft 365 server", () => {
  it("names Microsoft's sign-in, and turns a request without a working token away with 401", async () => {
    const meta = (await (await fetch(`${s.origin}/.well-known/oauth-protected-resource${MICROSOFT_MCP_PATH}`)).json()) as Record<string, unknown>;
    expect(meta).toMatchObject({ resource: `${s.origin}${MICROSOFT_MCP_PATH}`, authorization_servers: [`${base}/common/v2.0`] });
    const ping = { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) };
    const none = await fetch(`${s.origin}${MICROSOFT_MCP_PATH}`, ping);
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toContain(`resource_metadata="${s.origin}/.well-known/oauth-protected-resource${MICROSOFT_MCP_PATH}"`);
    const stale = await fetch(`${s.origin}${MICROSOFT_MCP_PATH}`, { ...ping, headers: { ...ping.headers, authorization: "Bearer old-token" } });
    expect(stale.status).toBe(401);
    expect(stale.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });

  it("calls Graph as the person, with their token, and gives back what a model needs", async () => {
    valid.add("t-direct");
    const client = await direct("t-direct");
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).toEqual(["get_me", "search_mail", "get_message", "get_thread", "create_draft", "reply_draft", "send_draft", "list_events", "free_busy", "create_event", "update_event", "cancel_event"]);
    const found = JSON.parse(text(await client.callTool({ name: "search_mail", arguments: { query: "offer", top: 5 } }))) as Record<string, unknown>[];
    expect(found[0]).toMatchObject({ id: "m1", subject: "Offer", from: "Max <max@example.com>", unread: true, preview: "Here's the offer" });
    const search = graphSeen.findLast((g) => g.path.startsWith("/me/messages?"))!;
    expect(search.auth).toBe("Bearer t-direct");
    expect(new URLSearchParams(search.path.split("?")[1]).get("$search")).toBe('"offer"');
    const draft = JSON.parse(text(await client.callTool({ name: "create_draft", arguments: { to: ["max@example.com"], subject: "Re: Offer", body: "Thanks!" } }))) as Record<string, unknown>;
    expect(draft).toEqual({ draft: "d1", link: "https://outlook/d1" });
    expect(graphSeen.at(-1)).toMatchObject({ method: "POST", path: "/me/messages", body: { subject: "Re: Offer", body: { contentType: "Text", content: "Thanks!" }, toRecipients: [{ emailAddress: { address: "max@example.com" } }] } });
    forbid = true;
    const refused = await client.callTool({ name: "get_me", arguments: {} });
    forbid = false;
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("admin may need to allow Ambient's app");
    await client.close();
  });
});

describe("the Outlook connection", () => {
  const folder = () => (s.folders.mcp as unknown as { d: { apps?: unknown } }).d;
  type Service = { id: string; connection: { id: string; needsSignIn: boolean } | null };
  const services = async () => ((await call("GET", "/v1/app/mcp-catalog")).json.services as Service[]);

  it("is offered only where Ambient's Microsoft app is set up", async () => {
    expect((await services()).some((x) => x.id === "outlook")).toBe(false);
    folder().apps = { microsoft: { clientId: "ambient-ms", clientSecret: "ms-s3cret", tokenEndpoint: `${base}/token` } };
    expect((await services()).some((x) => x.id === "outlook")).toBe(true);
  });

  it("signs in at Microsoft with Ambient's app and no resource parameter; then it's checked, and renewed when its token ran out", async () => {
    const out = await call("POST", "/v1/app/mcp-connections", { catalog: "outlook" });
    expect(out.status, JSON.stringify(out.json)).toBe(200);
    const link = new URL(String((out.json.signIn as { url: string }).url));
    expect(`${link.origin}${link.pathname}`).toBe(`${base}/common/oauth2/v2.0/authorize`);
    expect(link.searchParams.get("client_id")).toBe("ambient-ms");
    expect(link.searchParams.get("scope")).toBe("offline_access User.Read Mail.ReadWrite Mail.Send Calendars.ReadWrite");
    expect(link.searchParams.get("prompt")).toBe("select_account");
    expect(link.searchParams.has("resource")).toBe(false);
    expect(JSON.stringify(out.json)).not.toContain("ms-s3cret");

    const back = await fetch(`${s.origin}/v1/mcp/connected?code=good-code&state=${encodeURIComponent(link.searchParams.get("state")!)}`);
    expect(back.status, await back.clone().text()).toBe(200);
    const first = tokenRequests.at(-1)!;
    expect(first.get("grant_type")).toBe("authorization_code");
    expect(first.get("client_secret")).toBe("ms-s3cret");
    expect(first.has("resource")).toBe(false);
    const id = (await services()).find((x) => x.id === "outlook")!.connection!.id;

    const [checked] = (await call("POST", "/v1/app/mcp-connections/check", { id })).json.checks as { ok: boolean; probe: string; tools: number }[];
    expect(checked).toMatchObject({ ok: true, probe: "get_me", tools: 12 });
    expect(graphSeen.at(-1)).toMatchObject({ path: "/me?$select=displayName,mail,userPrincipalName,jobTitle", auth: `Bearer graph-${issued}` });

    // The token ran out: Ambient's server answers 401, the gateway renews the sign-in with the app, and the check passes.
    valid.clear();
    const [renewed] = (await call("POST", "/v1/app/mcp-connections/check", { id })).json.checks as { ok: boolean }[];
    expect(renewed).toMatchObject({ ok: true });
    expect(tokenRequests.at(-1)!.get("grant_type")).toBe("refresh_token");
    expect(tokenRequests.at(-1)!.has("resource")).toBe(false);
  });
});
