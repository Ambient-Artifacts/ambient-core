import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import {
  blockParts,
  frontmatterOf,
  keepsEverything,
  mergeAdoptedSides,
  ownedByAmbient,
  renderBlock,
  withBlock,
  isPersonalPath,
  refusePersonalPage,
  tryMergeLiving,
  forgetNote,
  forgetNotes,
  mergeLiving,
  DecisionFrontmatter,
  LivingPageFrontmatter,
  NoteFrontmatter,
  TeamNoteV1,
  appendTimeline,
  foldText,
  parseActionItems,
  parsePage,
  renderPage,
  slugify,
  splitCompiled,
} from "../src/index.ts";

const FIXTURES = join(import.meta.dirname, "..", "fixtures");

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith(".md") ? [p] : [];
  });
}

describe("fixtures match the schemas", () => {
  const files = [...walk(join(FIXTURES, "wiki-personal", "wiki")), ...walk(join(FIXTURES, "wiki-team"))].filter(
    (f) => !f.endsWith("AGENTS.md"),
  );

  it("finds the fixture pages", () => {
    expect(files.length).toBe(11);
  });

  for (const file of files) {
    it(relative(FIXTURES, file), () => {
      const { frontmatter } = parsePage(readFileSync(file, "utf8"));
      const schema =
        frontmatter.type === "note"
          ? NoteFrontmatter
          : frontmatter.type === "decision"
            ? DecisionFrontmatter
            : LivingPageFrontmatter;
      const r = schema.safeParse(frontmatter);
      expect(r.success, r.success ? "" : JSON.stringify(r.error.issues, null, 2)).toBe(true);
    });
  }
});

describe("page helpers", () => {
  it("folds umlauts so both spellings meet", () => {
    expect(foldText("Anna Müller")).toBe(foldText("Anna Mueller"));
    expect(foldText("Straße Café")).toBe("strasse cafe");
  });

  it("slugifies to file-safe names", () => {
    expect(slugify("Preisgespräch mit Anna!")).toBe("preisgespraech-mit-anna");
  });

  it("splits current truth from the timeline and appends without rewriting", () => {
    const body = "# X\n\n- fact\n\n## Timeline\n- 2026-10-05: later\n- 2026-10-01: earlier\n";
    const split = splitCompiled(body);
    expect(split.currentTruth).toBe("# X\n\n- fact");
    expect(split.timeline).toHaveLength(2);
    const next = appendTimeline(body, ["- 2026-10-03: middle", "- 2026-10-05: later"]);
    expect(splitCompiled(next).timeline).toEqual([
      "- 2026-10-01: earlier",
      "- 2026-10-03: middle",
      "- 2026-10-05: later",
    ]);
    expect(next.startsWith("# X\n\n- fact\n")).toBe(true);
  });

  it("parses action items with owner and due date", () => {
    const body = "## Action items\n- [ ] Anna Müller: send draft (due 2026-10-10)\n- [x] tidy up\n\n## Next\n- [ ] not me\n";
    expect(parseActionItems(body)).toEqual([
      { done: false, owner: "Anna Müller", task: "send draft", due: "2026-10-10" },
      { done: true, owner: null, task: "tidy up", due: null },
    ]);
  });

  it("round-trips front matter", () => {
    const text = readFileSync(join(FIXTURES, "wiki-team", "people", "jonas-becker.md"), "utf8");
    const page = parsePage(text);
    expect(parsePage(renderPage(page))).toEqual(page);
  });
});

describe("team-note/v1", () => {
  it("rejects notes without confirmed consent", () => {
    const base = {
      schema: "brain.team-note/v1",
      note_id: "01JB4D1P6RSTUVWXYZ98765432",
      team_id: "t_acme",
      recorded_by: "u_jonas",
      recorded_at: "2026-10-02T11:00:00+02:00",
      duration_s: 2405,
      language: "de-DE",
      kind: "call",
      entry_page: { frontmatter: {}, body_md: "# x" },
      transcript: null,
      client: { app: "1.0 (1)", transcriber: "SpeechTranscriber de-DE", compiler: "fm-ondevice" },
    };
    expect(TeamNoteV1.safeParse({ ...base, consent: { mode: "unknown", confirmed_at: "2026-10-02T11:41:00+02:00" } }).success).toBe(false);
    expect(TeamNoteV1.safeParse({ ...base, consent: { mode: "all-agreed", confirmed_at: "2026-10-02T11:41:00+02:00" } }).success).toBe(true);
  });
});

