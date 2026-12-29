// A service's request for its user's confirmation mid-call (MCP form elicitation), brought to the
// bot's owner as a question in Ambient (docs/bots.md, "MCP connections").
//
//   a bot's run calls a tool ──▶ the service asks "confirm?" (elicitation/create, a small form)
//        ──▶ the owner gets the question (Allow / Allow for this run / Don't allow), with a push
//        ──▶ their answer goes back to the service; the tool call carries on with it
//
// Ambient never confirms on its own: the question is the owner's (no Ambient triage), and when
// they don't answer in time, the service hears "cancel". "Allow for this run" is the owner's own
// answer for the rest of that run and that connection, so a run reading 40 threads asks once.
import type { Confirm } from "./mcp-connections.ts";

export const ALLOW = "Allow";
export const ALLOW_RUN = "Allow for this run";
export const DENY = "Don't allow";
/** Before a bot sends something as its owner: this one message, or not. */
export const SEND = "Send";
export const DONT_SEND = "Don't send";

/**
 * How long a call waits on the owner's answer before the service hears "cancel". Within what the
 * run's client waits for a tool: Codex 1800 s for a granted connection (runner 0.22.1 on), Claude
 * Code's MCP tool timeout far longer by default; and within CALL_WITH_CONFIRMATION_MAX_MS.
 */
const WAIT_MS = 10 * 60_000;
const POLL_MS = 3_000;
/** Runs that were allowed for the rest of the run: forgotten after this, whatever happens. */
const RUN_ALLOW_TTL_MS = 12 * 60 * 60_000;

type Asks = {
  askAs(runTokenHash: string, question: string, choices?: string[], details?: string, incoming?: never[], opts?: { ownerOnly?: boolean }): Promise<{ id: string }>;
  answerAs(runTokenHash: string, questionId: string): Promise<{ answer: string | null; author: string | null }>;
};

/**
 * What "yes" fills the service's form with: each field's default, true for a yes/no, the only
 * option of a one-option choice. Null when a field it needs can't be filled that way (then the
 * owner can't confirm from a question, and the service hears "decline").
 */
export function formAnswer(schema: Record<string, unknown>): Record<string, unknown> | null {
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
  const out: Record<string, unknown> = {};
  for (const [name, p] of Object.entries(props)) {
    const options = Array.isArray(p.enum) ? p.enum : Array.isArray(p.oneOf) ? (p.oneOf as { const?: unknown }[]).map((o) => o.const) : null;
    if (p.default !== undefined) out[name] = p.default;
    else if (p.type === "boolean") out[name] = true;
    else if (p.const !== undefined) out[name] = p.const;
    else if (options && options.length === 1) out[name] = options[0];
    else if (required.has(name)) return null;
  }
  return out;
}

/** The fields of the form, as the owner reads them under the question. */
function describe(schema: Record<string, unknown>): string {
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  return Object.entries(props)
    .map(([name, p]) => `- ${String(p.title ?? name)}${p.description ? `: ${String(p.description)}` : ""}`)
    .join("\n");
}

export function kindOf(answer: string): "allow" | "run" | "deny" {
  const a = answer.trim().toLowerCase();
  if (a.startsWith(ALLOW_RUN.toLowerCase())) return "run";
  if (a.startsWith("don") || a.startsWith("no") || a.startsWith("nicht") || a.startsWith("deny")) return "deny";
  if (a.startsWith("allow") || a.startsWith("yes") || a.startsWith("ja") || a === "ok") return "allow";
  return "deny";
}

/**
 * A yes to sending exactly this: the button, or a plain yes and nothing else. "Yes, but make it
 * shorter" isn't one: what was asked about would go out as it was.
 */
export function isSend(answer: string): boolean {
  return /^(send|send it|yes|allow|ok|okay|ja|senden)[.!]?$/i.test(answer.trim());
}

export class McpConfirmations {
  /** `<run token hash>:<connection id>` ──▶ until when "Allow for this run" holds. */
  private runAllowed = new Map<string, number>();

  constructor(
    private d: {
      bots: Asks;
      now?: () => number;
      sleep?: (ms: number) => Promise<void>;
      waitMs?: number;
    },
  ) {}

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  /** The confirmation for one call of a bot's run on one connection. */
  forRun(runTokenHash: string, connectionId: string, service: string): Confirm {
    return async ({ message, schema, each }) => {
      if (each) {
        const q = await this.d.bots.askAs(runTokenHash, message, [SEND, DONT_SEND], each.details, [], { ownerOnly: true });
        const said = await this.answered(runTokenHash, q.id);
        if (said === null) return { action: "cancel" };
        return isSend(said) ? { action: "accept" } : { action: "decline", ...(said.trim() === DONT_SEND ? {} : { said }) };
      }
      const content = formAnswer(schema);
      if (!content) return { action: "decline" };
      const key = `${runTokenHash}:${connectionId}`;
      const until = this.runAllowed.get(key);
      if (until && until > this.now()) return { action: "accept", content };
      const fields = describe(schema);
      const q = await this.d.bots.askAs(
        runTokenHash,
        `${service} asks for your confirmation: ${message.trim().slice(0, 1_500)}`,
        [ALLOW, ALLOW_RUN, DENY],
        [`${service} wants you to confirm this before it goes on. Your bot can't confirm it for you.`, fields ? `What you confirm:\n${fields}` : "", `"${ALLOW_RUN}" confirms the same kind of request for the rest of this run without asking again.`].filter(Boolean).join("\n\n"),
        [],
        { ownerOnly: true },
      );
      const said = await this.answered(runTokenHash, q.id);
      if (said === null) return { action: "cancel" };
      const kind = kindOf(said);
      if (kind === "deny") return { action: "decline" };
      if (kind === "run") {
        for (const [k, t] of this.runAllowed) if (t <= this.now()) this.runAllowed.delete(k);
        this.runAllowed.set(key, this.now() + RUN_ALLOW_TTL_MS);
      }
      return { action: "accept", content };
    };
  }

  /** The owner's answer to a question, waited for up to WAIT_MS; null when none came. */
  private async answered(runTokenHash: string, questionId: string): Promise<string | null> {
    const sleep = this.d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const end = this.now() + (this.d.waitMs ?? WAIT_MS);
    while (this.now() < end) {
      await sleep(POLL_MS);
      const a = await this.d.bots.answerAs(runTokenHash, questionId).catch(() => ({ answer: null }));
      if (a.answer !== null) return a.answer;
    }
    return null;
  }
}
