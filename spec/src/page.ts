// Markdown page helpers shared by the gateway, the fleet agent and (mirrored in
// Swift) BrainCore. Keep behaviour identical across implementations; the golden
// fixtures in spec/fixtures pin it.
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { mergeAdopted, outsideBlock, ownedByAmbient } from "./adopted.ts";

export interface ParsedPage {
  frontmatter: Record<string, unknown>;
  body: string;
}

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

export function parsePage(text: string): ParsedPage {
  const m = FRONTMATTER.exec(text);
  if (!m) return { frontmatter: {}, body: text };
  const data = parseYaml(m[1] ?? "") as unknown;
  const frontmatter =
    data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
  return { frontmatter, body: text.slice(m[0].length) };
}

/**
 * parsePage for text Ambient didn't write (a team's own repository): a front matter block that isn't
 * valid YAML (a typo, a duplicate key) yields an empty front matter and the error instead of throwing.
 * Writers keep using parsePage, so they never rewrite a page whose front matter they couldn't read.
 */
export function parsePageLenient(text: string): ParsedPage & { error?: string } {
  try {
    return parsePage(text);
  } catch (e) {
    const m = FRONTMATTER.exec(text);
    return { frontmatter: {}, body: m ? text.slice(m[0].length) : text, error: (e as Error).message.split("\n")[0] };
  }
}

export function renderPage(page: ParsedPage): string {
  const yaml = stringifyYaml(page.frontmatter, { lineWidth: 0 }).trimEnd();
  return `---\n${yaml}\n---\n${page.body.startsWith("\n") ? page.body.slice(1) : page.body}`;
}

/** Fold German umlauts and strip other diacritics so "Müller" and "Mueller" match. */
export function foldText(s: string): string {
  return s
    .replace(/Ä/g, "Ae")
    .replace(/Ö/g, "Oe")
    .replace(/Ü/g, "Ue")
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/ß/g, "ss")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();
}

