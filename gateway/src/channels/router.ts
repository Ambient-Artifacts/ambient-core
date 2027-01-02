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
//   to a bot           ──▶ its files kept, its message written (who, where, what they asked, in
//                           the thread's lane; what was said before goes to its run only) ──▶ the reply's place remembered ──▶ the bot woken
//                           (or "paused" said in the thread)
//
//   a bot's run speaks  ──▶ the threads that run is answering ──▶ its words (once), its files, or its
//                           question (buttons, a card) kept as open ──▶ at its end, those threads let go
//   an answer to it     ──▶ the bot's owner's answer ──▶ the question closed, the buttons or card say so
//
// Step 2 of the migration moved the team Amb's channel turns here, step 3 the bots' messages,
// step 4 a run's words and questions and their answers.
import { api, type Control } from "../control.ts";
import type { Attachments, FileRef, IncomingFile } from "../bots/attachments.ts";
import type { BotLanes } from "../bots/bot-lanes.ts";
import { alreadyPosted, CHAT_STYLE, remember } from "../bots/chat-style.ts";
import { sealMessage } from "../bots/messages.ts";
import type { Owner, RoutineKeys } from "../routines/keys.ts";
import type { AmbDoorDeps, TeamTurnPayload } from "./amb-doors.ts";
import { leftLine, snippet, takeFiles, threadForLane, type EarlierRead, type OfferedFile, type ThreadMessage } from "./channel-files.ts";
import { channelSoFar, unread } from "./channel-read.ts";
import type { EarlierMessages } from "./earlier.ts";
import { FOLLOW_UP, isSilent } from "./follow-ups.ts";

/**
 * What was said before a message: its thread, or, written at the top of a channel, the channel's
 * last messages. `context` is what goes with the message besides the thread: those, or why the
 * earlier messages couldn't be read (never passed off as an empty thread, 2026-12-14). `unread`: they
 * weren't all read, so the lane mustn't take them as read (2026-12-29).
 */
async function readEarlier(port: { kind: string; readThread(): Promise<EarlierRead | null>; readChannel?(): Promise<EarlierRead> }): Promise<{ thread: ThreadMessage[]; context: string; unread: boolean }> {
  const thread = await port.readThread();
  const read = thread ?? (await port.readChannel?.());
  if (!read) return { thread: [], context: "", unread: false };
  const what = thread ? "thread" : "channel";
  if (read.failed) console.warn(`[${port.kind}] couldn't read the ${what} a message is in: ${read.failed}`);
  const context = `${thread ? "" : channelSoFar(read.messages)}${read.failed ? unread(what, read.failed) : ""}`;
  return { thread: thread ? read.messages.map(({ who, text, at }) => ({ who, text, at })) : [], context, unread: Boolean(read.failed) };
}

/** What a platform gives the router for one message in a channel. */
export interface TeamChannelPort {
  /** The platform, for logs only ("slack", "teams"). */
  readonly kind: string;
  /** The app's name, for logs only. */
  readonly label: string;
  /** What the router says there, in the app's language. */
  readonly words: { channelNeedsTeam: string; failed(why: string): string };
  /** The thread's earlier messages, by name (null: the message isn't in a thread). */
  readThread(): Promise<EarlierRead | null>;
  /** The channel's last messages before this one, for a message at its top (none given: it isn't a channel). */
  readChannel?(): Promise<EarlierRead>;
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
  /** Written in a thread it's in, without mentioning it: it may say nothing (follow-ups.ts). */
  followUp?: boolean;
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
  const { thread, context: before, unread: missed } = await readEarlier(port);
  const context = `${before}${m.followUp ? `\n\n${FOLLOW_UP}` : ""}`;
  const payload: TeamTurnPayload = { teamId: owner.teamId, asker: m.asker, conversation: m.conversation, text: m.text, thread, ...(context ? { context } : {}), ...(missed ? { unread: true } : {}), to: m.to };
  const turn = (await amb.turns?.enqueue(owner, "team-amb", payload as unknown as Record<string, unknown>)) ?? null;
  const started = now();
  const answer = await amb.teamTurn(owner.teamId, m.asker, payload.conversation, payload.text, m.files, thread, ...(context ? [context] : []), ...(missed ? [true] : [])).catch((err: Error) => {
    console.warn(`[${port.kind}] ${port.label}: the team's answer failed: ${err.message}`);
    return { text: port.words.failed(err.message) };
  });
  const silent = Boolean(answer && isSilent(answer.text));
  console.log(`[${port.kind}] ${port.label}: ${silent ? "had nothing to say" : "answered"} in the ${m.where}${m.followUp ? " (a follow-up)" : ""} after ${Math.round((now() - started) / 1000)} s`);
  if (answer?.text && !silent) await port.reply(answer.text);
  await amb.turns?.done(turn);
}

