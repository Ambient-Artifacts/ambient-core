// When a reply that mentions nobody goes on with a bot, and when it says nothing (channels/follow-ups.ts).
import { describe, expect, it } from "vitest";
import { threadSoFar } from "../src/channels/channel-files.ts";
import { goesOnWith, isSilent, SILENT } from "../src/channels/follow-ups.ts";

const lena = (text: string) => ({ who: "Lena", by: "L", text, at: 1 });
const max = (text: string) => ({ who: "Max", by: "M", text, at: 1 });
const bot = (text = "done") => ({ who: "you", by: "B", text, at: 1 });

describe("a reply that mentions nobody", () => {
  it("goes on with the bot: whoever asked it writes right after its answer, or adds to their question", () => {
    expect(goesOnWith([lena("@you what broke?"), bot()], "L")).toBe(true);
    expect(goesOnWith([lena("@you what broke?"), bot(), lena("and March?")], "L")).toBe(true);
    expect(goesOnWith([lena("@you what broke?")], "L")).toBe(true);
  });

  it("isn't for it: people talk to each other, or the writer never asked it", () => {
    expect(goesOnWith([lena("@you what broke?"), bot(), max("I'll fix it")], "L")).toBe(false);
    expect(goesOnWith([lena("@you what broke?"), bot()], "M")).toBe(false);
    expect(goesOnWith([lena("what broke?"), max("no idea")], "L")).toBe(false);
    expect(goesOnWith([], "L")).toBe(false);
  });

  it("another bot answered last: it's that one's", () => {
    expect(goesOnWith([lena("@you what broke?"), bot(), lena("@Pia and you?"), { who: "Pia (app)", by: "P", text: "me too", at: 1 }], "L")).toBe(false);
  });

  it("saying nothing is the word alone or on its own line, not the word in a sentence", () => {
    for (const t of [SILENT, ` ${SILENT}.\n`, `**${SILENT}**`, `That's for Max.\n\n${SILENT}`]) expect(isSilent(t), t).toBe(true);
    for (const t of ["", "Nothing new.", `I answer ${SILENT} when it isn't for me.`]) expect(isSilent(t), t).toBe(false);
  });
});

describe("a long thread", () => {
  it("keeps what it's about and its newest, and says what's left out", () => {
    const out = threadSoFar(Array.from({ length: 45 }, (_, i) => ({ who: "P", text: `m${i + 1}` })));
    const lines = out.trim().split("\n");
    expect(lines[1]).toBe("- P: m1");
    expect(lines[2]).toContain("15 messages in between left out");
    expect(lines[3]).toBe("- P: m17");
    expect(lines.at(-1)).toBe("- P: m45");
    expect(lines).toHaveLength(1 + 30 + 1);
  });

  it("one of exactly the most is whole", () => {
    expect(threadSoFar(Array.from({ length: 30 }, (_, i) => ({ who: "P", text: `m${i + 1}` })))).not.toContain("left out");
  });
});
