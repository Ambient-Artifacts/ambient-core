// A bot's thread messages and Ambient's chat are sealed with the owner's data key (RoutineKeys), as
// a loop's prompt is: Convex only ever holds ciphertext. A message is its text and, for a question,
// the answers to choose from.
import { describeWake, wakeTime } from "@brain/spec";
import { createHash } from "node:crypto";
import type { Owner, RoutineKeys } from "../routines/keys.ts";
import { fileRefs, type FileRef } from "./attachments.ts";

export const MESSAGE_PURPOSE = "bot:message";
export const CHAT_PURPOSE = "ambient:chat";

export interface MessageBody {
  text: string;
  choices?: string[];
  /** A question's work to decide on (docs/bots.md, "Questions show the work"): the draft, the link. */
  details?: string;
  /** Files sent with it (bots/attachments.ts): shown with the message, fetched by id. */
  files?: FileRef[];
  /** Where it was written or sent when that's not the app ("imessage"; channels/reach.ts). */
  via?: string;
  /** The conversation lane it belongs to, when it isn't the main one (a Slack or Teams thread; bots/bot-lanes.ts). */
  lane?: string;
  /** That lane's place, as the app shows it: "#anomalies › Error rate tripled", and a link to the thread. */
  place?: { label: string; url?: string };
  /** For the bot's run only, never shown: the key of what was said before it in its channel (channels/earlier.ts). */
  earlier?: string;
  /** When its lane's thread was read for it (ms); not there when it couldn't be read. */
  readAt?: number;
  /** For the bot's run only, never shown: how to answer it. */
  note?: string;
}

export async function sealMessage(keys: RoutineKeys, owner: Owner, body: MessageBody, purpose = MESSAGE_PURPOSE) {
  const sealed = await keys.seal(owner, purpose, JSON.stringify({ t: body.text, ...(body.choices?.length ? { c: body.choices } : {}), ...(body.details ? { d: body.details } : {}), ...(body.files?.length ? { f: body.files } : {}), ...(body.via && body.via !== "app" ? { v: body.via } : {}), ...(body.lane ? { l: body.lane } : {}), ...(body.place ? { p: body.place } : {}), ...(body.earlier ? { e: body.earlier } : {}), ...(body.note ? { n: body.note } : {}), ...(body.readAt ? { r: body.readAt } : {}) }));
  return { iv: sealed.iv, ct: sealed.ciphertext };
}