describe("mergeLiving (server head + both timelines)", () => {
  const server = `---
title: Anna Müller
type: person
summary: Product designer, leads the pricing page.
aliases: [Anna]
update_mode: compiled
status: active
compiled_through: 01A
pending_rewrite: 0
updated: 2026-10-06
---
# Anna Müller

- Leads the pricing page redesign.

## Open questions
- (none)

## Timeline
- 2026-10-01: Talked pricing ([note](../notes/a.md))
`;
  const phone = `---
title: Anna Mueller
type: person
summary: old summary
aliases: []
update_mode: compiled
status: active
compiled_through: 00Z
pending_rewrite: 1
updated: 2026-10-07
---
# Anna Mueller

- old truth

## Timeline
- 2026-10-01: Talked pricing ([note](../notes/a.md))
- 2026-10-07: Reviewed onboarding ([note](../notes/b.md))
`;

  it("keeps the server's head and adds the phone's new timeline lines", () => {
    const merged = mergeLiving(server, phone);
    const page = parsePage(merged);
    expect(page.body).toContain("- Leads the pricing page redesign.");
    expect(page.body).not.toContain("old truth");
    expect(splitCompiled(page.body).timeline).toEqual([
      "- 2026-10-01: Talked pricing ([note](../notes/a.md))",
      "- 2026-10-07: Reviewed onboarding ([note](../notes/b.md))",
    ]);
    expect(page.frontmatter).toMatchObject({ title: "Anna Müller", summary: "Product designer, leads the pricing page.", compiled_through: "01A", updated: "2026-10-07", pending_rewrite: 1 });
  });

  it("returns the server text untouched when the phone added nothing new", () => {
    const stale = phone.replace("- 2026-10-07: Reviewed onboarding ([note](../notes/b.md))\n", "");
    expect(mergeLiving(server, stale)).toBe(server);
  });

  it("is stable: merging the result again changes nothing", () => {
    const once = mergeLiving(server, phone);
    expect(mergeLiving(once, phone)).toBe(once);
  });
});

