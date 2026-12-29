// Where a person's own bot writes to them first (docs/bots.md, "Where a bot writes to you"): the
// same choice Amb has (channels/reach.ts), one per bot, with the same rules, decided here in code:
//
//   an answer goes back through the door the message came in by, and nowhere else;
//   what the bot says first (a result, a question, a run that failed) goes to the one place its
//   owner chose: the app, or a direct chat with the bot in a channel (Teams). Never both.
//
// It's always in the bot's thread in the app too. When the channel can't take it, or its thread is
// open in the app, a push goes out instead. Personal bots only: a team's bot writes in its group
// chat and in the channel its owners chose. Nothing here imports a platform.
import { alreadyPosted, remember } from "./chat-style.ts";
import type { FileRef } from "./attachments.ts";
import { api, type Control } from "../control.ts";
import type { Notifier, PushMessage } from "../push.ts";
import type { Owner, RoutineKeys } from "../routines/keys.ts";
import { RoutineError } from "../routines/service.ts";

const KIND = "bot:reach";
/** The thread was asked for this recently: it's likely on screen (as for Amb's chat). */
const APP_ACTIVE_MS = 90_000;

/** Where a bot can write first: the app, or a channel. The route and the MCP tool both take this list. */
export const BOT_REACH = ["app", "teams"] as const;
export type BotReachKind = (typeof BOT_REACH)[number];

export interface BotQuestion {
  id: string;
  text: string;
  choices: string[];
  details?: string;
}

export interface BotFile {
  ref: FileRef;
  data: string;
}

/** A channel where a bot can write to its owner, in a direct chat with them. */
export interface BotDoor {
  readonly kind: string;
  /** Its name for people ("Microsoft Teams"). */
  readonly label: string;
  /** Who reads there (the name the channel knows them by); null: no direct chat yet. */
  linked(owner: Owner, routineId: string): Promise<{ to: string } | null>;
  /** Its words and files, in that chat. Throws when it can't. */
  send(owner: Owner, routineId: string, text: string, files: BotFile[]): Promise<void>;
  /** Its question, with its choices; asked there already by the run itself: not again. Throws when it can't. */
  ask(owner: Owner, routineId: string, question: BotQuestion): Promise<void>;
}

/** Where a run's words go already: that direct chat, another chat or thread, or nowhere. */
export type Answering = "door" | "elsewhere" | null;

/** One run's way to its bot's owner (`at`). */
export interface OwnerDoor {
  owner: Owner & { kind: "user" };
  routineId: string;
  runId: string;
  door: BotDoor;
  answering: Answering;
}

export interface BotReachView {
  /** Where it writes first now: a channel that lost its direct chat counts as the app. */
  reach: BotReachKind;
  /** The channels to choose from: those with a direct chat, and who reads there. */
  channels: { kind: string; to: string }[];
  /** False for a team's bot: there's nothing to choose. */
  personal: boolean;
}

export class BotReach {
  private doors = new Map<string, BotDoor>();
  private appSeen = new Map<string, number>();
  private posted = new Map<string, { texts: string[]; at: number }>();
  /** One bot's messages go out in order. */
  private last = new Map<string, Promise<unknown>>();
  /** Per platform: whether a run answers there (its direct chat: "door"). */
  answering: ((owner: Owner, routineId: string, runId: string) => Promise<Answering>)[] = [];

  constructor(private d: { control: Control; keys: RoutineKeys; notifier?: Notifier; now?: () => number }) {}

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  add(door: BotDoor): void {
    this.doors.set(door.kind, door);
  }

  private async chosen(owner: Owner, routineId: string): Promise<string> {
    if (owner.kind !== "user") return "app";
    const r = (await this.d.control.q(api.records.get, { ownerKind: "user", ownerId: owner.uid, kind: KIND, key: routineId })) as { iv: string; ct: string; deleted: boolean } | null;
    const raw = r && !r.deleted ? await this.d.keys.open(owner, `record:${KIND}`, r.iv, r.ct).catch(() => null) : null;
    try {
      const v = raw ? (JSON.parse(raw) as { reach?: string }).reach : undefined;
      return typeof v === "string" ? v : "app";
    } catch {
      return "app";
    }
  }

  /** The channel its owner chose, while there's a direct chat with them; null: the app. */
  private async doorOf(owner: Owner, routineId: string): Promise<BotDoor | null> {
    const door = this.doors.get(await this.chosen(owner, routineId));
    return door && (await door.linked(owner, routineId)) ? door : null;
  }

  /** Whether it writes to its owner there first (what a run is told, bots/folder.ts). */
  async writesIn(owner: Owner, routineId: string, kind: string): Promise<boolean> {
    return (await this.doorOf(owner, routineId).catch(() => null))?.kind === kind;
  }

  async view(owner: Owner, routineId: string): Promise<BotReachView> {
    if (owner.kind !== "user") return { reach: "app", channels: [], personal: false };
    const chosen = await this.chosen(owner, routineId);
    const channels: { kind: string; to: string }[] = [];
    for (const door of this.doors.values()) {
      const l = await door.linked(owner, routineId);
      if (l) channels.push({ kind: door.kind, to: l.to });
    }
    return { reach: channels.some((c) => c.kind === chosen) ? (chosen as BotReachKind) : "app", channels, personal: true };
  }

