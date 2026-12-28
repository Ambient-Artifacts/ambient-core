// Ambient's own Microsoft 365 server (bots/microsoft-mcp.ts) and the Outlook connection: signed in
// at Microsoft with Ambient's Microsoft app (no `resource` parameter, which Microsoft's v2 sign-in
// refuses), checked, renewed when the token ran out, and its tools calling Graph as the person.
// Stand-ins for Graph and for Microsoft's sign-in run on 127.0.0.1.
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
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
/** An attachment whose bytes aren't text, and what was saved to a drive. */
const PDF = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0xfe, 0x80, 0x0a]);
const uploads: Buffer[] = [];
const linkUploads: { bytes: Buffer; range?: string; auth?: string }[] = [];

const call = (method: string, path: string, body?: unknown) => appCall(s, lena.access_token, method, path, body);
const read = (req: IncomingMessage) => new Promise<Buffer>((r) => {
  const chunks: Buffer[] = [];
  req.on("data", (d: Buffer) => chunks.push(d));
  req.on("end", () => r(Buffer.concat(chunks)));
});

beforeAll(async () => {
  ms = createServer((req, res) => {
    void (async () => {
      const bytes = await read(req);
      const raw = bytes.toString("utf8");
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
      // Where an upload link points: no sign-in of its own, the whole file in one request.
      if (url.pathname === "/up('x1')/session" && req.method === "PUT") {
        linkUploads.push({ bytes, range: req.headers["content-range"], auth: req.headers.authorization });
        return json(201, { id: "f9", name: "Angebot.pdf", size: bytes.length });
      }
      // Graph.
      if (url.pathname.startsWith("/v1.0/")) {
        const path = url.pathname.slice(5) + url.search;
        const auth = req.headers.authorization;
        let body: unknown = raw;
        try {
          body = raw ? (JSON.parse(raw) as unknown) : undefined;
        } catch {
          // A file's bytes, kept as text.
        }
        graphSeen.push({ method: req.method ?? "GET", path, auth, ...(body !== undefined ? { body } : {}) });
        if (!valid.has(auth?.slice(7) ?? "")) return json(401, { error: { code: "InvalidAuthenticationToken", message: "Access token has expired." } });
        if (forbid) return json(403, { error: { code: "ErrorAccessDenied", message: "Access is denied." } });
        if (url.pathname === "/v1.0/me") return json(200, { id: "u1", displayName: "Lena Vogel", mail: "lena@example.com", jobTitle: "COO" });
        if (url.pathname === "/v1.0/me/messages" && req.method === "GET") {
          return json(200, { value: [{ id: "m1", subject: "Offer", from: { emailAddress: { name: "Max", address: "max@example.com" } }, toRecipients: [{ emailAddress: { address: "lena@example.com" } }], receivedDateTime: "2026-12-20T09:00:00Z", bodyPreview: "Here's the offer", conversationId: "c1", isRead: false, webLink: "https://outlook/m1" }] });
        }
        if (url.pathname === "/v1.0/me/messages" && req.method === "POST") return json(201, { id: "d1", webLink: "https://outlook/d1" });
        if (url.pathname === "/v1.0/me/calendarView") return json(200, { value: [] });
        // A message's attachments: a PDF, a forwarded mail, a link to a cloud file.
        const attached = [
          { "@odata.type": "#microsoft.graph.fileAttachment", id: "a1", name: "Rechnung März.pdf", contentType: "application/pdf", size: PDF.length, isInline: false },
          { "@odata.type": "#microsoft.graph.itemAttachment", id: "a2", name: "RE: Offer", contentType: null, size: 30, isInline: false },
          { "@odata.type": "#microsoft.graph.referenceAttachment", id: "a3", name: "Plan.xlsx", contentType: null, size: 0, isInline: false },
        ];
        if (url.pathname === "/v1.0/me/messages/m1/attachments") return json(200, { value: attached });
        const att = /^\/v1\.0\/me\/messages\/m1\/attachments\/([^/]+)(\/\$value)?$/.exec(url.pathname);
        if (att && !att[2]) return json(200, attached.find((a) => a.id === att[1]));
        if (att) return att[1] === "a1" ? res.writeHead(200, { "content-type": "application/pdf" }).end(PDF) : res.writeHead(200, { "content-type": "text/plain" }).end("From: max@example.com\r\n\r\nHi");
        if (req.method === "PUT" && (url.pathname.startsWith("/v1.0/me/drive/root:/Rechnungen/") || url.pathname.startsWith("/v1.0/drives/d-sp/items/fo9:/"))) {
          uploads.push(bytes);
          return json(201, { id: "f3", name: decodeURIComponent(url.pathname.split("/").at(-2)!.replace(/:$/, "")), size: bytes.length, file: { mimeType: "application/pdf" }, parentReference: { driveId: "d-me", path: "/drive/root:/Rechnungen" } });
        }
        if (url.pathname.endsWith(":/createUploadSession") && req.method === "POST") return json(200, { uploadUrl: `${base}/up('x1')/session?tempauth=a&b=$c`, expirationDateTime: "2026-12-29T10:00:00Z" });
        // OneDrive and SharePoint files.
        const doc = { id: "x1", name: "Offer.docx", size: 52000, file: { mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }, parentReference: { driveId: "d-sp", path: "/drives/d-sp/root:/Sales" }, webUrl: "https://sp/x1", lastModifiedDateTime: "2026-12-20T10:00:00Z", "@microsoft.graph.downloadUrl": "https://sp/download/x1?tempauth=abc" };
        const notes = { id: "f1", name: "notes.md", size: 12, file: { mimeType: "text/markdown" }, parentReference: { driveId: "d-me", path: "/drive/root:" }, webUrl: "https://od/f1" };
        if (url.pathname === "/v1.0/search/query" && req.method === "POST") return json(200, { value: [{ hitsContainers: [{ hits: [{ summary: "the <c0>offer</c0> for Leica", resource: doc }] }] }] });
        if (url.pathname === "/v1.0/me/drive/root/children" && req.method === "GET") return json(200, { value: [{ id: "fo1", name: "Documents", folder: { childCount: 3 }, parentReference: { driveId: "d-me", path: "/drive/root:" } }, notes] });
        if (url.pathname === "/v1.0/me/drive/root:/Documents/Offers:/children" && req.method === "GET") return json(200, { value: [] });
        if (url.pathname === "/v1.0/me/drive/items/f1") return json(200, notes);
        if (url.pathname === "/v1.0/me/drive/items/f1/content") return res.writeHead(200, { "content-type": "text/markdown", "content-length": "12" }).end("# Notes\nHi!\n");
        if (url.pathname === "/v1.0/drives/d-sp/items/x1") return json(200, doc);
        if (url.pathname === "/v1.0/me/drive/root:/Documents/notes%20new.md:/content" && req.method === "PUT") return json(201, { id: "f2", name: "notes new.md", size: raw.length, file: { mimeType: "text/markdown" }, parentReference: { driveId: "d-me", path: "/drive/root:/Documents" } });
        if (url.pathname === "/v1.0/me/drive/root:/Documents:/children" && req.method === "POST") return json(201, { id: "fo2", name: (JSON.parse(raw) as { name: string }).name, folder: { childCount: 0 }, parentReference: { driveId: "d-me", path: "/drive/root:/Documents" } });
        if (url.pathname === "/v1.0/me/mailFolders" && req.method === "GET") return json(200, { value: [{ id: "f-inbox", displayName: "Inbox", childFolderCount: 1, unreadItemCount: 3, totalItemCount: 40 }] });
        if (url.pathname === "/v1.0/me/mailFolders/inbox/childFolders" && req.method === "POST") return json(201, { id: "f-offers", displayName: (JSON.parse(raw) as { displayName: string }).displayName });
        const move = /^\/v1\.0\/me\/messages\/([^/]+)\/move$/.exec(url.pathname);
        if (move && req.method === "POST") return move[1] === "gone" ? json(404, { error: { message: "The specified object was not found in the store." } }) : json(201, { id: `${move[1]}-moved` });
        if (/^\/v1\.0\/me\/messages\/[^/]+$/.test(url.pathname) && req.method === "PATCH") return json(200, {});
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
    expect(tools).toEqual(["get_me", "search_mail", "get_message", "get_thread", "create_draft", "reply_draft", "send_draft", "list_folders", "create_folder", "move_messages", "update_message", "list_events", "free_busy", "create_event", "update_event", "cancel_event", "search_files", "list_files", "get_file", "upload_file", "create_upload_link", "list_attachments", "save_attachment", "create_drive_folder"]);
    const found = JSON.parse(text(await client.callTool({ name: "search_mail", arguments: { query: "offer", top: 5 } }))) as Record<string, unknown>[];
    expect(found[0]).toMatchObject({ id: "m1", subject: "Offer", from: "Max <max@example.com>", unread: true, preview: "Here's the offer" });
    const search = graphSeen.findLast((g) => g.path.startsWith("/me/messages?"))!;
    expect(search.auth).toBe("Bearer t-direct");
    expect(new URLSearchParams(search.path.split("?")[1]).get("$search")).toBe('"offer"');
    const draft = JSON.parse(text(await client.callTool({ name: "create_draft", arguments: { to: ["max@example.com"], subject: "Re: Offer", body: "Thanks!" } }))) as Record<string, unknown>;
    expect(draft).toEqual({ draft: "d1", link: "https://outlook/d1" });
    expect(graphSeen.at(-1)).toMatchObject({ method: "POST", path: "/me/messages", body: { subject: "Re: Offer", body: { contentType: "Text", content: "Thanks!" }, toRecipients: [{ emailAddress: { address: "max@example.com" } }] } });
    // Sorting mail into folders: list, create inside the inbox, move (new ids back; one that's gone is reported), mark.
    expect(JSON.parse(text(await client.callTool({ name: "list_folders", arguments: {} })))).toEqual([{ id: "f-inbox", name: "Inbox", messages: 40, unread: 3, subfolders: 1 }]);
    expect(JSON.parse(text(await client.callTool({ name: "create_folder", arguments: { name: "Offers", parent: "inbox" } })))).toEqual({ id: "f-offers", name: "Offers" });
    expect(graphSeen.at(-1)).toMatchObject({ method: "POST", path: "/me/mailFolders/inbox/childFolders", body: { displayName: "Offers" } });
    const moved = JSON.parse(text(await client.callTool({ name: "move_messages", arguments: { ids: ["m1", "gone"], folder: "f-offers" } }))) as Record<string, unknown>;
    expect(moved).toMatchObject({ moved: 1, results: [{ id: "m1", newId: "m1-moved" }], failed: [{ id: "gone" }] });
    expect(graphSeen.find((g) => g.path === "/me/messages/m1/move")).toMatchObject({ body: { destinationId: "f-offers" } });
    expect(text(await client.callTool({ name: "update_message", arguments: { id: "m1-moved", read: true, categories: ["Offer"] } }))).toBe("Updated.");
    expect(graphSeen.at(-1)).toMatchObject({ method: "PATCH", path: "/me/messages/m1-moved", body: { isRead: true, categories: ["Offer"] } });
    // Files: search across OneDrive and SharePoint, list by path, read a text file, a Word file as a link, save, make a folder.
    expect(JSON.parse(text(await client.callTool({ name: "search_files", arguments: { query: "offer" } })))).toEqual([{ id: "x1", driveId: "d-sp", name: "Offer.docx", size: 52000, type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", in: "/Sales", modified: "2026-12-20T10:00:00Z", link: "https://sp/x1", match: "the offer for Leica" }]);
    expect((JSON.parse(text(await client.callTool({ name: "list_files", arguments: {} }))) as { name: string }[]).map((f) => f.name)).toEqual(["Documents", "notes.md"]);
    expect(JSON.parse(text(await client.callTool({ name: "list_files", arguments: { path: "Documents/Offers" } })))).toEqual([]);
    expect(JSON.parse(text(await client.callTool({ name: "get_file", arguments: { id: "f1" } })))).toMatchObject({ name: "notes.md", text: "# Notes\nHi!\n" });
    expect(JSON.parse(text(await client.callTool({ name: "get_file", arguments: { id: "x1", driveId: "d-sp" } })))).toMatchObject({ name: "Offer.docx", download: "https://sp/download/x1?tempauth=abc" });
    expect(JSON.parse(text(await client.callTool({ name: "upload_file", arguments: { name: "notes new.md", path: "Documents", text: "# New" } })))).toMatchObject({ id: "f2", name: "notes new.md", in: "/Documents" });
    expect(graphSeen.at(-1)).toMatchObject({ method: "PUT", path: "/me/drive/root:/Documents/notes%20new.md:/content?@microsoft.graph.conflictBehavior=rename" });
    // Overwriting only when asked.
    await client.callTool({ name: "upload_file", arguments: { name: "notes new.md", path: "Documents", text: "# Newer", replace: true } });
    expect(graphSeen.at(-1)!.path).toBe("/me/drive/root:/Documents/notes%20new.md:/content?@microsoft.graph.conflictBehavior=replace");
    expect(JSON.parse(text(await client.callTool({ name: "create_drive_folder", arguments: { name: "Leica", path: "Documents" } })))).toMatchObject({ id: "fo2", name: "Leica", folder: true });
    expect((await client.callTool({ name: "upload_file", arguments: { name: "x.txt" } })).isError).toBe(true);
    // A file on the bot's computer: a link, and a command that works as given, without the person's token.
    const link = JSON.parse(text(await client.callTool({ name: "create_upload_link", arguments: { name: "Angebot.pdf", path: "Documents/Offers" } }))) as { command: string; expires: string };
    expect(link.expires).toBe("2026-12-29T10:00:00Z");
    expect(graphSeen.at(-1)).toMatchObject({ method: "POST", path: "/me/drive/root:/Documents/Offers/Angebot.pdf:/createUploadSession", body: { item: { "@microsoft.graph.conflictBehavior": "rename", name: "Angebot.pdf" } } });
    expect(JSON.stringify(link)).not.toContain("t-direct");
    const local = join(mkdtempSync(join(tmpdir(), "ms-upload-")), "my offer.pdf");
    writeFileSync(local, PDF);
    const sent = await promisify(execFile)("sh", ["-c", link.command.replace("FILE", local)]);
    expect(JSON.parse(sent.stdout)).toMatchObject({ id: "f9" });
    expect(linkUploads).toEqual([{ bytes: PDF, range: `bytes 0-${PDF.length - 1}/${PDF.length}`, auth: undefined }]);
    await client.callTool({ name: "create_upload_link", arguments: { name: "a.pdf", folderId: "fo9", driveId: "d-sp", replace: true } });
    expect(graphSeen.at(-1)).toMatchObject({ path: "/drives/d-sp/items/fo9:/a.pdf:/createUploadSession", body: { item: { "@microsoft.graph.conflictBehavior": "replace" } } });
    expect((await client.callTool({ name: "create_upload_link", arguments: { name: "a.pdf", driveId: "d-sp" } })).isError).toBe(true);
    // Too big to write into a call: refused with the way that works.
    const big = await client.callTool({ name: "upload_file", arguments: { name: "big.txt", text: "x".repeat(1024 * 1024 + 1) } });
    expect(big.isError).toBe(true);
    expect(text(big)).toContain("create_upload_link");
    // A mail's attachments: listed, then copied to a folder byte for byte.
    const listed = JSON.parse(text(await client.callTool({ name: "list_attachments", arguments: { messageId: "m1" } }))) as Record<string, unknown>[];
    expect(listed[0]).toEqual({ id: "a1", name: "Rechnung März.pdf", type: "application/pdf", size: PDF.length });
    expect(listed[2]!.note).toContain("link to a cloud file");
    expect(JSON.parse(text(await client.callTool({ name: "save_attachment", arguments: { messageId: "m1", attachmentId: "a1", path: "Rechnungen" } })))).toMatchObject({ id: "f3", name: "Rechnung März.pdf", in: "/Rechnungen" });
    expect(uploads.at(-1)).toEqual(PDF);
    expect(graphSeen.at(-1)).toMatchObject({ method: "PUT", path: "/me/drive/root:/Rechnungen/Rechnung%20M%C3%A4rz.pdf:/content?@microsoft.graph.conflictBehavior=rename", auth: "Bearer t-direct" });
    // An attached mail becomes an .eml, under a name OneDrive takes; here in a SharePoint folder.
    expect(JSON.parse(text(await client.callTool({ name: "save_attachment", arguments: { messageId: "m1", attachmentId: "a2", folderId: "fo9", driveId: "d-sp" } })))).toMatchObject({ name: "RE- Offer.eml" });
    expect(graphSeen.at(-1)!.path).toContain("/drives/d-sp/items/fo9:/");
    // A link to a cloud file has no bytes, and a drive without a folder isn't guessed at: nothing is saved.
    expect((await client.callTool({ name: "save_attachment", arguments: { messageId: "m1", attachmentId: "a3" } })).isError).toBe(true);
    expect((await client.callTool({ name: "save_attachment", arguments: { messageId: "m1", attachmentId: "a1", driveId: "d-sp" } })).isError).toBe(true);
    expect(uploads).toHaveLength(2);
    forbid = true;
    const refused = await client.callTool({ name: "get_me", arguments: {} });
    forbid = false;
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("signs in again under Connections");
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
    expect(link.searchParams.get("scope")).toBe("offline_access User.Read Mail.ReadWrite Mail.Send Calendars.ReadWrite Files.ReadWrite.All");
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
    expect(checked).toMatchObject({ ok: true, probe: "get_me", tools: 24 });
    expect(graphSeen.at(-1)).toMatchObject({ path: "/me?$select=displayName,mail,userPrincipalName,jobTitle", auth: `Bearer graph-${issued}` });

    // The token ran out: Ambient's server answers 401, the gateway renews the sign-in with the app, and the check passes.
    valid.clear();
    const [renewed] = (await call("POST", "/v1/app/mcp-connections/check", { id })).json.checks as { ok: boolean }[];
    expect(renewed).toMatchObject({ ok: true });
    expect(tokenRequests.at(-1)!.get("grant_type")).toBe("refresh_token");
    expect(tokenRequests.at(-1)!.has("resource")).toBe(false);
  });

  it("a connection made before a deploy that brought new tools gets them on its next use", async () => {
    type Mcp = { startedAt: number; read: (o: unknown, id: string) => Promise<{ tools: { name: string }[]; checkedAt: number } & Record<string, unknown>>; write: (o: unknown, c: unknown) => Promise<void>; granted: (o: unknown, id: string, who: unknown) => Promise<{ tools: { name: string }[] } | null> };
    const mcp = s.folders.mcp as unknown as Mcp;
    const owner = { kind: "user", uid: lena.user.uid };
    const id = (await services()).find((x) => x.id === "outlook")!.connection!.id;
    expect((await call("PUT", `/v1/app/mcp-connections/${id}/grants`, { amb: true, on: true })).status).toBe(200);
    // As kept before the deploy: without the folder tools.
    const kept = await mcp.read(owner, id);
    await mcp.write(owner, { ...kept, tools: kept.tools.filter((t) => !["list_folders", "create_folder", "move_messages", "update_message"].includes(t.name)) });
    expect((await mcp.granted(owner, id, { amb: true }))!.tools).toHaveLength(20);
    // The gateway restarted after that: the next use asks the server again, and keeps what it said.
    mcp.startedAt = Date.now() + 1000;
    try {
      expect((await mcp.granted(owner, id, { amb: true }))!.tools.map((t) => t.name)).toContain("move_messages");
      expect((await mcp.read(owner, id)).tools).toHaveLength(24);
    } finally {
      mcp.startedAt = 0;
    }
  });
});
