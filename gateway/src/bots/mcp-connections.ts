// Connections to MCP servers (docs/bots.md, "MCP connections"): a person or a team connects a
// service's MCP server once (its address and, when it needs one, a key), and then gives it to
// individual bots, or to Amb. A bot starts with none.
//
//   the app or an AI app ──▶ add(owner, { name, url, key }) ──▶ the server is asked for its tools
//        ──▶ kept sealed: the address, the key, the tools, and who has it
//   a server that wants a sign-in instead of a key ──▶ add() answers with a link to the service's
//        own sign-in page ──▶ the person allows it there ──▶ /v1/mcp/connected (code, state)
//        ──▶ Ambient holds the sign-in, renews it by itself, and asks again when it can't
//   grant(owner, id, bot, on) ──▶ that bot's next run gets it
//   a bot's run ──▶ POST /v1/bot/mcp/<id> (its run token) ──▶ the gateway checks the grant
//        ──▶ calls the service with the key ──▶ the answer goes back to the run
//
// The key never leaves the gateway: a run only holds its own token, good while it runs, and an
// address at Ambient. Taking a connection away from a bot, or removing it, holds from the bot's
// next tool call. Tools only (no resources or prompts), over Streamable HTTP.
//
// Kept in the sealed records under the owner's key (no table of its own): one record per
// connection, with its grants inside.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { Agent, fetch as pinnedFetch } from "undici";
import { randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ElicitRequestSchema, McpError, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { auth, discoverOAuthServerInfo, extractWWWAuthenticateParams, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { CATALOG, CATEGORIES, PAUSED, PROBES, SELF, type CatalogEntry, type Probe, type RegisteredApp } from "./mcp-catalog.ts";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { isPrivateAddress } from "@brain/wiki";
import { api, type Control } from "../control.ts";
import type { Owner, RoutineKeys } from "../routines/keys.ts";

const KIND = "mcp:connection";
/** A sign-in that was started and not finished yet, kept by its `state`. */
const PENDING = "mcp:pending";
/** Whose sign-in a `state` belongs to: looked up when the service sends the person back. */
const STATE = "mcp:state";
const INDEX_OWNER = { ownerKind: "team" as const, ownerId: "_mcp" };
const PENDING_TTL_MS = 30 * 60_000;
const NAME_MAX = 60;
const TOOLS_MAX = 200;
/** A tool's description and schema are what the model reads on every run: kept within reason. */
const DESCRIPTION_MAX = 2_000;
const SCHEMA_MAX = 20_000;
const CONNECT_TIMEOUT_MS = 20_000;
const CALL_TIMEOUT_MS = 120_000;
/** How long a connection's kept tools are used before the server is asked again. */
const TOOLS_STALE_MS = 24 * 60 * 60_000;
const TOOLS_RETRY_MS = 10 * 60_000;
/** A call that waits on its owner's confirmation (elicitation) may take this long in all. */
const CALL_WITH_CONFIRMATION_MAX_MS = 30 * 60_000;

/**
 * MCP's stateless version (2026-07-28, SEP-2575): no initialize, the client's capabilities on every
 * request, and a request for input comes back as a result (resultType "input_required") that the
 * client sends again with the answers. Google's Gmail speaks it: there a client that said it can
 * confirm at initialize still counts as one that can't (-32021).
 */
const STATELESS_VERSION = "2026-07-28";
/** Rounds of "input required" one call may take before Ambient gives up on it. */
const INPUT_ROUNDS_MAX = 5;
/** How long a server that refused the stateless version gets the older one without being asked again. */
const LEGACY_TTL_MS = 60 * 60_000;

/**
 * A service asks, in the middle of a tool call, for its user's confirmation (MCP form
 * elicitation: Google's Gmail does it before it hands over mail with personal data). Whoever
 * called answers it: the relay asks the bot's owner. The answer goes back to the service as is.
 */
export type Confirm = (req: {
  message: string;
  schema: Record<string, unknown>;
  /** Ambient's own question before a bot does something in its owner's name (Acts): asked every time, never allowed for the rest of a run. `details`: all of what would go out. */
  each?: { details?: string };
}) => Promise<{ action: "accept" | "decline" | "cancel"; content?: Record<string, unknown>; said?: string }>;
/** Names a run's own servers have: a connection can't take them. */
const RESERVED = new Set(["ambient", "ambient-bot"]);

export class McpConnectionError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}

/** Keywords whose value is data, not a schema: a "description" in there is somebody's value. */
const SCHEMA_DATA = new Set(["const", "default", "enum", "examples"]);
/** Keywords whose value names schemas: a key in there is a name, whatever it's called. */
const SCHEMA_MAPS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);

/** A schema with its descriptions cut to `max` characters (0: without them); what it accepts stays the same. */
function cutDescriptions(node: unknown, max: number): unknown {
  if (Array.isArray(node)) return node.map((x) => cutDescriptions(x, max));
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) {
    if (SCHEMA_DATA.has(k)) out[k] = v;
    else if (SCHEMA_MAPS.has(k) && v && typeof v === "object") out[k] = Object.fromEntries(Object.entries(v).map(([name, x]) => [name, cutDescriptions(x, max)]));
    else if (k === "description" && typeof v === "string") {
      if (max) out[k] = v.length > max ? `${v.slice(0, max - 1)}…` : v;
    } else out[k] = cutDescriptions(v, max);
  }
  return out;
}

/**
 * A tool's schema within SCHEMA_MAX. The words go first, never the shape: without the fields and
 * their types a model sends lists as text, and the service refuses the call (Google Analytics'
 * run_report, 27,000 characters, most of them descriptions). Only a schema whose bare shape is
 * still too long is cut to its top-level fields and their types.
 */
export function fitSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const fits = (x: unknown) => JSON.stringify(x).length <= SCHEMA_MAX;
  if (fits(schema)) return schema;
  for (const max of [300, 120, 0]) {
    const cut = cutDescriptions(schema, max) as Record<string, unknown>;
    if (fits(cut)) return cut;
  }
  const properties = Object.fromEntries(Object.entries((schema.properties ?? {}) as Record<string, { type?: unknown }>).map(([name, p]) => [name, p?.type ? { type: p.type } : {}]));
  const flat = { type: "object", properties, ...(Array.isArray(schema.required) ? { required: schema.required } : {}) };
  return fits(flat) ? flat : { type: "object" };
}

export interface McpTool {
  name: string;
  description: string;
  /** The tool's JSON Schema for its arguments, as the server gave it (a very long one with shorter descriptions, fitSchema). */
  inputSchema: Record<string, unknown>;
  /** What the server says about it: it only reads, or it changes something. Neither: it didn't say (whileAnswering). */
  readOnly?: true;
  writes?: true;
}

const READS = new Set("get list search find read fetch query lookup view show describe count check retrieve analyze analyse".split(" "));
const CHANGES = new Set(
  "create add insert new write update edit modify change set patch put upsert replace rename move copy duplicate delete remove drop clear purge trash archive unarchive restore send post reply forward comment publish unpublish share invite assign schedule book cancel approve reject merge close reopen enable disable toggle start stop trigger deploy upload import submit pay buy charge refund transfer".split(" "),
);

/**
 * Whether a tool's name says it changes something: its first verb decides ("get_send_status" reads,
 * "notion-update-page" changes), in each part of a name joined with "and" or "or"
 * ("find_and_replace", "get_or_create").
 */
export function nameChanges(name: string): boolean {
  const words = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/);
  let decided = false;
  for (const w of words) {
    if (w === "and" || w === "or") decided = false;
    else if (!decided && CHANGES.has(w)) return true;
    else if (READS.has(w)) decided = true;
  }
  return false;
}

/**
 * Whether a run that only answers another bot's question may use a tool (bots/asks.ts): what the
 * server says about it, and its name where the server says nothing. A tool that leaves both open is
 * there: many servers mark none, and looking something up there is often why the bot is asked. That
 * it only reads with such a one is an instruction (answerSystem), as with its secrets.
 */
export function whileAnswering(t: Pick<McpTool, "name" | "readOnly" | "writes">): boolean {
  return t.readOnly === true || (!t.writes && !nameChanges(t.name));
}

