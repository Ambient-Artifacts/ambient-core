// A reply in a thread a bot (or the team's Amb) already answered in, without an @mention
// (docs/bots.md, "Follow-ups in a thread"). Someone who just talked with it goes on talking, as with
// a colleague; people who talk to each other there are left alone. Decided twice:
//
//   goesOnWith() ──▶ code, from the thread: the writer has mentioned it in this thread before, and
//                    since it last spoke (or was asked) nobody else has written
//   FOLLOW_UP    ──▶ the bot itself: a "thanks", or a line meant for someone else, needs no answer;
//                    it says SILENT, which never reaches a thread
//
// A message that mentions anyone else never gets this far (the platforms check it).
import type { ThreadMessage } from "./channel-files.ts";

/** What it answers when nothing needs saying. Never posted or shown. */
export const SILENT = "NO_ANSWER_NEEDED";

/** Goes with a follow-up, for its run only. */
export const FOLLOW_UP = `(They didn't mention you: you get this because you're in this thread with them. If it isn't meant for you, or needs no answer (a "thanks", a word to someone else), answer with exactly ${SILENT} and nothing else: then nothing is posted.)`;

/** Whether it chose to say nothing: the word alone, or on a line of its own. */
export function isSilent(text: string): boolean {
  return text.split("\n").some((l) => l.replace(/[^A-Z_]/gi, "") === SILENT);
}

/** Whether the next message by `by` (the platform's id) goes on talking with it. `thread`: what came before, oldest first. */
export function goesOnWith(thread: ThreadMessage[], by: string): boolean {
  const theirs = (m: ThreadMessage) => m.who !== "you" && m.by === by;
  const asked = (m: ThreadMessage) => theirs(m) && /@you\b/.test(m.text);
  if (!thread.some(asked)) return false;
  for (const m of [...thread].reverse()) {
    if (m.who === "you" || asked(m)) return true;
    if (!theirs(m)) return false;
  }
  return false;
}
