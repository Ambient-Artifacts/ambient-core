// Talking to team servers. Every request carries a short-lived ES256 JWT
// signed by the gateway (aud = team:<id>); team servers verify it against the
// gateway's public JWKS and accept nothing else.
import { importJWK, SignJWT, type JWK } from "jose";
import { RemoteReader, type QueryRequest, type WikiReader } from "@brain/wiki";
import type { TeamNoteV1 } from "@brain/spec";
import type { Team } from "./directory.ts";
import { serverKind } from "./relay.ts";

export const TEAM_TOKEN_TYP = "brain-team+jwt";

/**
 * The most the gateway reads of one team server answer (pages, lists, search results, a
 * transcript). The gateway is shared and a team server is one team's: a compromised one could
 * otherwise stream gigabytes inside the request's timeout and take everyone's gateway down.
 */
export const MAX_TEAM_RESPONSE_BYTES = 16 * 1024 * 1024;

/** The body as text, up to `max` bytes; past that the read stops and the request fails. */
export async function readCapped(res: Response, max = MAX_TEAM_RESPONSE_BYTES): Promise<string> {
  const tooMuch = () => new TeamServerError(502, `team server answered with more than ${Math.round(max / 1024 / 1024)} MB`);
  if (Number(res.headers.get("content-length") ?? 0) > max) {
    await res.body?.cancel().catch(() => undefined);
    throw tooMuch();
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw tooMuch();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const readJson = async (res: Response, max?: number): Promise<unknown> => {
  const text = await readCapped(res, max);
  return text ? (JSON.parse(text) as unknown) : {};
};

export class TeamServerError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /**
     * For a claim: whether it surely didn't happen ("refused", "unreachable"), happened for
     * someone else ("taken": the server is in use, keep it out of the pool), or may have
     * ("uncertain": a timeout or a server error after it may have saved the team).
     */
    readonly claim?: "refused" | "unreachable" | "taken" | "uncertain",
  ) {
    super(message);
  }
}

export class TeamLink {
  private keyPromise: Promise<CryptoKey | Uint8Array>;
  private kid: string;

  constructor(
    private issuer: string,
    signingKey: JWK,
    private fetchImpl: typeof fetch = fetch,
    /** Called after a note or work session is stored in a team's wiki (its revision moves). */
    private onStored?: (team: Team) => Promise<void>,
  ) {
    this.kid = signingKey.kid ?? "default";
    this.keyPromise = importJWK(signingKey, "ES256");
  }

  async token(team: Pick<Team, "id" | "slug">, purpose: "query" | "inbox" | "repo" | "settings" | "graph" | "health" | "bots" | "personal" | "erase", subject?: string, extra: Record<string, string> = {}): Promise<string> {
    return new SignJWT({ ...extra, purpose, team_slug: team.slug })
      .setProtectedHeader({ alg: "ES256", kid: this.kid, typ: TEAM_TOKEN_TYP })
      .setIssuer(this.issuer)
      .setAudience(`team:${team.id}`)
      .setSubject(subject ?? "gateway")
      .setIssuedAt()
      .setExpirationTime("60s")
      .sign(await this.keyPromise);
  }

  /**
   * Tell a free pool server which team it now serves. It saves that and restarts as the team's
   * server; `ready` waits (briefly) until it answers as one.
   */
  async claim(server: { serverId: string; url: string }, team: { id: string; name: string }): Promise<void> {
    const token = await new SignJWT({ purpose: "claim" })
      .setProtectedHeader({ alg: "ES256", kid: this.kid, typ: TEAM_TOKEN_TYP })
      .setIssuer(this.issuer)
      .setAudience(`pool:${server.serverId}`)
      .setSubject("gateway")
      .setIssuedAt()
      .setExpirationTime("60s")
      .sign(await this.keyPromise);
    let res: Response;
    try {
      res = await this.fetchImpl(`${server.url}/v1/claim`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ teamId: team.id, teamName: team.name }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      const code = (err as { cause?: { code?: string } }).cause?.code;
      const never = code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EAI_AGAIN";
      throw new TeamServerError(503, `pool server unreachable: ${(err as Error).message}`, never ? "unreachable" : "uncertain");
    }
    if (res.status === 202) return;
    const claim = res.status === 409 ? "taken" : res.status >= 400 && res.status < 500 ? "refused" : "uncertain";
    throw new TeamServerError(503, `pool server answered ${res.status}`, claim);
  }

