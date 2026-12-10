// An Ambient team's bot in Microsoft Teams: the part that has to answer right away.
//
//   Teams ──activity──▶ handle()
//     a click on a card        ──▶ is the question still open, and is this its owner? (fixed code)
//                                  ──▶ the owner's own correction note, the same as suggest_correction
//     a message in a chat, or  ──▶ the team's own computer (its Claude plan), as the team's Amb
//     an @mention in a channel     in a channel answers (bots/team-amb.ts): teamTurn
//                                  ──▶ or, with the bot's own anthropicApiKey, Claude over the API
//                                     with the team's Ambient tools as the person who asked (ask.ts)
//
// What happens on a schedule (the morning report, telling owners that a correction waits for
// them) is the team's own loops: they send the cards this bot then takes the clicks for.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { answer, type Turn } from "./ask.ts";
import type { Activity, BotClient, Member } from "./botframework.ts";
import type { MsTeamsBotConfig } from "./config.ts";
import { CORRECTION_TEXT, correctionChoice, type CorrectionChoice, type Decided, type TeamCorrections } from "../channels/teams-corrections.ts";

export interface TeamMemberAccount {
  uid: string;
  name: string;
  email: string | null;
}

export interface BotDeps {
  config: MsTeamsBotConfig;
  client: BotClient;
  /** The Ambient team's members with their sign-in email. */
  accounts: () => Promise<TeamMemberAccount[]>;
  /** The team's id in Ambient, for `uid` (undefined: not in the team). */
  teamId: (uid: string) => Promise<string | undefined>;
  /** The team's MCP server for `uid` (team scope, as /t/<team>/mcp gives it). */
  mcp: (uid: string) => Promise<McpServer | undefined>;
  /** An owner's click on a correction card (channels/teams-corrections.ts). */
  corrections: TeamCorrections;
  /**
   * A question as the team's Amb answers it in a channel: on the team's computer, signed in with
   * the team's Claude plan; the server's key only where the operator pays. Used unless the bot has
   * its own anthropicApiKey. `noComputer`: neither, so nothing could answer.
   */
  teamTurn?: (asker: { uid: string; name: string }, conversation: string, question: string) => Promise<{ text: string; noComputer?: boolean }>;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  log?: (msg: string) => void;
}

const T = {
  en: {
    hello: "Hi! I'm the team's brain. Ask me anything about what's in the wiki, here with @mention or in a direct chat. I also post a short report each workday morning and message a page's owner when a correction waits for them.",
    noAccount: "I couldn't find your Ambient account (by your email). Ask your team's admin to invite you to Ambient.",
    noComputer: "I can't answer questions yet: no computer runs this team's Ambient. An owner or admin of the team connects one in the Ambient app (the team's page, Computers), or asks Ambient's support to.",
    failed: "That didn't work just now. Please try again in a few minutes.",
    empty: "I couldn't find an answer to that in the wiki.",
  },
  de: {
    hello: "Hallo! Ich bin das Brain des Teams. Frag mich alles, was im Wiki steht, hier mit @Erwähnung oder im Chat mit mir. Jeden Werktag am Morgen schreibe ich hier einen kurzen Bericht, und wartet eine Korrektur auf den Owner einer Seite, schreibe ich ihm direkt.",
    noAccount: "Ich habe dein Ambient-Konto (über deine E-Mail) nicht gefunden. Bitte den Admin deines Teams, dich zu Ambient einzuladen.",
    noComputer: "Fragen kann ich noch nicht beantworten: Für dieses Team läuft noch kein Computer mit Ambient. Ein Owner oder Admin des Teams verbindet einen in der Ambient-App (Seite des Teams, Computer) oder fragt dafür den Ambient-Support.",
    failed: "Das hat gerade nicht geklappt. Bitte versuch es in ein paar Minuten noch einmal.",
    empty: "Dazu habe ich im Wiki nichts gefunden.",
  },
};

/** "<at>Bot</at> hallo" → "hallo"; Teams sends channel messages as HTML. */
export function plainText(text: string | undefined): string {
  return (text ?? "")
    .replace(/<at>[^<]*<\/at>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s+/g, "\n")
    .trim();
}

const HISTORY_TURNS = 8;
const HISTORY_MS = 2 * 3600_000;

export class MsTeamsBot {
  private readonly t: (typeof T)["en"];
  /** The last turns per conversation, so a follow-up question has its context (kept in memory only). */
  private history = new Map<string, { at: number; turns: Turn[] }>();

  constructor(private d: BotDeps) {
    this.t = T[d.config.language];
  }

  get appId(): string {
    return this.d.config.appId;
  }

  private log(msg: string): void {
    (this.d.log ?? ((m) => console.log(`[msteams ${this.d.config.team}] ${m}`)))(msg);
  }

  /** Whether an activity is for this bot and from its tenant. */
  accepts(a: Activity): boolean {
    const tenant = a.channelData?.tenant?.id ?? a.conversation.tenantId;
    return a.recipient.id === `28:${this.appId}` && tenant === this.d.config.tenantId;
  }

  async handle(a: Activity): Promise<void> {
    if (a.type === "conversationUpdate") {
      if (a.membersAdded?.some((m) => m.id === a.recipient.id)) this.log(`installed: ${this.where(a)}`);
      return;
    }
    if (a.type !== "message") return;
    const choice = correctionChoice(a.value);
    if (choice) return this.choice(a, choice);
    const text = plainText(a.text);
    const inChannel = a.conversation.conversationType === "channel";
    if (inChannel && (!text || /^(hallo|hello|hi|hey)[!. ]*$/i.test(text))) {
      // The loops need these ids to post the morning report here (the team's pipeline variables).
      this.log(`greeted in a channel: ${this.where(a)}`);
      await this.d.client.send(a.serviceUrl, a.conversation.id, { text: this.t.hello });
      return;
    }
    if (!text) return;
    await this.ask(a, text);
  }

