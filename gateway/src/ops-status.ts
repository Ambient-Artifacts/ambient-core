// What's wrong with this server right now, for whoever looks after it (docs/configuration.md,
// BRAIN_OPS_TOKEN): the health check's open problems and the gateway's own recent warnings and
// errors, and how many reloads the Bots widgets got. Read-only, and off without a token. Meant for a bot that looks into alerts: it says
// enough to find a cause without a login on the machine.
import { createHash, timingSafeEqual } from "node:crypto";
import { stat } from "node:fs/promises";
import { format } from "node:util";
import express, { type Router } from "express";
import type { WidgetPushes } from "./widget-pushes.ts";
import { loadState } from "./worker/health.ts";

/** Different lines kept; the least recently seen goes first. */
const LINES_MAX = 100;
const LINE_MAX = 300;

interface Line {
  text: string;
  level: "warn" | "error";
  first: number;
  last: number;
  count: number;
}

/** A log line without what doesn't belong in a bot's run: emails, keys and tokens, addresses' queries. Its first line only: later ones can quote a page. */
export function masked(text: string): string {
  return text
    .split("\n")[0]!
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "<email>")
    .replace(/(https?:\/\/[^\s?#]+)[?#]\S*/g, "$1?<…>")
    .replace(/hooks\.slack\.com\/\S+/g, "hooks.slack.com/<…>")
    .replace(/\bBearer\s+\S+/gi, "Bearer <key>")
    .replace(/\b(xox[a-z]|xoxe|sk|pk|gh[opsu]|github_pat)[-_.][\w.-]{8,}/g, "<key>")
    .replace(/\beyJ[\w-]+\.[\w-]+(\.[\w-]*)?/g, "<key>")
    .replace(/\b(?=[\w-]*\d)(?=[\w-]*[a-zA-Z])[\w-]{40,}\b/g, "<key>")
    .slice(0, LINE_MAX);
}

/** The gateway's warnings and errors since it started, the same line counted once. */
export class RecentErrors {
  private lines = new Map<string, Line>();

  add(level: Line["level"], raw: string, now = Date.now()): void {
    const text = masked(raw);
    if (!text.trim()) return;
    const known = this.lines.get(text);
    // Taken out and put back: the map stays in the order they were last seen.
    if (known) this.lines.delete(text);
    this.lines.set(text, { text, level, first: known?.first ?? now, last: now, count: (known?.count ?? 0) + 1 });
    if (this.lines.size > LINES_MAX) this.lines.delete(this.lines.keys().next().value!);
  }

  /** Newest first. */
  list(): { text: string; level: string; first: string; last: string; count: number }[] {
    return [...this.lines.values()].reverse().map((l) => ({ ...l, first: new Date(l.first).toISOString(), last: new Date(l.last).toISOString() }));
  }

  /** Listens in on console.warn and console.error; they still reach the journal as before. */
  watch(c: Pick<Console, "warn" | "error"> = console): void {
    for (const level of ["warn", "error"] as const) {
      const print = c[level].bind(c);
      c[level] = (...args: unknown[]) => {
        print(...args);
        this.add(level, format(...args));
      };
    }
  }
}

const same = (a: string, b: string) => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());

/** `GET /v1/ops/status`, with the ops token as its bearer. */
export function opsStatusRouter(d: { token: string; errors: RecentErrors; stateFile: string; version: string; startedAt: number; widgets?: () => ReturnType<WidgetPushes["counts"]> | null }): Router {
  const r = express.Router();
  r.get("/v1/ops/status", async (req, res) => {
    const given = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (!given || !same(given, d.token)) return void res.status(401).json({ error: "unauthorized" });
    // No file (the health check hasn't run, or runs in another container): not known, which isn't "none".
    const checked = await stat(d.stateFile).catch(() => null);
    const open = checked && Object.entries((await loadState(d.stateFile)).open).map(([key, p]) => ({ key, text: masked(p.text), since: new Date(p.since).toISOString() }));
    res.set("Cache-Control", "no-store").json({ version: d.version, startedAt: new Date(d.startedAt).toISOString(), checkedAt: checked?.mtime.toISOString() ?? null, problems: open, errors: d.errors.list(), widgetPushes: d.widgets?.() ?? null });
  });
  return r;
}
