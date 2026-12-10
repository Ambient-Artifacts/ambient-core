// Corrections that wait for a page's owner, read from the pages themselves, and the owner's answer
// from a card in Microsoft Teams.
//
// When someone who doesn't decide for a page corrects a fact that a source document backs, the
// team's sync keeps the documented fact and adds an open question in a fixed form
// (conventions §14 of a team wiki that takes corrections):
//
//   - <Name> says <what is true> (correction of <YYYY-MM-DD>); <file> says <claim>. <Owner> to decide.
//
// That line is what people see on the page, so it is also what Ambient reads: no second record
// that could disagree with the page. The question disappears from the page once it is decided.
//
//   the team's loop ──▶ ask the owner (bots/teams-apps.ts askOwner): the question is read from the
//                       page here, the card made here, sent as Ambient in a direct chat
//   the owner clicks ──▶ decide(): still open? the owner? ──▶ their own correction note, the same
//                       as suggest_correction, which the next sync applies
import { createHash } from "node:crypto";
import type { WikiReader } from "@brain/wiki";

export interface Waiting {
  /** Stable for one question on one page: the page, the date and who corrected. */
  key: string;
  ref: string;
  pageTitle: string;
  corrector: string;
  date: string;
  /** What the corrector says is true. */
  says: string;
  /** The rest of the question: what the documents say. */
  documents: string;
  owner: string;
  /** The question as written on the page, without list marker or bold label. */
  line: string;
}

const NAME = String.raw`[A-ZÄÖÜ][\p{L}'’-]+(?: (?:von |van |de |zu )?[A-ZÄÖÜ][\p{L}'’-]+)+`;
const SAYS = new RegExp(String.raw`(${NAME}) says (.+?) \(correction of (\d{4}-\d{2}-\d{2})\)`, "u");
const OWNER = new RegExp(String.raw`(${NAME}) to decide\.?\s*$`, "u");