  async set(owner: Owner, bot: { id: string; name: string }, reach: BotReachKind): Promise<BotReachView> {
    if (owner.kind !== "user") throw new RoutineError("team_bot", "That's a team's bot: it writes in its group chat in Ambient and in the channel its owners chose. Only a person's own bot writes to one person first.", 400);
    if (reach !== "app") {
      const door = this.doors.get(reach);
      if (!door || !(await door.linked(owner, bot.id))) throw new RoutineError("not_connected", `Write to ${bot.name} once in ${door?.label ?? "Microsoft Teams"} (a direct message), then choose it.`, 400);
    }
    const sealed = await this.d.keys.seal(owner, `record:${KIND}`, JSON.stringify({ reach }));
    await this.d.control.m(api.records.put, { ownerKind: "user", ownerId: owner.uid, kind: KIND, key: bot.id, iv: sealed.iv, ct: sealed.ciphertext, size: sealed.ciphertext.length, byKind: "user", keep: 1, now: this.now() });
    return this.view(owner, bot.id);
  }

  /** Its owner has its thread open in the app right now (the app asked for it). */
  appActive(uid: string, routineId: string): void {
    const now = this.now();
    for (const [k, at] of this.appSeen) if (now - at >= APP_ACTIVE_MS) this.appSeen.delete(k);
    this.appSeen.set(`${uid}:${routineId}`, now);
  }

  private inApp(uid: string, routineId: string): boolean {
    const at = this.appSeen.get(`${uid}:${routineId}`);
    return at !== undefined && this.now() - at < APP_ACTIVE_MS;
  }

  /** The way to its owner for this run, when they chose a channel; null: the app, as ever. Never throws. */
  async at(owner: Owner, routineId: string, runId: string): Promise<OwnerDoor | null> {
    if (owner.kind !== "user") return null;
    try {
      const door = await this.doorOf(owner, routineId);
      if (!door) return null;
      const places = await Promise.all(this.answering.map((f) => f(owner, routineId, runId)));
      return { owner, routineId, runId, door, answering: places.includes("door") ? "door" : places.includes("elsewhere") ? "elsewhere" : null };
    } catch (err) {
      console.warn(`[bot-reach] ${(err as Error).message}`);
      return null;
    }
  }

  private inOrder<T>(routineId: string, f: () => Promise<T>): Promise<T> {
    const next = (this.last.get(routineId) ?? Promise.resolve()).then(f);
    const done = next.catch(() => undefined);
    this.last.set(routineId, done);
    void done.then(() => {
      if (this.last.get(routineId) === done) this.last.delete(routineId);
    });
    return next;
  }

  /** One place hears it: the channel, or a push when it can't or its thread is open in the app. */
  private async tell(at: OwnerDoor, say: () => Promise<void>, push: PushMessage | null): Promise<void> {
    if (!this.inApp(at.owner.uid, at.routineId)) {
      try {
        await this.inOrder(at.routineId, say);
        return;
      } catch (err) {
        console.warn(`[bot-reach] ${at.door.kind} didn't take it, sent as a push: ${(err as Error).message}`);
      }
    }
    if (push) await this.d.notifier?.notify(at.owner.uid, push).catch(() => undefined);
  }

  /**
   * Words of a run nobody in the app asked for: its result (`final`), or something said while it
   * works. A run answering a chat or thread says them there already; a result that repeats what
   * this run already sent isn't sent again.
   */
  async said(at: OwnerDoor, text: string, files: BotFile[], push: PushMessage, final: boolean): Promise<void> {
    const repeated = final && !files.length && alreadyPosted(this.posted, at.runId, text);
    if (final) this.posted.delete(at.runId);
    if (at.answering || repeated) return;
    if (!final) remember(this.posted, at.runId, text, this.now());
    await this.tell(at, () => at.door.send(at.owner, at.routineId, text, files), push);
  }

  /** A run failed and its owner should know (Convex decides when that's news). */
  async failed(at: OwnerDoor, text: string, push: PushMessage): Promise<void> {
    this.posted.delete(at.runId);
    if (at.answering === "door") return;
    await this.tell(at, () => at.door.send(at.owner, at.routineId, `A run of mine failed:\n\n${text || "It didn't say why."}`, []), push);
  }

  /** Its question to its owner, there. False: not asked there (they chose the app, have it open, or it failed). Never throws. */
  async ask(owner: Owner, routineId: string, question: BotQuestion): Promise<boolean> {
    if (owner.kind !== "user" || this.inApp(owner.uid, routineId)) return false;
    try {
      const door = await this.doorOf(owner, routineId);
      if (!door) return false;
      await this.inOrder(routineId, () => door.ask(owner, routineId, question));
      return true;
    } catch (err) {
      console.warn(`[bot-reach] the question didn't go out: ${(err as Error).message}`);
      return false;
    }
  }
}