/** Stable slug for file names: folded, lowercase, hyphens. */
export function slugify(s: string): string {
  return foldText(s)
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

export const TIMELINE_HEADING = "## Timeline";

/** Split a compiled living page into the model-owned part and the append-only timeline. */
export function splitCompiled(body: string): { currentTruth: string; timeline: string[] } {
  const idx = body.search(/^## Timeline\s*$/m);
  if (idx < 0) return { currentTruth: body.trimEnd(), timeline: [] };
  const head = body.slice(0, idx).trimEnd();
  const tail = body.slice(idx).split(/\r?\n/).slice(1);
  const timeline = tail.filter((l) => /^- \d{4}-\d{2}-\d{2}:/.test(l.trim())).map((l) => l.trim());
  return { currentTruth: head, timeline };
}

/** Append timeline lines (deduplicated, chronological) without touching current truth. */
export function appendTimeline(body: string, lines: string[]): string {
  const { currentTruth, timeline } = splitCompiled(body);
  const merged = [...new Set([...timeline, ...lines.map((l) => l.trim())])].sort((a, b) =>
    a.slice(2, 12).localeCompare(b.slice(2, 12)),
  );
  return `${currentTruth}\n\n${TIMELINE_HEADING}\n${merged.join("\n")}\n`;
}

/** Front-matter keys the server owns on a living page (it rewrites the head). */
const SERVER_OWNED = ["title", "summary", "aliases", "status", "compiled_through"] as const;

/**
 * Merge a living page changed on both sides. The server (Claude) owns the head:
 * current truth, open questions and the keys in SERVER_OWNED. The phone owns
 * the timeline, which is append-only, so both timelines are unioned. Returns
 * `serverText` unchanged when the phone added nothing the server lacks.
 */
export function mergeLiving(serverText: string, phoneText: string): string {
  const server = parsePage(serverText);
  const phone = parsePage(phoneText);
  const have = new Set(splitCompiled(server.body).timeline);
  const extra = splitCompiled(phone.body).timeline.filter((l) => !have.has(l));
  if (extra.length === 0) return serverText;
  const frontmatter: Record<string, unknown> = { ...phone.frontmatter };
  for (const k of SERVER_OWNED) if (k in server.frontmatter) frontmatter[k] = server.frontmatter[k];
  const dates = [server.frontmatter.updated, phone.frontmatter.updated].map((d) => String(d ?? "")).sort();
  frontmatter.updated = dates[1] || dates[0];
  frontmatter.pending_rewrite = extra.length;
  return renderPage({ frontmatter, body: `\n${appendTimeline(server.body, extra)}` });
}

/**
 * mergeLiving, or null when either side's front matter isn't YAML: then neither side can be
 * merged into the other without losing text, and the caller keeps both as they are.
 */
export function tryMergeLiving(
  serverText: string,
  phoneText: string,
  o: {
    /** Which side Ambient writes its block on, for a page Ambient didn't write (adopted.ts). */
    ambient?: "first" | "second";
    /** The side whose text outside Ambient's block is known not to have changed since both last agreed. */
    unchangedOutside?: "first" | "second";
  } = {},
): string | null {
  const a = parsePageLenient(serverText);
  const b = parsePageLenient(phoneText);
  if (!ownedByAmbient(a.frontmatter, a.body) || !ownedByAmbient(b.frontmatter, b.body)) return mergeAdoptedSides(serverText, phoneText, o);
  if (a.error !== undefined || b.error !== undefined) return null;
  return mergeLiving(serverText, phoneText);
}

/**
 * A page Ambient didn't write, changed on both sides: the people's text from one side, Ambient's
 * block from the side Ambient writes. Without a common base, one side's text must hold every line
 * of the other's (one only added to it) or be known unchanged; else null, and both stay as they are.
 */
export function mergeAdoptedSides(first: string, second: string, o: { ambient?: "first" | "second"; unchangedOutside?: "first" | "second" } = {}): string | null {
  const lines = (t: string) => outsideBlock(t).split("\n");
  const holds = (big: string[], small: string[]) => {
    const left = new Map<string, number>();
    for (const l of big) left.set(l, (left.get(l) ?? 0) + 1);
    return small.every((l) => {
      const n = left.get(l) ?? 0;
      if (!n) return false;
      left.set(l, n - 1);
      return true;
    });
  };
  let theirs: string;
  if (outsideBlock(first) === outsideBlock(second)) theirs = first;
  else if (o.unchangedOutside === "first") theirs = second;
  else if (o.unchangedOutside === "second") theirs = first;
  else if (holds(lines(second), lines(first))) theirs = second;
  else if (holds(lines(first), lines(second))) theirs = first;
  else return null;
  return mergeAdopted(theirs, (o.ambient ?? "first") === "first" ? first : second);
}

/**
 * What deleting a recording changes in a wiki (the phone's BrainCore `forgetNote` does the same,
 * so merging the two sides never brings a removed line back). The note and its transcript go;
 * every living page loses the timeline lines that point at the note's file. A page left with no
 * timeline existed only because of the recording and goes too; the others get
 * `pending_rewrite`, since their current truth may still mention it.
 */
export function forgetNote(notePath: string, pages: Map<string, string>): { writes: { path: string; content: string }[]; deletes: string[] } {
  return forgetNotes([notePath], pages);
}

/**
 * `forgetNote` for several recordings at once, the same as one after another but reading each
 * living page once: a sync can delete hundreds, and a wiki has thousands of pages.
 */
export function forgetNotes(notePaths: string[], pages: Map<string, string>): { writes: { path: string; content: string }[]; deletes: string[] } {
  const deletes: string[] = [];
  const files = new Set<string>();
  for (const notePath of new Set(notePaths)) {
    files.add(notePath.split("/").pop() ?? notePath);
    deletes.push(notePath);
    const note = pages.get(notePath);
    const raw = note ? parsePage(note).frontmatter.raw : undefined;
    if (typeof raw === "string" && raw) deletes.push(raw);
  }
  // Whether a timeline line points at one of the files: "/<file>" somewhere in it. Only names like
  // the app's notes count (no "/", ".md" once, at the end): then the text from the last "/" before
  // an ".md" through that ".md" is the name, and one pass over the line finds every candidate. A
  // made-up delete path can't make this slow, and no timeline line links anything else.
  const names = new Set([...files].filter((f) => f.length > 3 && !f.includes("/") && f.indexOf(".md") === f.length - 3));
  const longest = Math.max(0, ...[...names].map((f) => f.length));
  const pointsAt = (line: string): boolean => {
    if (names.size === 0) return false;
    let slash = -1;
    for (let i = 0; i < line.length; i++) {
      const c = line.charCodeAt(i);
      if (c === 47) slash = i;
      else if (c === 46 && slash >= 0 && i + 3 - slash - 1 <= longest && line.startsWith(".md", i) && names.has(line.slice(slash + 1, i + 3))) return true;
    }
    return false;
  };
  const writes: { path: string; content: string }[] = [];
  for (const [path, text] of [...pages.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (!/^wiki\/(people|orgs|projects|topics)\//.test(path)) continue;
    // Most pages link none of them: skip those without parsing.
    if (!text.split("\n").some(pointsAt)) continue;
    const page = parsePage(text);
    const { currentTruth, timeline } = splitCompiled(page.body);
    const kept = timeline.filter((l) => !pointsAt(l));
    if (kept.length === timeline.length) continue;
    if (kept.length === 0) {
      deletes.push(path);
      continue;
    }
    const pending = Number(page.frontmatter.pending_rewrite ?? 0) || 0;
    const frontmatter = { ...page.frontmatter, pending_rewrite: Math.max(pending, 1) };
    writes.push({ path, content: renderPage({ frontmatter, body: `\n${currentTruth.replace(/^\n+/, "")}\n\n${TIMELINE_HEADING}\n${kept.join("\n")}\n` }) });
  }
  return { writes, deletes };
}

/** Return the lines under a `## Heading` until the next `## ` heading. */
export function section(body: string, heading: string): string[] {
  const lines = body.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim().toLowerCase() === `## ${heading}`.toLowerCase());
  if (start < 0) return [];
  const out: string[] = [];
  for (const l of lines.slice(start + 1)) {
    if (/^## /.test(l)) break;
    out.push(l);
  }
  return out;
}

export interface ActionItem {
  done: boolean;
  owner: string | null;
  task: string;
  due: string | null;
}

/** Parse `- [ ] Owner: task (due 2026-10-10)` lines from an "Action items" section. */
export function parseActionItems(body: string): ActionItem[] {
  return section(body, "Action items")
    .map((l) => /^\s*- \[( |x|X)\]\s+(.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => {
      let rest = (m[2] ?? "").trim();
      let due: string | null = null;
      const d = /\(due (\d{4}-\d{2}-\d{2})\)\s*$/.exec(rest);
      if (d) {
        due = d[1] ?? null;
        rest = rest.slice(0, d.index).trim();
      }
      const o = /^([^:]{1,60}):\s+(.*)$/.exec(rest);
      return {
        done: m[1] !== " ",
        owner: o ? (o[1] ?? "").trim() : null,
        task: o ? (o[2] ?? "").trim() : rest,
        due,
      };
    });
}

/** The first H1 of a body, if any. */
export function firstHeading(body: string): string | null {
  const m = /^# (.+)$/m.exec(body);
  return m ? (m[1] ?? "").trim() : null;
}

/** A title typed by a person or an agent: one line, at most 60 characters (NoteFrontmatter), null when empty. */
export function cleanTitle(s: string): string | null {
  const t = s.split(/\r?\n/).join(" ").trim();
  return t ? Array.from(t).slice(0, 60).join("") : null;
}

/** A note's text as it's edited: the body without its `# Title` line (the title has its own field). */
export function noteTextForEditing(text: string): string {
  const lines = parsePage(text).body.split("\n");
  while (lines.length && !lines[0]!.trim()) lines.shift();
  if (lines[0]?.startsWith("# ")) {
    lines.shift();
    while (lines.length && !lines[0]!.trim()) lines.shift();
  }
  return lines.join("\n").trimEnd();
}

const clipLine = (s: string, n: number) => Array.from(s.replace(/\n/g, " ").trim()).slice(0, n).join("");

function firstParagraph(text: string): string {
  const lines = text.split("\n");
  const first = lines[0];
  if (first === undefined || first.startsWith("#") || first.startsWith("- ")) return "";
  const para: string[] = [];
  for (const l of lines) {
    if (!l.trim()) break;
    para.push(l);
  }
  return para.join(" ").trim();
}

/**
 * A note corrected by hand: a new title and, when `body` is given, new text (as
 * noteTextForEditing gave it, changed). Sets `title` and the `# ` heading; the summary follows the
 * first paragraph (or the title) when it only repeated it before; marks `title_by_hand` when the
 * title changed and `edited_by_hand` when the text did. Null when the title is empty or the page isn't a note. The note
 * keeps its path. Only those front-matter lines change: the rest stays as the app wrote it.
 * Twin of BrainCore's `editedNote` (Filing.swift).
 */
export function editNote(text: string, title: string, body?: string): string | null {
  const clean = cleanTitle(title);
  if (!clean) return null;
  const m = FRONTMATTER.exec(text);
  if (!m) return null;
  const fm = parsePage(text).frontmatter;
  if (fm.type !== "note") return null;
  const oldTitle = typeof fm.title === "string" ? fm.title : undefined;
  const oldSummary = typeof fm.summary === "string" ? fm.summary : undefined;
  const oldText = noteTextForEditing(text);
  const newText = body === undefined ? oldText : body.trimEnd();
  const set: [string, string][] = [["title", JSON.stringify(clean)]];
  if (clean !== oldTitle) set.push(["title_by_hand", "true"]);
  if (newText !== oldText) set.push(["edited_by_hand", "true"]);
  if (oldSummary !== undefined) {
    if (oldSummary === oldTitle) set.push(["summary", JSON.stringify(clipLine(clean, 200))]);
    else if (oldSummary === clipLine(firstParagraph(oldText), 200) && firstParagraph(newText)) set.push(["summary", JSON.stringify(clipLine(firstParagraph(newText), 200))]);
  }
  const lines = (m[1] ?? "").split(/\r?\n/);
  for (const [key, value] of set) {
    const i = lines.findIndex((l) => l.startsWith(`${key}:`));
    if (i >= 0) lines[i] = `${key}: ${value}`;
    else lines.push(`${key}: ${value}`);
  }
  return `---\n${lines.join("\n")}\n---\n# ${clean}\n${newText ? `\n${newText}\n` : ""}`;
}
