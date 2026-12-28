// The iPhone's Bots widget, kept current: when what it shows of someone's bots changes, Apple has
// it ask the server again (push.ts, WidgetSender). The push carries nothing; the widget fetches.
//
//   Convex widgets.people (who has the widget) ──▶ one live widgets.shown per person
//        ──▶ something changed ──▶ wait a moment ──▶ widgets.claim (is it new to the widget?) ──▶ Apple
//
// Watching what's shown, instead of sending from each place that changes a bot, misses nothing:
// a run, an answer on another device, Ambient answering for them, a computer that went away.
//
// iOS gives a widget a limited number of reloads a day (Apple doesn't say how many) and drops the
// rest, so what waits for the person and a stuck bot go at once, and the rest (started, finished)
// a few in a row and then one every quarter of an hour, with the latest state.
import type { ConvexClient } from "convex/browser";
import { api, type Control } from "./control.ts";
import { deliver, type PushOutcome, type WidgetSender } from "./push.ts";

export interface WidgetShown {
  urgent: string;
  news: string;
}

/** Changes that come together (a run ends, its question lands) go as one. */
const SETTLE_MS = 2_000;
/** Pushes about who works and who finished: this many in a row, then one per NEWS_EVERY_MS. */
const NEWS_BURST = 5;
const NEWS_EVERY_MS = 15 * 60_000;
/** A push that didn't get out is tried again after each of these, then with the next change. */
const RETRY_MS = [30_000, 2 * 60_000, 10 * 60_000, 30 * 60_000];
/** Days of counts kept for the status. */
const DAYS = 14;

/** A day's pushes, to see whether the limits above fit: no names, no tokens. */
export interface WidgetPushDay {
  day: string;
  /** Reloads Apple took: what couldn't wait, and the rest. */
  urgent: number;
  news: number;
  /** Not taken (tried again), and tokens Apple gave up. */
  failed: number;
  gone: number;
  /** Changes held back to stay under the limit; they went along with a later push. */
  held: number;
  /** The most one person's widget got. */
  busiest: number;
}

/** Who has the widget and what it shows them, as they change. Each returns a function that stops it. */
export interface WidgetSource {
  people(onChange: (uids: string[]) => void): () => void;
  shown(uid: string, onChange: (s: WidgetShown | null) => void): () => void;
}

/** Live: Convex sends a new answer whenever anything it read changes. */
export class ConvexWidgetSource implements WidgetSource {
  constructor(
    private client: ConvexClient,
    private secret: string,
  ) {}

  people(onChange: (uids: string[]) => void): () => void {
    const stop = this.client.onUpdate(api.widgets.people, { secret: this.secret }, onChange, (err) => console.error("[widgets] subscription", err.message));
    return () => stop();
  }

  shown(uid: string, onChange: (s: WidgetShown | null) => void): () => void {
    const stop = this.client.onUpdate(api.widgets.shown, { secret: this.secret, uid: uid as never }, onChange, (err) => console.error("[widgets] subscription", err.message));
    return () => stop();
  }
}

interface Person {
  stop: () => void;
  last?: WidgetShown;
  timer?: NodeJS.Timeout;
  /** When `timer` fires. */
  due: number;
  /** Pushes about news still to spend, as of `at`. */
  left: number;
  at: number;
  /** What the next push carries can't wait. */
  urgent: boolean;
  /** Tries that failed in a row. */
  tries: number;
  /** Taken by Apple on `day`. */
  day: string;
  sent: number;
}

export class WidgetPushes {
  private persons = new Map<string, Person>();
  private stopPeople?: () => void;
  private days: WidgetPushDay[] = [];

  constructor(private d: { control: Control; send: WidgetSender; source: WidgetSource; settleMs?: number; burst?: number; newsEveryMs?: number; retryMs?: number[]; now?: () => number }) {}

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  private get every(): number {
    return this.d.newsEveryMs ?? NEWS_EVERY_MS;
  }

  start(): void {
    this.stopPeople ??= this.d.source.people((uids) => this.watch(uids));
  }

  stop(): void {
    this.stopPeople?.();
    this.stopPeople = undefined;
    this.watch([]);
  }

  /** For the status (ops-status.ts): how many have the widget, and the last days since the gateway started, newest first. */
  counts(): { people: number; days: WidgetPushDay[] } {
    return { people: this.persons.size, days: this.days.map((d) => ({ ...d })) };
  }