interface Stored {
  id: string;
  name: string;
  /** The name a run knows it by (its tools are mcp__<slug>__<tool>): lowercase, no spaces. */
  slug: string;
  url: string;
  /** Sent as "Authorization: Bearer <key>", or in `header` when the service wants another one. */
  key?: string;
  header?: string;
  tools: McpTool[];
  /** The bots that have it (their routine ids), and whether Amb does. */
  bots: string[];
  amb: boolean;
  /** Of those bots, the ones that may also act as the person with it (Acts); never Amb. */
  acts?: string[];
  addedAt: number;
  checkedAt: number;
  /** The catalogue entry it was connected from (mcp-catalog.ts), for its logo. */
  catalog?: string;
  /** Signed in at the service (OAuth) instead of a key: Ambient as its client, and the sign-in it holds. */
  oauth?: SignInState;
  /** The sign-in ran out and couldn't be renewed: the person signs in again. */
  needsSignIn?: boolean;
}

/** What a sign-in holds: Ambient as the service's client, its tokens, and the proof for the code in between. */
interface SignInState {
  /** How Ambient shows the service who it is at the token endpoint: "none" where the service takes clients without a secret, else with the secret it gave. */
  method?: string;
  client?: OAuthClientInformationMixed;
  /** Ambient's app registered by hand at the service (Google), in place of `client`: its id and secret stay in the server's configuration. */
  app?: RegisteredApp;
  tokens?: OAuthTokens;
  verifier?: string;
}

/** An app Ambient registered by hand at a service: its client, and what its sign-in page needs besides. */
export interface AppClient {
  clientId: string;
  clientSecret: string;
  /** Tests: where the app's secret may be sent (the app's own token endpoint otherwise, APP_TOKEN_ENDPOINTS). */
  tokenEndpoint?: string;
  /** Tests: where a sign-in is revoked (APP_REVOKE_ENDPOINTS otherwise). */
  revokeEndpoint?: string;
}

/**
 * The only token endpoint a registered app's secret is ever sent to: the service's own, whatever
 * the server it signs in for says (as Google's discovery document names it, 2026-12-16).
 */
const APP_TOKEN_ENDPOINTS: Record<RegisteredApp, string> = {
  google: "https://oauth2.googleapis.com/token",
  microsoft: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
};

/** Where a registered app's sign-in is revoked, with the token alone. Microsoft has no such address: the person removes Ambient at myapps.microsoft.com, or the sign-in runs out. */
const APP_REVOKE_ENDPOINTS: Partial<Record<RegisteredApp, string>> = { google: "https://oauth2.googleapis.com/revoke" };

/** Microsoft's sign-in (v2) refuses the `resource` parameter (RFC 8707): it's left out there. */
const APP_NO_RESOURCE: Record<RegisteredApp, boolean> = { google: false, microsoft: true };

/**
 * What a registered app's sign-in page is asked for besides the usual: Google gives a token to
 * renew the sign-in with only when asked for offline access, and again on a later sign-in only
 * when the person is asked to allow it again.
 */
const APP_AUTH_PARAMS: Record<RegisteredApp, Record<string, string>> = {
  google: { access_type: "offline", prompt: "consent" },
  microsoft: { prompt: "select_account" },
};

/** A sign-in on its way: what it will connect (or which connection it renews), until the person is sent back. */
interface Pending extends SignInState {
  state: string;
  name: string;
  url: string;
  /** Renewing an existing connection's sign-in. */
  connectionId?: string;
  catalog?: string;
  exp: number;
}

/** A connection as the app and AI apps see it: never its key. */
export interface McpConnection {
  id: string;
  name: string;
  slug: string;
  /** The service's host ("mcp.notion.com"), not the whole address. */
  host: string;
  hasKey: boolean;
  /** How Ambient gets in: with a key, with a sign-in at the service, or the server is open. */
  signIn: "key" | "oauth" | "none";
  /** The sign-in ran out: sign in again (POST …/:id/sign-in). */
  needsSignIn: boolean;
  /** The catalogue entry it came from, or null for one added by its address. */
  catalog: string | null;
  tools: { name: string; description: string }[];
  bots: string[];
  amb: boolean;
  /** The bots that may also act as the person with it; null when the service has no such tools. */
  acts: string[] | null;
  /** The service goes to a person's own bots only. */
  personal: boolean;
  addedAt: number;
}

/** How a connection's check went (McpConnections.check): how far it got, and what failed there. */
export interface ConnectionCheck {
  id: string;
  name: string;
  catalog: string | null;
  ok: boolean;
  /** Where it stopped: the sign-in ran out, the tools couldn't be had, the read call's tool is gone, or the call failed. */
  failed?: "sign-in" | "tools" | "probe" | "call";
  error?: string;
  /** The tools it has now, and which came or went since the last check (or since it was connected). */
  tools: number;
  added: string[];
  removed: string[];
  /** The call that only reads, when the service has one (PROBES); null: checked up to its tools. */
  probe: string | null;
  ms: number;
}

const ERROR_MAX = 300;
const textOf = (content: unknown[]) =>
  content
    .map((x) => ((x as { type?: string; text?: string }).type === "text" ? String((x as { text?: string }).text ?? "") : ""))
    .join(" ")
    .trim();

const ownerArgs = (owner: Owner) => (owner.kind === "user" ? { ownerKind: "user" as const, ownerId: owner.uid } : { ownerKind: "team" as const, ownerId: owner.teamId });

function view(c: Stored, entry?: CatalogEntry): McpConnection {
  let host = "";
  try {
    host = new URL(c.url).host;
  } catch {
    // Kept as it was stored.
  }
  return { id: c.id, name: c.name, slug: c.slug, host, hasKey: !!c.key, signIn: c.oauth ? "oauth" : c.key ? "key" : "none", needsSignIn: !!c.needsSignIn, catalog: c.catalog ?? null, tools: c.tools.filter((t) => t.name !== entry?.acts?.preview).map((t) => ({ name: t.name, description: t.description })), bots: c.bots, amb: c.amb, acts: entry?.acts ? (c.acts ?? []) : null, personal: !!entry?.personal, addedAt: c.addedAt };
}

/** Whether a failure says "not let in": the SDK's own error for it, a 401 or 403, or the words an OAuth server uses. */
function unauthorized(err: unknown): boolean {
  const e = err as { name?: string; code?: unknown; message?: string };
  // The SDK's OAuth errors carry their kind in the name, often with no message.
  if (/^(Unauthorized|InvalidGrant|InvalidToken|InvalidClient|UnauthorizedClient|AccessDenied)Error$/.test(e.name ?? "")) return true;
  return e.code === 401 || e.code === 403 || /\b40[13]\b|unauthori[sz]ed|forbidden|invalid_token|invalid_grant/i.test(e.message ?? "");
}

export function slugOf(name: string): string {
  const slug = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return slug || "server";
}

/**
 * Ambient as an OAuth client of one service, for the SDK's sign-in and renewal: it reads and
 * writes one `SignInState`, and `save` keeps it (a connection's record, or a sign-in on its way).
 * `link` is set when the service wants the person at its sign-in page; where nobody is there to
 * go (a bot's call with a sign-in that ran out), that's an error.
 */
class SignIn implements OAuthClientProvider {
  link: URL | undefined;

  constructor(
    private box: SignInState,
    private o: { redirectUrl: string; state?: string; interactive: boolean; save: () => Promise<void>; app?: AppUse },
  ) {
    // A registered app's secret goes to its own token endpoint and nowhere else, in the request's body.
    const app = o.app;
    if (app) {
      this.addClientAuthentication = (_headers: Headers, params: URLSearchParams, url: string | URL) => {
        if (String(url) !== app.tokenEndpoint) throw new McpConnectionError("refused", "That sign-in server isn't the service's own.", 400);
        params.set("client_id", String(app.client.client_id));
        params.set("client_secret", String(app.client.client_secret));
      };
      if (app.noResource) this.validateResourceURL = async () => undefined;
    }
  }

  addClientAuthentication?: (headers: Headers, params: URLSearchParams, url: string | URL) => void;
  validateResourceURL?: (serverUrl: string | URL, resource?: string) => Promise<URL | undefined>;

  get redirectUrl(): string {
    return this.o.redirectUrl;
  }

  get clientMetadata(): OAuthClientMetadata {
    return { client_name: "Ambient", redirect_uris: [this.o.redirectUrl], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: this.box.method ?? "none" };
  }

