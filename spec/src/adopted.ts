// Pages Ambient didn't write ("adopted"): a wiki someone already kept, connected to Ambient.
// Ambient may keep such a page current, but it never makes it worse: it owns one marked block
// on the page (its summary of what the notes say, and its timeline) and leaves every other byte
// as it was, front matter included. Before an adopted page is written, keepsEverything checks
// exactly that; a page that would change outside the block isn't written.
//
//   ---                              ← the page's own front matter, untouched
//   (their fields)                     (Ambient adds or updates one line: compiled_through)
//   ---
//   # Their title                    ← untouched
//   <!-- ambient:start … -->         ← Ambient's block: rewritten on every update
//   …
//   <!-- ambient:end -->
//   their text, links, sections      ← untouched
//
// A page Ambient wrote itself (front matter `update_mode: compiled`, no block) is Ambient's to
// rewrite as before.

export const BLOCK_START = "<!-- ambient:start";
export const BLOCK_END = "<!-- ambient:end -->";
const BLOCK = /<!-- ambient:start[^\n]*-->[\s\S]*?<!-- ambient:end -->\n?/;
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;
const COMPILED_THROUGH = /^compiled_through:.*$/m;

/**
 * Whether Ambient wrote this page itself (and may rewrite it whole), or adopted it. Ambient's own
 * pages say so in their front matter: living pages `update_mode: compiled`, notes and sessions
 * `type: note` with their `id`, decisions `type: decision`, generated pages `generated_by: ambient`.
 * A page with Ambient's block is someone else's page that Ambient keeps a part of.
 */
export function ownedByAmbient(frontmatter: Record<string, unknown>, body: string): boolean {
  if (body.includes(BLOCK_START)) return false;
  const fm = frontmatter;
  return (
    fm.update_mode === "compiled" ||
    fm.generated_by === "ambient" ||
    (fm.type === "note" && typeof fm.id === "string" && fm.id.length >= 10) ||
    fm.type === "decision"
  );
}

/** The text of an adopted page's block, without its marker lines; null when it has none. */
export function blockOf(text: string): string | null {
  const m = BLOCK.exec(text);
  if (!m) return null;
  return m[0].replace(/^[^\n]*\n/, "").replace(/<!-- ambient:end -->\n?$/, "").trim();
}

/** What Ambient's block on a page says, read back: bullets, labelled sections, open questions, timeline. */
export interface BlockParts {
  currentTruth: string[];
  sections: { heading: string; bullets: string[] }[];
  openQuestions: string[];
  timeline: string[];
}

export function blockParts(text: string): BlockParts {
  const out: BlockParts = { currentTruth: [], sections: [], openQuestions: [], timeline: [] };
  const block = blockOf(text);
  if (block === null) return out;
  let where: "flat" | "section" | "open" | "timeline" = "flat";
  for (const line of block.split(/\r?\n/)) {
    const label = /^\*\*(.+?)\*\*\s*$/.exec(line.trim());
    if (label) {
      const l = label[1]!;
      if (l.toLowerCase() === "open questions") where = "open";
      else if (l.toLowerCase() === "timeline") where = "timeline";
      else {
        out.sections.push({ heading: l, bullets: [] });
        where = "section";
      }
      continue;
    }
    const b = /^\s*-\s+(.+)$/.exec(line);
    if (!b) continue;
    const t = b[1]!.trim();
    if (where === "flat") out.currentTruth.push(t);
    else if (where === "section") out.sections[out.sections.length - 1]!.bullets.push(t);
    else if (where === "open") out.openQuestions.push(t);
    else out.timeline.push(`- ${t}`);
  }
  out.sections = out.sections.filter((s) => s.bullets.length);
  return out;
}

/** Ambient's block as markdown. Labels, not headings, so the page's own outline stays as it is. */
export function renderBlock(p: BlockParts, today: string): string {
  const bullet = (b: string) => `- ${b.replace(/^\s*-\s*/, "")}`;
  const out = [`${BLOCK_START} · Ambient keeps this part current from your notes; edits between these two lines are replaced -->`, `> **Ambient** · updated ${today}`, ""];
  if (p.currentTruth.length) out.push(...p.currentTruth.map(bullet), "");
  for (const s of p.sections) out.push(`**${s.heading}**`, ...s.bullets.map(bullet), "");
  if (p.openQuestions.length) out.push("**Open questions**", ...p.openQuestions.map(bullet), "");
  if (p.timeline.length) out.push("**Timeline**", ...p.timeline, "");
  out.push(BLOCK_END);
  return out.join("\n");
}

/**
 * The page with Ambient's block in place of the old one, or put in where it goes: after the
 * page's first `# ` title when it starts with one, else at the top of its text. The front matter
 * is left as written; only a `compiled_through` line is added or updated (when there is front
 * matter to hold it).
 */
export function withBlock(text: string, block: string, compiledThrough?: string): string {
  const fm = FRONTMATTER.exec(text);
  let head = fm ? fm[0] : "";
  let body = fm ? text.slice(fm[0].length) : text;
  if (fm && compiledThrough) {
    const inner = fm[1]!;
    const line = `compiled_through: ${JSON.stringify(compiledThrough)}`;
    const next = COMPILED_THROUGH.test(inner) ? inner.replace(COMPILED_THROUGH, line) : `${inner}\n${line}`;
    head = fm[0].replace(inner, () => next);
  }
  if (BLOCK.test(body)) return head + body.replace(BLOCK, () => `${block}\n`);
  const title = /^(\s*# [^\n]*\n)/.exec(body);
  if (title) return `${head}${title[1]}\n${block}\n${body.slice(title[1]!.length).replace(/^\n/, "")}`;
  return `${head}${block}\n\n${body}`;
}

/** The page without Ambient's block and its compiled_through line: what was there before Ambient. */
export function outsideBlock(text: string): string {
  const fm = FRONTMATTER.exec(text);
  const head = fm ? fm[0].replace(/\ncompiled_through:[^\n]*/, "") : "";
  const body = (fm ? text.slice(fm[0].length) : text).replace(BLOCK, "");
  // Blank lines (one more or less where the block goes) aren't a change to what the page says.
  return (head + body)
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l !== "")
    .join("\n");
}

/** Whether `next` keeps everything of `prev` that isn't Ambient's: the guarantee for adopted pages. */
export function keepsEverything(prev: string, next: string): boolean {
  return outsideBlock(prev) === outsideBlock(next);
}

/**
 * Merge an adopted page changed on two sides: their text from the side people write (the phone,
 * or the repo), Ambient's block from the side Ambient writes (the server's store). Nothing of
 * theirs is dropped; Ambient's block is Ambient's to replace.
 */
export function mergeAdopted(theirs: string, ambients: string): string {
  const block = BLOCK.exec(ambients)?.[0];
  if (!block) return theirs;
  const ct = /^compiled_through:\s*(.+?)\s*$/m.exec(FRONTMATTER.exec(ambients)?.[1] ?? "")?.[1]?.replace(/^"(.*)"$/, "$1");
  return withBlock(theirs, block.replace(/\n$/, ""), ct);
}
