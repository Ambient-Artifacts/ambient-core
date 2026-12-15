// The flow every messaging channel shares (channels/router.ts), against a stand-in platform: what
// the team's Amb gets, what's said back, and that a turn is written down until it's answered.
import { describe, expect, it } from "vitest";
import { answerInTeamChannel, resumeTeamTurn, type TeamChannelPort } from "../src/channels/router.ts";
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