/** The list items of the page's "Open questions" section (none when it has no such section). */
function questionLines(body: string): string[] {
  const lines = body.split("\n");
  const start = lines.findIndex((l) => /^#{2,3}\s+(open questions|offene fragen)\b/i.test(l));
  if (start < 0) return [];
  const out: string[] = [];
  for (const l of lines.slice(start + 1)) {
    if (/^#{1,3}\s/.test(l)) break;
    if (/^\s*[-*]\s+/.test(l)) out.push(l.replace(/^\s*[-*]\s+/, ""));
    else if (out.length && /^\s{2,}\S/.test(l)) out[out.length - 1] += ` ${l.trim()}`;
  }
  return out;
}

export function waitingOnPage(page: { ref: string; title: string; body: string }): Waiting[] {
  const out: Waiting[] = [];
  for (const raw of questionLines(page.body)) {
    const line = raw.replace(/^\*\*[^*]+:\*\*\s*/, "").trim();
    const says = SAYS.exec(line);
    const owner = OWNER.exec(line);
    if (!says || !owner) continue;
    const corrector = says[1]!;
    const date = says[3]!;
    const after = line.slice(says.index + says[0].length).replace(/^[;,.]\s*/, "");
    const documents = after.slice(0, after.length - owner[0].length).trim().replace(/[.;]\s*$/, "");
    out.push({
      key: createHash("sha256").update(`${page.ref}\n${date}\n${corrector}`).digest("hex").slice(0, 16),
      ref: page.ref,
      pageTitle: page.title,
      corrector,
      date,
      says: says[2]!.trim(),
      documents,
      owner: owner[1]!,
      line,
    });
  }
  return out;
}

/** Names compare without case, accents or extra spaces ("Daniel  Kalb" = "daniel kalb"). */
export function sameName(a: string, b: string): boolean {
  const norm = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
  return norm(a) === norm(b);
}

/** The languages Ambient's fixed texts in Teams come in (a team's choice; answers follow the asker). */
export type Lang = "en" | "de";

/** What a correction card's buttons carry: which question, and the answer. */
export interface CorrectionChoice {
  ambient: "accept" | "keep";
  ref: string;
  corrector: string;
  date: string;
  owner: string;
}

/** A card's click, when it is one of these (Teams sends the button's data as the activity's value). */
export function correctionChoice(value: unknown): CorrectionChoice | null {
  const v = value as Partial<CorrectionChoice> | null | undefined;
  if (!v || typeof v !== "object" || (v.ambient !== "accept" && v.ambient !== "keep")) return null;
  if (typeof v.ref !== "string" || typeof v.corrector !== "string" || typeof v.date !== "string" || typeof v.owner !== "string") return null;
  return { ambient: v.ambient, ref: v.ref, corrector: v.corrector, date: v.date, owner: v.owner };
}

/** The correction note the owner's answer becomes (as suggest_correction files it). */
export interface CorrectionInput {
  uid: string;
  name: string;
  wrong: string;
  right: string;
  howKnown: string;
  refs: string[];
  subject: string;
}

const firstName = (name: string) => name.split(" ")[0]!;

/** The fixed texts around a correction card. */
export const CORRECTION_TEXT = {
  en: {
    title: (page: string) => `A correction waits for you: ${page}`,
    accept: (w: Waiting) => `${firstName(w.corrector)} is right`,
    keep: "The document is right",
    open: "Open the page",
    fallback: (w: Waiting) => `${w.corrector} says about "${w.pageTitle}": ${w.says} (correction of ${w.date}). The documents say: ${w.documents || "–"}. You decide for this page.`,
    gone: "This question is already answered.",
    notOwner: (owner: string) => `Only ${owner} decides for this page.`,
    accepted: (c: CorrectionChoice) => `Done: you confirmed ${c.corrector}'s correction. The page changes with the next sync (within the hour).`,
    kept: (c: CorrectionChoice) => `Done: the page keeps what the documents say, and the open question goes away with the next sync (within the hour). Tell ${firstName(c.corrector)} why, if it helps.`,
    failed: "That didn't work just now. Please try again in a few minutes.",
  },
  de: {
    title: (page: string) => `Korrektur wartet auf dich: ${page}`,
    accept: (w: Waiting) => `${firstName(w.corrector)} hat recht`,
    keep: "Das Dokument stimmt",
    open: "Seite öffnen",
    fallback: (w: Waiting) => `${w.corrector} sagt zu „${w.pageTitle}“: ${w.says} (Korrektur vom ${w.date}). Die Dokumente sagen: ${w.documents || "–"}. Du entscheidest für diese Seite.`,
    gone: "Diese Frage ist schon beantwortet.",
    notOwner: (owner: string) => `Für diese Seite entscheidet ${owner}.`,
    accepted: (c: CorrectionChoice) => `Erledigt: Du hast die Korrektur von ${c.corrector} bestätigt. Die Seite ändert sich mit dem nächsten Sync (innerhalb einer Stunde).`,
    kept: (c: CorrectionChoice) => `Erledigt: Die Seite behält, was in den Dokumenten steht, und die offene Frage verschwindet mit dem nächsten Sync (innerhalb einer Stunde). Sag ${firstName(c.corrector)} am besten kurz, warum.`,
    failed: "Das hat gerade nicht geklappt. Bitte versuch es in ein paar Minuten noch einmal.",
  },
} satisfies Record<Lang, unknown>;

/** The card that asks the owner: the team's message about it (or a plain one), and two answers. */
export function correctionCard(w: Waiting, message: string | null, lang: Lang, pageUrl: string | null): Record<string, unknown> {
  const t = CORRECTION_TEXT[lang];
  const choice = { ref: w.ref, corrector: w.corrector, date: w.date, owner: w.owner };
  return {
    type: "AdaptiveCard",
    $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
    version: "1.4",
    body: [
      { type: "TextBlock", text: t.title(w.pageTitle), weight: "Bolder", wrap: true },
      { type: "TextBlock", text: message?.trim() || t.fallback(w), wrap: true },
    ],
    actions: [
      { type: "Action.Submit", title: t.accept(w), data: { ambient: "accept", ...choice } },
      { type: "Action.Submit", title: t.keep, data: { ambient: "keep", ...choice } },
      ...(pageUrl ? [{ type: "Action.OpenUrl", title: t.open, url: pageUrl }] : []),
    ],
  };
}

/** A click counts once: the page only loses its question with the next sync. */
const ANSWERED_MS = 2 * 3600_000;

export type Decided = { outcome: "done" } | { outcome: "gone" } | { outcome: "not_owner"; owner: string };

/** Reading a team's pages and filing a correction there, as one of its people. */
export interface CorrectionDeps {
  reader: (uid: string, teamId: string) => Promise<WikiReader | undefined>;
  correct: (teamId: string, c: CorrectionInput) => Promise<unknown>;
  now?: () => number;
}

export class TeamCorrections {
  private answered = new Map<string, number>();

  constructor(private d: CorrectionDeps) {}

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  /** The open question on the page as `uid` reads it; null when it isn't there (any more). */
  async find(uid: string, teamId: string, q: { ref: string; corrector: string; date: string }): Promise<Waiting | null> {
    const reader = await this.d.reader(uid, teamId);
    const page = await reader?.getByRef(q.ref).catch(() => undefined);
    if (!page) return null;
    return waitingOnPage({ ref: page.ref, title: page.title, body: page.body }).find((x) => sameName(x.corrector, q.corrector) && x.date === q.date) ?? null;
  }

  /**
   * An owner's answer from a card. `names` are what the clicker is called (their account, their
   * Teams name): one of them has to be the page's owner as the page says.
   */
  async decide(teamId: string, account: { uid: string; name: string }, names: string[], c: CorrectionChoice): Promise<Decided> {
    const w = await this.find(account.uid, teamId, c);
    if (!w) return { outcome: "gone" };
    const key = `${teamId}\n${w.ref}\n${w.corrector}\n${w.date}`;
    for (const [k, at] of this.answered) if (this.now() - at > ANSWERED_MS) this.answered.delete(k);
    if (this.answered.has(key)) return { outcome: "gone" };
    if (![account.name, ...names].some((n) => !!n && sameName(n, w.owner))) return { outcome: "not_owner", owner: w.owner };
    const decided = `${w.owner} decides for this page and answered the open question from ${w.corrector}'s correction of ${w.date} in Microsoft Teams`;
    await this.d.correct(
      teamId,
      c.ambient === "accept"
        ? { uid: account.uid, name: account.name, wrong: w.documents || `The page's open question: ${w.line}`, right: w.says, howKnown: `${decided}: ${w.corrector} is right. This answers the open question on the page; remove it.`, refs: [w.ref], subject: w.pageTitle }
        : { uid: account.uid, name: account.name, wrong: `${w.corrector} says ${w.says}`, right: `What the documents say stays${w.documents ? `: ${w.documents}` : ""}.`, howKnown: `${decided}: the documents are right. Keep the page as it is and remove the open question.`, refs: [w.ref], subject: w.pageTitle },
    );
    this.answered.set(key, this.now());
    return { outcome: "done" };
  }
}