/** Says a team's answer where its turn was asked, on one platform: `to` is that platform's address from the payload. */
export type TeamAnswerPoster = (owner: Owner, to: unknown, text: string) => Promise<void>;

/**
 * A team's channel turn a restart left unanswered: answered again with what was written down, and
 * said in the thread it came from by the poster of the platform its `to` names. The payload's shape
 * is what's already stored, so turns written before this step still resume.
 */
export async function resumeTeamTurn(teamTurn: (teamId: string, asker: { uid: string; name: string }, conversation: string, text: string, files: IncomingFile[], thread: ThreadMessage[], context?: string, unread?: boolean) => Promise<{ text: string }>, posters: Record<string, TeamAnswerPoster | undefined>, owner: Owner, p: TeamTurnPayload): Promise<void> {
  const answer = await teamTurn(p.teamId, p.asker, p.conversation, p.text, [], p.thread, ...(p.context ? [p.context] : []), ...(p.context && p.unread ? [true] : []));
  const [kind, to] = Object.entries(p.to)[0] ?? [];
  const post = kind ? posters[kind] : undefined;
  if (post && !isSilent(answer.text)) await post(owner, to, answer.text);
}


// ---- a bot's message ----

/** What waking a bot needs from the gateway (the same for every platform). */
export interface BotWakeDeps {
  control: Control;
  keys: RoutineKeys;
  lanes?: BotLanes;
  /** What was said before a message, for its run only. */
  earlier: EarlierMessages;
  attachments?: Attachments;
  startNow?: (hostId: string, routineId: string) => void;
}

/** What a platform gives the router for one message to a bot. */
export interface BotChannelPort {
  /** The platform, for logs only. */
  readonly kind: string;
  /** Its name in the bot's message ("Slack", "Microsoft Teams"), where it's from ("Slack", "Teams": the author in the app), and its threads ("that Slack thread"). */
  readonly words: { platform: string; author: string; thread: string };
  /** The thread's earlier messages, by name (null: the message isn't in a channel's thread). */
  readThread(): Promise<EarlierRead | null>;
  /** The channel's last messages before this one, for a message at its top (none given: it isn't a channel). */
  readChannel?(): Promise<EarlierRead>;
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
  /** Written in a thread it's in, without mentioning it: it may say nothing (follow-ups.ts). */
  followUp?: boolean;
}

/** The paused bot's words, wherever it's written to. */
const PAUSED = "I'm paused in Ambient right now, so I won't get to this until I'm switched back on.";

/**
 * A message to a bot: its files kept with it, its message written into its thread (in the thread's
 * lane, with the thread's card; the thread so far, or only what's new since it last answered there,
 * goes to the run that answers and isn't shown in the bot's thread: people outside the channel read it), the reply's place remembered, and the bot woken; a paused bot says so instead.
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
  const readAt = now();
  const { thread: earlier, context, unread: missed } = await readEarlier(port);
  const before = threadForLane(earlier, known);
  const body = `${m.who} wrote to you on ${port.words.platform} (${m.where}): ${said}${leftLine(left)}`;
  const note = `(Your answer goes back to that ${port.words.thread} on its own. ${CHAT_STYLE})${m.followUp ? `\n${FOLLOW_UP}` : ""}`;
  await port.rememberReply();
  // A follow-up may need no answer: no sign that one is coming.
  if (!m.followUp) port.seen();
  // Its place, for the thread's card in the app.
  const place = m.lane ? await port.place(snippet(earlier[0]?.text ?? said)) : undefined;
  const key = before || context ? await d.earlier.save(owner, routineId, `${before}${context}`) : undefined;
  const sealed = await sealMessage(d.keys, owner, { text: body, note, ...(key ? { earlier: key } : {}), ...(files.length ? { files } : {}), ...(m.lane ? { lane: m.lane, ...(missed ? {} : { readAt }) } : {}), ...(place ? { place } : {}) });
  const out = (await d.control.m(api.bots.wake, { id: routineId, iv: sealed.iv, ct: sealed.ct, authorName: port.words.author, run: true, now: now() })) as { ok: boolean; hostId?: string | null; enabled?: boolean };
  if (out.ok && out.enabled && out.hostId) d.startNow?.(String(out.hostId), routineId);
  if (out.ok && !out.enabled && !m.followUp) await port.reply(PAUSED);
}

// ---- a bot's question, answered ----

/** Files the bot's owner's answer to its open question (app.ts): answered, already gone, or why not. */
export type BotAnswer = (uid: string, routineId: string, questionId: string, text: string) => Promise<"answered" | "gone" | { error: string }>;