export async function openMessage(keys: RoutineKeys, owner: Owner, iv: string, ct: string, purpose = MESSAGE_PURPOSE): Promise<MessageBody> {
  const raw = await keys.open(owner, purpose, iv, ct);
  try {
    const j = JSON.parse(raw) as { t?: unknown; c?: unknown; d?: unknown; f?: unknown; v?: unknown; l?: unknown; p?: { label?: unknown; url?: unknown }; e?: unknown; n?: unknown; r?: unknown };
    if (typeof j.t === "string") {
      const files = fileRefs(j.f);
      return { text: j.t, ...(Array.isArray(j.c) ? { choices: j.c.filter((x): x is string => typeof x === "string") } : {}), ...(typeof j.d === "string" && j.d ? { details: j.d } : {}), ...(files.length ? { files } : {}), ...(typeof j.v === "string" && j.v ? { via: j.v } : {}), ...(typeof j.l === "string" && j.l ? { lane: j.l } : {}), ...(j.p && typeof j.p.label === "string" ? { place: { label: j.p.label, ...(typeof j.p.url === "string" && /^https:\/\//.test(j.p.url) ? { url: j.p.url } : {}) } } : {}), ...(typeof j.e === "string" && j.e ? { earlier: j.e } : {}), ...(typeof j.n === "string" && j.n ? { note: j.n } : {}), ...(typeof j.r === "number" ? { readAt: j.r } : {}) };
    }
  } catch {
    // Not ours: shown as it is.
  }
  return { text: raw };
}

/** Whether two results say the same thing (report "news" leaves a repeat out of the thread). */
export function resultHash(text: string): string {
  return createHash("sha256").update(text.replace(/\s+/g, " ").trim().toLowerCase()).digest("hex").slice(0, 32);
}

/** Why a run failed, when it's the computer's Claude account and not the bot: out of credit, or signed out. */
export function claudeProblem(text: string): "credit" | "signin" | null {
  if (/credit balance is too low|insufficient (credit|balance)|exceeded your current quota|billing/i.test(text)) return "credit";
  // "Failed to authenticate: OAuth token revoked" is what Claude Code says after a change of plan
  // or a sign-out elsewhere; "OAuth session expired and could not be refreshed" after a month.
  if (/invalid (x-)?api[ -]key|authentication_error|failed to authenticate|not logged in|please run \/login|(please )?log in again|oauth (token|session) (has |was |is )?(expired|revoked)|could not be refreshed|invalid bearer token|401 unauthorized/i.test(text)) return "signin";
  return null;
}


/** A Claude usage limit a run stopped at: which one, and when it's over. */
export interface ClaudeLimit {
  kind: "session" | "weekly" | "usage";
  until: number;
}

/** How long a run waits when Claude says it's over a limit but not when it ends. */
const LIMIT_FALLBACK_MS = 60 * 60_000;
/** A reset further away than this is a misreading: waiting a week for nothing is worse than failing. */
const LIMIT_MAX_MS = 8 * 24 * 3600_000;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * Whether a failure is Claude's plan limit, and when it's over (docs/bots.md, "When Claude's limit
 * is reached"). Claude Code says "You've hit your session limit · resets 7pm (UTC)", "… weekly limit ·
 * resets Sep 16, 4am (UTC)", "resets 7:40pm (Europe/Vienna)"; older versions "Claude AI usage limit
 * reached|1760000000". A limit without a time it's over waits an hour.
 */
export function claudeLimit(text: string, now: number): ClaudeLimit | null {
  const old = /Claude AI usage limit reached\|(\d{10})/i.exec(text);
  if (old) return within({ kind: "usage", until: Number(old[1]) * 1000 }, now);
  const m = /(?:hit your|reached your|out of) (session|weekly|usage|5-hour|daily|opus) limit/i.exec(text) ?? /\b(usage) limit reached\b/i.exec(text);
  if (!m) return null;
  const word = m[1]!.toLowerCase();
  const kind: ClaudeLimit["kind"] = word === "weekly" || word === "opus" ? "weekly" : word === "usage" ? "usage" : "session";
  const reset = /resets\s+(?:(?:on\s+)?([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:\(([A-Za-z_]+(?:\/[A-Za-z_+-]+)*)\))?/i.exec(text.slice(m.index));
  if (!reset) return { kind, until: now + LIMIT_FALLBACK_MS };
  const [, mon, day, hh, mm, ampm, zoneRaw] = reset;
  let hour = Number(hh);
  const minute = mm ? Number(mm) : 0;
  if (ampm) {
    if (hour < 1 || hour > 12) return { kind, until: now + LIMIT_FALLBACK_MS };
    hour = (hour % 12) + (ampm.toLowerCase() === "pm" ? 12 : 0);
  }
  if (hour > 23 || minute > 59) return { kind, until: now + LIMIT_FALLBACK_MS };
  const zone = validZone(zoneRaw) ?? "UTC";
  const pad = (n: number) => String(n).padStart(2, "0");
  // The date in that zone now; a named day, or today, and tomorrow when today's time has passed.
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now));
  let [y, mo, d] = today.split("-").map(Number) as [number, number, number];
  if (mon && day) {
    const month = MONTHS.indexOf(mon.toLowerCase().slice(0, 3)) + 1;
    if (month < 1) return { kind, until: now + LIMIT_FALLBACK_MS };
    // "Jan 2" read in late December is next year's.
    if (month < mo - 6) y += 1;
    mo = month;
    d = Number(day);
  }
  let until = wakeTime(`${y}-${pad(mo)}-${pad(d)} ${pad(hour)}:${pad(minute)}`, zone);
  if (until === null) return { kind, until: now + LIMIT_FALLBACK_MS };
  if (!mon && until <= now) until = wakeTime(new Date(Date.UTC(y, mo - 1, d + 1)).toISOString().slice(0, 10) + ` ${pad(hour)}:${pad(minute)}`, zone);
  return within({ kind, until: until ?? now + LIMIT_FALLBACK_MS }, now);
}

function within(l: ClaudeLimit, now: number): ClaudeLimit {
  if (l.until <= now) return { ...l, until: now + 60_000 };
  if (l.until - now > LIMIT_MAX_MS) return { ...l, until: now + LIMIT_FALLBACK_MS };
  return l;
}

function validZone(zone: string | undefined): string | null {
  if (!zone) return null;
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return zone;
  } catch {
    return null;
  }
}

/** What a held run says in its thread, instead of the error. */
export function limitNote(l: ClaudeLimit, computer: string, timezone: string): string {
  const which = l.kind === "weekly" ? "its weekly limit" : l.kind === "session" ? "its session limit" : "its usage limit";
  return `Paused: the Claude account on ${computer} reached ${which}. I'll carry on by myself when it resets (${describeWake(l.until, timezone)}).`;
}

/**
 * Why a Codex run failed, when it's the computer's OpenAI sign-in and not the bot: out of credit or
 * over the plan's limit, or not signed in. Only for a failure the runner says is Codex's.
 */
export function openaiProblem(text: string): "credit" | "signin" | null {
  if (!/\bCodex\b|codex login|api\.openai\.com|chatgpt\.com/.test(text)) return null;
  if (/insufficient_quota|exceeded your current quota|usage limit|rate limit reached for|billing/i.test(text)) return "credit";
  if (/invalid_api_key|incorrect api key|no codex credentials|not logged in|run codex login|401 unauthorized|refresh token|token (has )?expired|sign in again/i.test(text)) return "signin";
  return null;
}

/** A failure that is the computer's Claude account (or its OpenAI sign-in for Codex): what the app offers to fix. */
export interface ClaudeFix {
  kind: "claude" | "openai";
  computer: string;
  reason: "credit" | "signin";
}

export function claudeFix(kind: string, text: string, computer: string | null | undefined): ClaudeFix | null {
  if (kind !== "failure" || !computer) return null;
  const openai = openaiProblem(text);
  if (openai) return { kind: "openai", computer, reason: openai };
  const reason = claudeProblem(text);
  return reason ? { kind: "claude", computer, reason } : null;
}