  private today(): WidgetPushDay {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    if (this.days[0]?.day !== day) {
      this.days.unshift({ day, urgent: 0, news: 0, failed: 0, gone: 0, held: 0, busiest: 0 });
      this.days.length = Math.min(this.days.length, DAYS);
    }
    return this.days[0]!;
  }

  private watch(uids: string[]): void {
    const now = new Set(uids);
    for (const [uid, p] of this.persons) {
      if (now.has(uid)) continue;
      this.persons.delete(uid);
      clearTimeout(p.timer);
      p.stop();
    }
    for (const uid of now) {
      if (this.persons.has(uid)) continue;
      const p: Person = { stop: () => {}, due: 0, left: this.d.burst ?? NEWS_BURST, at: this.now(), urgent: false, tries: 0, day: "", sent: 0 };
      this.persons.set(uid, p);
      p.stop = this.d.source.shown(uid, (s) => this.changed(uid, p, s));
    }
  }

  private changed(uid: string, p: Person, shown: WidgetShown | null): void {
    if (!shown || this.persons.get(uid) !== p) return;
    const before = p.last;
    p.last = shown;
    if (before && before.urgent === shown.urgent && before.news === shown.news) return;
    // The first answer (a new widget, or the gateway started) may be old news: `claim` knows.
    const urgent = !before || before.urgent !== shown.urgent;
    if (urgent) p.urgent = true;
    this.refill(p);
    const settle = this.d.settleMs ?? SETTLE_MS;
    const wait = urgent || p.left >= 1 ? settle : Math.max(settle, (1 - p.left) * this.every);
    if (!urgent && p.left < 1) this.today().held++;
    this.schedule(uid, p, wait);
  }

  private schedule(uid: string, p: Person, wait: number): void {
    const due = this.now() + wait;
    // One is on its way already, no later than this: it takes the latest state along.
    if (p.timer && p.due <= due) return;
    clearTimeout(p.timer);
    p.due = due;
    p.timer = setTimeout(() => {
      p.timer = undefined;
      void this.push(uid, p);
    }, wait);
    p.timer.unref();
  }

  private refill(p: Person): void {
    const now = this.now();
    p.left = Math.min(this.d.burst ?? NEWS_BURST, p.left + (now - p.at) / this.every);
    p.at = now;
  }

  private async push(uid: string, p: Person): Promise<void> {
    const { control, send } = this.d;
    const sentAt = this.now();
    const { urgent } = p;
    p.urgent = false;
    let ok = false;
    try {
      const devices = await control.m(api.widgets.claim, { uid: uid as never, now: sentAt });
      const out = await Promise.all(devices.map((device) => deliver(send, device, { moved: (d) => control.m(api.widgets.setSandbox, d), gone: (token) => control.m(api.widgets.remove, { token }) })));
      this.count(p, urgent, out);
      ok = !out.includes("failed");
      if (!ok) await control.m(api.widgets.release, { uid: uid as never, sentAt });
    } catch (err) {
      ok = false;
      console.warn(`[widgets] couldn't push: ${(err as Error).message}`);
    }
    if (ok) {
      p.tries = 0;
      return;
    }
    if (urgent) p.urgent = true;
    const wait = (this.d.retryMs ?? RETRY_MS)[p.tries++];
    // Out of tries: the next change starts over (the widget also asks by itself now and then).
    if (wait === undefined) p.tries = 0;
    else if (this.persons.get(uid) === p) this.schedule(uid, p, wait);
  }

  private count(p: Person, urgent: boolean, out: PushOutcome[]): void {
    if (!out.length) return;
    const today = this.today();
    for (const o of out) today[o === "sent" ? (urgent ? "urgent" : "news") : o]++;
    if (out.includes("sent")) {
      this.refill(p);
      // An urgent one counts too, but never waits.
      p.left = Math.max(0, p.left - 1);
      p.sent = p.day === today.day ? p.sent + 1 : 1;
      p.day = today.day;
      today.busiest = Math.max(today.busiest, p.sent);
    }
    // In the journal too: the counts start over with the gateway.
    console.log(`[widgets] ${urgent ? "urgent" : "news"} push: ${out.join(", ")} (${p.sent} today for this person)`);
  }
}