/** What a platform gives the router for one answer to a bot's question. */
export interface AnswerPort {
  /** Said when the bot doesn't know whose answers to take. */
  readonly noAdder: string;
  /** The question isn't open there anymore. */
  forget(): Promise<void>;
  /** Its buttons or card say what was answered and by whom (null: already answered, or no longer asked). */
  markAnswered(answer: string | null, by: string | null): Promise<void>;
  /** Says why the answer wasn't taken, where the question was asked. Never throws. */
  say(text: string): Promise<void>;
}

/**
 * An answer to a bot's question (a click, or a reply where it waits), filed as the person who added
 * the bot. "gone": it was answered before, or isn't open anymore; "failed": said there, still open.
 */
export async function answerBotQuestion(answer: BotAnswer | undefined, adderUid: string | undefined, routineId: string, questionId: string, text: string, by: string, port: AnswerPort): Promise<"answered" | "gone" | "failed"> {
  const out = adderUid && answer ? await answer(adderUid, routineId, questionId, text).catch((err: Error) => ({ error: err.message })) : { error: port.noAdder };
  if (out === "answered" || out === "gone") {
    await port.forget();
    await port.markAnswered(out === "answered" ? text : null, out === "answered" ? by : null);
    return out;
  }
  await port.say(out.error);
  return "failed";
}

// ---- a bot's run speaks ----

/** A thread a run answers: where it was asked, when, and the run that took it. */
export interface RunTarget {
  at: number;
  runId?: string;
}

/** A question of the bot's still open in a thread. */
export interface OpenAsk {
  q: string;
  at: number;
}

/** A bot's reply places on one platform: its threads, its current run, its open questions. */
export interface RunReplies<T extends RunTarget, A extends OpenAsk> {
  targets: T[];
  run?: { id: string; hash: string };
  asks?: A[];
}

/** What a platform gives the router to say a run's words in the threads it answers. */
export interface RunWordsPort<T extends RunTarget, A extends OpenAsk> {
  load(): Promise<RunReplies<T, A> | null>;
  /** Changes the record, one change at a time per bot (null: no change). */
  update(change: (r: RunReplies<T, A>) => RunReplies<T, A> | null): Promise<unknown>;
  /** Whether its app can still post (false: nothing is said). */
  open(): Promise<boolean>;
  /** Its words in one thread. */
  post(t: T, text: string): Promise<void>;
  /** Its question in one thread (buttons, a card); the open question to keep. */
  ask(t: T, question: { id: string; text: string; choices: string[]; details?: string }): Promise<A>;
  /** Its files in these threads (none: nothing to do). */
  sendFiles(threads: T[]): Promise<void>;
  /** Whether a new question in `t` replaces this open one (Teams: one per chat; Slack: they add up). */
  replaces(open: A, t: T): boolean;
}

/** How long a question's buttons or card answer it. */
export const ASK_FOR_MS = 24 * 3600_000;
/** At most this many threads and open questions are kept per bot. */
export const TARGETS_MAX = 10;

/**
 * A run says something: in the threads that run is answering, its words (a final one not again if
 * it already said it), its files, or its question (kept as open). At its end, those threads let go.
 */
export async function sayRunWords<T extends RunTarget, A extends OpenAsk>(port: RunWordsPort<T, A>, posted: Map<string, { texts: string[]; at: number }>, text: string, final: boolean, run: { id?: string; hash?: string }, question: { id: string; text: string; choices: string[]; details?: string } | undefined, now: () => number = Date.now): Promise<void> {
  const r = await port.load();
  if (!r?.targets?.length) return;
  const runId = run.id ?? (run.hash && r.run?.hash === run.hash ? r.run.id : undefined);
  if (!runId) return;
  const mine = r.targets.filter((t) => t.runId === runId);
  if (!mine.length) return;
  if (!(await port.open())) return;
  if (question) {
    const asks: A[] = [];
    for (const t of mine) asks.push(await port.ask(t, question));
    const at = now();
    await port.update((cur) => ({ ...cur, asks: [...(cur.asks ?? []).filter((a) => at - a.at < ASK_FOR_MS && !mine.some((t) => port.replaces(a, t))), ...asks].slice(-TARGETS_MAX) }));
  } else if (text.trim() && !(final && alreadyPosted(posted, runId, text))) {
    for (const t of mine) await port.post(t, text);
    if (!final) remember(posted, runId, text, now());
  }
  await port.sendFiles(mine);
  if (final) {
    posted.delete(runId);
    await port.update((cur) => ({ targets: cur.targets.filter((t) => t.runId !== runId), ...(cur.run && cur.run.id !== runId ? { run: cur.run } : {}), ...(cur.asks ? { asks: cur.asks } : {}) }));
  }
}
