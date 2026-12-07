// The one way pages come into a person's wiki: from their phone or Mac, from Ambient's own
// writers, and from their connected repo all pass the same checks here. Team wikis take pages
// through their git checkout, read by the same lenient parser (wiki/src/wiki-store.ts).
import { parsePageLenient } from "./page.ts";
import { isPersonalPath } from "./schemas.ts";

/** A page's text at most; transcripts (raw/) can be longer. */
export const MAX_PAGE_BYTES = 200_000;
export const MAX_RAW_BYTES = 600_000;

export type Refusal = "bad_path" | "too_large";

/** Why a page can't go into a personal wiki, or null when it can. */
export function refusePersonalPage(path: string, content: string): Refusal | null {
  if (!isPersonalPath(path)) return "bad_path";
  if (Buffer.byteLength(content, "utf8") > (path.startsWith("raw/") ? MAX_RAW_BYTES : MAX_PAGE_BYTES)) return "too_large";
  return null;
}

/** The same, said for a person: why a file from their repo was left out. */
export function refusalText(r: Refusal): string {
  return r === "too_large" ? `larger than ${MAX_PAGE_BYTES / 1000} KB` : "a file name Ambient can't keep (hidden, or too long)";
}

/**
 * A page's front matter, read leniently: hand-written pages carry lines like
 * "company: Acme (brand: X)" that aren't YAML. Such a page comes in as it is, without front matter.
 */
export function frontmatterOf(text: string): Record<string, unknown> {
  return parsePageLenient(text).frontmatter;
}