  private where(a: Activity): string {
    const channel = a.conversation.id.split(";")[0];
    return `serviceUrl=${a.serviceUrl} team=${a.channelData?.team?.id ?? "-"} channel=${a.conversation.conversationType === "channel" ? channel : "-"}`;
  }

  /** The person behind an activity: their Teams profile (with email) and their Ambient account. */
  private async who(a: Activity): Promise<{ member?: Member; account?: TeamMemberAccount }> {
    const member = await this.d.client.member(a.serviceUrl, a.conversation.id, a.from.id).catch((err) => {
      this.log(`member lookup: ${(err as Error).message}`);
      return undefined;
    });
    const emails = [member?.email, member?.userPrincipalName].filter((e): e is string => !!e).map((e) => e.toLowerCase());
    const accounts = await this.d.accounts();
    const account = accounts.find((x) => x.email && emails.includes(x.email.toLowerCase()));
    return { member, account };
  }

  private async ask(a: Activity, question: string): Promise<void> {
    const { member, account } = await this.who(a);
    if (!account) {
      await this.d.client.send(a.serviceUrl, a.conversation.id, { text: this.t.noAccount });
      return;
    }
    const ownKey = this.d.config.anthropicApiKey;
    if (!ownKey && this.d.teamTurn) return this.askTeam(a, { uid: account.uid, name: member?.name ?? account.name }, question);
    const apiKey = ownKey ?? this.d.apiKey;
    if (!apiKey) {
      await this.d.client.send(a.serviceUrl, a.conversation.id, { text: this.t.noComputer });
      return;
    }
    const server = await this.d.mcp(account.uid);
    if (!server) {
      await this.d.client.send(a.serviceUrl, a.conversation.id, { text: this.t.failed });
      return;
    }
    await this.d.client.typing(a.serviceUrl, a.conversation.id).catch(() => undefined);
    const key = a.conversation.id;
    const past = this.history.get(key);
    const history = past && Date.now() - past.at < HISTORY_MS ? past.turns : [];
    let reply: string;
    try {
      reply = await answer({
        server,
        apiKey,
        model: this.d.config.model,
        language: this.d.config.language,
        name: member?.name ?? account.name,
        history,
        question,
        fetchImpl: this.d.fetchImpl,
      });
    } catch (err) {
      this.log(`answer failed: ${(err as Error).message}`);
      await this.d.client.send(a.serviceUrl, a.conversation.id, { text: this.t.failed });
      return;
    }
    const text = reply || this.t.empty;
    this.history.set(key, { at: Date.now(), turns: [...history, { role: "user" as const, text: question }, { role: "assistant" as const, text }].slice(-HISTORY_TURNS) });
    if (this.history.size > 500) this.history.delete(this.history.keys().next().value!);
    await this.d.client.send(a.serviceUrl, a.conversation.id, { text, textFormat: "markdown" });
  }

  /** The team's Amb answers, in its lane for this conversation (it keeps the turns itself). */
  private async askTeam(a: Activity, asker: { uid: string; name: string }, question: string): Promise<void> {
    await this.d.client.typing(a.serviceUrl, a.conversation.id).catch(() => undefined);
    let out: { text: string; noComputer?: boolean };
    try {
      out = await this.d.teamTurn!(asker, `msteams:${a.conversation.id}`, question);
    } catch (err) {
      this.log(`answer failed: ${(err as Error).message}`);
      await this.d.client.send(a.serviceUrl, a.conversation.id, { text: this.t.failed });
      return;
    }
    if (out.noComputer) {
      this.log(`no computer for the team: ${this.where(a)}`);
      await this.d.client.send(a.serviceUrl, a.conversation.id, { text: this.t.noComputer });
      return;
    }
    await this.d.client.send(a.serviceUrl, a.conversation.id, { text: out.text.trim() || this.t.empty, textFormat: "markdown" });
  }

  private async choice(a: Activity, c: CorrectionChoice): Promise<void> {
    const t = CORRECTION_TEXT[this.d.config.language];
    const reply = async (text: string) => {
      // Replace the card the click came from, so it can't be clicked twice.
      if (a.replyToId) await this.d.client.update(a.serviceUrl, a.conversation.id, a.replyToId, { text }).catch(() => this.d.client.send(a.serviceUrl, a.conversation.id, { text }));
      else await this.d.client.send(a.serviceUrl, a.conversation.id, { text });
    };
    const { member, account } = await this.who(a);
    const teamId = account && (await this.d.teamId(account.uid));
    if (!account || !teamId) {
      await this.d.client.send(a.serviceUrl, a.conversation.id, { text: this.t.noAccount });
      return;
    }
    let decided: Decided;
    try {
      decided = await this.d.corrections.decide(teamId, account, [member?.name ?? "", a.from.name ?? ""], c);
    } catch (err) {
      this.log(`correction failed: ${(err as Error).message}`);
      await this.d.client.send(a.serviceUrl, a.conversation.id, { text: t.failed });
      return;
    }
    if (decided.outcome === "gone") return reply(t.gone);
    if (decided.outcome === "not_owner") {
      await this.d.client.send(a.serviceUrl, a.conversation.id, { text: t.notOwner(decided.owner) });
      return;
    }
    this.log(`${account.name} answered ${c.corrector}'s correction of ${c.date} on ${c.ref}: ${c.ambient}`);
    await reply(c.ambient === "accept" ? t.accepted(c) : t.kept(c));
  }
}
