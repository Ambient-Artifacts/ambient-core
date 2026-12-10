// What a bot or Amb reads of a thread it's tagged in (channels/channel-files.ts, threadSoFar).
// 2026-12-10: Amb was tagged under a morning report and couldn't find the open questions the
// reply answered: every message was cut to 600 characters, and they were at the report's end.
import { describe, expect, it } from "vitest";
import { threadSoFar } from "../src/channels/channel-files.ts";

const report = [
  "**Das Datum für den zweiten Workshop steht: 10.3.2027.**",
  ...Array.from({ length: 30 }, (_, i) => `- Punkt ${i + 1}: ${"etwas ist passiert, ".repeat(4)}(Seite (https://dev.azure.com/acme/wiki?path=/p${i}.md))`),
  "",
  "**Wartet auf dich, Klaus:** Daniels Korrektur zu Internal ERP (seit 24.11.)",
].join("\n");

describe("a thread as it's read", () => {
  it("reads a long post whole, with its lines, so a reply to its last lines makes sense", () => {
    expect(report.length).toBeGreaterThan(3_000);
    const out = threadSoFar([
      { who: "ALEAS Brain", text: report },
      { who: "Klaus", text: "Workshop ist fix. Daniels Korrektur ist ok." },
    ]);
    expect(out).toContain("Wartet auf dich, Klaus:** Daniels Korrektur zu Internal ERP");
    expect(out).not.toContain("[cut]");
    // Its lines stay lines, indented under who said it.
    expect(out).toContain("- ALEAS Brain: **Das Datum für den zweiten Workshop steht: 10.3.2027.**\n  - Punkt 1: ");
    expect(out).toContain("\n- Klaus: Workshop ist fix. Daniels Korrektur ist ok.");
  });

  it("cuts only what's between the first and the newest message when the thread is very long", () => {
    const long = (n: number) => `Nachricht ${n}: ${"x".repeat(5_000)}`;
    const out = threadSoFar([{ who: "Bot", text: report }, ...Array.from({ length: 10 }, (_, i) => ({ who: `P${i}`, text: long(i) })), { who: "Klaus", text: long(99) }]);
    expect(out).toContain("Wartet auf dich, Klaus:** Daniels Korrektur zu Internal ERP");
    expect(out).toContain(`- Klaus: ${long(99)}`);
    expect(out).toContain("- P3: Nachricht 3: xxx");
    expect(out.match(/\[cut\]/g)).toHaveLength(10);
    expect(out.length).toBeLessThan(40_000);
  });

  it("cuts a single message that's longer than any post", () => {
    const out = threadSoFar([{ who: "Max", text: "y".repeat(20_000) }]);
    expect(out).toContain(" … [cut]");
    expect(out.length).toBeLessThan(8_200);
  });
});
