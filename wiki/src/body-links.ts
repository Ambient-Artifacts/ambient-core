// Links written in a page's text ("[Anna](../people/anna.md)"), as refs. Wikis Ambient writes
// keep their links in front matter (people, projects, …); wikis written by people or other tools
// (a team's own repo, connected two-way or read-only) link in the text, and their graph and
// backlinks would be empty without these. Stored with rel "mentions".
import { posix } from "node:path";

/** Markdown links and images' siblings: `[text](target)`, `[text](<target>)`, with an optional title. */
const LINK = /\[[^\]\n]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;
/** Fenced code blocks: links in them are examples, not links. */
const FENCE = /^(```|~~~)[\s\S]*?^\1/gm;
const MAX_LINKS = 500;

/**
 * The refs a page's text links to. `path` is the page's path in the store ("people/anna.md", or
 * "wiki/people/anna.md" in a personal store); `prefix` is the store's ("" or "wiki/"). Links that
 * leave the wiki, point at something other than a Markdown file or go to another site are skipped.
 */
export function bodyLinks(path: string, body: string, prefix = ""): string[] {
  const out = new Set<string>();
  const text = body.replace(FENCE, "");
  for (const m of text.matchAll(LINK)) {
    if (out.size >= MAX_LINKS) break;
    let target = m[1]!;
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//") || target.startsWith("#")) continue;
    target = target.split("#")[0]!.split("?")[0]!;
    try {
      target = decodeURIComponent(target);
    } catch {
      // a literal "%": keep it as written
    }
    if (!target.toLowerCase().endsWith(".md")) continue;
    // "/people/anna.md" is from the repo's root; anything else is relative to the page.
    const resolved = target.startsWith("/") ? posix.normalize(target.slice(1)) : posix.normalize(posix.join(posix.dirname(path), target));
    if (resolved.startsWith("../") || resolved === ".." || !resolved.startsWith(prefix)) continue;
    const ref = resolved.slice(prefix.length, -3);
    if (!ref || ref.split("/").some((part) => part.startsWith("."))) continue;
    out.add(ref);
  }
  for (const m of text.matchAll(WIKILINK)) {
    if (out.size >= MAX_LINKS) break;
    for (const ref of candidates(path, m[1]!.split("|")[0]!.split("#")[0]!.trim(), null, prefix, true)) out.add(ref);
  }
  return [...out];
}

/** `[[Page]]`, `[[folder/page|label]]`, `[[page#heading]]`: Obsidian's links. */
const WIKILINK = /\[\[([^\]\n]{1,200})\]\]/g;

/** Front-matter keys that are never links (Ambient's own link fields are read on their own). */
const NOT_LINKS = new Set(["title", "summary", "aliases", "type", "id", "updated", "date", "recorded_at", "status", "kind", "language", "scope", "team_id", "consent", "duration_s", "update_mode", "compiled_through", "pending_rewrite", "generated_by", "self", "about", "schema_version", "links", "people", "orgs", "projects", "topics", "deciders", "affects", "recorded_by", "supersedes", "source"]);

/**
 * Pages a page's own front-matter fields point to, for wikis that keep links there in their own
 * way: `related: [../companies/ouros.md, jonathan-kuo.md]`, `companies: [vesalius-labs]`,
 * `sources: [[[Call notes]]]`. Each value may name a page by its path (relative to the page, or
 * from the wiki's top), by its file name next to the page, or by a slug in the folder named like
 * the field. Every reading is returned; the reader keeps only the ones a page exists for, and
 * lint doesn't count them as broken (they're stored like links in the text).
 */
export function fieldLinks(path: string, frontmatter: Record<string, unknown>, prefix = ""): string[] {
  const out = new Set<string>();
  for (const [key, v] of Object.entries(frontmatter)) {
    if (NOT_LINKS.has(key)) continue;
    // Unquoted `[[Page]]` in YAML is a list in a list: its strings are wikilinks too.
    const items = (Array.isArray(v) ? v : [v]).flatMap((x) => (Array.isArray(x) ? x.map((y) => ({ raw: y, wiki: true })) : [{ raw: x, wiki: false }]));
    for (const { raw, wiki: nested } of items.slice(0, 100)) {
      if (typeof raw !== "string" || raw.length > 200) continue;
      const wiki = nested || /^\[\[.*\]\]$/.test(raw.trim());
      const value = raw.trim().replace(/^\[\[(.*)\]\]$/, "$1").split("|")[0]!.split("#")[0]!.trim();
      for (const ref of candidates(path, value, key, prefix, wiki)) {
        if (out.size >= MAX_LINKS) return [...out];
        out.add(ref);
      }
    }
  }
  return [...out];
}

/**
 * The refs a page name or path could mean, from the page at `path`; nothing for a URL or free text
 * ("Talked to them in May"): a value with spaces counts only as a path, a file name ending in
 * `.md`, or a `[[wikilink]]` (`explicit`), which names pages the way Obsidian does.
 */
function candidates(path: string, value: string, field: string | null, prefix: string, explicit = false): string[] {
  if (!value || /^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith("//")) return [];
  if (/[\u0000-\u001f\\]/.test(value)) return [];
  const isFile = value.toLowerCase().endsWith(".md");
  if (!explicit && !isFile && !value.includes("/") && /\s/.test(value)) return [];
  const name = value.replace(/\.md$/i, "");
  const dir = posix.dirname(path);
  const tries = name.startsWith("/")
    ? [posix.normalize(prefix + name.slice(1))]
    : [posix.normalize(posix.join(dir, name)), posix.normalize(prefix + name), ...(field && !name.includes("/") ? [posix.normalize(`${prefix}${field}/${name}`)] : [])];
  const out: string[] = [];
  for (const t of tries) {
    if (t.startsWith("../") || t === ".." || !t.startsWith(prefix)) continue;
    const ref = t.slice(prefix.length);
    if (!ref || ref.split("/").some((part) => part.startsWith("."))) continue;
    out.push(ref);
  }
  return out;
}
