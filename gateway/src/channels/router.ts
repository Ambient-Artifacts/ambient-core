// The flow every messaging channel shares (team wiki product/architecture.md, "Channels: ports and
// adapters"). A platform (Slack, Teams) turns what came in into a message in Ambient's words and
// hands it here with a port: how to read the thread it's in and how to say something back there.
// What happens next is decided once, here, for every platform:
//
//   a channel of a team ──▶ written down (a restart answers it after all) ──▶ the team's Amb, with
//                           the thread so far ──▶ its answer said in the thread ──▶ crossed off
//
// Nothing here imports a platform or branches on one: `kind` and `label` are for logs only.
//
//   to a bot           ──▶ its files kept, its message written (who, where, the thread so far, in
//                           the thread's lane) ──▶ the reply's place remembered ──▶ the bot woken
//                           (or "paused" said in the thread)
//
// Step 2 of the migration moved the team Amb's channel turns here, step 3 the bots' messages;
// questions and files follow.
import { api, type Control } from "../control.ts";
import type { Attachments, FileRef, IncomingFile } from "../bots/attachments.ts";
import type { BotLanes } from "../bots/bot-lanes.ts";
import { CHAT_STYLE } from "../bots/chat-style.ts";
import { sealMessage } from "../bots/messages.ts";
import type { Owner, RoutineKeys } from "../routines/keys.ts";
import type { AmbDoorDeps, TeamTurnPayload } from "./amb-doors.ts";
import { leftLine, snippet, takeFiles, threadSoFar, type OfferedFile, type ThreadMessage } from "./channel-files.ts";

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


// ---- a bot's message ----

/** What waking a bot needs from the gateway (the same for every platform). */
export interface BotWakeDeps {
  control: Control;
  keys: RoutineKeys;
  lanes?: BotLanes;
  attachments?: Attachments;
  startNow?: (hostId: string, routineId: string) => void;
}

/** What a platform gives the router for one message to a bot. */
export interface BotChannelPort {
  /** The platform, for logs only. */
  readonly kind: string;
  /** Its name in the bot's message ("Slack", "Microsoft Teams"), where it's from ("Slack", "Teams": the author in the app), and its threads ("that Slack thread"). */
  readonly words: { platform: string; author: string; thread: string };
  /** The thread's earlier messages, by name (none outside a channel thread). */
  readThread(): Promise<ThreadMessage[]>;
  /** Says it where the message was written. */
  reply(text: string): Promise<void>;
  /** Remembers where this message was written, so the bot's answer goes back there. */
  rememberReply(): Promise<void>;
  /** Shows it was seen (a reaction, typing), without waiting. */
  seen(): void;
  /** The thread's card in the app: where it is and what it's about (`about`: its first message). */
  place(about: string): Promise<{ label: string; url?: string }>;
}

/** A message to a bot, in Ambient's words. */
export interface BotChannelMessage {
  /** Who wrote it ("Lena Vogel (your owner)"). */
  who: string;
  /** Where ("in a direct message", "in #anomalies", "in the thread under your post in …"). */
  where: string;
  /** Plain text; undefined when only files came. */
  text: string | undefined;
  /** The files it brings, each fetched by its platform. */
  offered: OfferedFile[];
  /** The thread's lane ("slack:<channel>:<thread>"); none for a direct message (the main lane). */
  lane?: string;
}

/** The paused bot's words, wherever it's written to. */
const PAUSED = "I'm paused in Ambient right now, so I won't get to this until I'm switched back on.";

/**
 * A message to a bot: its files kept with it, its message written into its thread (in the thread's
 * lane, with the thread so far or only what's new since it last answered there, and the thread's
 * card), the reply's place remembered, and the bot woken; a paused bot says so instead.
 */
export async function messageBot(d: BotWakeDeps, owner: Owner, routineId: string, port: BotChannelPort, m: BotChannelMessage, now: () => number = Date.now): Promise<void> {
  if (m.text === undefined && !m.offered.length) return;
  // Its files, kept in its thread like a file sent from the app: its run gets them on disk.
  const { files: incoming, left } = await takeFiles(m.offered);
  const files: FileRef[] = incoming.length && d.attachments ? await d.attachments.save(owner, { routineId }, incoming) : [];
  const said = m.text ?? `sent ${files.length === 1 ? "a file" : "files"}`;
  // A thread is a lane of its own (a direct message is the main lane): resumed when it writes again,
  // with only what people said there since it last answered; new, with the whole thread so far.
  const known = m.lane ? await d.lanes?.get(owner, routineId, m.lane).catch(() => null) : null;
  const earlier = await port.readThread();
  const before = known?.session ? threadSoFar(earlier.filter((x) => x.at > (known.seen ?? 0) && x.who !== "you"), "Said in the thread since you last answered:") : threadSoFar(earlier);
  const body = `${m.who} wrote to you on ${port.words.platform} (${m.where}): ${said}${leftLine(left)}${before}\n\n(Your answer goes back to that ${port.words.thread} on its own. ${CHAT_STYLE})`;
  await port.rememberReply();
  port.seen();
  // Its place, for the thread's card in the app.
  const place = m.lane ? await port.place(snippet(earlier[0]?.text ?? said)) : undefined;
  const sealed = await sealMessage(d.keys, owner, { text: body, ...(files.length ? { files } : {}), ...(m.lane ? { lane: m.lane } : {}), ...(place ? { place } : {}) });
  const out = (await d.control.m(api.bots.wake, { id: routineId, iv: sealed.iv, ct: sealed.ct, authorName: port.words.author, run: true, now: now() })) as { ok: boolean; hostId?: string | null; enabled?: boolean };
  if (out.ok && out.enabled && out.hostId) d.startNow?.(String(out.hostId), routineId);
  if (out.ok && !out.enabled) await port.reply(PAUSED);
}
