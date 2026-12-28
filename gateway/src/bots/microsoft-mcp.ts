// Ambient's own MCP server for Microsoft 365 (docs/bots.md, "MCP connections"): Outlook mail (and
// its folders), calendar, and files (OneDrive, and SharePoint files the person can open) over Graph, for the services Microsoft offers no MCP server of its own for
// that a company can use (its Mail and Calendar servers want a Copilot licence, 2026-12).
//
//   a bot's call ──▶ the gateway's relay (McpConnections, the person's Microsoft sign-in with
//        Ambient's Microsoft app) ──▶ POST <origin>/v1/microsoft/mcp, Bearer <Graph token>
//        ──▶ graph.microsoft.com, as that person ──▶ the answer back
//
// It keeps nothing: each request brings its own Graph token, and every call goes to Graph and
// nowhere else. A token that ran out gets HTTP 401 (not a tool error), so the gateway renews the
// sign-in and asks again, as with any other service. The sign-in itself is Microsoft's: the
// protected-resource document names login.microsoftonline.com, where the person signs in with
// Ambient's app.
import express, { type Request, type Response, type Router } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { decodeJwt } from "jose";
import { z } from "zod";

export const MICROSOFT_MCP_PATH = "/v1/microsoft/mcp";
const GRAPH = "https://graph.microsoft.com/v1.0";
const AUTHORITY = "https://login.microsoftonline.com/common/v2.0";
/** The delegated permissions the catalogue asks for (mcp-catalog.ts), as Microsoft names them. */
export const MICROSOFT_SCOPES = ["offline_access", "User.Read", "Mail.ReadWrite", "Mail.Send", "Calendars.ReadWrite", "Files.ReadWrite.All"];
/** Files read into a tool result as text, at most (bigger or binary ones come as a download link). */
const FILE_TEXT_MAX = 200_000;
/** An attachment copied from a mail to OneDrive, at most: it's held in memory on the way (Graph takes up to 250 MB in one request). */
const ATTACHMENT_MAX = 50 * 1024 * 1024;
/** A file written into a tool call, at most: a model writes every byte of it. Others go through create_upload_link. */
const UPLOAD_MAX = 1024 * 1024;
const TEXT_TYPES = /^(text\/|application\/(json|xml|csv|x-yaml|yaml|javascript))/;
/** One answer, at most. Lists stop well before it, at LIST_MAX, and say how to go on; long texts come in parts of PART_MAX. */
const TEXT_MAX = 60_000;
const LIST_MAX = 20_000;
const PART_MAX = 15_000;
/** One message's text inside a thread; get_message reads the rest. */
const THREAD_BODY_MAX = 6_000;
const THREAD_MESSAGES_MAX = 200;
/** Graph takes a mail attachment in one request under 3 MB; bigger ones in parts under 4 MB (multiples of 320 KB). */
const ATTACH_AT_ONCE = 3_000_000;
const ATTACH_PART = 12 * 327_680;
/** How often a request Microsoft turned away as too many is sent again, and the longest it waits to. */
const RETRIES = 2;
const RETRY_WAIT_MAX_S = 15;
const SELECT_MAIL = "id,subject,from,toRecipients,ccRecipients,receivedDateTime,bodyPreview,conversationId,isRead,hasAttachments,webLink,parentFolderId,categories";
const SELECT_EVENT = "id,subject,start,end,location,attendees,organizer,isOnlineMeeting,onlineMeeting,bodyPreview,isCancelled,webLink";

export interface MicrosoftMcpOptions {
  origin: string;
  /** Tests: a stand-in for graph.microsoft.com/v1.0, and for Microsoft's sign-in. */
  graph?: string;
  authority?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export class GraphFailure extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Graph as one person: their token, and nothing else. */
export class Graph {
  constructor(
    private token: string,
    private o: { base: string; fetchImpl: typeof fetch; timeZone?: string },
  ) {}

  /** Sends a request; one Microsoft turned away as too many (429) waits as long as it says and goes again, and a read also when Graph was briefly away. */
  private async send(url: string, init: RequestInit, ms: number): Promise<globalThis.Response> {
    for (let tries = 0; ; tries++) {
      const res = await this.o.fetchImpl(url, { ...init, signal: AbortSignal.timeout(ms) });
      const again = res.status === 429 || ((res.status === 503 || res.status === 504) && (init.method ?? "GET") === "GET");
      if (!again || tries >= RETRIES) return res;
      const said = res.headers.get("retry-after");
      const wait = said !== null && Number.isFinite(Number(said)) ? Number(said) : 2 ** tries;
      if (wait > RETRY_WAIT_MAX_S) return res;
      await res.body?.cancel();
      await new Promise((r) => setTimeout(r, wait * 1000));
    }
  }

  async call<T = Record<string, unknown>>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    const res = await this.send(`${this.o.base}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }, 60_000);
    const text = await res.text();
    if (!res.ok) {
      let message = text.slice(0, 300);
      try {
        message = (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? message;
      } catch {
        // Kept as Graph sent it.
      }
      throw new GraphFailure(res.status, message || `Microsoft answered ${res.status}.`);
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  /** One page of a list as Graph gives it, and the path of the next. */
  async raw(path: string, headers: Record<string, string> = {}): Promise<{ value: Record<string, unknown>[]; next?: string }> {
    const out = await this.call<{ value?: Record<string, unknown>[]; "@odata.nextLink"?: string }>("GET", path, undefined, headers);
    const link = out["@odata.nextLink"];
    return { value: out.value ?? [], ...(link?.startsWith(`${this.o.base}/`) ? { next: link.slice(this.o.base.length) } : {}) };
  }

  /** A file's bytes (Graph answers with a redirect to the storage, which carries no token). */
  async bytes(path: string, max: number): Promise<{ type: string; data: Buffer } | null> {
    const res = await this.send(`${this.o.base}${path}`, { headers: { authorization: `Bearer ${this.token}` } }, 60_000);
    if (!res.ok) throw new GraphFailure(res.status, `Microsoft answered ${res.status} for the file's content.`);
    const length = Number(res.headers.get("content-length") ?? "0");
    if (length > max) return null;
    const data = Buffer.from(await res.arrayBuffer());
    return data.length > max ? null : { type: res.headers.get("content-type") ?? "", data };
  }

