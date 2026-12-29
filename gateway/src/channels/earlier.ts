// What was said before a message to a bot in Slack or Teams (its thread so far, the channel's last
// messages) is for the bot's run only (docs/bots.md, "What it sees of the channel"): the bot's
// thread in Ambient keeps what was asked and what it answered, since people read that thread who
// may not be in the channel.
//
//   messageBot() ──▶ save(): a sealed record of its own; the message carries only its key
//   a run takes the message (its start, or its inbox) ──▶ forRun(): put behind the question
//   the run ends ──▶ over(): gone. Kept when Claude's limit held the run: it starts again with it.
//
// Which records a run took is remembered in memory; what a restart left behind goes when the bot's
// next run ends (anything older than that run).
import { randomUUID } from "node:crypto";
import { api, type Control } from "../control.ts";
import type { MessageBody } from "../bots/messages.ts";
import type { Owner, RoutineKeys } from "../routines/keys.ts";

/** The records' kind (a deleted bot's go with its folder: bots/folder.ts). */
export const EARLIER = "channel-earlier";
/** A record is written just before its message: one this much older than a run was that run's or an earlier one's. */
const LEFT_MS = 5 * 60_000;
const NOT_KEPT = "\n\n(What was said there before couldn't be passed on. Read it with read_channel if you need it, or say that you only have this message.)";

const ownerArgs = (owner: Owner) => ({ ownerKind: owner.kind, ownerId: owner.kind === "user" ? owner.uid : owner.teamId });

export class EarlierMessages {
  /** By run token hash: the records that run was given. */
  private taken = new Map<string, Set<string>>();

  constructor(private d: { control: Control; keys: RoutineKeys; now?: () => number }) {}

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  /** Keeps it for the run that takes the message; its key. */
  async save(owner: Owner, routineId: string, text: string): Promise<string> {
    const key = `${routineId}/${randomUUID()}`;
    const sealed = await this.d.keys.seal(owner, `record:${EARLIER}`, text);
    await this.d.control.m(api.records.put, { ...ownerArgs(owner), kind: EARLIER, key, iv: sealed.iv, ct: sealed.ciphertext, size: sealed.ciphertext.length, byKind: "user", keep: 1, now: this.now() });
    return key;
  }

  /** A message as its run gets it: the question, what was said before it, and the note for the bot. */
  async forRun(owner: Owner, run: string, body: MessageBody): Promise<string> {
    return `${body.text}${body.earlier ? await this.read(owner, run, body.earlier) : ""}${body.note ? `\n\n${body.note}` : ""}`;
  }

  private async read(owner: Owner, run: string, key: string): Promise<string> {
    try {
      const r = (await this.d.control.q(api.records.get, { ...ownerArgs(owner), kind: EARLIER, key })) as { iv: string; ct: string; deleted: boolean } | null;
      // Gone: a run had it already, and this one only sees the message again.
      if (!r || r.deleted) return "";
      this.taken.set(run, (this.taken.get(run) ?? new Set()).add(key));
      return await this.d.keys.open(owner, `record:${EARLIER}`, r.iv, r.ct);
    } catch (err) {
      console.warn(`[channels] what was said before a message couldn't be read back: ${(err as Error).message}`);
      return NOT_KEPT;
    }
  }

  /** A run is over: what it was given goes, and what an earlier one left. Never throws. */
  async over(owner: Owner, routineId: string, run: string | undefined, startedAt: number, held: boolean): Promise<void> {
    const keys = new Set(run ? this.taken.get(run) : []);
    if (run) this.taken.delete(run);
    // Held at Claude's limit: it starts again with the same message.
    if (held) return;
    try {
      const rows = (await this.d.control.q(api.records.list, { ...ownerArgs(owner), kind: EARLIER, prefix: `${routineId}/` })) as { key: string; createdAt: number }[];
      for (const r of rows) if (r.createdAt < startedAt - LEFT_MS) keys.add(r.key);
      for (const key of keys) await this.d.control.m(api.records.removeAll, { ...ownerArgs(owner), kind: EARLIER, prefix: key });
    } catch (err) {
      console.warn(`[channels] what was said before a message wasn't cleared: ${(err as Error).message}`);
    }
  }
}
