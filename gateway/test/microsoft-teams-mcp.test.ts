// A person's own Teams for their bots (bots/microsoft-teams-mcp.ts, "Teams chats"): reading chats and
// channels as the person, and sending as them only from a bot they allowed to, one message at a
// time, each confirmed by them. A stand-in for Graph and Microsoft's sign-in runs on 127.0.0.1.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isSend } from "../src/bots/mcp-confirm.ts";
import { CATALOG } from "../src/bots/mcp-catalog.ts";
import { plain, TEAMS_MCP_PATH, TEAMS_SCOPES } from "../src/bots/microsoft-teams-mcp.ts";
import { appCall, mcpClient, signIn, startStack, text, type AppSession, type Stack } from "./helpers.ts";

const CHAT = "19:max_lena@unq.gbl.spaces";
const CHANNEL = "19:general@thread.tacv2";
const info = { hostname: "srv-teams", os: "Linux 6.8", runner: "0.16.0", claude: "2.1.326 (Claude Code)" };
const daily = { every: "day", time: "09:00", timezone: "Europe/Vienna" };
const seen: { method: string; path: string; body?: unknown }[] = [];
const sent = () => seen.filter((x) => x.method === "POST" && /\/(messages|replies)$/.test(x.path));
let ms: Server;
let base = "";
let s: Stack;
let lena: AppSession;
let host = "";
let computer = "";
let issued = 0;