describe("forgetNote", () => {
  const anna = renderPage({
    frontmatter: { title: "Anna Müller", type: "person", pending_rewrite: 0, updated: "2026-10-08" },
    body: "\n# Anna Müller\n\n- Owns pricing.\n\n## Timeline\n- 2026-10-01: Owns pricing ([note](../notes/2026/10/2026-10-01-pricing-aaaaaa.md))\n- 2026-10-08: In a test ([note](../notes/2026/10/2026-10-08-test-bbbbbb.md))\n",
  });
  const solo = renderPage({
    frontmatter: { title: "Johann Beurich", type: "person", updated: "2026-10-08" },
    body: "\n# Johann Beurich\n\n- YouTuber.\n\n## Timeline\n- 2026-10-08: YouTuber ([note](../notes/2026/10/2026-10-08-test-bbbbbb.md))\n",
  });
  const note = renderPage({ frontmatter: { type: "note", raw: "raw/2026/10/01K7TEST.md" }, body: "\n# Test\n" });
  const pages = new Map([
    ["wiki/people/anna-mueller.md", anna],
    ["wiki/people/johann-beurich.md", solo],
    ["wiki/notes/2026/10/2026-10-08-test-bbbbbb.md", note],
  ]);
  const r = forgetNote("wiki/notes/2026/10/2026-10-08-test-bbbbbb.md", pages);

  it("removes the note, its transcript and pages that only it created", () => {
    expect(r.deletes).toEqual(["wiki/notes/2026/10/2026-10-08-test-bbbbbb.md", "raw/2026/10/01K7TEST.md", "wiki/people/johann-beurich.md"]);
  });
  it("keeps other recordings' lines and marks the page for a rewrite", () => {
    const page = parsePage(r.writes.find((w) => w.path === "wiki/people/anna-mueller.md")!.content);
    expect(splitCompiled(page.body).timeline).toEqual(["- 2026-10-01: Owns pricing ([note](../notes/2026/10/2026-10-01-pricing-aaaaaa.md))"]);
    expect(splitCompiled(page.body).currentTruth).toContain("- Owns pricing.");
    expect(page.frontmatter.pending_rewrite).toBe(1);
  });
  it("does several at once, as one after another would", () => {
    const both = forgetNotes(["wiki/notes/2026/10/2026-10-08-test-bbbbbb.md", "wiki/notes/2026/10/2026-10-01-pricing-aaaaaa.md", "wiki/notes/2026/10/2026-10-08-test-bbbbbb.md"], pages);
    expect(both.writes).toEqual([]);
    expect(both.deletes).toEqual([
      "wiki/notes/2026/10/2026-10-08-test-bbbbbb.md",
      "raw/2026/10/01K7TEST.md",
      "wiki/notes/2026/10/2026-10-01-pricing-aaaaaa.md",
      "wiki/people/anna-mueller.md",
      "wiki/people/johann-beurich.md",
    ]);
  });
  it("reads each page once, however many recordings go", () => {
    const many = new Map(pages);
    for (let i = 0; i < 3000; i++) many.set(`wiki/topics/t${i}.md`, solo.replace("2026-10-08-test-bbbbbb", `2026-10-08-t-${String(i).padStart(6, "0")}`));
    const gone = Array.from({ length: 500 }, (_, i) => `wiki/notes/2026/10/made-up-${i}.md`);
    const started = performance.now();
    forgetNotes(gone, many);
    expect(performance.now() - started).toBeLessThan(2000);
  });
  it("stays fast on pages built to be slow: long lines of slashes, made-up names", () => {
    const hostile = new Map(pages);
    for (let i = 0; i < 20; i++) hostile.set(`wiki/topics/h${i}.md`, `---\ntitle: H${i}\ntype: topic\n---\n# H\n\n## Timeline\n${"/".repeat(200_000)}.md\n`);
    let started = performance.now();
    const r = forgetNotes(["wiki/notes/2026/10/2026-10-08-test-bbbbbb.md"], hostile);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(r.deletes).toContain("wiki/people/johann-beurich.md");
    // Names unlike the app's (a delete can name any path under wiki/notes/) aren't searched for.
    const odd = Array.from({ length: 500 }, (_, i) => `wiki/notes/odd-${i}`);
    started = performance.now();
    forgetNotes(odd, hostile);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("parsePageLenient", () => {
  it("returns the error instead of throwing, and keeps the body", async () => {
    const { parsePage, parsePageLenient } = await import("../src/index.ts");
    const bad = "---\ntitle: A\ntitle: B\n---\n# Body\n";
    expect(() => parsePage(bad)).toThrow();
    const p = parsePageLenient(bad);
    expect(p.frontmatter).toEqual({});
    expect(p.body).toBe("# Body\n");
    expect(p.error).toMatch(/unique/i);
    expect(parsePageLenient("---\ntitle: A\n---\nx").error).toBeUndefined();
  });
});

describe("destination files", () => {
  it("render front matter in the app's style and one line per segment, with a stable file name", async () => {
    const { renderTranscript, renderWorkLog, destinationFileName, parsePage, TeamSettings } = await import("../src/index.ts");
    const meta = {
      id: "01JABCDEFGHJKMNPQRSTVWXYZ9", title: "Kickoff mit Acme: Zürich", recorded_at: "2026-10-12T09:30:00+02:00",
      ended_at: "2026-10-12T10:05:00+02:00", duration_s: 2100, locale: "de-DE", recorded_by: "Lena Vogel", team: "Acme",
      meeting: { title: "Kickoff mit Acme: Zürich", attendees: ["Anna Muster", 'Ben "B" Koch'] }, speakers: ["Lena Vogel", "Speaker 1"],
    };
    const text = renderTranscript(meta, [
      { t0: 0, text: "Hallo  zusammen.", speaker: "Lena Vogel" },
      { t0: 65.4, text: "Wir starten im November.", speaker: "Speaker 1" },
      { t0: 70, text: "  " },
      { t0: 3725, text: "Ohne Sprecher." },
    ]);
    expect(text.split("\n").slice(0, 3)).toEqual(["---", 'id: "01JABCDEFGHJKMNPQRSTVWXYZ9"', 'type: "transcript"']);
    expect(text).toContain('\nmeeting: {title: "Kickoff mit Acme: Zürich", attendees: ["Anna Muster", "Ben \\"B\\" Koch"]}\n');
    const page = parsePage(text);
    expect(page.frontmatter).toMatchObject({ type: "transcript", title: meta.title, locale: "de-DE", recorded_by: "Lena Vogel", meeting: { attendees: ["Anna Muster", 'Ben "B" Koch'] } });
    expect(page.body).toBe("[00:00:00] Lena Vogel: Hallo zusammen.\n[00:01:05] Speaker 1: Wir starten im November.\n[01:02:05] Ohne Sprecher.\n");
    expect(destinationFileName(meta)).toBe("2026-10/2026-10-12-kickoff-mit-acme-zuerich-vwxyz9.md");

    const work = parsePage(renderWorkLog({ id: "01JWORK0000000000000000001", title: "Pricing", summary: "Did it.", recorded_at: "2026-10-12T09:30:00Z", team: "Acme", tool: "Claude Code" }, "# Pricing\n\nDid it.\n"));
    expect(work).toEqual({
      frontmatter: { id: "01JWORK0000000000000000001", type: "work", title: "Pricing", summary: "Did it.", recorded_at: "2026-10-12T09:30:00Z", scope: "team", team: "Acme", tool: "Claude Code" },
      body: "# Pricing\n\nDid it.\n",
    });

    expect(TeamSettings.parse({})).toEqual({ transcripts: { kind: "repo", folder: "raw" }, work: { kind: "none" }, microsoft: null, ignore: [], notes: { by: "ambient", pcc: false } });
    expect(TeamSettings.safeParse({ transcripts: { kind: "repo", folder: "../etc" } }).success).toBe(false);
    expect(TeamSettings.safeParse({ work: { kind: "repo" } }).success).toBe(false);
    // Folders and files of the team's repo that stay out of the brain: paths in the repo, nothing else.
    expect(TeamSettings.parse({ ignore: ["templates", "tools/wiki-sync", "README.md", "Über uns.md"] }).ignore).toHaveLength(4);
    for (const bad of ["", "../x", "a/../b", "a\\b", "a\u0000b", "x".repeat(201)]) expect(TeamSettings.safeParse({ ignore: [bad] }).success, JSON.stringify(bad)).toBe(false);
    expect(TeamSettings.safeParse({ ignore: Array.from({ length: 51 }, (_, i) => `d${i}`) }).success).toBe(false);
  });
});

describe("the transcript fixture (shared with the app)", () => {
  it("renders spec/fixtures/transcript byte for byte", async () => {
    const { renderTranscript, destinationFileName } = await import("../src/index.ts");
    const dir = join(FIXTURES, "transcript");
    const f = JSON.parse(readFileSync(join(dir, "kickoff.json"), "utf8"));
    expect(renderTranscript(f.meta, f.segments)).toBe(readFileSync(join(dir, "kickoff.md"), "utf8"));
    expect(destinationFileName(f.meta)).toBe(f.file);
  });
});

describe("bot looks and state", () => {
  it("maps faces from before the shapes and picks a stable colour by name", async () => {
    const { botLook, BOT_COLORS, BOT_SHAPES } = await import("../src/index.ts");
    expect(botLook("Dev", { face: "round" }).face).toBe("pebble");
    expect(botLook("Dev", { face: "tall" }).face).toBe("cap");
    expect(botLook("Dev", { face: "wide" }).face).toBe("ridge");
    expect(BOT_SHAPES).toContain(botLook("Dev", { face: "classic" }).face);
    expect(botLook("Dev", { face: "classic" })).toEqual(botLook("Dev", { face: "classic" }));
    expect(BOT_COLORS).toContain(botLook("Release notes", { face: "dome" }).color);
    expect(botLook("x", { face: "drop", color: "moss", wear: ["cap", "cape"] })).toEqual({ face: "drop", color: "moss", wear: ["cap"] });
  });

  it("is done only while its last run's news is unread", async () => {
    const { botState, unseenNews } = await import("../src/index.ts");
    const base = { enabled: true, ready: true, lastRunStatus: "succeeded", openQuestion: false };
    expect(botState({ ...base })).toBe("done");
    expect(botState({ ...base, news: true })).toBe("done");
    expect(botState({ ...base, news: false })).toBe("asleep");
    expect(botState({ ...base, lastRunStatus: "failed", news: false })).toBe("stuck");
    expect(unseenNews({ kind: "result", at: 20 }, 10, null)).toBe(true);
    expect(unseenNews({ kind: "result", at: 20 }, 10, 25)).toBe(false);
    expect(unseenNews({ kind: "result", at: 5 }, 10, null)).toBe(false);
    expect(unseenNews({ kind: "question", at: 20 }, 10, null)).toBe(false);
    expect(unseenNews(null, 10, null)).toBe(false);
  });
});

describe("personal store paths", () => {
  it("take pages named as a person's repo names them, never hidden or climbing out", () => {
    for (const ok of ["wiki/me.md", "wiki/People/Max Guerois.md", "wiki/Über uns.md", "wiki/notes/2026-12-01 Kickoff.md", "wiki/a..b.md", "wiki/README.md", "raw/2026/10/01JBRAWTRANSCRIPT0000000001.md"])
      expect(isPersonalPath(ok), ok).toBe(true);
    for (const bad of ["wiki/.md", "wiki/../x.md", "wiki/./x.md", "wiki//x.md", "wiki/.obsidian/x.md", "wiki/a\\b.md", "wiki/a\u0001.md", "wiki/x.txt", "raw/x.md", "raw/2026/10/a b.md", "other/x.md", "/wiki/x.md", "wiki.md", `wiki/${"a".repeat(400)}.md`])
      expect(isPersonalPath(bad), bad).toBe(false);
  });
});

describe("tryMergeLiving with front matter that isn't YAML", () => {
  const good = "---\ntitle: A\nupdate_mode: compiled\n---\n# A\n\n## Timeline\n- 2026-12-02: two\n";
  const bad = "---\ntitle: A\nupdate_mode: compiled\ncompany: Acme (brand: X)\n---\n# A\n\n## Timeline\n- 2026-12-01: one\n";
  it("merges nothing, on either side, so neither side's text is lost", () => {
    expect(tryMergeLiving(bad, good)).toBeNull();
    expect(tryMergeLiving(good, bad)).toBeNull();
    expect(() => mergeLiving(good, bad)).toThrow();
  });
  it("merges as mergeLiving does when both sides parse", () => {
    const other = "---\ntitle: A\nupdate_mode: compiled\n---\n# A\n\n## Timeline\n- 2026-12-03: three\n";
    expect(tryMergeLiving(good, other)).toBe(mergeLiving(good, other));
  });
});

describe("pages coming into a personal wiki", () => {
  it("are refused for their path or size, and never for their front matter", () => {
    expect(refusePersonalPage("wiki/People/Vera.md", "---\ncompany: Acme (brand: X)\n---\n# Vera\n")).toBeNull();
    expect(frontmatterOf("---\ncompany: Acme (brand: X)\n---\n# Vera\n")).toEqual({});
    expect(refusePersonalPage("wiki/.obsidian/x.md", "x")).toBe("bad_path");
    expect(refusePersonalPage("wiki/big.md", "x".repeat(200_001))).toBe("too_large");
    expect(refusePersonalPage("raw/2026/10/01JBRAW.md", "x".repeat(500_000))).toBeNull();
  });
});

describe("pages Ambient didn't write (adopted.ts)", () => {
  const theirs = "---\ntitle: Max\ncompany: vesalius-labs\nrelated: [../companies/ouros.md]\n# their comment\n---\n# Max Guerois\nFounder of [Ouros](../companies/ouros.md).\n\n## Background\n| a | b |\n|---|---|\n| 1 | 2 |\n\n## Timeline\nSome prose they keep here.\n- 2026-01-02: Met\n";
  const block = renderBlock({ currentTruth: ["Runs Ouros."], sections: [{ heading: "Working on", bullets: ["The scan"] }], openQuestions: [], timeline: ["- 2026-12-05: Said hi ([note](../notes/x.md))"] }, "2026-12-07");

  it("tells Ambient's own pages from someone else's", () => {
    expect(ownedByAmbient({ update_mode: "compiled" }, "# A\n")).toBe(true);
    expect(ownedByAmbient({ type: "note", id: "01JBRAWTRANSCRIPT0000000001" }, "")).toBe(true);
    expect(ownedByAmbient({ generated_by: "ambient" }, "")).toBe(true);
    expect(ownedByAmbient({ title: "Max" }, "# Max\n")).toBe(false);
    expect(ownedByAmbient({ update_mode: "compiled" }, `# A\n${block}\n`)).toBe(false);
  });

  it("puts Ambient's block after the title and leaves every other byte, front matter included", () => {
    const next = withBlock(theirs, block, "N1");
    expect(next.startsWith("---\ntitle: Max\ncompany: vesalius-labs\nrelated: [../companies/ouros.md]\n# their comment\ncompiled_through: \"N1\"\n---\n# Max Guerois\n\n<!-- ambient:start")).toBe(true);
    expect(next).toContain("<!-- ambient:end -->\nFounder of [Ouros](../companies/ouros.md).");
    expect(keepsEverything(theirs, next)).toBe(true);
    expect(blockParts(next)).toMatchObject({ currentTruth: ["Runs Ouros."], sections: [{ heading: "Working on", bullets: ["The scan"] }], timeline: ["- 2026-12-05: Said hi ([note](../notes/x.md))"] });
    // Again: the block is replaced in place, compiled_through updated, nothing else moves.
    const again = withBlock(next, renderBlock({ currentTruth: ["Runs Ouros, Paris."], sections: [], openQuestions: [], timeline: [] }, "2026-12-08"), "N2");
    expect(again.match(/ambient:start/g)).toHaveLength(1);
    expect(again).toContain('compiled_through: "N2"');
    expect(again).not.toContain("N1");
    expect(keepsEverything(theirs, again)).toBe(true);
  });

  it("catches any change outside the block", () => {
    const next = withBlock(theirs, block, "N1");
    expect(keepsEverything(theirs, next.replace("| 1 | 2 |", "| 1 | 3 |"))).toBe(false);
    expect(keepsEverything(theirs, next.replace("[Ouros](../companies/ouros.md).", "Ouros."))).toBe(false);
    expect(keepsEverything(theirs, next.replace("# their comment\n", ""))).toBe(false);
    expect(keepsEverything(theirs, next.replace("Some prose they keep here.\n", ""))).toBe(false);
  });

  it("puts the block at the top of a page without a title, and keeps a page without front matter as it is", () => {
    const plain = "Just text, [a link](x.md).\n";
    const next = withBlock(plain, block, "N1");
    expect(next.startsWith("<!-- ambient:start")).toBe(true);
    expect(keepsEverything(plain, next)).toBe(true);
  });

  it("merges two sides of such a page without dropping a line, or not at all", () => {
    const ambients = withBlock(theirs, block, "N1");
    // They added a line in the repo; Ambient changed its block: their text, Ambient's block.
    const edited = theirs.replace("## Background", "Lives in Paris.\n\n## Background");
    const m = mergeAdoptedSides(edited, ambients, { ambient: "second" })!;
    expect(m).toContain("Lives in Paris.");
    expect(m).toContain("Runs Ouros.");
    expect(keepsEverything(edited, m)).toBe(true);
    // They changed a line and Ambient's side has the old one: unknown which is newer, unless
    // Ambient's text is known unchanged since both last agreed.
    const changed = theirs.replace("Founder of", "Co-founder of");
    expect(mergeAdoptedSides(changed, ambients, { ambient: "second" })).toBeNull();
    expect(mergeAdoptedSides(changed, ambients, { ambient: "second", unchangedOutside: "second" })).toContain("Co-founder of");
    // Through tryMergeLiving too, for a page in people/ that Ambient didn't write.
    expect(tryMergeLiving(edited, ambients, { ambient: "second" })).toBe(m);
  });
});