  state(): string {
    return this.o.state ?? "";
  }

  clientInformation(): OAuthClientInformationMixed | undefined {
    return this.o.app?.client ?? this.box.client;
  }

  async saveClientInformation(client: OAuthClientInformationMixed): Promise<void> {
    // A registered app's client is never kept with a sign-in.
    if (this.o.app) return;
    this.box.client = client;
    await this.o.save();
  }

  tokens(): OAuthTokens | undefined {
    return this.box.tokens;
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    // A renewal may leave the refresh token out: the one we hold stays good.
    this.box.tokens = { ...tokens, ...(tokens.refresh_token ? {} : this.box.tokens?.refresh_token ? { refresh_token: this.box.tokens.refresh_token } : {}) };
    await this.o.save();
  }

  redirectToAuthorization(url: URL): void {
    if (!this.o.interactive) throw new McpConnectionError("signin_required", "The sign-in at this service ran out. Sign in again under Connections.", 409);
    for (const [k, v] of Object.entries(this.o.app?.authParams ?? {})) url.searchParams.set(k, v);
    this.link = url;
  }

  async saveCodeVerifier(verifier: string): Promise<void> {
    this.box.verifier = verifier;
    await this.o.save();
  }

  codeVerifier(): string {
    return this.box.verifier ?? "";
  }
}

/** A registered app as one sign-in uses it: the SDK's client, what the sign-in page needs besides, and the one token endpoint its secret may go to. */
interface AppUse {
  client: OAuthClientInformationMixed;
  authParams: Record<string, string>;
  tokenEndpoint: string;
  noResource: boolean;
}

const sameUrl = (a: string, b: string) => a.replace(/\/$/, "") === b.replace(/\/$/, "");

export class McpConnections {
  /** Servers known not to speak the stateless version (by address, until when): they get the older one at once. */
  private legacy = new Map<string, number>();
  /** When this gateway started: a connection's tools kept from before are asked for again. */
  private startedAt = Date.now();
  /** Connections whose tools couldn't be had just now (by id, until when). */
  private toolsRetry = new Map<string, number>();
  constructor(
    private d: {
      control: Control;
      keys: RoutineKeys;
      /** The gateway's public address: where a service sends the person back after signing in. */
      origin: string;
      fetchImpl?: typeof fetch;
      /** Tests: a stand-in server on 127.0.0.1, and http. */
      allowLocal?: boolean;
      /** Ambient's apps registered by hand at services (Google): a catalogue entry that needs one that isn't here isn't offered. */
      apps?: Partial<Record<RegisteredApp, AppClient>>;
      /** Tests: the catalogue (mcp-catalog.ts otherwise). */
      catalog?: CatalogEntry[];
      /** Tests: the calls that only read, by catalogue id (PROBES otherwise). */
      probes?: Record<string, Probe>;
      /** Tests: how a name is looked up (the system's resolver otherwise). */
      lookup?: (host: string) => Promise<{ address: string; family: number }[]>;
      now?: () => number;
    },
  ) {}

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  private async resolve(host: string): Promise<{ address: string; family: number }[]> {
    if (this.d.lookup) return this.d.lookup(host);
    return (await lookup(host, { all: true }).catch(() => [])).map((a) => ({ address: a.address, family: a.family }));
  }

  /**
   * The connections to a service are made to an address that was looked up and checked right
   * here, in the connection's own lookup: a name that answers a public address to one lookup and
   * a private one to the next (DNS rebinding) can't get a request, or a key, into our own
   * network. Checking before the request alone wouldn't do: the connection would look the name
   * up again. As the repo path pins its address (wiki/src/git.ts).
   */
  private agent = new Agent({
    connect: {
      lookup: (hostname, options, callback) => {
        void this.resolve(hostname).then(
          (addrs) => {
            const ok = addrs.length > 0 && (!addrs.some((a) => isPrivateAddress(a.address)) || (this.d.allowLocal === true && hostname === "127.0.0.1"));
            if (!ok) {
              callback(Object.assign(new Error(addrs.length ? "That address isn't reachable from Ambient." : `Can't find ${hostname}.`), { code: "ENOTFOUND" }) as NodeJS.ErrnoException, "", 0);
              return;
            }
            if ((options as { all?: boolean }).all) (callback as unknown as (err: null, list: { address: string; family: number }[]) => void)(null, addrs);
            else callback(null, addrs[0]!.address, addrs[0]!.family);
          },
          (err: Error) => callback(err as NodeJS.ErrnoException, "", 0),
        );
      },
    },
  });

  // ---- records ----

  private async read(owner: Owner, id: string): Promise<Stored | null> {
    const r = (await this.d.control.q(api.records.get, { ...ownerArgs(owner), kind: KIND, key: id })) as { iv: string; ct: string; deleted: boolean } | null;
    if (!r || r.deleted) return null;
    return this.open(owner, r);
  }

  private async open(owner: Owner, r: { iv: string; ct: string }): Promise<Stored | null> {
    const raw = await this.d.keys.open(owner, `record:${KIND}`, r.iv, r.ct).catch(() => null);
    try {
      return raw ? (JSON.parse((JSON.parse(raw) as { c: string }).c) as Stored) : null;
    } catch {
      return null;
    }
  }

  private async write(owner: Owner, c: Stored, deleted = false): Promise<void> {
    const content = JSON.stringify(deleted ? {} : c);
    const sealed = await this.d.keys.seal(owner, `record:${KIND}`, JSON.stringify({ c: content }));
    await this.d.control.m(api.records.put, { ...ownerArgs(owner), kind: KIND, key: c.id, iv: sealed.iv, ct: sealed.ciphertext, size: Buffer.byteLength(content), byKind: "user", ...(deleted ? { deleted: true } : {}), keep: 1, now: this.now() });
  }

  private async readPending(owner: Owner, state: string): Promise<Pending | null> {
    const r = (await this.d.control.q(api.records.get, { ...ownerArgs(owner), kind: PENDING, key: state })) as { iv: string; ct: string; deleted: boolean } | null;
    if (!r || r.deleted) return null;
    const raw = await this.d.keys.open(owner, `record:${PENDING}`, r.iv, r.ct).catch(() => null);
    try {
      return raw ? (JSON.parse((JSON.parse(raw) as { c: string }).c) as Pending) : null;
    } catch {
      return null;
    }
  }

  private async writePending(owner: Owner, p: Pending, deleted = false): Promise<void> {
    const content = JSON.stringify(deleted ? {} : p);
    const sealed = await this.d.keys.seal(owner, `record:${PENDING}`, JSON.stringify({ c: content }));
    await this.d.control.m(api.records.put, { ...ownerArgs(owner), kind: PENDING, key: p.state, iv: sealed.iv, ct: sealed.ciphertext, size: Buffer.byteLength(content), byKind: "user", ...(deleted ? { deleted: true } : {}), keep: 1, now: this.now() });
  }

  /** Whose sign-in a state is (ids only, so the service's redirect finds its owner). */
  private async stateOwner(state: string): Promise<Owner | null> {
    const r = (await this.d.control.q(api.records.get, { ...INDEX_OWNER, kind: STATE, key: state })) as { ct: string; deleted: boolean } | null;
    if (!r || r.deleted) return null;
    try {
      const o = JSON.parse(Buffer.from(r.ct, "base64url").toString("utf8")) as { k?: string; i?: string };
      if (o.k === "user" && o.i) return { kind: "user", uid: o.i };
      if (o.k === "team" && o.i) return { kind: "team", teamId: o.i };
    } catch {
      // Not ours.
    }
    return null;
  }

  private async setStateOwner(state: string, owner: Owner | null): Promise<void> {
    const ct = owner ? Buffer.from(JSON.stringify({ k: owner.kind, i: owner.kind === "user" ? owner.uid : owner.teamId })).toString("base64url") : "-";
    await this.d.control.m(api.records.put, { ...INDEX_OWNER, kind: STATE, key: state, iv: "-", ct, size: ct.length, byKind: "user", ...(owner ? {} : { deleted: true }), keep: 1, now: this.now() });
  }

  private get redirectUrl(): string {
    return `${this.d.origin}/v1/mcp/connected`;
  }

