// The flow every messaging channel shares (channels/router.ts), against a stand-in platform: what
// the team's Amb gets, what's said back, and that a turn is written down until it's answered.
import { describe, expect, it, vi } from "vitest";
import { answerBotQuestion, answerInTeamChannel, messageBot, resumeTeamTurn, sayRunWords, type AnswerPort, type BotChannelPort, type BotWakeDeps, type RunReplies, type RunWordsPort, type TeamChannelPort } from "../src/channels/router.ts";
import type { AmbDoorDeps, TeamTurnPayload } from "../src/channels/amb-doors.ts";
import type { EarlierRead } from "../src/channels/channel-files.ts";

const team = { kind: "team" as const, teamId: "t1" };
const lena = { uid: "u1", name: "Lena" };
const thread = [{ who: "Max", text: "the export is broken", at: 1 }];

function port(read: EarlierRead | null = { messages: thread }) {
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

  it("at the top of a channel: the channel's last messages go with the question, written down with it", async () => {
    const { p } = port(null);
    const { deps, log, asked } = amb(async () => ({ text: "the digest" }));
    await answerInTeamChannel(deps, team, { ...p, readChannel: async () => ({ messages: thread }) }, message);
    expect(asked[0]!.slice(3, 6)).toEqual(["what broke?", [], []]);
    expect(asked[0]![6]).toContain("Last said in this channel before that");
    expect(asked[0]![6]).toContain("- 1970-01-01 00:00 Max: the export is broken");
    expect(JSON.parse(log[0]!.replace("enqueue team-amb ", ""))).toMatchObject({ thread: [], context: asked[0]![6] });
  });

  it("a thread that couldn't be read is said, not passed off as empty", async () => {
    const { p } = port({ messages: [], failed: "Slack refused it (fatal_error)." });
    const { deps, asked } = amb(async () => ({ text: "?" }));
    await answerInTeamChannel(deps, team, p, message);
    expect(asked[0]![6]).toContain("in the thread couldn't be read: Slack refused it (fatal_error).");
  });

  it("outside a team: says so, reads no thread, asks no one", async () => {
    let read = 0;
    const { p, said } = port();
    const { deps, asked } = amb(async () => ({ text: "x" }));
    await answerInTeamChannel(deps, { kind: "user", uid: "u1" }, { ...p, readThread: async () => (read++, null) }, message);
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
  function gateway(o: { enabled?: boolean; session?: { session: string; seen?: number } } = {}) {
    const woken: Record<string, unknown>[] = [];
    const started: string[] = [];
    const kept: string[] = [];
    const d = {
      keys: { seal: async (_o: unknown, _p: string, plain: string) => ({ iv: "iv", ciphertext: plain }) },
      control: { m: async (_fn: unknown, args: Record<string, unknown>) => (woken.push(args), { ok: true, enabled: o.enabled ?? true, hostId: "h1" }) },
      earlier: { save: async (_o: unknown, _id: string, text: string) => `k${kept.push(text)}` },
      lanes: { get: async () => o.session ?? null },
      startNow: (host: string, id: string) => void started.push(`${host}:${id}`),
    } as unknown as BotWakeDeps;
    const body = () => JSON.parse(String(woken[0]!.ct)) as { t: string; l?: string; p?: unknown; e?: string; n?: string; r?: number };
    return { d, woken, started, body, kept };
  }
  function botPort(messages: typeof thread | null = thread) {
    const log: string[] = [];
    const p: BotChannelPort = {
      kind: "fake",
      words: { platform: "Fakechat", author: "Fake", thread: "Fakechat thread" },
      readThread: async () => messages && { messages },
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
    expect(g.body()).toEqual({ t: "Lena (your owner) wrote to you on Fakechat (in #general): what broke?", e: "k1", n: expect.stringMatching(/^\(Your answer goes back to that Fakechat thread on its own\. /), r: expect.any(Number), l: "fake:c1:t1", p: { label: "#general › the export is broken", url: "https://chat.example/t1" } });
    expect(g.kept).toEqual(["\n\nThe thread so far (oldest first):\n- Max: the export is broken"]);
    expect(g.woken[0]).toMatchObject({ id: "bot1", authorName: "Fake", run: true });
    expect(g.started).toEqual(["h1:bot1"]);
  });

  it("in a thread it answered before: only what's new since, and nothing when nothing is", async () => {
    const g = gateway({ session: { session: "s1", seen: 5 } });
    const { p } = botPort([{ who: "Max", text: "old", at: 1 }, { who: "you", text: "mine", at: 6 }, { who: "Sonja", text: "new", at: 7 }]);
    await messageBot(g.d, team, "bot1", p, { who: "Lena", where: "in #general", text: "and?", offered: [], lane: "fake:c1:t1" });
    expect(g.body().t).toBe("Lena wrote to you on Fakechat (in #general): and?");
    expect(g.kept).toEqual(["\n\nSaid in the thread since you last answered:\n- Sonja: new"]);
  });

  it("in a thread that couldn't be read: not marked as read, and all of it comes once it can be", async () => {
    const g = gateway({ session: { session: "s1" } });
    const { p } = botPort();
    const ask = { who: "Lena", where: "in #general", text: "and?", offered: [], lane: "fake:c1:t1" };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await messageBot(g.d, team, "bot1", { ...p, readThread: async () => ({ messages: [], failed: "refused" }) }, ask);
    warn.mockRestore();
    expect(g.body().r).toBeUndefined();
    await messageBot(g.d, team, "bot1", p, ask);
    expect(g.kept[1]).toBe("\n\nThe thread so far (oldest first):\n- Max: the export is broken");
  });

  it("at the top of a channel: the last messages after the question, and the card still says what was asked", async () => {
    const g = gateway();
    const { p, log } = botPort(null);
    await messageBot(g.d, team, "bot1", { ...p, readChannel: async () => ({ messages: thread }) }, { who: "Lena", where: "in #general", text: "what do we do about these?", offered: [], lane: "fake:c1:t2" });
    expect(g.body().t).toBe("Lena wrote to you on Fakechat (in #general): what do we do about these?");
    expect(g.kept[0]).toMatch(/^\n\nLast said in this channel before that [^\n]+\n- 1970-01-01 00:00 Max: the export is broken$/);
    expect(log.at(-1)).toBe("place what do we do about these?");
  });

  it("a direct message: the main lane, no card, no thread", async () => {
    const g = gateway();
    const { p, log } = botPort(null);
    await messageBot(g.d, team, "bot1", p, { who: "Lena", where: "in a direct message", text: "status?", offered: [] });
    expect(log).toEqual(["remember", "seen"]);
    expect(g.body().l).toBeUndefined();
    expect(g.body().e).toBeUndefined();
    expect(g.kept).toEqual([]);
    expect(g.body().p).toBeUndefined();
  });

  it("paused: says so where it was written, and starts nothing", async () => {
    const g = gateway({ enabled: false });
    const { p, log } = botPort(null);
    await messageBot(g.d, team, "bot1", p, { who: "Lena", where: "in a direct message", text: "you there?", offered: [] });
    expect(log.at(-1)).toBe("reply I'm paused in Ambient right now, so I won't get to this until I'm switched back on.");
    expect(g.started).toEqual([]);
  });

  it("nothing at all (no text, no files): nothing happens; text that came out empty still goes", async () => {
    const g = gateway();
    const { p, log } = botPort(null);
    await messageBot(g.d, team, "bot1", p, { who: "Lena", where: "in a direct message", text: undefined, offered: [] });
    expect(log).toEqual([]);
    expect(g.woken).toEqual([]);
    await messageBot(g.d, team, "bot1", p, { who: "Lena", where: "in a direct message", text: "", offered: [] });
    expect(g.body().t).toBe("Lena wrote to you on Fakechat (in a direct message): ");
  });
});

describe("an answer to a bot's question", () => {
  function answerPort() {
    const log: string[] = [];
    const p: AnswerPort = {
      noAdder: "no one added me",
      forget: async () => void log.push("forget"),
      markAnswered: async (a, by) => void log.push(`marked ${a} ${by}`),
      say: async (t) => void log.push(`say ${t}`),
    };
    return { p, log };
  }

  it("answered: filed as the person who added it, closed, and marked with the answer", async () => {
    const { p, log } = answerPort();
    const filed: unknown[] = [];
    expect(await answerBotQuestion(async (...a) => (filed.push(a), "answered"), "u1", "bot1", "q1", "Yes", "Lena", p)).toBe("answered");
    expect(filed).toEqual([["u1", "bot1", "q1", "Yes"]]);
    expect(log).toEqual(["forget", "marked Yes Lena"]);
  });

  it("gone: closed, and marked as no longer asked", async () => {
    const { p, log } = answerPort();
    expect(await answerBotQuestion(async () => "gone", "u1", "bot1", "q1", "Yes", "Lena", p)).toBe("gone");
    expect(log).toEqual(["forget", "marked null null"]);
  });

  it("refused, or no one to answer as: said, and still open", async () => {
    const { p, log } = answerPort();
    expect(await answerBotQuestion(async () => ({ error: "too late" }), "u1", "bot1", "q1", "Yes", "Lena", p)).toBe("failed");
    expect(await answerBotQuestion(async () => "answered", undefined, "bot1", "q1", "Yes", "Lena", p)).toBe("failed");
    expect(await answerBotQuestion(async () => Promise.reject(new Error("boom")), "u1", "bot1", "q1", "Yes", "Lena", p)).toBe("failed");
    expect(log).toEqual(["say too late", "say no one added me", "say boom"]);
  });
});

describe("a run speaks", () => {
  type T = { th: string; at: number; runId?: string };
  type A = { q: string; th: string; at: number };
  function runPort(start: RunReplies<T, A>, opts: { replaces?: boolean; open?: boolean } = {}) {
    let rec: RunReplies<T, A> = start;
    const log: string[] = [];
    const p: RunWordsPort<T, A> = {
      load: async () => rec,
      update: async (change) => {
        const next = change(rec);
        if (next) rec = next;
      },
      open: async () => opts.open ?? true,
      post: async (t, text) => void log.push(`post ${t.th} ${text}`),
      ask: async (t, q) => (log.push(`ask ${t.th} ${q.text}`), { q: q.id, th: t.th, at: 100 }),
      sendFiles: async (ts) => void log.push(`files ${ts.map((t) => t.th).join(",")}`),
      replaces: (a, t) => (opts.replaces ?? false) && a.th === t.th,
    };
    return { p, log, rec: () => rec };
  }
  const start = (): RunReplies<T, A> => ({ targets: [{ th: "a", at: 1, runId: "r1" }, { th: "b", at: 1, runId: "r1" }, { th: "c", at: 1, runId: "r2" }], run: { id: "r1", hash: "h1" }, asks: [{ q: "old", th: "a", at: 50 }] });

  it("says its words in the threads its run answers, only there, and its files after", async () => {
    const { p, log } = runPort(start());
    await sayRunWords(p, new Map(), "hi", false, { hash: "h1" }, undefined, () => 100);
    expect(log).toEqual(["post a hi", "post b hi", "files a,b"]);
  });

  it("its last word isn't said again when it already said it, and then its threads let go", async () => {
    const posted = new Map<string, { texts: string[]; at: number }>();
    const { p, log, rec } = runPort(start());
    await sayRunWords(p, posted, "done", false, { id: "r1" }, undefined, () => 100);
    await sayRunWords(p, posted, "done", true, { id: "r1" }, undefined, () => 100);
    expect(log.filter((l) => l.startsWith("post"))).toEqual(["post a done", "post b done"]);
    expect(rec().targets.map((t) => t.th)).toEqual(["c"]);
    expect(rec().run).toBeUndefined();
    expect(rec().asks).toEqual([{ q: "old", th: "a", at: 50 }]);
    expect(posted.has("r1")).toBe(false);
  });

  it("a question goes to each thread and stays open; it replaces an open one in the same thread only where the platform says so", async () => {
    const q = { id: "q2", text: "Ship?", choices: ["Yes"] };
    const adds = runPort(start());
    await sayRunWords(adds.p, new Map(), "", false, { id: "r1" }, q, () => 100);
    expect(adds.log).toEqual(["ask a Ship?", "ask b Ship?", "files a,b"]);
    expect(adds.rec().asks!.map((a) => `${a.q}@${a.th}`)).toEqual(["old@a", "q2@a", "q2@b"]);
    const one = runPort(start(), { replaces: true });
    await sayRunWords(one.p, new Map(), "", false, { id: "r1" }, q, () => 100);
    expect(one.rec().asks!.map((a) => `${a.q}@${a.th}`)).toEqual(["q2@a", "q2@b"]);
  });

  it("an open question older than a day goes when a new one comes", async () => {
    const { p, rec } = runPort(start());
    await sayRunWords(p, new Map(), "", false, { id: "r1" }, { id: "q2", text: "?", choices: [] }, () => 50 + 24 * 3600_000);
    expect(rec().asks!.map((a) => a.q)).toEqual(["q2", "q2"]);
  });

  it("nothing for a run it can't place, a run with no threads, or an app that's gone", async () => {
    const unknown = runPort(start());
    await sayRunWords(unknown.p, new Map(), "hi", true, { hash: "other" }, undefined);
    const noThreads = runPort(start());
    await sayRunWords(noThreads.p, new Map(), "hi", true, { id: "r9" }, undefined);
    const closed = runPort(start(), { open: false });
    await sayRunWords(closed.p, new Map(), "hi", true, { id: "r1" }, undefined);
    expect([...unknown.log, ...noThreads.log, ...closed.log]).toEqual([]);
    expect(closed.rec().targets).toHaveLength(3);
  });
});
