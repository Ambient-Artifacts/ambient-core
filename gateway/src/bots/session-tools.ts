// Which shape of its connections' tools a bot's session knows (docs/bots.md, "How a bot wakes up").
//
// Claude Code keeps a tool's schema as the session first saw it: when the service (or Ambient)
// changes the tool's fields, a resumed session goes on calling it the old way, and loading the
// tool again doesn't help. Google Analytics' run_report stayed broken for a bot that way after its
// schema was fixed (2026-12-22): every message resumed the session from before. So a session is
// only resumed while every tool it knows still has the shape it knows. A tool that's new to it, or
// gone, is fine.
//
// Kept per bot in the owner's sealed records: its last sessions, each with a short hash per tool.
import { api, type Control } from "../control.ts";
import { sha256Hex } from "../crypto.ts";
import type { Owner, RoutineKeys } from "../routines/keys.ts";

export const SESSION_TOOLS = "bot-session-tools";
const SESSIONS_MAX = 20;

/** A short hash of each tool's fields and types, by a short hash of its name. */
export type ToolShapes = Record<string, string>;
type Kept = { id: string; tools: ToolShapes }[];

const short = (t: string) => sha256Hex(t).slice(0, 12);

/** The same value with its keys in order: a service may list a schema's fields in any order. */
function ordered(x: unknown): unknown {
  if (Array.isArray(x)) return x.map(ordered);
  if (!x || typeof x !== "object") return x;
  return Object.fromEntries(
    Object.entries(x)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => [k, ordered(v)]),
  );
}

/** One tool's entry; `schema` without its descriptions (a reworded one breaks no call). */
export const toolShape = (connection: string, tool: string, schema: unknown): [string, string] => [short(`${connection}\n${tool}`), short(JSON.stringify(ordered(schema)))];

const ownerArgs = (owner: Owner) => ({ ownerKind: owner.kind, ownerId: owner.kind === "user" ? owner.uid : owner.teamId });
const keyOf = (routineId: string) => `${routineId}/sessions`;

export class SessionTools {
  constructor(private d: { control: Control; keys: RoutineKeys; now?: () => number }) {}

  private async read(owner: Owner, routineId: string): Promise<Kept> {
    const r = (await this.d.control.q(api.records.get, { ...ownerArgs(owner), kind: SESSION_TOOLS, key: keyOf(routineId) })) as { iv: string; ct: string; deleted: boolean } | null;
    if (!r || r.deleted) return [];
    try {
      return JSON.parse(await this.d.keys.open(owner, `record:${SESSION_TOOLS}`, r.iv, r.ct)) as Kept;
    } catch {
      return [];
    }
  }

  /** The tools as a session knows them; null: not known (from before this was kept, or long ago). */
  async of(owner: Owner, routineId: string, session: string): Promise<ToolShapes | null> {
    return (await this.read(owner, routineId)).find((s) => s.id === session)?.tools ?? null;
  }

  async keep(owner: Owner, routineId: string, session: string, tools: ToolShapes): Promise<void> {
    const next: Kept = [{ id: session, tools }, ...(await this.read(owner, routineId)).filter((s) => s.id !== session)].slice(0, SESSIONS_MAX);
    const sealed = await this.d.keys.seal(owner, `record:${SESSION_TOOLS}`, JSON.stringify(next));
    await this.d.control.m(api.records.put, { ...ownerArgs(owner), kind: SESSION_TOOLS, key: keyOf(routineId), iv: sealed.iv, ct: sealed.ciphertext, size: sealed.ciphertext.length, byKind: "user", keep: 1, now: this.d.now?.() ?? Date.now() });
  }
}

/** Whether a session that knows `known` can go on with the tools as they are `now`. */
export function sessionFits(known: ToolShapes | null, now: ToolShapes): boolean {
  if (!known) return Object.keys(now).length === 0;
  return Object.entries(now).every(([name, shape]) => !known[name] || known[name] === shape);
}