  /** Uploads a file in a single request (Graph takes up to 250 MB this way). */
  async put(path: string, body: Buffer, type: string): Promise<Record<string, unknown>> {
    const res = await this.send(`${this.o.base}${path}`, { method: "PUT", headers: { authorization: `Bearer ${this.token}`, "content-type": type }, body: new Uint8Array(body) }, 120_000);
    const text = await res.text();
    if (!res.ok) {
      let message = text.slice(0, 300);
      try {
        message = (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? message;
      } catch {
        // Kept as Graph sent it.
      }
      throw new GraphFailure(res.status, message);
    }
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
  }

  /** Sends bytes to an upload session's own address, part by part, without the token (Microsoft refuses it there). */
  async parts(uploadUrl: string, data: Buffer): Promise<void> {
    for (let start = 0; start < data.length; start += ATTACH_PART) {
      const part = data.subarray(start, start + ATTACH_PART);
      const res = await this.send(uploadUrl, { method: "PUT", headers: { "content-type": "application/octet-stream", "content-range": `bytes ${start}-${start + part.length - 1}/${data.length}` }, body: new Uint8Array(part) }, 60_000);
      await res.body?.cancel();
      if (!res.ok) throw new GraphFailure(res.status, `Microsoft answered ${res.status} while taking the file.`);
    }
  }

  /**
   * One page of a list, cut between entries so it fits into an answer. `next` (from the page
   * before) is how many entries of a Graph page were already given, and that page's path; it's
   * only followed to the same kind of list (`kind`: the path's last part).
   */
  async page<T>(kind: string, first: string, next: string | undefined, map: (x: never) => T, headers: Record<string, string> = {}): Promise<Page<T>> {
    const m = next === undefined ? null : /^(\d{1,4})~(\/[^?#]*\?.*)$/s.exec(next);
    if (next !== undefined && (!m || !m[2]!.split("?")[0]!.endsWith(`/${kind}`) || m[2]!.includes(".."))) throw new GraphFailure(400, "next isn't one this list gave.");
    const [skip, path] = m ? [Number(m[1]), m[2]!] : [0, first];
    const out = await this.raw(path, headers);
    const rest = out.value.slice(skip).map((x) => map(x as never));
    const given = fitting(rest);
    return new Page(given, given.length < rest.length ? `${skip + given.length}~${path}` : out.next ? `0~${out.next}` : undefined);
  }
}

/** Entries of a list, and what the next call passes to go on. */
export class Page<T> {
  constructor(
    public entries: T[],
    public next?: string,
  ) {}
}

/** The first entries that fit into one answer (always at least one). */
export function fitting<T>(entries: T[]): T[] {
  let size = 0;
  const end = entries.findIndex((e, i) => (size += JSON.stringify(e, null, 1).length) > LIST_MAX && i > 0);
  return end < 0 ? entries : entries.slice(0, end);
}

/** A part of a long text, from a position; `more` says where the next part starts. */
function part(text: string, from = 0): { text: string; more?: string } {
  const end = from + PART_MAX;
  return { text: text.slice(from, end), ...(end < text.length ? { more: `The text goes on (${text.length} characters in all): call again with from: ${end}.` } : {}) };
}

type Recipient = { emailAddress?: { name?: string; address?: string } };
const who = (r?: Recipient) => (r?.emailAddress ? (r.emailAddress.name && r.emailAddress.name !== r.emailAddress.address ? `${r.emailAddress.name} <${r.emailAddress.address}>` : (r.emailAddress.address ?? "")) : "");
const recipients = (list: string[] | undefined) => (list ?? []).map((address) => ({ emailAddress: { address } }));
const ok = (data: unknown) => {
  const value = data instanceof Page ? data.entries : data;
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 1);
  return {
    content: [
      { type: "text" as const, text: text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX)}\n…(cut)` : text },
      ...(data instanceof Page && data.next !== undefined ? [{ type: "text" as const, text: `There's more: the same call with next: ${JSON.stringify(data.next)}` }] : []),
    ],
  };
};

function mail(m: Record<string, unknown>) {
  return {
    id: m.id,
    subject: m.subject,
    from: who(m.from as Recipient),
    to: ((m.toRecipients as Recipient[]) ?? []).map(who),
    ...(((m.ccRecipients as Recipient[]) ?? []).length ? { cc: (m.ccRecipients as Recipient[]).map(who) } : {}),
    received: m.receivedDateTime,
    ...(m.body ? { body: (m.body as { content?: string }).content } : { preview: m.bodyPreview }),
    conversationId: m.conversationId,
    folder: m.parentFolderId,
    ...(((m.categories as string[]) ?? []).length ? { categories: m.categories } : {}),
    unread: m.isRead === false,
    ...(m.hasAttachments ? { attachments: true } : {}),
    link: m.webLink,
  };
}

function event(e: Record<string, unknown>) {
  const at = (x: unknown) => (x as { dateTime?: string; timeZone?: string } | undefined) ?? {};
  return {
    id: e.id,
    subject: e.subject,
    start: `${at(e.start).dateTime} (${at(e.start).timeZone})`,
    end: `${at(e.end).dateTime} (${at(e.end).timeZone})`,
    ...((e.location as { displayName?: string })?.displayName ? { location: (e.location as { displayName: string }).displayName } : {}),
    organizer: who(e.organizer as Recipient),
    attendees: ((e.attendees as (Recipient & { status?: { response?: string } })[]) ?? []).map((a) => `${who(a)}${a.status?.response && a.status.response !== "none" ? ` (${a.status.response})` : ""}`),
    ...(e.isOnlineMeeting ? { joinUrl: (e.onlineMeeting as { joinUrl?: string } | null)?.joinUrl } : {}),
    ...(e.isCancelled ? { cancelled: true } : {}),
    preview: e.bodyPreview,
    link: e.webLink,
  };
}

type Attachment = { "@odata.type"?: string; id: string; name?: string; contentType?: string | null; size?: number; isInline?: boolean };
/** fileAttachment (a file), itemAttachment (a mail, event or contact), or referenceAttachment (a link to a cloud file). */
const attachmentKind = (a: Attachment) => (a["@odata.type"] ?? "").replace("#microsoft.graph.", "");

/** The name an attachment is saved under: without what OneDrive refuses in names; an attached mail, event or contact has no extension of its own. */
function attachmentName(a: Attachment, data: Buffer): string {
  const name = (a.name ?? "").replace(/["*:<>?/\\|\x00-\x1f]/g, "-").replace(/^\s+|[\s.]+$/g, "").slice(0, 200) || "attachment";
  if (attachmentKind(a) !== "itemAttachment") return name;
  const head = data.subarray(0, 100).toString("utf8");
  const ext = head.includes("BEGIN:VCALENDAR") ? ".ics" : head.includes("BEGIN:VCARD") ? ".vcf" : ".eml";
  return name.toLowerCase().endsWith(ext) ? name : `${name}${ext}`;
}

export const nextPage = z.string().max(8000).optional().describe("From the answer before, to go on in the list; the other arguments stay the same");
const when = z.object({ dateTime: z.string().describe("Local time, e.g. 2026-12-22T09:30:00"), timeZone: z.string().describe("IANA or Windows time zone, e.g. Europe/Vienna") });

/** A tool's work as its answer, a refusal in Microsoft's words. */
export const run = (fn: () => Promise<unknown>) => async () => {
  try {
    return ok(await fn());
  } catch (err) {
    const e = err as GraphFailure;
    return { content: [{ type: "text" as const, text: e.status === 403 ? `Microsoft refused it: ${e.message} (a connection made before Ambient asked for this permission signs in again under Connections; in a company, its admin may need to allow it first).` : `Microsoft: ${e.message}` }], isError: true };
  }
};
export const read = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
export const write = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };

/** The tools, for one person's token. */
function server(graph: Graph): McpServer {
  const s = new McpServer({ name: "ambient-microsoft", version: "1.0.0" });

  s.registerTool("get_me", { title: "Who is signed in", description: "The signed-in Microsoft 365 user: name, email and job title.", inputSchema: {}, annotations: read }, () =>
    run(async () => {
      const me = await graph.call("GET", "/me?$select=displayName,mail,userPrincipalName,jobTitle");
      return { name: me.displayName, email: me.mail ?? me.userPrincipalName, jobTitle: me.jobTitle };
    })(),
  );

  s.registerTool(
    "search_mail",
    {
      title: "Search mail",
      description: "Finds Outlook messages: with query, Microsoft's search (words, from:, subject:, received>=2026-12-01); without it, the newest first. Gives previews; get_message reads one in full.",
      inputSchema: { query: z.string().max(500).optional(), folder: z.string().max(100).optional().describe("inbox, sentitems, drafts, archive, or a folder id; all mail when left out"), top: z.number().int().min(1).max(50).optional(), next: nextPage },
      annotations: read,
    },
    ({ query, folder, top, next }) =>
      run(async () => {
        const base = folder ? `/me/mailFolders/${encodeURIComponent(folder)}/messages` : "/me/messages";
        const q = new URLSearchParams({ $select: SELECT_MAIL, $top: String(top ?? 15) });
        if (query) q.set("$search", `"${query.replace(/"/g, "")}"`);
        else q.set("$orderby", "receivedDateTime desc");
        return graph.page("messages", `${base}?${q.toString()}`, next, mail);
      })(),
  );

  s.registerTool("get_message", { title: "Read a message", description: "One Outlook message in full, as plain text. Its conversationId finds the rest of the thread with get_thread; attachments: true means list_attachments shows its files. A long text comes in parts.", inputSchema: { id: z.string().min(1).max(500), from: z.number().int().min(0).optional().describe("Where the text goes on, from the answer before") }, annotations: read }, ({ id, from }) =>
    run(async () => {
      const m = mail(await graph.call("GET", `/me/messages/${encodeURIComponent(id)}?$select=${SELECT_MAIL},body`, undefined, { prefer: 'outlook.body-content-type="text"' }));
      const body = part("body" in m ? String(m.body ?? "") : "", from);
      return { ...m, body: body.text, ...(body.more ? { more: body.more } : {}) };
    })(),
  );

  s.registerTool("get_thread", { title: "Read a thread", description: "Every message of one conversation (its conversationId), oldest first, as plain text. A very long message is cut; get_message reads all of it.", inputSchema: { conversationId: z.string().min(1).max(500), next: nextPage }, annotations: read }, ({ conversationId, next }) =>
    run(async () => {
      const q = new URLSearchParams({ $filter: `conversationId eq '${conversationId.replace(/'/g, "''")}'`, $select: `${SELECT_MAIL},body`, $top: "50" });
      // All of it first: Graph can't sort this list, so its pages don't come in order.
      const all: Record<string, unknown>[] = [];
      let at: string | undefined;
      do {
        const got = await graph.raw(at ?? `/me/messages?${q.toString()}`, { prefer: 'outlook.body-content-type="text"' });
        all.push(...got.value);
        at = got.next;
      } while (at && all.length < THREAD_MESSAGES_MAX);
      const messages = all
        .map((x) => {
          const m = mail(x);
          const body = "body" in m ? String(m.body ?? "") : "";
          return body.length > THREAD_BODY_MAX ? { ...m, body: `${body.slice(0, THREAD_BODY_MAX)}\n…(cut: get_message reads all of it)` } : m;
        })
        .sort((a, b) => String(a.received).localeCompare(String(b.received)));
      const start = next === undefined ? 0 : Number(next);
      if (!Number.isInteger(start) || start < 0) throw new GraphFailure(400, "next isn't one this list gave.");
      const given = fitting(messages.slice(start));
      const end = start + given.length;
      const missing = at ? [{ note: `A very long thread: only ${messages.length} of its messages are here. search_mail finds others.` }] : [];
      return end < messages.length ? new Page(given, String(end)) : new Page([...given, ...missing]);
    })(),
  );

  s.registerTool(
    "create_draft",
    { title: "Draft a message", description: "A new message in Drafts, not sent. attach_file adds files, update_draft changes it, send_draft sends it.", inputSchema: { to: z.array(z.string().email()).min(1).max(50), cc: z.array(z.string().email()).max(50).optional(), bcc: z.array(z.string().email()).max(50).optional(), subject: z.string().max(500), body: z.string().max(100_000) }, annotations: write },
    ({ to, cc, bcc, subject, body }) =>
      run(async () => {
        const d = await graph.call("POST", "/me/messages", { subject, body: { contentType: "Text", content: body }, toRecipients: recipients(to), ccRecipients: recipients(cc), ...(bcc ? { bccRecipients: recipients(bcc) } : {}) });
        return { draft: d.id, link: d.webLink };
      })(),
  );

  s.registerTool(
    "reply_draft",
    { title: "Draft a reply", description: "A reply to a message, in Drafts, not sent: to its sender, or to everyone with all: true. send_draft sends it.", inputSchema: { id: z.string().min(1).max(500), body: z.string().max(100_000), all: z.boolean().optional() }, annotations: write },
    ({ id, body, all }) =>
      run(async () => {
        const d = await graph.call("POST", `/me/messages/${encodeURIComponent(id)}/${all ? "createReplyAll" : "createReply"}`, { comment: body });
        return { draft: d.id, link: d.webLink };
      })(),
  );

  s.registerTool(
    "forward_draft",
    { title: "Draft a forward", description: "Forwards a message to others, in Drafts, not sent; body goes above the forwarded text. attachments: true in the answer means the message's files are in it. send_draft sends it.", inputSchema: { id: z.string().min(1).max(500), to: z.array(z.string().email()).min(1).max(50), body: z.string().max(100_000).optional() }, annotations: write },
    ({ id, to, body }) =>
      run(async () => {
        const d = await graph.call("POST", `/me/messages/${encodeURIComponent(id)}/createForward`, { comment: body ?? "", toRecipients: recipients(to) });
        return { draft: d.id, ...(d.hasAttachments ? { attachments: true } : {}), link: d.webLink };
      })(),
  );

  /** Refuses a message that isn't in Drafts any more, before anything is changed on it. */
  const mustBeDraft = async (id: string) => {
    const m = await graph.call<{ isDraft?: boolean }>("GET", `/me/messages/${encodeURIComponent(id)}?$select=id,isDraft`);
    if (!m.isDraft) throw new GraphFailure(400, "This message isn't a draft, so it can't be changed.");
  };

  s.registerTool(
    "update_draft",
    { title: "Change a draft", description: "Changes a message in Drafts: only the fields given. Recipients given replace that list. body replaces the whole text, in a reply or forward also the quoted message below it.", inputSchema: { id: z.string().min(1).max(500), to: z.array(z.string().email()).max(50).optional(), cc: z.array(z.string().email()).max(50).optional(), bcc: z.array(z.string().email()).max(50).optional(), subject: z.string().max(500).optional(), body: z.string().max(100_000).optional() }, annotations: write },
    ({ id, to, cc, bcc, subject, body }) =>
      run(async () => {
        const change = {
          ...(to ? { toRecipients: recipients(to) } : {}),
          ...(cc ? { ccRecipients: recipients(cc) } : {}),
          ...(bcc ? { bccRecipients: recipients(bcc) } : {}),
          ...(subject !== undefined ? { subject } : {}),
          ...(body !== undefined ? { body: { contentType: "Text", content: body } } : {}),
        };
        if (!Object.keys(change).length) return "Nothing to change.";
        await mustBeDraft(id);
        const d = await graph.call("PATCH", `/me/messages/${encodeURIComponent(id)}`, change);
        return { draft: d.id ?? id, link: d.webLink };
      })(),
  );

  s.registerTool("send_draft", { title: "Send a draft", description: "Sends a message from Drafts (create_draft, reply_draft or forward_draft).", inputSchema: { id: z.string().min(1).max(500) }, annotations: { ...write, destructiveHint: true } }, ({ id }) =>
    run(async () => {
      await graph.call("POST", `/me/messages/${encodeURIComponent(id)}/send`);
      return "Sent.";
    })(),
  );

  s.registerTool(
    "list_folders",
    { title: "Mail folders", description: "The user's mail folders with their ids and counts: the top level, or one folder's subfolders (parent: its id). Well-known names work as ids too: inbox, archive, sentitems, drafts, deleteditems, junkemail.", inputSchema: { parent: z.string().max(500).optional() }, annotations: read },
    ({ parent }) =>
      run(async () => {
        const base = parent ? `/me/mailFolders/${encodeURIComponent(parent)}/childFolders` : "/me/mailFolders";
        const out = await graph.call<{ value: { id: string; displayName: string; childFolderCount?: number; unreadItemCount?: number; totalItemCount?: number }[] }>("GET", `${base}?$top=200&$select=id,displayName,childFolderCount,unreadItemCount,totalItemCount`);
        return out.value.map((f) => ({ id: f.id, name: f.displayName, messages: f.totalItemCount, unread: f.unreadItemCount, ...(f.childFolderCount ? { subfolders: f.childFolderCount } : {}) }));
      })(),
  );

  s.registerTool(
    "create_folder",
    { title: "Create a mail folder", description: "A new mail folder at the top level, or inside another (parent: its id or a well-known name such as inbox). Gives its id, for move_messages.", inputSchema: { name: z.string().min(1).max(255), parent: z.string().max(500).optional() }, annotations: write },
    ({ name, parent }) =>
      run(async () => {
        const f = await graph.call("POST", parent ? `/me/mailFolders/${encodeURIComponent(parent)}/childFolders` : "/me/mailFolders", { displayName: name });
        return { id: f.id, name: f.displayName };
      })(),
  );

  s.registerTool(
    "move_messages",
    {
      title: "Move messages",
      description: "Moves messages (their ids, up to 50) into a folder: its id from list_folders or create_folder, or a well-known name (inbox, archive, deleteditems, junkemail). A moved message gets a new id; the new ids come back.",
      inputSchema: { ids: z.array(z.string().min(1).max(500)).min(1).max(50), folder: z.string().min(1).max(500) },
      annotations: write,
    },
    ({ ids, folder }) =>
      run(async () => {
        const results: { id: string; newId?: string; error?: string }[] = [];
        // A few at a time: Graph throttles a mailbox that gets many at once.
        for (let i = 0; i < ids.length; i += 5) {
          results.push(
            ...(await Promise.all(
              ids.slice(i, i + 5).map(async (id) => {
                try {
                  const m = await graph.call("POST", `/me/messages/${encodeURIComponent(id)}/move`, { destinationId: folder });
                  return { id, newId: String(m.id) };
                } catch (err) {
                  return { id, error: (err as Error).message };
                }
              }),
            )),
          );
        }
        const failed = results.filter((r) => r.error);
        if (failed.length === results.length) throw new GraphFailure(400, failed[0]!.error!);
        return { moved: results.length - failed.length, ...(failed.length ? { failed } : {}), results: results.filter((r) => !r.error).map((r) => ({ id: r.id, newId: r.newId })) };
      })(),
  );

  s.registerTool(
    "update_message",
    { title: "Mark or categorize a message", description: "Marks a message read or unread, sets its Outlook categories (replacing them), or flags it for follow-up.", inputSchema: { id: z.string().min(1).max(500), read: z.boolean().optional(), categories: z.array(z.string().max(255)).max(25).optional(), flagged: z.boolean().optional() }, annotations: write },
    ({ id, read: isRead, categories, flagged }) =>
      run(async () => {
        const body = { ...(isRead !== undefined ? { isRead } : {}), ...(categories ? { categories } : {}), ...(flagged !== undefined ? { flag: { flagStatus: flagged ? "flagged" : "notFlagged" } } : {}) };
        if (!Object.keys(body).length) return "Nothing to change.";
        await graph.call("PATCH", `/me/messages/${encodeURIComponent(id)}`, body);
        return "Updated.";
      })(),
  );

  s.registerTool(
    "list_events",
    { title: "Calendar events", description: "Events on the signed-in user's calendar between two times (recurring ones as their single occurrences).", inputSchema: { start: z.string().describe("ISO time, e.g. 2026-12-22T00:00:00Z"), end: z.string(), timeZone: z.string().max(64).optional().describe("Times in this zone (IANA), else UTC"), next: nextPage }, annotations: read },
    ({ start, end, timeZone, next }) =>
      run(async () => {
        const q = new URLSearchParams({ startDateTime: start, endDateTime: end, $select: SELECT_EVENT, $orderby: "start/dateTime", $top: "100" });
        return graph.page("calendarView", `/me/calendarView?${q.toString()}`, next, event, timeZone ? { prefer: `outlook.timezone="${timeZone.replace(/"/g, "")}"` } : {});
      })(),
  );

  s.registerTool(
    "free_busy",
    { title: "Free and busy times", description: "When people (the user's colleagues, by email) are busy between two times, to find a slot for a meeting.", inputSchema: { emails: z.array(z.string().email()).min(1).max(20), start: when, end: when }, annotations: read },
    ({ emails, start, end }) =>
      run(async () => {
        const out = await graph.call<{ value: { scheduleId: string; scheduleItems?: { status: string; start: { dateTime: string }; end: { dateTime: string } }[]; error?: { message?: string } }[] }>("POST", "/me/calendar/getSchedule", { schedules: emails, startTime: start, endTime: end, availabilityViewInterval: 30 });
        return out.value.map((p) => ({ email: p.scheduleId, ...(p.error ? { error: p.error.message } : { busy: (p.scheduleItems ?? []).map((i) => `${i.start.dateTime}–${i.end.dateTime} ${i.status}`) }), timeZone: start.timeZone }));
      })(),
  );

  const eventFields = {
    subject: z.string().max(500),
    start: when,
    end: when,
    attendees: z.array(z.string().email()).max(100).optional(),
    body: z.string().max(50_000).optional(),
    location: z.string().max(500).optional(),
    online: z.boolean().optional().describe("With a Teams meeting link"),
  };
  const eventBody = (e: { subject?: string; start?: unknown; end?: unknown; attendees?: string[]; body?: string; location?: string; online?: boolean }) => ({
    ...(e.subject !== undefined ? { subject: e.subject } : {}),
    ...(e.start ? { start: e.start } : {}),
    ...(e.end ? { end: e.end } : {}),
    ...(e.attendees ? { attendees: e.attendees.map((address) => ({ emailAddress: { address }, type: "required" })) } : {}),
    ...(e.body !== undefined ? { body: { contentType: "Text", content: e.body } } : {}),
    ...(e.location !== undefined ? { location: { displayName: e.location } } : {}),
    ...(e.online ? { isOnlineMeeting: true, onlineMeetingProvider: "teamsForBusiness" } : {}),
  });

  s.registerTool("create_event", { title: "Create an event", description: "A new event on the user's calendar; attendees get an invitation.", inputSchema: eventFields, annotations: write }, (args) =>
    run(async () => event(await graph.call("POST", "/me/events", eventBody(args))))(),
  );

  s.registerTool(
    "update_event",
    { title: "Change an event", description: "Changes an event the user organizes: only the fields given. Attendees given replace the list.", inputSchema: { id: z.string().min(1).max(500), ...Object.fromEntries(Object.entries(eventFields).map(([k, v]) => [k, v.optional()])) }, annotations: write },
    (args) =>
      run(async () => {
        const { id, ...rest } = args as { id: string } & Record<string, unknown>;
        return event(await graph.call("PATCH", `/me/events/${encodeURIComponent(id)}`, eventBody(rest)));
      })(),
  );

  s.registerTool("cancel_event", { title: "Cancel an event", description: "Cancels an event the user organizes; attendees get the cancellation with the comment.", inputSchema: { id: z.string().min(1).max(500), comment: z.string().max(5000).optional() }, annotations: { ...write, destructiveHint: true } }, ({ id, comment }) =>
    run(async () => {
      await graph.call("POST", `/me/events/${encodeURIComponent(id)}/cancel`, { comment: comment ?? "" });
      return "Cancelled.";
    })(),
  );

  // ---- files: OneDrive, and SharePoint files the person can open ----

  type DriveItem = { id: string; name: string; size?: number; webUrl?: string; lastModifiedDateTime?: string; folder?: { childCount?: number }; file?: { mimeType?: string }; parentReference?: { driveId?: string; path?: string }; lastModifiedBy?: { user?: { displayName?: string } }; "@microsoft.graph.downloadUrl"?: string };
  const item = (i: DriveItem) => ({
    id: i.id,
    driveId: i.parentReference?.driveId,
    name: i.name,
    ...(i.folder ? { folder: true, items: i.folder.childCount } : { size: i.size, type: i.file?.mimeType }),
    ...(i.parentReference?.path ? { in: i.parentReference.path.replace(/^\/drives?(\/[^/]+)?\/root:?/, "") || "/" } : {}),
    modified: i.lastModifiedDateTime,
    ...(i.lastModifiedBy?.user?.displayName ? { by: i.lastModifiedBy.user.displayName } : {}),
    link: i.webUrl,
  });
  /** An item by its id, in the person's OneDrive or in another drive (a SharePoint library, a shared folder). */
  const at = (id: string, driveId?: string) => (driveId ? `/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(id)}` : `/me/drive/items/${encodeURIComponent(id)}`);
  const drivePath = (path: string) => path.split("/").filter(Boolean).map(encodeURIComponent).join("/");
  /** Where a file's bytes go: a folder by its id, or a path in the person's OneDrive. A file already there is kept unless replace is asked for. */
  type Target = { path?: string; folderId?: string; driveId?: string; replace?: boolean };
  const fileAt = (name: string, to: Target) => {
    if (to.driveId && !to.folderId) throw new GraphFailure(400, "driveId goes with folderId: the folder in that drive to save to.");
    return to.folderId ? `${at(to.folderId, to.driveId)}:/${encodeURIComponent(name)}:` : `/me/drive/root:/${[drivePath(to.path ?? ""), encodeURIComponent(name)].filter(Boolean).join("/")}:`;
  };
  const conflict = (to: Target) => (to.replace ? "replace" : "rename");
  const uploadTo = (name: string, to: Target) => `${fileAt(name, to)}/content?@microsoft.graph.conflictBehavior=${conflict(to)}`;

  s.registerTool(
    "search_files",
    { title: "Search files", description: "Finds files and folders by name and content across the user's OneDrive, files shared with them, and SharePoint sites they can open. Gives ids (with driveId) for get_file and list_files.", inputSchema: { query: z.string().min(1).max(500), top: z.number().int().min(1).max(50).optional(), next: nextPage }, annotations: read },
    ({ query, top, next }) =>
      run(async () => {
        const from = next === undefined ? 0 : Number(next);
        if (!Number.isInteger(from) || from < 0) throw new GraphFailure(400, "next isn't one this list gave.");
        const out = await graph.call<{ value?: { hitsContainers?: { moreResultsAvailable?: boolean; hits?: { summary?: string; resource: DriveItem }[] }[] }[] }>("POST", "/search/query", { requests: [{ entityTypes: ["driveItem"], query: { queryString: query }, from, size: top ?? 15 }] });
        const found = out.value?.[0]?.hitsContainers?.[0];
        const hits = (found?.hits ?? []).map((h) => ({ ...item(h.resource), ...(h.summary ? { match: h.summary.replace(/<[^>]+>/g, "") } : {}) }));
        const given = fitting(hits);
        return new Page(given, given.length < hits.length || (found?.moreResultsAvailable && hits.length) ? String(from + given.length) : undefined);
      })(),
  );

  s.registerTool(
    "list_files",
    { title: "List a folder", description: "What's in a folder: the user's OneDrive root when nothing is given, a path in their OneDrive (Documents/Offers), or a folder's id (with driveId for a SharePoint library or shared folder).", inputSchema: { path: z.string().max(1000).optional(), id: z.string().max(500).optional(), driveId: z.string().max(500).optional(), next: nextPage }, annotations: read },
    ({ path, id, driveId, next }) =>
      run(async () => {
        const base = id ? `${at(id, driveId)}/children` : path && drivePath(path) ? `/me/drive/root:/${drivePath(path)}:/children` : "/me/drive/root/children";
        return graph.page("children", `${base}?$top=200`, next, item);
      })(),
  );

  s.registerTool(
    "get_file",
    { title: "Read a file", description: "A file's details, and its text when it's a text file (txt, md, csv, json…) up to 200 KB; a long text comes in parts. Every file comes with a download link good for about an hour: Word, Excel, PDF and images are fetched with it and opened with your own tools.", inputSchema: { id: z.string().min(1).max(500), driveId: z.string().max(500).optional(), from: z.number().int().min(0).optional().describe("Where the text goes on, from the answer before") }, annotations: read },
    ({ id, driveId, from }) =>
      run(async () => {
        const i = await graph.call<DriveItem>("GET", at(id, driveId));
        if (i.folder) return { ...item(i), note: "A folder: list_files shows what's in it." };
        const type = i.file?.mimeType ?? "";
        const textish = TEXT_TYPES.test(type) || /\.(txt|md|csv|tsv|json|xml|ya?ml|log|html?)$/i.test(i.name);
        if (textish && (i.size ?? 0) <= FILE_TEXT_MAX) {
          const got = await graph.bytes(`${at(id, driveId)}/content`, FILE_TEXT_MAX);
          if (got) return { ...item(i), download: i["@microsoft.graph.downloadUrl"], ...part(got.data.toString("utf8"), from) };
        }
        return { ...item(i), download: i["@microsoft.graph.downloadUrl"] };
      })(),
  );

  s.registerTool(
    "upload_file",
    { title: "Save a file", description: "Saves a small file (up to 1 MB) written into this call: a text, or a tiny file as base64. A file that exists on your computer (PDF, Word, Excel, images) goes through create_upload_link instead. Saves at a path in the user's OneDrive, or in a folder by its id (with driveId for SharePoint). An existing file of that name is kept, and the new one gets a new name; replace: true overwrites it instead (only when the user asked for that).", inputSchema: { name: z.string().min(1).max(255), path: z.string().max(1000).optional().describe("Folder path in OneDrive, e.g. Documents/Offers; the root when left out"), folderId: z.string().max(500).optional(), driveId: z.string().max(500).optional(), text: z.string().optional(), base64: z.string().optional(), replace: z.boolean().optional() }, annotations: write },
    ({ name, path, folderId, driveId, text, base64, replace }) =>
      run(async () => {
        if ((text === undefined) === (base64 === undefined)) throw new GraphFailure(400, "Give the file as text or as base64, one of them.");
        const body = text !== undefined ? Buffer.from(text, "utf8") : Buffer.from(base64!, "base64");
        if (body.length > UPLOAD_MAX) throw new GraphFailure(400, "Files over 1 MB can't be saved this way: create_upload_link takes them from your computer.");
        const saved = await graph.put(uploadTo(name, { path, folderId, driveId, replace }), body, text !== undefined ? "text/plain" : "application/octet-stream");
        return item(saved as unknown as DriveItem);
      })(),
  );

  s.registerTool(
    "create_upload_link",
    {
      title: "Upload a file from your computer",
      description: "A link to upload one file from your computer straight to the user's OneDrive (a folder path) or to a folder by its id (with driveId for SharePoint or a shared folder), with the command that does it. For any file that exists on your computer, whatever its size. The file is there once the upload answered with its id and name. Whoever has the link can upload that file until it runs out: use it only for the upload, never put it in a message or a file. An existing file of that name is kept, and the new one gets a new name; replace: true overwrites it instead (only when the user asked for that).",
      inputSchema: {
        name: z.string().min(1).max(255).describe("The file's name in OneDrive, with its extension"),
        path: z.string().max(1000).optional().describe("Folder path in OneDrive, e.g. Documents/Offers; the root when left out"),
        folderId: z.string().max(500).optional(),
        driveId: z.string().max(500).optional(),
        replace: z.boolean().optional(),
      },
      annotations: write,
    },
    ({ name, path, folderId, driveId, replace }) =>
      run(async () => {
        const to = { path, folderId, driveId, replace };
        const session = await graph.call<{ uploadUrl: string; expirationDateTime?: string }>("POST", `${fileAt(name, to)}/createUploadSession`, { item: { "@microsoft.graph.conflictBehavior": conflict(to), name } });
        // In single quotes for the shell; a quote in the link itself is closed, escaped and opened again.
        const quoted = `'${session.uploadUrl.replace(/'/g, "'\\''")}'`;
        return {
          uploadUrl: session.uploadUrl,
          expires: session.expirationDateTime,
          command: `f='FILE'; n=$(wc -c < "$f"); curl -sS --fail-with-body -T "$f" -H "Content-Range: bytes 0-$((n-1))/$((n))" ${quoted}`,
          note: "Put the file's path in place of FILE. No Authorization header: Microsoft refuses the upload with one. From 60 MB on, send it in parts, in order, each a multiple of 327680 bytes and under 60 MB, each with its own Content-Range; every part but the last answers 202. An empty file can't be uploaded this way: use upload_file.",
        };
      })(),
  );

  s.registerTool(
    "list_attachments",
    { title: "A message's attachments", description: "The files attached to an Outlook message: names, types, sizes, and the ids save_attachment takes. inline: true is a picture in the text, such as a signature's logo.", inputSchema: { messageId: z.string().min(1).max(500) }, annotations: read },
    ({ messageId }) =>
      run(async () => {
        const out = await graph.call<{ value: Attachment[] }>("GET", `/me/messages/${encodeURIComponent(messageId)}/attachments?$select=id,name,contentType,size,isInline`);
        return out.value.map((a) => ({
          id: a.id,
          name: a.name,
          ...(a.contentType ? { type: a.contentType } : {}),
          size: a.size,
          ...(a.isInline ? { inline: true } : {}),
          ...(attachmentKind(a) === "itemAttachment" ? { note: "An attached mail, event or contact." } : {}),
          ...(attachmentKind(a) === "referenceAttachment" ? { note: "A link to a cloud file, not a file: search_files may find it." } : {}),
        }));
      })(),
  );

  s.registerTool(
    "save_attachment",
    {
      title: "Save an attachment to OneDrive",
      description: "Copies one attachment of an Outlook message (ids from list_attachments) as it is, up to 50 MB, to a path in the user's OneDrive, or to a folder by its id (with driveId for SharePoint or a shared folder). To read a PDF, Word or Excel attachment, save it and open it with get_file. An existing file of that name is kept, and the new one gets a new name; replace: true overwrites it instead (only when the user asked for that).",
      inputSchema: {
        messageId: z.string().min(1).max(500),
        attachmentId: z.string().min(1).max(1000),
        name: z.string().min(1).max(255).optional().describe("Another file name, with its extension; the attachment's own when left out"),
        path: z.string().max(1000).optional().describe("Folder path in OneDrive, e.g. Documents/Offers; the root when left out"),
        folderId: z.string().max(500).optional(),
        driveId: z.string().max(500).optional(),
        replace: z.boolean().optional(),
      },
      annotations: write,
    },
    ({ messageId, attachmentId, name, path, folderId, driveId, replace }) =>
      run(async () => {
        const to = { path, folderId, driveId, replace };
        fileAt("check", to); // Refuses a drive without a folder before anything is fetched.
        const from = `/me/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`;
        const a = await graph.call<Attachment>("GET", `${from}?$select=id,name,contentType,size,isInline`);
        if (attachmentKind(a) === "referenceAttachment") throw new GraphFailure(400, "This attachment is a link to a cloud file, not a file: search_files may find it.");
        const got = await graph.bytes(`${from}/$value`, ATTACHMENT_MAX);
        if (!got) throw new GraphFailure(400, "Attachments over 50 MB can't be saved this way.");
        const saved = await graph.put(uploadTo(name ?? attachmentName(a, got.data), to), got.data, "application/octet-stream");
        return item(saved as unknown as DriveItem);
      })(),
  );

  s.registerTool(
    "attach_file",
    { title: "Attach a file to a draft", description: "Attaches a copy of a file from OneDrive or SharePoint (its id from search_files, list_files or an upload) to a message in Drafts, up to 50 MB; many mailboxes send less, often 25 MB in all. A file on your computer is uploaded with create_upload_link first.", inputSchema: { draftId: z.string().min(1).max(500), fileId: z.string().min(1).max(500), driveId: z.string().max(500).optional(), name: z.string().min(1).max(255).optional().describe("Another name in the mail, with its extension") }, annotations: write },
    ({ draftId, fileId, driveId, name }) =>
      run(async () => {
        await mustBeDraft(draftId);
        const i = await graph.call<DriveItem>("GET", at(fileId, driveId));
        if (i.folder) throw new GraphFailure(400, "That's a folder: only files can be attached.");
        const got = await graph.bytes(`${at(fileId, driveId)}/content`, ATTACHMENT_MAX);
        if (!got) throw new GraphFailure(400, "Files over 50 MB can't be attached: send a link to the file instead.");
        const to = `/me/messages/${encodeURIComponent(draftId)}/attachments`;
        const as = name ?? i.name;
        if (got.data.length < ATTACH_AT_ONCE) {
          await graph.call("POST", to, { "@odata.type": "#microsoft.graph.fileAttachment", name: as, contentType: i.file?.mimeType ?? "application/octet-stream", contentBytes: got.data.toString("base64") });
        } else {
          const session = await graph.call<{ uploadUrl: string }>("POST", `${to}/createUploadSession`, { AttachmentItem: { attachmentType: "file", name: as, size: got.data.length } });
          await graph.parts(session.uploadUrl, got.data);
        }
        return { attached: as, size: got.data.length };
      })(),
  );

  s.registerTool(
    "create_drive_folder",
    { title: "Create a folder in OneDrive", description: "A new folder at a path in the user's OneDrive, or inside a folder by its id (with driveId for SharePoint). An existing folder of that name is kept, and the new one gets a new name.", inputSchema: { name: z.string().min(1).max(255), path: z.string().max(1000).optional(), parentId: z.string().max(500).optional(), driveId: z.string().max(500).optional() }, annotations: write },
    ({ name, path, parentId, driveId }) =>
      run(async () => {
        const base = parentId ? `${at(parentId, driveId)}/children` : path && drivePath(path) ? `/me/drive/root:/${drivePath(path)}:/children` : "/me/drive/root/children";
        return item(await graph.call<DriveItem>("POST", base, { name, folder: {}, "@microsoft.graph.conflictBehavior": "rename" }));
      })(),
  );

  return s;
}

/**
 * Whether a token is still good, so that one that ran out gets HTTP 401 before any tool runs:
 * a work or school account's token says when it runs out; another (a personal account's, which
 * isn't a JWT) is asked about at Graph.
 */
async function live(token: string, o: { base: string; fetchImpl: typeof fetch; now: () => number }): Promise<boolean> {
  try {
    const exp = decodeJwt(token).exp;
    if (typeof exp === "number") return exp * 1000 > o.now() + 30_000;
  } catch {
    // Not a JWT.
  }
  const res = await o.fetchImpl(`${o.base}/me?$select=id`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) }).catch(() => null);
  return !!res && res.status !== 401;
}

export function microsoftMcpRouter(o: MicrosoftMcpOptions): Router {
  return graphMcpRouter(o, { path: MICROSOFT_MCP_PATH, name: "Microsoft 365 (Ambient)", scopes: MICROSOFT_SCOPES, server });
}

/** One of Ambient's MCP servers over Graph: where it is, what its sign-in asks for, and its tools for one person's token. */
export function graphMcpRouter(o: MicrosoftMcpOptions, what: { path: string; name: string; scopes: string[]; server: (graph: Graph) => McpServer }): Router {
  const r = express.Router();
  const base = o.graph ?? GRAPH;
  const fetchImpl = o.fetchImpl ?? fetch;
  const now = o.now ?? Date.now;
  const resource = `${o.origin}${what.path}`;
  const metadata = `${o.origin}/.well-known/oauth-protected-resource${what.path}`;
  const refuse = (res: Response, error?: string) =>
    res
      .status(401)
      .set("www-authenticate", `Bearer ${error ? `error="${error}", ` : ""}resource_metadata="${metadata}", scope="${what.scopes.join(" ")}"`)
      .json({ error: error ?? "unauthorized" });

  // Where to sign in: Microsoft's own sign-in, with Ambient's Microsoft app (the gateway's).
  r.get(`/.well-known/oauth-protected-resource${what.path}`, (_req, res) => {
    res.json({ resource, authorization_servers: [o.authority ?? AUTHORITY], scopes_supported: what.scopes, bearer_methods_supported: ["header"], resource_name: what.name });
  });

  r.post(what.path, express.json({ limit: "2mb" }), async (req: Request, res: Response) => {
    const header = req.headers.authorization ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    if (!token) return refuse(res);
    if (!(await live(token, { base, fetchImpl, now }))) return refuse(res, "invalid_token");
    const s = what.server(new Graph(token, { base, fetchImpl }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void s.close();
    });
    await s.connect(transport);
    await transport.handleRequest(req, res, req.body as unknown);
  });
  r.all(what.path, (_req, res) => res.status(405).set("allow", "POST").json({ error: "method_not_allowed" }));
  return r;
}
