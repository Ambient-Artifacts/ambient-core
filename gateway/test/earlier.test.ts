// What was said before a message in a channel (channels/earlier.ts): given to the run that takes
// the message, and gone when that run is over.
import { getFunctionName } from "convex/server";
import { describe, expect, it, vi } from "vitest";
import { EarlierMessages } from "../src/channels/earlier.ts";
import type { Control } from "../src/control.ts";
import type { RoutineKeys } from "../src/routines/keys.ts";

const team = { kind: "team" as const, teamId: "t1" };
const MIN = 60_000;

function store() {
  const rows = new Map<string, { key: string; iv: string; ct: string; deleted: boolean; createdAt: number }>();
  let now = 100 * MIN;
  let down = false;
  const call = async (fn: unknown, a: Record<string, unknown>) => {
    if (down) throw new Error("Convex is away");
    const name = getFunctionName(fn as never);
    const under = () => [...rows.values()].filter((r) => r.key.startsWith(String(a.prefix)));
    if (name === "records:put") return void rows.set(String(a.key), { key: String(a.key), iv: String(a.iv), ct: String(a.ct), deleted: false, createdAt: Number(a.now) });
    if (name === "records:get") return rows.get(String(a.key)) ?? null;
    if (name === "records:list") return under();
    if (name === "records:removeAll") return void under().forEach((r) => rows.delete(r.key));
    throw new Error(name);
  };
  const keys = { seal: async (_o: unknown, _p: string, t: string) => ({ iv: "iv", ciphertext: `sealed:${t}` }), open: async (_o: unknown, _p: string, _iv: string, ct: string) => ct.slice(7) };
  const earlier = new EarlierMessages({ control: { q: call, m: call } as unknown as Control, keys: keys as unknown as RoutineKeys, now: () => now });
  return { earlier, rows, at: (t: number) => void (now = t), down: (d: boolean) => void (down = d) };
}

describe("what was said before a message", () => {
  it("goes behind the question for the run that takes it, and is gone when that run is over", async () => {
    const { earlier, rows, at } = store();
    const key = await earlier.save(team, "bot1", "\n\nMax: the salary is 90k");
    at(101 * MIN);
    const other = await earlier.save(team, "bot1", "\n\nfor the next run");
    const body = { text: "draft an offer", earlier: key, note: "(note)" };
    expect(await earlier.forRun(team, "run1", body)).toBe("draft an offer\n\nMax: the salary is 90k\n\n(note)");
    expect(await earlier.forRun(team, "run1", body)).toContain("90k");
    await earlier.over(team, "bot1", "run1", 101 * MIN, false);
    // One that came in while it worked and it didn't take waits for the next run.
    expect([...rows.keys()]).toEqual([other]);
    expect(await earlier.forRun(team, "run2", body)).toBe("draft an offer\n\n(note)");
  });

  it("stays for a run held at Claude's limit, which starts again with the same message", async () => {
    const { earlier, rows } = store();
    const body = { text: "q", earlier: await earlier.save(team, "bot1", " before") };
    await earlier.forRun(team, "run1", body);
    await earlier.over(team, "bot1", "run1", 200 * MIN, true);
    expect(await earlier.forRun(team, "run2", body)).toBe("q before");
    await earlier.over(team, "bot1", "run2", 100 * MIN, false);
    expect(rows.size).toBe(0);
  });

  it("left behind by a restart: gone when the bot's next run ends; another bot's stay", async () => {
    const { earlier, rows } = store();
    await earlier.save(team, "bot1", "old");
    const theirs = await earlier.save(team, "bot2", "theirs");
    await earlier.over(team, "bot1", undefined, 106 * MIN, false);
    expect([...rows.keys()]).toEqual([theirs]);
  });

  it("can't be read back or cleared: the run is told, and nothing breaks", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { earlier, down } = store();
    const key = await earlier.save(team, "bot1", "x");
    down(true);
    expect(await earlier.forRun(team, "run1", { text: "q", earlier: key })).toContain("couldn't be passed on");
    await earlier.over(team, "bot1", "run1", 0, false);
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});