const call = (method: string, path: string, body?: unknown) => appCall(s, lena.access_token, method, path, body);
const hostCall = async (token: string, method: string, path: string, body?: unknown) => {
  const res = await fetch(`${s.origin}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const t = await res.text();
  return { status: res.status, json: t ? (JSON.parse(t) as Record<string, unknown>) : {} };
};
const client = async (path: string, token: string) => {
  const c = new Client({ name: "t", version: "1" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${s.origin}${path}`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return c;
};
const say = (id: string, name: string, content: string, at: string, more: Record<string, unknown> = {}) => ({ id, messageType: "message", createdDateTime: at, from: { user: { id: name, displayName: name } }, body: { contentType: "html", content }, attachments: [], ...more });

beforeAll(async () => {
  ms = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", base);
      const json = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      if (url.pathname === "/common/v2.0/.well-known/openid-configuration") {
        return json(200, { issuer: `${base}/common/v2.0`, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, response_types_supported: ["code"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["client_secret_post"], jwks_uri: `${base}/keys`, subject_types_supported: ["pairwise"], id_token_signing_alg_values_supported: ["RS256"] });
      }
      if (url.pathname === "/token") return json(200, { access_token: `graph-${++issued}`, token_type: "Bearer", expires_in: 3600, refresh_token: "r" });
      const path = decodeURIComponent(url.pathname.replace("/v1.0", ""));
      seen.push({ method: req.method!, path, ...(raw ? { body: JSON.parse(raw) as unknown } : {}) });
      const me = { userId: "u-lena", displayName: "Lena Vogel", email: "lena@example.com" };
      const direct = { id: CHAT, chatType: "oneOnOne", topic: null, members: [me, { userId: "u-max", displayName: "Max Huber", email: "max@example.com" }], lastMessagePreview: { createdDateTime: "2026-12-28T09:00:00Z", from: { user: { displayName: "Max Huber" } }, body: { contentType: "html", content: "<p>See you</p>" } } };
      const group = { id: "19:offer@thread.v2", chatType: "group", topic: "Offer", members: [me, ...["Ana", "Ben", "Cem", "Dora", "Emil", "Finn", "Gina"].map((n) => ({ userId: n, displayName: n, email: `${n}@example.com` }))], lastMessagePreview: null };
      if (path === "/me") return json(200, { id: "u-lena" });
      if (path === "/me/messages") return json(200, { value: [{ id: "a-private-mail" }] });
      if (path === "/me/chats") return url.searchParams.has("$skiptoken") ? json(200, { value: [group] }) : json(200, { value: [direct], "@odata.nextLink": `${base}/v1.0/me/chats?$skiptoken=2` });
      if (path === `/chats/${CHAT}` && req.method === "GET") return json(200, direct);
      if (path === "/chats/19:offer@thread.v2" && req.method === "GET") return json(200, group);
      if (path === `/chats/${CHAT}/messages` && req.method === "GET") {
        return json(200, { value: [say("3", "Max Huber", '<p>Hi <at id="0">Lena</at>, 5 &lt; 6 &amp; fine</p><p>Bye <emoji alt="👍"></emoji></p>', "2026-12-28T09:00:00Z"), { id: "2", messageType: "systemEventMessage", body: { contentType: "html", content: "<systemEventMessage/>" } }, say("1", "Max Huber", "gone", "2026-12-28T08:00:00Z", { deletedDateTime: "2026-12-28T08:01:00Z" })] });
      }
      if (path === "/me/joinedTeams") return json(200, { value: [{ id: "t1", displayName: "Sales" }, { id: "t2", displayName: "Old", isArchived: true }] });
      if (path === "/teams/t1/channels") return json(200, { value: [{ id: CHANNEL, displayName: "General", membershipType: "standard" }] });
      if (path === "/teams/t1") return json(200, { displayName: "Sales" });
      if (path === `/teams/t1/channels/${CHANNEL}`) return json(200, { displayName: "General" });
      const root = say("p1", "Ana", "<div>Who takes the fair?</div>", "2026-12-27T08:00:00Z");
      if (path === `/teams/t1/channels/${CHANNEL}/messages/p1`) return json(200, root);
      if (path === `/teams/t1/channels/${CHANNEL}/messages` && req.method === "GET") return json(200, { value: [{ ...root, replies: [say("r2", "Ben", "second", "2026-12-27T10:00:00Z"), say("r1", "Cem", "first", "2026-12-27T09:00:00Z")] }] });
      if (path === "/search/query") return json(200, { value: [{ hitsContainers: [{ moreResultsAvailable: false, hits: [{ summary: "the <c0>fair</c0>", resource: { id: "p1", createdDateTime: "2026-12-27T08:00:00Z", from: { emailAddress: { name: "Ana" } }, channelIdentity: { teamId: "t1", channelId: CHANNEL }, webLink: "https://teams/p1" } }, { summary: "fair?", resource: { id: "3", chatId: CHAT, channelIdentity: {}, from: { emailAddress: { name: "Max" } } } }] }] }] });
      if (req.method === "POST" && /\/(messages|replies)$/.test(path)) return json(201, { id: "new", webUrl: "https://teams/new" });
      return json(404, { error: { message: "Not here." } });
    });
  });
  await new Promise<void>((r) => ms.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(ms.address() as AddressInfo).port}`;
  s = await startStack({ ambient: {}, mcpLocal: true, microsoftMcp: { graph: `${base}/v1.0`, authority: `${base}/common/v2.0` } });
  (s.folders.mcp as unknown as { d: { apps?: unknown } }).d.apps = { microsoft: { clientId: "ambient-ms", clientSecret: "s3cret", tokenEndpoint: `${base}/token` } };
  lena = await signIn(s, "apple-lena-teams", "Lena Vogel");
  const code = String((await call("POST", "/v1/app/computers", { name: "Build server" })).json.code);
  host = String((await hostCall("", "POST", "/v1/host/setup", { code, info })).json.token);
  computer = ((await call("GET", "/v1/app/routines")).json.computers as { id: string }[])[0]!.id;
});
afterAll(() => {
  s.close();
  ms.close();
});

describe("Ambient's Teams chats server", () => {
  const parsed = async (name: string, args: Record<string, unknown>) => {
    const c = await client(TEAMS_MCP_PATH, "tok");
    const out = await c.callTool({ name, arguments: args });
    await c.close();
    return out.isError ? { error: text(out) } : (JSON.parse(text(out)) as Record<string, unknown>[]);
  };

  it("lists chats with who's in them, and finds one by a name on a later page", async () => {
    expect(await parsed("list_chats", { top: 5 })).toEqual([{ id: CHAT, kind: "direct", with: ["Max Huber"], last: { from: "Max Huber", at: "2026-12-28T09:00:00Z", text: "See you" } }]);
    expect(await parsed("list_chats", { with: "gina offer" })).toMatchObject([{ name: "Offer", kind: "group" }]);
  });

  it("reads a chat and a channel as plain text, without what was deleted or Teams said itself", async () => {
    expect(await parsed("read_chat", { chatId: CHAT })).toEqual([{ id: "3", from: "Max Huber", at: "2026-12-28T09:00:00Z", text: "Hi Lena, 5 < 6 & fine\nBye 👍" }]);
    expect(await parsed("list_channels", {})).toEqual([{ teamId: "t1", team: "Sales", channels: [{ channelId: CHANNEL, name: "General" }] }]);
    expect(await parsed("read_channel", { teamId: "t1", channelId: CHANNEL })).toMatchObject([{ id: "p1", text: "Who takes the fair?", replies: [{ text: "first" }, { text: "second" }] }]);
    expect(await parsed("search_messages", { query: "fair" })).toMatchObject([{ match: "the fair", teamId: "t1", channelId: CHANNEL }, { chatId: CHAT }]);
  });

  it("follows no path out of chats and channels, whatever a bot passes", async () => {
    const before = seen.length;
    for (const next of ["0~/me/messages?$top=5", "0~/me/chats/../messages?x=1", "0~/me/chats/%2e%2e/messages?x=1", "0~/me/chats/%252e%252e/messages?x=1", "0~/chatsx/messages?x=1", "0~/me/messages/chats?x=1"]) {
      expect(await parsed("read_chat", { chatId: CHAT, next })).toMatchObject({ error: expect.stringContaining("next isn't one") });
    }
    for (const chatId of ["..", "a/b", "a?b", "a\\b"]) expect(await parsed("read_chat", { chatId })).toMatchObject({ error: expect.stringContaining("Not an id") });
    // "/me" is each call's check of the token.
    expect(seen.slice(before).filter((x) => x.path !== "/me")).toEqual([]);
  });

  it("turns Teams' HTML into words", () => {
    expect(plain({ contentType: "html", content: '<ul><li>a</li><li>b</li></ul><img src="x"><p>&#x1F600;&nbsp;&unknown;</p>' })).toBe("- a\n- b\n[picture]😀 &unknown;");
    expect(plain({ contentType: "text", content: "1 < 2" })).toBe("1 < 2");
  });
});

describe("giving a bot one's Teams chats", () => {
  type Conn = { id: string; bots: string[]; acts: string[] | null; tools: { name: string }[]; personal: boolean };
  type Msg = { kind: string; text: string; choices?: string[] | null; details?: string };
  let id = "";
  let rosie = "";
  const questions = async () => ((await call("GET", `/v1/app/routines/${rosie}/thread`)).json.messages as Msg[]).filter((x) => x.kind === "question");
  const grant = (body: Record<string, unknown>) => call("PUT", `/v1/app/mcp-connections/${id}/grants`, body);
  const asked = async (n: number) => {
    for (let i = 0; i < 100; i++) {
      const q = await questions();
      if (q.length >= n) return q.at(-1)!;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("nobody was asked");
  };
  const answer = (t: string) => call("POST", `/v1/app/routines/${rosie}/thread`, { text: t });
  const run = async () => {
    const r = (await hostCall(host, "POST", `/v1/host/routines/${rosie}/runs`)).json as unknown as { run: { id: string }; runToken: string };
    const c = await client(`/v1/bot/mcp/${id}`, r.runToken);
    return { c, end: async () => (await c.close().catch(() => undefined), hostCall(host, "POST", `/v1/host/runs/${r.run.id}`, { status: "succeeded", summary: "ok" })) };
  };

  it("signs in with exactly the permissions the server names", async () => {
    expect(CATALOG.find((x) => x.id === "teams")!.scope).toBe(TEAMS_SCOPES.join(" "));
    const out = await call("POST", "/v1/app/mcp-connections", { catalog: "teams" });
    const link = new URL((out.json.signIn as { url: string }).url);
    expect(link.searchParams.get("scope")).toBe(TEAMS_SCOPES.join(" "));
    expect((await fetch(`${s.origin}/v1/mcp/connected?code=c&state=${encodeURIComponent(link.searchParams.get("state")!)}`)).status).toBe(200);
    const [c] = (await call("GET", "/v1/app/mcp-connections")).json.connections as Conn[];
    expect(c).toMatchObject({ bots: [], acts: [], personal: true });
    expect(c!.tools.map((t) => t.name)).not.toContain("preview_send");
    id = c!.id;
    rosie = ((await call("POST", "/v1/app/routines", { name: "Rosie", prompt: "x", schedule: daily, computer, bot: { isolation: "host" } })).json.routine as { id: string }).id;
  });

  it("reading is one thing: such a bot doesn't have the tools that send, and can't call them", async () => {
    expect((await grant({ bot: rosie, on: true })).json.connection).toMatchObject({ bots: [rosie], acts: [] });
    const { c, end } = await run();
    const names = (await c.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(["list_chats", "read_chat", "list_channels", "read_channel", "read_thread", "search_messages"]);
    expect(text(await c.callTool({ name: "send_chat_message", arguments: { chatId: CHAT, text: "Hi" } }))).toContain("not send as your owner");
    expect(text(await c.callTool({ name: "preview_send", arguments: { tool: "send_chat_message", arguments: {} } }))).toContain("no tool called");
    expect(sent()).toEqual([]);
    expect(await questions()).toEqual([]);
    await end();
  });

  it("allowed to send, it asks for each message: who gets it and the whole text, and only a plain yes sends it", async () => {
    expect((await grant({ bot: rosie, on: true, act: true })).json.connection).toMatchObject({ acts: [rosie] });
    const { c, end } = await run();
    const long = `<b>Hi</b> Max\n${"x".repeat(900)} THE END`;
    const first = c.callTool({ name: "send_chat_message", arguments: { chatId: CHAT, text: long } });
    const q = await asked(1);
    expect(q.text).toContain("Send this as you in Teams, to Max Huber (max@example.com)?");
    expect(q.choices).toEqual(["Send", "Don't send"]);
    expect(q.details).toBe(long);
    expect(sent()).toEqual([]);
    await answer("Send");
    expect(JSON.parse(text(await first))).toEqual({ sent: "new" });
    expect(sent()).toEqual([{ method: "POST", path: `/chats/${CHAT}/messages`, body: { body: { contentType: "html", content: long.replace("<b>", "&lt;b&gt;").replace("</b>", "&lt;/b&gt;").replace("\n", "<br>") } } }]);

    // The next one asks again; "yes, but" isn't a yes, and the bot hears what they said.
    const second = c.callTool({ name: "post_channel_message", arguments: { teamId: "t1", channelId: CHANNEL, replyTo: "p1", text: "I do" } });
    expect((await asked(2)).text).toContain(`in the channel "General" of Sales, under Ana's post "Who takes the fair?"?`);
    await answer("Yes, but say it nicer");
    const no = await second;
    expect(no.isError).toBe(true);
    expect(text(no)).toBe("Nothing was sent. Your owner didn't confirm it. They said: Yes, but say it nicer");
    expect(sent()).toHaveLength(1);
    await end();
  }, 40_000);

  it("taken away while the question is open, a yes sends nothing", async () => {
    const { c, end } = await run();
    const n = (await questions()).length;
    const pending = c.callTool({ name: "send_chat_message", arguments: { chatId: "19:offer@thread.v2", text: "Hi all" } });
    expect((await asked(n + 1)).text).toContain(`to Ana, Ben, Cem, Dora, Emil and 2 more, in the chat "Offer"?`);
    expect((await grant({ bot: rosie, on: true, act: false })).json.connection).toMatchObject({ bots: [rosie], acts: [] });
    await answer("Send");
    expect((await pending).isError).toBe(true);
    expect(sent()).toHaveLength(1);
    await end();
  }, 40_000);

  it("taking the connection away takes sending away too, also when it's given back", async () => {
    await grant({ bot: rosie, on: true, act: true });
    expect((await grant({ bot: rosie, on: false })).json.connection).toMatchObject({ bots: [], acts: [] });
    expect((await grant({ bot: rosie, on: true })).json.connection).toMatchObject({ bots: [rosie], acts: [] });
    expect((await grant({ bot: rosie, on: false, act: true })).status).toBe(400);
  });

  it("Ambient itself can read, never send as the person", async () => {
    expect((await grant({ amb: true, on: true, act: true })).status).toBe(400);
    expect((await grant({ amb: true, on: true })).status).toBe(200);
    const mcp = s.folders.mcp!;
    const me = { kind: "user" as const, uid: lena.user.uid };
    expect((await mcp.granted(me, id, { amb: true }))!.tools.map((t) => t.name)).not.toContain("send_chat_message");
    // Nor has a run that only answers another bot, whatever the tool says about itself: it can't ask its owner.
    const tool = (name: string) => ({ name, description: "", inputSchema: {}, readOnly: true as const });
    expect((await mcp.answering(me, id, [tool("list_chats"), tool("send_chat_message")])).map((t) => t.name)).toEqual(["list_chats"]);
    await expect(mcp.call(me, id, { amb: true }, "send_chat_message", { chatId: CHAT, text: "x" })).rejects.toThrow();
    expect(sent()).toHaveLength(1);
  });

  it("isn't a team's to connect, by name or by its address", async () => {
    const mcp = s.folders.mcp!;
    const team = { kind: "team" as const, teamId: "t" };
    expect((await mcp.catalog({ kind: "user", uid: lena.user.uid })).services.some((x) => x.id === "teams")).toBe(true);
    await expect(mcp.add(team, { catalog: "teams" })).rejects.toThrow("person's own");
    await expect(mcp.add(team, { name: "T", url: `${s.origin}${TEAMS_MCP_PATH}`, key: "k" })).rejects.toThrow("person's own");
  });

  it("the person's AI gives it too", async () => {
    const pat = String((await call("POST", "/v1/app/pats", { label: "Claude" })).json.token);
    const mcp = await mcpClient(`${s.origin}/mcp`, pat);
    const out = text(await mcp.callTool({ name: "grant_mcp_connection", arguments: { connection: id, bot: rosie, on: true, act: true } }));
    expect(out).toContain("asks them before each message");
    expect(text(await mcp.callTool({ name: "grant_mcp_connection", arguments: { connection: id, bot: rosie, on: true, act: false } }))).toBe("Rosie has Teams chats from its next run. It can read, not send as the user (act: true allows that).");
  });

  it("a yes is a yes and nothing more", () => {
    for (const a of ["Send", "yes", "Ja", "ok."]) expect(isSend(a), a).toBe(true);
    for (const a of ["Don't send", "yes but shorter", "send it to Ana instead", "Allow for this run", "no", ""]) expect(isSend(a), a).toBe(false);
  });
});