  private async all(owner: Owner): Promise<Stored[]> {
    const rows = (await this.d.control.q(api.records.list, { ...ownerArgs(owner), kind: KIND, prefix: "" })) as { iv: string; ct: string }[];
    const out = await Promise.all(rows.map((r) => this.open(owner, r)));
    return out.filter((c): c is Stored => !!c?.id).sort((a, b) => a.addedAt - b.addedAt);
  }

  // ---- the service's server ----

  /** A clean https address of a public host; nothing inside our own network. */
  private async checkUrl(raw: string): Promise<URL> {
    let u: URL;
    const text = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw.trim()) ? raw.trim() : `https://${raw.trim()}`;
    try {
      u = new URL(text);
    } catch {
      throw new McpConnectionError("bad_url", "That isn't a valid address.");
    }
    if (u.username || u.password) throw new McpConnectionError("bad_url", "Put the key in the key field, not in the address.");
    const host = u.hostname.replace(/^\[|\]$/g, "");
    if (this.d.allowLocal && u.protocol === "http:" && host === "127.0.0.1") return u;
    // Tests with their own resolver may use http for a made-up name.
    if (u.protocol !== "https:" && !(this.d.allowLocal && this.d.lookup && u.protocol === "http:")) throw new McpConnectionError("bad_url", "Use the server's https:// address.");
    const addrs = isIP(host) ? [host] : (await this.resolve(host)).map((a) => a.address);
    if (!addrs.length) throw new McpConnectionError("bad_url", `Can't find ${host}.`);
    if (addrs.some(isPrivateAddress)) throw new McpConnectionError("bad_url", "That address isn't reachable from Ambient.");
    return u;
  }

  /**
   * Fetch for the service's server: the address is checked before every request (for a clear
   * answer), the connection itself goes only to an address checked in its own lookup (`agent`),
   * and a redirect is refused, so the key only ever goes to the host it was given for.
   */
  private guarded(): typeof fetch {
    const pinned = ((input: Parameters<typeof pinnedFetch>[0], init?: Parameters<typeof pinnedFetch>[1]) => pinnedFetch(input, { ...init, dispatcher: this.agent })) as unknown as typeof fetch;
    const inner = this.d.fetchImpl ?? pinned;
    return async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      await this.checkUrl(url);
      const res = await inner(input, { ...init, redirect: "manual" });
      if (res.status >= 300 && res.status < 400) throw new McpConnectionError("redirected", "The server redirected elsewhere; use its final address.", 400);
      return res;
    };
  }

  /** A registered app as the SDK's client (with its secret, sent in the token request's body), or undefined when it isn't set up here. */
  private app(app: RegisteredApp | undefined): AppUse | undefined {
    const a = app ? this.d.apps?.[app] : undefined;
    if (!app || !a) return undefined;
    return { client: { client_id: a.clientId, client_secret: a.clientSecret, token_endpoint_auth_method: "client_secret_post", redirect_uris: [this.redirectUrl] }, authParams: APP_AUTH_PARAMS[app], tokenEndpoint: a.tokenEndpoint ?? APP_TOKEN_ENDPOINTS[app], noResource: APP_NO_RESOURCE[app] };
  }

  /**
   * The app, for signing in to `url`: only where it's set up, and only for an address the
   * catalogue gives that app, so nobody can point Ambient's app (and its secret) at a server of
   * their own.
   */
  private needApp(app: RegisteredApp, url: string): AppUse {
    const out = this.app(app);
    if (!out) throw new McpConnectionError("not_offered", "This server isn't set up to connect that service.", 404);
    if (!this.allEntries.some((x) => x.app === app && sameUrl(x.url, url))) throw new McpConnectionError("not_offered", "Ambient's own sign-in is only for the service's own address.", 400);
    return out;
  }

  private async client(c: Pick<Stored, "url" | "key" | "header" | "oauth">, save: () => Promise<void> = async () => undefined, confirm?: Confirm): Promise<Client> {
    const url = await this.checkUrl(c.url);
    const headers: Record<string, string> = c.key ? (c.header ? { [c.header]: c.key } : { authorization: `Bearer ${c.key}` }) : {};
    // Signed in at the service: the SDK sends the token, renews it when it ran out (and `save` keeps the new one).
    const authProvider = c.oauth ? new SignIn(c.oauth, { redirectUrl: this.redirectUrl, interactive: false, save, ...(c.oauth.app ? { app: this.needApp(c.oauth.app, c.url) } : {}) }) : undefined;
    const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers }, fetch: this.guarded(), ...(authProvider ? { authProvider } : {}) });
    // Only a caller that can bring a confirmation to a person says it can (form elicitation):
    // a service then asks instead of holding things back.
    const client = new Client({ name: "ambient", version: "1.0.0" }, confirm ? { capabilities: { elicitation: { form: {} } } } : undefined);
    if (confirm) {
      client.setRequestHandler(ElicitRequestSchema, async (req) => {
        const p = req.params as { message: string; requestedSchema?: Record<string, unknown> };
        return confirm({ message: p.message, schema: p.requestedSchema ?? {} });
      });
    }
    await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
    return client;
  }

  /** The server's tools, as kept for the runs (cut to what a model should have to read). */
  private async fetchTools(c: Pick<Stored, "url" | "key" | "header" | "oauth">, save?: () => Promise<void>): Promise<McpTool[]> {
    let client: Client;
    try {
      client = await this.client(c, save);
    } catch (err) {
      if (err instanceof McpConnectionError) throw err;
      const text = (err as Error).message ?? "";
      if (unauthorized(err)) throw new McpConnectionError("refused", "The server didn't accept that key. Check it, or whether the server needs a sign-in instead.", 400);
      throw new McpConnectionError("unreachable", `Couldn't reach an MCP server at that address${text ? `: ${text.slice(0, 200)}` : ""}.`, 400);
    }
    try {
      const out = await client.listTools(undefined, { timeout: CONNECT_TIMEOUT_MS });
      return out.tools.slice(0, TOOLS_MAX).map((t) => {
        return {
          name: t.name,
          description: (t.description ?? "").slice(0, DESCRIPTION_MAX),
          inputSchema: fitSchema((t.inputSchema ?? {}) as Record<string, unknown>),
          // Only what it says itself: a hint left out isn't the protocol's default here ("it changes
          // things"), or every server without hints would lose all its tools.
          ...(t.annotations?.readOnlyHint === true ? { readOnly: true as const } : t.annotations?.readOnlyHint === false || t.annotations?.destructiveHint === true ? { writes: true as const } : {}),
        };
      });
    } catch (err) {
      throw new McpConnectionError("unreachable", `The server answered, but not with its tools: ${(err as Error).message.slice(0, 200)}.`, 400);
    } finally {
      await client.close().catch(() => undefined);
    }
  }

  // ---- connecting ----

  async list(owner: Owner): Promise<McpConnection[]> {
    return (await this.all(owner)).map((c) => this.view(c));
  }

  /** The catalogue's entry for a connection: by its id, or by its address when it was added that way (what an entry holds back isn't got around by typing its address). */
  private entryOf(c: { catalog?: string; url: string }): CatalogEntry | undefined {
    return this.allEntries.find((x) => x.id === c.catalog) ?? this.allEntries.find((x) => sameUrl(x.url, c.url));
  }

  private view(c: Stored): McpConnection {
    return view(c, this.entryOf(c));
  }

  /** Of a connection's tools, those for a run that only answers another bot: none that act as the person, whose yes it can't ask for. */
  async answering(owner: Owner, id: string, tools: McpTool[]): Promise<McpTool[]> {
    const c = await this.read(owner, id);
    const acts = c ? (this.entryOf(c)?.acts?.tools ?? []) : [];
    return tools.filter((t) => whileAnswering(t) && !acts.includes(t.name));
  }

  /** The tools this bot (or Amb) gets of a connection: those that act as the person only where they allowed that, the preview never. */
  private toolsFor(c: Stored, who: { routineId: string } | { amb: true }): McpTool[] {
    const acts = this.entryOf(c)?.acts;
    if (!acts) return c.tools;
    const may = "routineId" in who && !!c.acts?.includes(who.routineId);
    return c.tools.filter((t) => t.name !== acts.preview && (may || !acts.tools.includes(t.name)));
  }

  /** The catalogue, without the services whose registered app isn't set up on this server, nor those paused (PAUSED). */
  private get entries(): CatalogEntry[] {
    return this.allEntries.filter((x) => (!x.app || this.app(x.app)) && !PAUSED[x.id]);
  }

  /** The whole catalogue, with this server's own address in place of SELF. */
  private get allEntries(): CatalogEntry[] {
    return (this.d.catalog ?? CATALOG).map((x) => (x.url.startsWith(SELF) ? { ...x, url: `${this.d.origin}${x.url.slice(SELF.length)}` } : x));
  }

  /**
   * The services offered by name, in their categories, each with the owner's connection to it
   * when there is one (so the app shows "Connected" and where to go).
   */
  async catalog(owner: Owner): Promise<{ categories: { id: string; name: string }[]; services: (CatalogEntry & { host: string; connection: { id: string; needsSignIn: boolean } | null })[] }> {
    const mine = await this.all(owner);
    const services = this.entries.filter((x) => owner.kind === "user" || !x.personal).map((entry) => {
      const c = mine.find((x) => x.catalog === entry.id) ?? mine.find((x) => x.url.replace(/\/$/, "") === entry.url.replace(/\/$/, ""));
      return { ...entry, host: new URL(entry.url).host, connection: c ? { id: c.id, needsSignIn: !!c.needsSignIn } : null };
    });
    return { categories: CATEGORIES.filter((c) => services.some((x) => x.category === c.id)), services };
  }

  /**
   * Connects a server: its address is checked, it's asked for its tools, and it's kept. Nobody has
   * it yet. A server that wants a sign-in instead of a key isn't kept yet: `signIn` is the link to
   * the service's own page, and the connection appears once the person allowed it there.
   */
  async add(owner: Owner, given: { name?: string; url?: string; key?: string; header?: string; catalog?: string }): Promise<{ connection: McpConnection } | { signIn: { url: string } }> {
    // By name from the catalogue: its address and name come from there.
    const entry = given.catalog ? this.entries.find((x) => x.id === given.catalog) : undefined;
    if (given.catalog && !entry) throw new McpConnectionError("no_such_service", "Ambient doesn't offer that service by name. Add it by its address.", 404);
    // A service signed in to with Ambient's own app is reached at the catalogue's address only.
    const input = { ...given, name: given.name?.trim() || entry?.name || "", url: (entry?.app ? entry.url : given.url?.trim()) || entry?.url || "" };
    if (entry) {
      const have = (await this.all(owner)).find((c) => c.catalog === entry.id);
      // Connected already: the same connection, not a second one.
      if (have && !have.needsSignIn) return { connection: this.view(have) };
      if (have?.oauth) return { signIn: await this.signInAgain(owner, have.id) };
    }
    const name = input.name.trim().slice(0, NAME_MAX);
    if (!name) throw new McpConnectionError("bad_request", "Give it a name.");
    const url = (await this.checkUrl(input.url)).toString();
    if (owner.kind === "team" && this.entryOf({ url, ...(entry ? { catalog: entry.id } : {}) })?.personal) {
      throw new McpConnectionError("personal_only", `${entry?.name ?? "That"} is a person's own: each one connects it for their own bots, a team can't.`, 400);
    }
    const key = input.key?.trim() || undefined;
    // A service that's reached with a token made there: no sign-in to try, say where to make one.
    if (entry?.signIn === "key" && !key) {
      throw new McpConnectionError("needs_key", `${entry.name} needs a token you make at ${entry.key?.url ?? new URL(entry.url).host}. ${entry.key?.help ?? ""}`.trim(), 400);
    }
    const header = input.header?.trim() || undefined;
    if (header && !/^[A-Za-z0-9-]{1,64}$/.test(header)) throw new McpConnectionError("bad_request", "That isn't a header's name.");
    const existing = await this.all(owner);
    if (existing.length >= 50) throw new McpConnectionError("too_many", "That's 50 connections; remove one first.");
    // A service signed in to with Ambient's own app: straight to its sign-in page. (Google's
    // servers list their tools to anyone, so asking for them first would "connect" with no sign-in.)
    if (entry?.app) return { signIn: { url: await this.beginSignIn(owner, { name, url, catalog: entry.id, app: entry.app, ...(entry.scope ? { scope: entry.scope } : {}) }) } };
    const slug = await this.freeSlug(owner, name);
    let tools: McpTool[];
    try {
      tools = await this.fetchTools({ url, key, header });
    } catch (err) {
      // No key given and the server wants one: it may take a sign-in at its own page instead.
      if (!key && err instanceof McpConnectionError && err.code === "refused") {
        const link = await this.beginSignIn(owner, { name, url, ...(entry ? { catalog: entry.id } : {}) }).catch((e: Error) => (console.warn(`[mcp] no sign-in offered: ${e.message}`), null));
        if (link) return { signIn: { url: link } };
        throw new McpConnectionError("refused", "The server wants a key, and offers no sign-in Ambient can use. Add its key.", 400);
      }
      throw err;
    }
    const now = this.now();
    const stored: Stored = { id: randomBytes(8).toString("hex"), name, slug, url, ...(key ? { key } : {}), ...(header ? { header } : {}), ...(entry ? { catalog: entry.id } : {}), tools, bots: [], amb: false, addedAt: now, checkedAt: now };
    await this.write(owner, stored);
    return { connection: this.view(stored) };
  }

  private async freeSlug(owner: Owner, name: string, except?: string): Promise<string> {
    let slug = slugOf(name);
    if (RESERVED.has(slug)) slug = `${slug}-server`;
    const taken = new Set((await this.all(owner)).filter((c) => c.id !== except).map((c) => c.slug));
    for (let i = 2; taken.has(slug); i++) slug = `${slugOf(name).slice(0, 28)}-${i}`;
    return slug;
  }

  // ---- signing in at the service (OAuth, as MCP has it) ----

  /**
   * Starts a sign-in: finds the service's sign-in server, registers Ambient as its client when it
   * lets clients do that, and returns the link to its sign-in page. What's needed to finish is
   * kept by `state` for half an hour. Throws when the service offers no such sign-in.
   */
  private async beginSignIn(owner: Owner, what: { name: string; url: string; connectionId?: string; catalog?: string; client?: OAuthClientInformationMixed; method?: string; app?: RegisteredApp; scope?: string }): Promise<string> {
    const app = what.app ? this.needApp(what.app, what.url) : undefined;
    const pending: Pending = { state: randomBytes(24).toString("base64url"), name: what.name, url: what.url, ...(what.connectionId ? { connectionId: what.connectionId } : {}), ...(what.catalog ? { catalog: what.catalog } : {}), ...(what.app ? { app: what.app, method: "client_secret_post" } : what.client ? { client: what.client } : {}), ...(what.method && !what.app ? { method: what.method } : {}), exp: this.now() + PENDING_TTL_MS };
    const provider = new SignIn(pending, { redirectUrl: this.redirectUrl, state: pending.state, interactive: true, save: async () => undefined, ...(app ? { app } : {}) });
    // What the server says when it turns a request away: where its sign-in is described, and
    // which permissions to ask for (Notion: "default", Linear: "read write").
    const hint = await this.guarded()(what.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }), signal: AbortSignal.timeout(CONNECT_TIMEOUT_MS) })
      .then((res) => (res.status === 401 ? extractWWWAuthenticateParams(res) : {}))
      .catch(() => ({}) as { resourceMetadataUrl?: URL; scope?: string });
    // Most services take a client without a secret; some only ones with (Figma, GitLab, Supabase):
    // there Ambient registers as one that gets a secret, which stays sealed with the sign-in.
    if (!pending.method) {
      const info = await discoverOAuthServerInfo(what.url, { fetchFn: this.guarded(), ...(hint.resourceMetadataUrl ? { resourceMetadataUrl: hint.resourceMetadataUrl } : {}) }).catch(() => null);
      const methods = info?.authorizationServerMetadata?.token_endpoint_auth_methods_supported;
      pending.method = !methods || methods.includes("none") ? "none" : methods.includes("client_secret_post") ? "client_secret_post" : "client_secret_basic";
    }
    const result = await auth(provider, { serverUrl: what.url, fetchFn: this.guarded(), ...(hint.resourceMetadataUrl ? { resourceMetadataUrl: hint.resourceMetadataUrl } : {}), ...(what.scope || hint.scope ? { scope: what.scope || hint.scope } : {}) });
    if (result !== "REDIRECT" || !provider.link) throw new McpConnectionError("no_sign_in", "The service didn't offer a sign-in.", 400);
    await this.writePending(owner, pending);
    await this.setStateOwner(pending.state, owner);
    return provider.link.toString();
  }

  /** A new sign-in for a connection whose sign-in ran out (or to switch accounts): the link to the service's page. */
  async signInAgain(owner: Owner, id: string): Promise<{ url: string }> {
    const c = await this.need(owner, id);
    if (!c.oauth) throw new McpConnectionError("not_a_sign_in", `${c.name} is connected with a key, not a sign-in.`, 400);
    const entry = c.oauth.app ? this.allEntries.find((x) => x.id === c.catalog) : undefined;
    return { url: await this.beginSignIn(owner, { name: c.name, url: c.url, connectionId: c.id, ...(c.oauth.app ? { app: c.oauth.app, ...(entry?.scope ? { scope: entry.scope } : {}) } : {}), ...(c.oauth.client ? { client: c.oauth.client } : {}), ...(c.oauth.method ? { method: c.oauth.method } : {}) }) };
  }

  /**
   * The service sent the person back with a code: it's exchanged for the sign-in, the server is
   * asked for its tools, and the connection is kept (or its sign-in renewed). A state nobody
   * started, or one that's too old, is refused.
   */
  async finishSignIn(state: string, code: string): Promise<{ name: string }> {
    const owner = /^[A-Za-z0-9_-]{20,64}$/.test(state) ? await this.stateOwner(state) : null;
    const pending = owner ? await this.readPending(owner, state) : null;
    if (!owner || !pending?.state || pending.exp < this.now()) throw new McpConnectionError("bad_state", "This sign-in wasn't started in Ambient, or it took too long. Start it again.", 400);
    // Used once, whatever comes of it.
    await this.setStateOwner(state, null);
    await this.writePending(owner, pending, true);
    const box: SignInState = { ...(pending.method ? { method: pending.method } : {}), ...(pending.client ? { client: pending.client } : {}), ...(pending.app ? { app: pending.app } : {}), ...(pending.verifier ? { verifier: pending.verifier } : {}) };
    const app = pending.app ? this.needApp(pending.app, pending.url) : undefined;
    const provider = new SignIn(box, { redirectUrl: this.redirectUrl, state, interactive: false, save: async () => undefined, ...(app ? { app } : {}) });
    try {
      const result = await auth(provider, { serverUrl: pending.url, authorizationCode: code, fetchFn: this.guarded() });
      if (result !== "AUTHORIZED" || !box.tokens) throw new Error("no sign-in came back");
    } catch (err) {
      throw new McpConnectionError("sign_in_failed", `The service didn't complete the sign-in: ${(err as Error).message.slice(0, 200)}.`, 400);
    }
    const oauth: SignInState = { ...(box.method ? { method: box.method } : {}), ...(box.client ? { client: box.client } : {}), ...(box.app ? { app: box.app } : {}), tokens: box.tokens };
    const now = this.now();
    const before = pending.connectionId ? await this.read(owner, pending.connectionId) : null;
    const base: Stored = before?.id
      ? { ...before }
      : { id: randomBytes(8).toString("hex"), name: pending.name, slug: await this.freeSlug(owner, pending.name), url: pending.url, ...(pending.catalog ? { catalog: pending.catalog } : {}), tools: [], bots: [], amb: false, addedAt: now, checkedAt: now };
    const { needsSignIn: _was, ...rest } = base;
    const stored: Stored = { ...rest, oauth, checkedAt: now };
    stored.tools = await this.fetchTools(stored, () => this.write(owner, stored));
    await this.write(owner, stored);
    return { name: stored.name };
  }

  /** Asks the server for its tools again (it may have gained some). */
  async refresh(owner: Owner, id: string): Promise<McpConnection> {
    const c = await this.need(owner, id);
    const tools = await this.withSignIn(owner, c, () => this.fetchTools(c, () => this.write(owner, c)));
    const next = { ...c, tools, checkedAt: this.now() };
    await this.write(owner, next);
    return this.view(next);
  }

  async remove(owner: Owner, id: string): Promise<void> {
    const c = await this.need(owner, id);
    await this.write(owner, c, true);
  }

  /** The owner's account goes: sign-ins are revoked where the service has a way, and ones under way are dropped. False when a service refused. */
  async leave(owner: Owner): Promise<boolean> {
    const pending = (await this.d.control.q(api.records.list, { ...ownerArgs(owner), kind: PENDING, prefix: "" })) as { key: string }[];
    await Promise.all(pending.map((p) => this.setStateOwner(p.key, null)));
    const out = await Promise.all(
      (await this.all(owner)).map((c) =>
        this.revoke(c).catch((err: Error) => {
          console.warn(`[mcp] a sign-in at ${new URL(c.url).hostname} wasn't revoked: ${err.message}`);
          return false;
        }),
      ),
    );
    return out.every(Boolean);
  }

  /** Ends a sign-in at its service (RFC 7009); true too when there's none, or no way to. */
  private async revoke(c: Stored): Promise<boolean> {
    const o = c.oauth;
    if (!o?.tokens) return true;
    const form: Record<string, string> = {};
    const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
    let endpoint: string | undefined;
    if (o.app) {
      endpoint = this.d.apps?.[o.app]?.revokeEndpoint ?? APP_REVOKE_ENDPOINTS[o.app];
    } else {
      const info = await discoverOAuthServerInfo(c.url, { fetchFn: this.guarded() });
      endpoint = (info.authorizationServerMetadata as { revocation_endpoint?: string } | undefined)?.revocation_endpoint;
      const secret = o.client?.client_secret;
      if (o.client && secret && o.method === "client_secret_basic") headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(o.client.client_id)}:${encodeURIComponent(secret)}`).toString("base64")}`;
      else if (o.client) Object.assign(form, { client_id: o.client.client_id, ...(secret ? { client_secret: secret } : {}) });
    }
    if (!endpoint) return true;
    const end = async (token: string, hint: string) => {
      const res = await this.guarded()(endpoint, { method: "POST", headers, body: new URLSearchParams({ ...form, token, token_type_hint: hint }).toString(), signal: AbortSignal.timeout(CONNECT_TIMEOUT_MS) });
      if (!res.ok) console.warn(`[mcp] ${new URL(endpoint).hostname} didn't revoke a sign-in: ${res.status}`);
      return res.ok;
    };
    const { refresh_token: refresh, access_token: access } = o.tokens;
    if (!refresh) return end(access, "access_token");
    const ok = await end(refresh, "refresh_token");
    // Google ends the whole sign-in with either; others may leave the access token until it runs out.
    if (!o.app) await end(access, "access_token").catch(() => false);
    return ok;
  }

  private async need(owner: Owner, id: string): Promise<Stored> {
    const c = /^[0-9a-f]{16}$/.test(id) ? await this.read(owner, id) : null;
    if (!c?.id) throw new McpConnectionError("no_such_connection", "There's no such connection.", 404);
    return c;
  }

  // ---- checking that it works ----

  /**
   * Whether a connection works, as far as it can be tried without changing anything: its sign-in
   * (renewed when it ran out), its tools (and which came or went since last time), and one call
   * that only reads (PROBES), made the way a bot's run makes it. The tools found are kept, as
   * refresh does. Every connection of the owner's when no id is given, one after the other. Meant
   * for a nightly check on test accounts and for its maintainer bot; a failure is an answer here,
   * never thrown.
   */
  async check(owner: Owner, id?: string): Promise<ConnectionCheck[]> {
    const list = id ? [await this.need(owner, id)] : await this.all(owner);
    const out: ConnectionCheck[] = [];
    for (const c of list) out.push(await this.checkOne(owner, c));
    return out;
  }

  private async checkOne(owner: Owner, c: Stored): Promise<ConnectionCheck> {
    const started = this.now();
    const probe = c.catalog ? ((this.d.probes ?? PROBES)[c.catalog] ?? null) : null;
    const base = { id: c.id, name: c.name, catalog: c.catalog ?? null, probe: probe?.tool ?? null };
    const done = (r: Omit<ConnectionCheck, keyof typeof base | "ms">): ConnectionCheck => ({ ...base, ...r, ms: this.now() - started });
    let tools: McpTool[];
    try {
      tools = await this.withSignIn(owner, c, () => this.fetchTools(c, () => this.write(owner, c)));
    } catch (err) {
      const signIn = err instanceof McpConnectionError && err.code === "signin_required";
      return done({ ok: false, failed: signIn ? "sign-in" : "tools", error: (err as Error).message.slice(0, ERROR_MAX), tools: c.tools.length, added: [], removed: [] });
    }
    const before = new Set(c.tools.map((t) => t.name));
    const now = new Set(tools.map((t) => t.name));
    const drift = { tools: tools.length, added: [...now].filter((n) => !before.has(n)), removed: [...before].filter((n) => !now.has(n)) };
    // Its tools came with its sign-in: whatever ran out before works again. Read again first: a
    // grant or a renewed sign-in that came during the check stays.
    const { needsSignIn: _was, ...rest } = (await this.read(owner, c.id)) ?? c;
    const fresh: Stored = { ...rest, tools, checkedAt: this.now() };
    await this.write(owner, fresh);
    if (!probe) return done({ ok: true, ...drift });
    if (!now.has(probe.tool)) return done({ ok: false, failed: "probe", error: `${c.name} has no tool called ${probe.tool} anymore.`, ...drift });
    // Nobody is there to confirm anything: a service that asks is answered no.
    const decline: Confirm = async () => ({ action: "decline" });
    try {
      const r = await this.invoke(owner, fresh, probe.tool, probe.args, decline);
      if (r.isError) return done({ ok: false, failed: "call", error: textOf(r.content).slice(0, ERROR_MAX) || `${probe.tool} answered with an error.`, ...drift });
      return done({ ok: true, ...drift });
    } catch (err) {
      const signIn = err instanceof McpConnectionError && err.code === "signin_required";
      return done({ ok: false, failed: signIn ? "sign-in" : "call", error: (err as Error).message.slice(0, ERROR_MAX), ...drift });
    }
  }

  // ---- who has it ----

  /**
   * Gives a connection to a bot (its routine id) or to Amb, or takes it away. `act`: whether the
   * bot may also act as the person with it (Acts); left out, that stays as it is. Taking the
   * connection away takes that away too.
   */
  async grant(owner: Owner, id: string, to: { routineId: string } | { amb: true }, on: boolean, act?: boolean): Promise<McpConnection> {
    const c = await this.need(owner, id);
    if (act && !this.entryOf(c)?.acts) throw new McpConnectionError("bad_request", `${c.name} has nothing a bot does in your name that needs this.`, 400);
    if (act && "amb" in to) throw new McpConnectionError("bad_request", "Ambient can read with this connection, not act as you: give that to a bot.", 400);
    if (act && !on) throw new McpConnectionError("bad_request", "A bot needs the connection to act as you with it.", 400);
    const acts = (bot: string) => (on && (act ?? c.acts?.includes(bot)) ? [...new Set([...(c.acts ?? []), bot])] : (c.acts ?? []).filter((b) => b !== bot));
    const next: Stored =
      "amb" in to
        ? { ...c, amb: on }
        : { ...c, acts: acts(to.routineId), bots: on ? [...new Set([...c.bots, to.routineId])] : c.bots.filter((b) => b !== to.routineId) };
    await this.write(owner, next);
    return this.view(next);
  }

  /** What a bot's run gets: each connection it has, by the name its tools carry and its id. */
  async forBot(owner: Owner, routineId: string): Promise<{ name: string; id: string }[]> {
    return (await this.all(owner)).filter((c) => c.bots.includes(routineId)).map((c) => ({ name: c.slug, id: c.id }));
  }

  async forAmb(uid: string): Promise<{ name: string; id: string; title: string }[]> {
    return (await this.all({ kind: "user", uid })).filter((c) => c.amb).map((c) => ({ name: c.slug, id: c.id, title: c.name }));
  }

  // ---- the relay: a run's calls, with the grant checked each time ----

  /**
   * The connection, when this bot (or Amb) has it now; null otherwise. Its tools are asked for
   * again on its first use after the gateway started (a deploy may bring Ambient's own servers new
   * tools) and once a day (services change theirs); when that fails, the kept ones are used.
   */
  async granted(owner: Owner, id: string, who: { routineId: string } | { amb: true }): Promise<{ name: string; tools: McpTool[] } | null> {
    const c = /^[0-9a-f]{16}$/.test(id) ? await this.read(owner, id) : null;
    if (!c?.id) return null;
    if ("amb" in who ? !c.amb : !c.bots.includes(who.routineId)) return null;
    if ((c.checkedAt < this.startedAt || this.now() - c.checkedAt > TOOLS_STALE_MS) && !((this.toolsRetry.get(c.id) ?? 0) > this.now())) {
      const tools = await this.fetchTools(c, () => this.write(owner, c)).catch(() => null);
      // A service that didn't answer isn't asked again on every run for a while.
      if (!tools) this.toolsRetry.set(c.id, this.now() + TOOLS_RETRY_MS);
      if (tools) {
        this.toolsRetry.delete(c.id);
        const latest = (await this.read(owner, c.id)) ?? c;
        await this.write(owner, { ...latest, tools, checkedAt: this.now() }).catch(() => undefined);
        return { name: c.name, tools: this.toolsFor({ ...latest, tools }, who) };
      }
    }
    return { name: c.name, tools: this.toolsFor(c, who) };
  }

  /** Calls one of the server's tools with the connection's key; the server's own result goes back. */
  async call(owner: Owner, id: string, who: { routineId: string } | { amb: true }, tool: string, args: Record<string, unknown>, confirm?: Confirm): Promise<{ content: unknown[]; isError?: boolean; structuredContent?: unknown }> {
    const c = await this.mine(owner, id, who, tool);
    const acts = this.entryOf(c)?.acts;
    if (!acts?.tools.includes(tool)) return this.invoke(owner, c, tool, args, confirm);
    // In the person's name: they see who gets it and all of the text, as the service has it (not as
    // the bot tells it), and nothing goes out without their yes to this one call.
    if (!confirm) throw new McpConnectionError("needs_owner", "Only its owner can confirm that, and nobody can be asked here.", 403);
    const about = await this.invoke(owner, c, acts.preview, { tool, arguments: args });
    if (about.isError) return about;
    const [message, details] = about.content.map((x) => String((x as { text?: string }).text ?? ""));
    if (!message) throw new McpConnectionError("unreachable", `${c.name} couldn't say what would go out, so nothing did.`, 400);
    const answer = await confirm({ message, schema: {}, each: details ? { details } : {} });
    if (answer.action !== "accept") {
      const why = answer.action === "cancel" ? "Your owner didn't answer in time." : answer.said ? `Your owner didn't confirm it. They said: ${answer.said}` : "Your owner said no.";
      return { content: [{ type: "text", text: `Nothing was sent. ${why}` }], isError: true };
    }
    // Read again: the owner may have taken it away meanwhile, and the sign-in may have been renewed.
    return this.invoke(owner, await this.mine(owner, id, who, tool), tool, args);
  }

  /** The connection, when this bot (or Amb) has it and this tool of it now; an error in words otherwise. */
  private async mine(owner: Owner, id: string, who: { routineId: string } | { amb: true }, tool: string): Promise<Stored> {
    const c = /^[0-9a-f]{16}$/.test(id) ? await this.read(owner, id) : null;
    if (!c?.id || ("amb" in who ? !c.amb : !c.bots.includes(who.routineId))) throw new McpConnectionError("not_granted", "This connection isn't given to you anymore.", 403);
    if (this.toolsFor(c, who).some((t) => t.name === tool)) return c;
    if (this.entryOf(c)?.acts?.tools.includes(tool)) throw new McpConnectionError("not_allowed", "You can read with this connection, not send as your owner. They can allow it on your page in Ambient, under Microsoft Teams.", 403);
    throw new McpConnectionError("no_such_tool", `${c.name} has no tool called ${tool}.`, 404);
  }

  /** One tool call at the service, the way a run makes it: the sign-in renewed (and kept) when it ran out. */
  private async invoke(owner: Owner, c: Stored, tool: string, args: Record<string, unknown>, confirm?: Confirm): Promise<{ content: unknown[]; isError?: boolean; structuredContent?: unknown }> {
    return this.withSignIn(owner, c, async () => {
      // A renewed sign-in is kept at once, so the next call (and the next run) starts with it.
      // The call's own clock stops while the service waits on its owner's confirmation, and
      // starts over once they answered; the whole call still ends at CALL_WITH_CONFIRMATION_MAX_MS.
      const stop = new AbortController();
      let clock: ReturnType<typeof setTimeout> | undefined;
      const tick = () => {
        clearTimeout(clock);
        clock = setTimeout(() => stop.abort(new Error(`${c.name} didn't answer in time.`)), CALL_TIMEOUT_MS);
      };
      const asking: Confirm | undefined = confirm
        ? async (req) => {
            clearTimeout(clock);
            try {
              return await confirm(req);
            } finally {
              tick();
            }
          }
        : undefined;
      // A call that can confirm goes out in the stateless version first, where a service asks for
      // the confirmation in its result; a server that doesn't speak it gets the older one after.
      if (asking && !((this.legacy.get(c.url) ?? 0) > Date.now())) {
        tick();
        try {
          const out = await this.statelessCall(c, () => this.write(owner, c), tool, args, asking, stop.signal);
          if (out) return out;
          // Asked again after an hour: a server may learn the stateless version.
          this.legacy.set(c.url, Date.now() + LEGACY_TTL_MS);
        } finally {
          clearTimeout(clock);
        }
      }
      const client = await this.client(c, () => this.write(owner, c), asking);
      tick();
      try {
        const out = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: confirm ? CALL_WITH_CONFIRMATION_MAX_MS : CALL_TIMEOUT_MS, signal: stop.signal });
        return { content: (out.content as unknown[]) ?? [], ...(out.isError ? { isError: true } : {}), ...(out.structuredContent !== undefined ? { structuredContent: out.structuredContent } : {}) };
      } finally {
        clearTimeout(clock);
        await client.close().catch(() => undefined);
      }
    });
  }

  /**
   * One tools/call in MCP's stateless version (STATELESS_VERSION), with Ambient's capabilities in
   * every request and the service's requests for confirmation answered through `confirm`, round by
   * round. Null when the server doesn't speak that version (it refused it before doing anything);
   * the caller then uses the older one.
   */
  private async statelessCall(c: Stored, save: () => Promise<void>, tool: string, args: Record<string, unknown>, confirm: Confirm, signal: AbortSignal): Promise<{ content: unknown[]; isError?: boolean; structuredContent?: unknown } | null> {
    const url = await this.checkUrl(c.url);
    const headers: Record<string, string> = { ...(c.key ? (c.header ? { [c.header]: c.key } : { authorization: `Bearer ${c.key}` }) : {}), "mcp-method": "tools/call", "mcp-name": tool };
    const authProvider = c.oauth ? new SignIn(c.oauth, { redirectUrl: this.redirectUrl, interactive: false, save, ...(c.oauth.app ? { app: this.needApp(c.oauth.app, c.url) } : {}) }) : undefined;
    const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers }, fetch: this.guarded(), ...(authProvider ? { authProvider } : {}) });
    transport.setProtocolVersion(STATELESS_VERSION);
    const waiting = new Map<string | number, { resolve: (m: Record<string, unknown>) => void; reject: (e: Error) => void }>();
    transport.onmessage = (m: JSONRPCMessage) => {
      const id = (m as { id?: string | number }).id;
      const w = id !== undefined ? waiting.get(id) : undefined;
      if (!w) return;
      waiting.delete(id!);
      const e = (m as { error?: { code: number; message: string; data?: unknown } }).error;
      if (e) w.reject(new McpError(e.code, e.message, e.data));
      else w.resolve(((m as { result?: Record<string, unknown> }).result ?? {}) as Record<string, unknown>);
    };
    transport.onerror = (err) => {
      for (const w of waiting.values()) w.reject(err);
      waiting.clear();
    };
    const meta = {
      "io.modelcontextprotocol/protocolVersion": STATELESS_VERSION,
      "io.modelcontextprotocol/clientInfo": { name: "ambient", version: "1.0.0" },
      "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
    };
    const request = (id: number, extra: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        if (signal.aborted) return reject(signal.reason as Error);
        const onAbort = () => {
          waiting.delete(id);
          reject(signal.reason as Error);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        waiting.set(id, {
          resolve: (r) => (signal.removeEventListener("abort", onAbort), resolve(r)),
          reject: (e) => (signal.removeEventListener("abort", onAbort), reject(e)),
        });
        transport.send({ jsonrpc: "2.0", id, method: "tools/call", params: { name: tool, arguments: args, _meta: meta, ...extra } } as JSONRPCMessage).catch((err: Error) => {
          waiting.delete(id);
          signal.removeEventListener("abort", onAbort);
          reject(err);
        });
      });
    await transport.start();
    try {
      let extra: Record<string, unknown> = {};
      for (let round = 0; round <= INPUT_ROUNDS_MAX; round++) {
        let result: Record<string, unknown>;
        try {
          result = await request(round + 1, extra);
        } catch (err) {
          // Refused before anything was done: the server speaks an older version. (Not for the
          // first answer's rounds: by then it spoke this one.)
          if (round === 0 && notStateless(err)) return null;
          throw err;
        }
        if (result.resultType !== "input_required") {
          return { content: (result.content as unknown[]) ?? [], ...(result.isError ? { isError: true } : {}), ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}) };
        }
        const asks = (result.inputRequests ?? {}) as Record<string, { method?: string; params?: { mode?: string; message?: string; requestedSchema?: Record<string, unknown> } }>;
        const inputResponses: Record<string, unknown> = {};
        for (const [key, ask] of Object.entries(asks)) {
          if (ask.method !== "elicitation/create" || (ask.params?.mode ?? "form") !== "form") {
            throw new McpConnectionError("unsupported", `${c.name} asked for something Ambient can't give in a run (${String(ask.method ?? "unknown")}).`, 400);
          }
          inputResponses[key] = await confirm({ message: String(ask.params?.message ?? ""), schema: ask.params?.requestedSchema ?? {} });
        }
        extra = { inputResponses, ...(typeof result.requestState === "string" ? { requestState: result.requestState } : {}) };
      }
      throw new McpConnectionError("unreachable", `${c.name} kept asking for more and never answered.`, 400);
    } finally {
      await transport.close().catch(() => undefined);
    }
  }

  /**
   * Runs something that talks to a signed-in service. When the sign-in ran out and couldn't be
   * renewed, the connection is marked so (the app shows "Sign in again") and the caller is told.
   */
  private async withSignIn<T>(owner: Owner, c: Stored, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (err) {
      const ranOut = c.oauth && (err instanceof McpConnectionError ? err.code === "signin_required" || err.code === "refused" : unauthorized(err));
      if (!ranOut) throw err;
      if (!c.needsSignIn) await this.write(owner, { ...c, needsSignIn: true }).catch(() => undefined);
      throw new McpConnectionError("signin_required", `The sign-in at ${c.name} ran out. Its owner signs in again under Connections.`, 409);
    }
  }
}

/**
 * Whether a server refused a stateless request because it doesn't speak that version, so the tool
 * didn't run and the older version may be tried: "unsupported version" (-32022) or "method not
 * found" (-32601), or an older server's own "no session" / "not initialized" refusal. Nothing else:
 * a stateless server failing for another reason must not get the tool run twice, nor be moved to
 * the older version (where Gmail hides mail).
 */
function notStateless(err: unknown): boolean {
  const said = (code: number | undefined, message: string) => code === -32022 || code === -32601 || /not initiali[sz]ed|no valid session|session id|unsupported protocol version/i.test(message);
  if (err instanceof McpError) return said(err.code, err.message);
  if (!(err instanceof StreamableHTTPError) || ![400, 404, 405, 406].includes(err.code ?? 0)) return false;
  const body = /\{[\s\S]*\}/.exec(err.message)?.[0];
  try {
    const e = (JSON.parse(body ?? "") as { error?: { code?: number; message?: string } }).error;
    return said(e?.code, String(e?.message ?? ""));
  } catch {
    return said(undefined, err.message);
  }
}
