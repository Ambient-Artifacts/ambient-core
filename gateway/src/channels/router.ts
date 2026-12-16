// The flow every messaging channel shares (team wiki product/architecture.md, "Channels: ports and
// adapters"). A platform (Slack, Teams) turns what came in into a message in Ambient's words and
// hands it here with a port: how to read the thread it's in and how to say something back there.
// What happens next is decided once, here, for every platform:
//
//   a channel of a team ──▶ written down (a restart answers it after all) ──▶ the team's Amb, with
//                           the thread so far ──▶ its answer said in the thread ──▶ crossed off
//
// Nothing here imports a platform or branches on one: `kind` and `label` are for logs only.
// Step 2 of the migration moves the team Amb's channel turns here; bots, questions and files follow.
import type { IncomingFile } from "../bots/attachments.ts";
import type { Owner } from "../routines/keys.ts";
import type { AmbDoorDeps, TeamTurnPayload } from "./amb-doors.ts";
import type { ThreadMessage } from "./channel-files.ts";

/** What a platform gives the router for one message in a channel. */
export interface TeamChannelPort {
  /** The platform, for logs only ("slack", "teams"). */
  readonly kind: string;
  /** The app's name, for logs only. */
  readonly label: string;
  /** What the router says there, in the app's language. */
  readonly words: { channelNeedsTeam: string; failed(why: string): string };
  /** The thread's earlier messages, by name (none when the message isn't in a thread). */
  readThread(): Promise<ThreadMessage[]>;
  /** Says it where the message was written (its thread), split as the platform needs. */
  reply(text: string): Promise<void>;
}

/** A message to the team's Amb in a channel, in Ambient's words. */
export interface TeamChannelMessage {
  asker: { uid: string; name: string };
  /** The text, with a line naming files it couldn't take. */
  text: string;
  files: IncomingFile[];
  /** The thread's lane key: "slack:<channel>:<thread>", "teams:<conversation>". */
  conversation: string;
  /** Where an answer goes after a restart. */
  to: TeamTurnPayload["to"];
  /** "channel" or "groupChat", for logs. */
  where: string;
}

/**
 * The team's Amb answers a message written in a channel: written down until its answer is out,
 * answered with the thread so far, and the answer (or why there's none) said in the thread.
 */
export async function answerInTeamChannel(amb: AmbDoorDeps, owner: Owner, port: TeamChannelPort, m: TeamChannelMessage, now: () => number = Date.now): Promise<void> {
  if (owner.kind !== "team" || !amb.teamTurn) {
    await port.reply(port.words.channelNeedsTeam);
    return;
  }
  const thread = await port.readThread();
  const payload: TeamTurnPayload = { teamId: owner.teamId, asker: m.asker, conversation: m.conversation, text: m.text, thread, to: m.to };
  const turn = (await amb.turns?.enqueue(owner, "team-amb", payload as unknown as Record<string, unknown>)) ?? null;
  const started = now();
  const answer = await amb.teamTurn(owner.teamId, m.asker, payload.conversation, payload.text, m.files, thread).catch((err: Error) => {
    console.warn(`[${port.kind}] ${port.label}: the team's answer failed: ${err.message}`);
    return { text: port.words.failed(err.message) };
  });
  console.log(`[${port.kind}] ${port.label}: answered in the ${m.where} after ${Math.round((now() - started) / 1000)} s`);
  if (answer?.text) await port.reply(answer.text);
  await amb.turns?.done(turn);
}

/** Says a team's answer where its turn was asked, on one platform: `to` is that platform's address from the payload. */
export type TeamAnswerPoster = (owner: Owner, to: unknown, text: string) => Promise<void>;

/**
 * A team's channel turn a restart left unanswered: answered again with what was written down, and
 * said in the thread it came from by the poster of the platform its `to` names. The payload's shape
 * is what's already stored, so turns written before this step still resume.
 */
export async function resumeTeamTurn(teamTurn: (teamId: string, asker: { uid: string; name: string }, conversation: string, text: string, files: IncomingFile[], thread: ThreadMessage[]) => Promise<{ text: string }>, posters: Record<string, TeamAnswerPoster | undefined>, owner: Owner, p: TeamTurnPayload): Promise<void> {
  const answer = await teamTurn(p.teamId, p.asker, p.conversation, p.text, [], p.thread);
  const [kind, to] = Object.entries(p.to)[0] ?? [];
  const post = kind ? posters[kind] : undefined;
  if (post) await post(owner, to, answer.text);
}
