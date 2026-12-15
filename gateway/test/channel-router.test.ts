// The flow every messaging channel shares (channels/router.ts), against a stand-in platform: what
// the team's Amb gets, what's said back, and that a turn is written down until it's answered.
import { describe, expect, it } from "vitest";
import { answerInTeamChannel, messageBot, resumeTeamTurn, type BotChannelPort, type BotWakeDeps, type TeamChannelPort } from "../src/channels/router.ts";
import type { AmbDoorDeps, TeamTurnPayload } from "../src/channels/amb-doors.ts";

const team = { kind: "team" as const, teamId: "t1" };
const lena = { uid: "u1", name: "Lena" };
const thread = [{ who: "Max", text: "the export is broken", at: 1 }];

function port(read = thread) {
  const said: string[] = [];
  const p: TeamChannelPort = {
    kind: "fake",
    label: "Acme Brain",
    words: { channelNeedsTeam: "only for a team", failed: (why) => `failed: ${why}` },
    readThread: async () => read,
    reply: async (text) => void said.push(text),
  };
  return { p, said };
}

function amb(answer: () => Promise<{ text: string } | null>) {
  const log: string[] = [];
  const asked: unknown[][] = [];
  const deps = {
    teamTurn: async (...args: unknown[]) => {
      asked.push(args);
      log.push("turn");
      return answer();
    },
    turns: {
      enqueue: async (_o: unknown, kind: string, payload: Record<string, unknown>) => {
        log.push(`enqueue ${kind} ${JSON.stringify(payload)}`);
        return "turn-1";
      },
      done: async (id: string | null) => void log.push(`done ${id}`),
    },
  } as unknown as AmbDoorDeps;
  return { deps, log, asked };
}

const message = { asker: lena, text: "what broke?", files: [], conversation: "fake:c1:t1", to: { slack: { channel: "c1", thread: "t1" } } as TeamTurnPayload["to"], where: "channel" };

describe("a message to the team's Amb in a channel", () => {
  it("is written down, answered with the thread so far, said in the thread, then crossed off", async () => {
    const { p, said } = port();
    const { deps, log, asked } = amb(async () => ({ text: "the digest" }));
    await answerInTeamChannel(deps, team, p, message);
    expect(asked).toEqual([["t1", lena, "fake:c1:t1", "what broke?", [], thread]]);
    expect(log).toEqual([`enqueue team-amb ${JSON.stringify({ teamId: "t1", asker: lena, conversation: "fake:c1:t1", text: "what broke?", thread, to: message.to })}`, "turn", "done turn-1"]);
    expect(said).toEqual(["the digest"]);
  });

  it("says why when the answer fails, in the port's words, and still crosses the turn off", async () => {
    const { p, said } = port();
    const { deps, log } = amb(async () => {
      throw new Error("offline");
    });
    await answerInTeamChannel(deps, team, p, message);
    expect(said).toEqual(["failed: offline"]);
    expect(log.at(-1)).toBe("done turn-1");
  });

  it("says nothing when there's no answer", async () => {
    const { p, said } = port();
    const { deps } = amb(async () => null);
    await answerInTeamChannel(deps, team, p, message);
    expect(said).toEqual([]);
  });

  it("outside a team: says so, reads no thread, asks no one", async () => {
    let read = 0;
    const { p, said } = port();
    const { deps, asked } = amb(async () => ({ text: "x" }));
    await answerInTeamChannel(deps, { kind: "user", uid: "u1" }, { ...p, readThread: async () => (read++, thread) }, message);
    expect(said).toEqual(["only for a team"]);
    expect(read).toBe(0);
    expect(asked).toEqual([]);
  });
});

describe("a team's turn a restart left", () => {
  it("is answered again and posted by the platform its payload names", async () => {
    const posted: unknown[] = [];
    const p: TeamTurnPayload = { teamId: "t1", asker: lena, conversation: "teams:c;messageid=r", text: "still there?", thread, to: { teams: { serviceUrl: "https://svc", conv: "c;messageid=r" } } };
    await resumeTeamTurn(async (...a) => ({ text: `answer to ${a[3]}` }), { slack: async () => void posted.push("wrong"), teams: async (o, to, text) => void posted.push([o, to, text]) }, team, p);
    expect(posted).toEqual([[team, { serviceUrl: "https://svc", conv: "c;messageid=r" }, "answer to still there?"]]);
  });

  it("is answered but not posted when that platform isn't there anymore", async () => {
    let answered = 0;
    await resumeTeamTurn(async () => (answered++, { text: "x" }), { slack: undefined }, team, { teamId: "t1", asker: lena, conversation: "slack:c:t", text: "?", thread: [], to: { slack: { channel: "c", thread: "t" } } });
    expect(answered).toBe(1);
  });
});