  /** True once the server answers as a team's server (not as an unclaimed pool server). */
  async ready(url: string, timeoutMs = 15_000): Promise<boolean> {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      try {
        const res = await this.fetchImpl(`${url}/health`, { signal: AbortSignal.timeout(2_000) });
        if (res.ok && ((await readJson(res, 64 * 1024)) as { claimed?: unknown }).claimed === undefined) return true;
      } catch {
        // Restarting.
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    return false;
  }

  private async post(team: Team, path: string, purpose: "query" | "inbox", body: unknown, subject?: string, extra?: Record<string, string>): Promise<unknown> {
    if (!team.serverUrl) throw new TeamServerError(503, `team ${team.slug} has no server yet`);
    const started = Date.now();
    // Which call failed, how and after how long; never what was asked or answered. A failed query
    // left no trace, so the app's graph without links couldn't be told apart from a slow team
    // server (2026-11-24).
    const failed = (why: string) => {
      const op = purpose === "query" && body && typeof body === "object" && "op" in body ? ` ${String((body as { op: unknown }).op)}` : "";
      console.warn(`[teams] ${team.slug} ${path}${op}: ${why} after ${Date.now() - started} ms`);
    };
    let res: Response;
    try {
      res = await this.fetchImpl(`${team.serverUrl}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${await this.token(team, purpose, subject, extra)}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(purpose === "inbox" ? 20_000 : 8_000),
      });
    } catch (err) {
      failed((err as Error).message);
      throw new TeamServerError(503, `team server unreachable: ${(err as Error).message}`);
    }
    if (!res.ok) {
      failed(`answered ${res.status}`);
      throw new TeamServerError(res.status >= 500 ? 503 : res.status, `team server answered ${res.status}`);
    }
    try {
      return await readJson(res);
    } catch (err) {
      failed((err as Error).message);
      throw err;
    }
  }

  /** The team repo endpoints, passed through with their status (400s carry a message for the user). */
  repo(team: Team, uid: string, method: "GET" | "POST" | "PATCH" | "DELETE", body?: unknown): Promise<{ status: number; json: unknown }> {
    return this.passThrough(team, uid, "repo", "/v1/repo", method, body, 120_000);
  }

  /** Team settings: destinations and the Microsoft 365 connection (the secret never comes back). */
  settings(team: Team, uid: string, method: "GET" | "PUT", body?: unknown): Promise<{ status: number; json: unknown }> {
    // Choosing a folder asks Microsoft up to three times, each with retries on throttling.
    return this.passThrough(team, uid, "settings", "/v1/settings", method, body, 90_000);
  }

  private async passThrough(
    team: Team,
    uid: string,
    purpose: "repo" | "settings",
    path: string,
    method: string,
    body: unknown,
    timeoutMs: number,
  ): Promise<{ status: number; json: unknown }> {
    if (!team.serverUrl) throw new TeamServerError(503, `team ${team.slug} has no server yet`);
    let res: Response;
    try {
      res = await this.fetchImpl(`${team.serverUrl}${path}`, {
        method,
        headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), authorization: `Bearer ${await this.token(team, purpose, uid)}` },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new TeamServerError(503, `team server unreachable: ${(err as Error).message}`);
    }
    if (res.status >= 500) throw new TeamServerError(503, `team server answered ${res.status}`);
    return { status: res.status, json: await readJson(res) };
  }

  /**
   * A call to a person's own brain (/v1/personal/*, docs/design/personal-brain.md), on their behalf:
   * the brain answers no one else. Its answer's JSON; a refusal or an unreachable computer throws.
   */
  async personal(brain: Pick<Team, "id" | "slug" | "serverUrl">, uid: string, method: "GET" | "POST", path: string, body?: unknown, timeoutMs = 60_000): Promise<unknown> {
    if (!brain.serverUrl) throw new TeamServerError(503, "this person's brain has no address");
    let res: Response;
    try {
      res = await this.fetchImpl(`${brain.serverUrl}${path}`, {
        method,
        headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), authorization: `Bearer ${await this.token(brain, "personal", uid)}` },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new TeamServerError(503, `your computer isn't reachable: ${(err as Error).message}`);
    }
    const json = await readJson(res);
    if (!res.ok) throw new TeamServerError(res.status >= 500 ? 503 : res.status, String((json as { message?: string } | null)?.message ?? `your brain answered ${res.status}`));
    return json;
  }

  /**
   * The team's bots' folders into its wiki's repo (docs/bots.md, "A bot's folder in git"). Answers
   * with the team server's status: 200 mirrored, 409 the repo is another tool's (read-only).
   */
  async mirrorBots(team: Pick<Team, "id" | "slug" | "serverUrl">, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
    if (!team.serverUrl) throw new TeamServerError(503, `team ${team.slug} has no server yet`);
    let res: Response;
    try {
      res = await this.fetchImpl(`${team.serverUrl}/v1/bots`, {
        method: "PUT",
        headers: { "content-type": "application/json", authorization: `Bearer ${await this.token(team, "bots")}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(120_000),
      });
    } catch (err) {
      throw new TeamServerError(503, `team server unreachable: ${(err as Error).message}`);
    }
    if (res.status >= 500) throw new TeamServerError(503, `team server answered ${res.status}`);
    return { status: res.status, json: (await readJson(res)) as Record<string, unknown> };
  }

  /**
   * Has a deleted team's hosted server erase what it keeps for the team (it restarts empty after).
   * True once that's done, also when an earlier call did it and only its answer was lost.
   */
  async erase(team: Pick<Team, "id" | "slug" | "serverUrl">): Promise<boolean> {
    if (serverKind(team.serverUrl) !== "hosted") return true;
    const res = await this.fetchImpl(`${team.serverUrl}/v1/team`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${await this.token(team, "erase")}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 204) return true;
    const health = await this.fetchImpl(`${team.serverUrl}/health`, { signal: AbortSignal.timeout(5_000) });
    return health.ok && ((await readJson(health, 64 * 1024)) as { claimed?: unknown }).claimed === false;
  }

  /** A token for Ambient's own Microsoft app, for the team's company (microsoft-connect.ts). */
  async pushGraphToken(team: Pick<Team, "id" | "slug" | "serverUrl">, body: { tenant_id: string; access_token: string; expires_at: number }): Promise<void> {
    if (!team.serverUrl) throw new TeamServerError(503, `team ${team.slug} has no server yet`);
    let res: Response;
    try {
      res = await this.fetchImpl(`${team.serverUrl}/v1/graph-token`, {
        method: "PUT",
        headers: { "content-type": "application/json", authorization: `Bearer ${await this.token(team, "graph")}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new TeamServerError(503, `team server unreachable: ${(err as Error).message}`);
    }
    if (!res.ok) throw new TeamServerError(res.status >= 500 ? 503 : res.status, `team server answered ${res.status}`);
  }

  reader(team: Team, uid: string): WikiReader {
    return new RemoteReader(async (req: QueryRequest) => {
      const out = (await this.post(team, "/v1/query", "query", req, uid)) as { result: unknown };
      return out.result;
    });
  }

  async deliver(team: Team, note: TeamNoteV1, uid: string, recordedBySlug: string | null): Promise<{ status: "stored" | "duplicate"; path: string }> {
    const extra: Record<string, string> = recordedBySlug ? { recorded_by_slug: recordedBySlug } : {};
    const out = (await this.post(team, "/v1/inbox", "inbox", note, uid, extra)) as { status: "stored" | "duplicate"; path: string };
    if (out.status === "stored") await this.onStored?.(team);
    return out;
  }
}