describe("a message to a bot", () => {
  /** A stand-in gateway: keys that "seal" in the clear, Convex's wake, the lanes. */
  function gateway(o: { enabled?: boolean; session?: { session: string; seen: number } } = {}) {
    const woken: Record<string, unknown>[] = [];
    const started: string[] = [];
    const d = {
      keys: { seal: async (_o: unknown, _p: string, plain: string) => ({ iv: "iv", ciphertext: plain }) },
      control: { m: async (_fn: unknown, args: Record<string, unknown>) => (woken.push(args), { ok: true, enabled: o.enabled ?? true, hostId: "h1" }) },
      lanes: { get: async () => o.session ?? null },
      startNow: (host: string, id: string) => void started.push(`${host}:${id}`),
    } as unknown as BotWakeDeps;
    const body = () => JSON.parse(String(woken[0]!.ct)) as { t: string; l?: string; p?: unknown };
    return { d, woken, started, body };
  }
  function botPort(read = thread) {
    const log: string[] = [];
    const p: BotChannelPort = {
      kind: "fake",
      words: { platform: "Fakechat", author: "Fake", thread: "Fakechat thread" },
      readThread: async () => read,
      reply: async (text) => void log.push(`reply ${text}`),
      rememberReply: async () => void log.push("remember"),
      seen: () => void log.push("seen"),
      place: async (about) => (log.push(`place ${about}`), { label: `#general › ${about}`, url: "https://chat.example/t1" }),
    };
    return { p, log };
  }

  it("in a thread: written with the thread so far, in the thread's lane with its card, the reply remembered, the bot woken", async () => {
    const g = gateway();
    const { p, log } = botPort();
    await messageBot(g.d, team, "bot1", p, { who: "Lena (your owner)", where: "in #general", text: "what broke?", offered: [], lane: "fake:c1:t1" });
    expect(log).toEqual(["remember", "seen", "place the export is broken"]);
    expect(g.body()).toEqual({ t: expect.stringMatching(/^Lena \(your owner\) wrote to you on Fakechat \(in #general\): what broke\?\n\nThe thread so far \(oldest first\):\n- Max: the export is broken\n\n\(Your answer goes back to that Fakechat thread on its own\. /), l: "fake:c1:t1", p: { label: "#general › the export is broken", url: "https://chat.example/t1" } });
    expect(g.woken[0]).toMatchObject({ id: "bot1", authorName: "Fake", run: true });
    expect(g.started).toEqual(["h1:bot1"]);
  });

  it("in a thread it answered before: only what's new since, and nothing when nothing is", async () => {
    const g = gateway({ session: { session: "s1", seen: 5 } });
    const { p } = botPort([{ who: "Max", text: "old", at: 1 }, { who: "you", text: "mine", at: 6 }, { who: "Sonja", text: "new", at: 7 }]);
    await messageBot(g.d, team, "bot1", p, { who: "Lena", where: "in #general", text: "and?", offered: [], lane: "fake:c1:t1" });
    expect(g.body().t).toContain("and?\n\nSaid in the thread since you last answered:\n- Sonja: new\n\n(");
  });

  it("a direct message: the main lane, no card, no thread", async () => {
    const g = gateway();
    const { p, log } = botPort([]);
    await messageBot(g.d, team, "bot1", p, { who: "Lena", where: "in a direct message", text: "status?", offered: [] });
    expect(log).toEqual(["remember", "seen"]);
    expect(g.body().l).toBeUndefined();
    expect(g.body().p).toBeUndefined();
  });

  it("paused: says so where it was written, and starts nothing", async () => {
    const g = gateway({ enabled: false });
    const { p, log } = botPort([]);
    await messageBot(g.d, team, "bot1", p, { who: "Lena", where: "in a direct message", text: "you there?", offered: [] });
    expect(log.at(-1)).toBe("reply I'm paused in Ambient right now, so I won't get to this until I'm switched back on.");
    expect(g.started).toEqual([]);
  });

  it("nothing at all (no text, no files): nothing happens; text that came out empty still goes", async () => {
    const g = gateway();
    const { p, log } = botPort([]);
    await messageBot(g.d, team, "bot1", p, { who: "Lena", where: "in a direct message", text: undefined, offered: [] });
    expect(log).toEqual([]);
    expect(g.woken).toEqual([]);
    await messageBot(g.d, team, "bot1", p, { who: "Lena", where: "in a direct message", text: "", offered: [] });
    expect(g.body().t).toMatch(/^Lena wrote to you on Fakechat \(in a direct message\): \n\n/);
  });
});
