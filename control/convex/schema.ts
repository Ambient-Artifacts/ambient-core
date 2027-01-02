// Brain control plane (MVP). Convex never stores readable note text: personal
// pages arrive already encrypted by the gateway. Only the gateway calls these
// functions (shared service secret); staff operations run via `npx convex run`.
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export const role = v.union(v.literal("owner"), v.literal("admin"), v.literal("member"));
export const teamStatus = v.union(v.literal("active"), v.literal("suspended"), v.literal("canceled"));
export const runStatus = v.union(v.literal("running"), v.literal("succeeded"), v.literal("failed"));
const weekday = v.union(v.literal("mon"), v.literal("tue"), v.literal("wed"), v.literal("thu"), v.literal("fri"), v.literal("sat"), v.literal("sun"));
/** See RoutineSchedule in @brain/spec (the gateway validates before writing). */
export const routineSchedule = v.object({
  every: v.union(v.literal("hour"), v.literal("day"), v.literal("weekday"), v.literal("week"), v.literal("needed")),
  days: v.optional(v.array(weekday)),
  time: v.string(),
  timezone: v.string(),
});

/** See BotSettings in @brain/spec (the gateway validates before writing). */
export const botSettings = v.object({
  face: v.string(),
  /** Its colour for life (BOT_COLORS); absent: picked by its name. */
  color: v.optional(v.string()),
  /** What it wears (BOT_WEAR); absent: nothing. */
  wear: v.optional(v.array(v.string())),
  runtime: v.string(),
  isolation: v.union(v.literal("container"), v.literal("host")),
  /** Absent: every secret of its owner's (a loop from before bots). */
  secrets: v.optional(v.array(v.string())),
  report: v.union(v.literal("news"), v.literal("every_run")),
  /** Absent: the computer's default model. */
  model: v.optional(v.object({ model: v.string(), effort: v.optional(v.string()), fallback: v.optional(v.string()) })),
  /** What Ambient may answer for its owner: never, brain (default), most. */
  delegate: v.optional(v.union(v.literal("never"), v.literal("brain"), v.literal("most"))),
  /** A headless browser in its runs (in its own container); absent: none. */
  browser: v.optional(v.boolean()),
  /** Whether it asks its owner's other bots and they ask it (docs/bots.md, "Bots ask each other"); absent: yes, but not by one that more people may ask. */
  colleagues: v.optional(v.boolean()),
  /** Work it hands to its owner's other bots (docs/bots.md, "Bots hand work over"): "ask" its owner each time, or "auto"; absent: ask. */
  handovers: v.optional(v.union(v.literal("ask"), v.literal("auto"))),
  /** Questions to people in the team (docs/bots.md, "Bots ask people"): "ask" its owner each time, "auto", or "off"; absent: ask. */
  people: v.optional(v.union(v.literal("ask"), v.literal("auto"), v.literal("off"))),
});
/** A model choice: the model, its effort, and a model to fall back to (docs/bots.md). */
export const modelChoice = v.object({ model: v.string(), effort: v.optional(v.string()), fallback: v.optional(v.string()) });
const claudeCredential = v.object({ iv: v.string(), ct: v.string(), by: v.optional(v.string()), at: v.number() });
export const botMessageKind = v.union(v.literal("result"), v.literal("failure"), v.literal("question"), v.literal("answer"), v.literal("message"));

export default defineSchema({
  users: defineTable({
    appleSub: v.optional(v.string()),
    /**
     * Sign in with Microsoft: the account's tenant and object ids ("tid:oid"), stable for one
     * person in one directory (personal Microsoft accounts share one tenant id). Email is never
     * the key: Microsoft lets it change and doesn't always verify it.
     */
    microsoftId: v.optional(v.string()),
    /** Sign in with Google: the account's id ("sub"), stable and never reused. Email isn't the key either. */
    googleSub: v.optional(v.string()),
    /**
     * An account made by a self-hosted server's admin (`admin user add`), for servers without
     * the apps' Apple or Microsoft sign-in: the lowercased email.
     */
    localId: v.optional(v.string()),
    email: v.optional(v.string()),
    name: v.string(),
    disabled: v.optional(v.boolean()),
    /** Bumped on every personal-page write; the gateway's index cache keys on it. */
    personalSeq: v.number(),
    /**
     * Claude keeps the personal wiki's living pages and overview current. Opt-in: absent means
     * the user hasn't been asked yet, and counts as off (note text goes to Anthropic only after
     * the user agreed).
     */
    consolidate: v.optional(v.boolean()),
    /** The morning push of open action items ("waiting on you"): absent means on. */
    digest: v.optional(v.boolean()),
    /**
     * The app writes the notes of personal recordings with Apple's Private Cloud Compute (the
     * transcript goes to Apple's servers for that, and isn't kept there) instead of the model on
     * the device: absent means on.
     */
    pcc: v.optional(v.boolean()),
    /**
     * "Share diagnostics" in the app, on unless turned off there: absent means their app hasn't said
     * yet, and nothing about their bots is sent (lib/helpEvents.ts).
     */
    diagnostics: v.optional(v.boolean()),
    /** The user's local date (YYYY-MM-DD) the last morning push was considered, so it goes once a day. */
    digestSentOn: v.optional(v.string()),
    /** The user deleted their account: everything is refused while their data is removed. */
    deletingAt: v.optional(v.number()),
    /** First time an AI app or token was connected (the app's setup reminder). */
    aiAppConnectedAt: v.optional(v.number()),
    /** When accounts from before that field were checked once for older connections. */
    aiAppCheckedAt: v.optional(v.number()),
    /** Last write that came from the phone; the worker waits until syncing has settled. */
    personalWriteAt: v.optional(v.number()),
    /**
     * Where their personal wiki is when it isn't the encrypted store: a brain on their own computer
     * (docs/design/personal-brain.md). "moving" while it's started and filled; "live" once every
     * page goes there. `storeSeq`: the store's seq it took over. `backupSeq`/`backupAt`: how far
     * the encrypted store has been brought up to date behind it (personal-move.ts, backupBrain).
     */
    personalBrain: v.optional(v.object({ hostId: v.id("routineHosts"), brainId: v.string(), state: v.union(v.literal("moving"), v.literal("live")), since: v.number(), storeSeq: v.optional(v.number()), backupSeq: v.optional(v.number()), backupAt: v.optional(v.number()) })),
    /** Work sessions in these folders or repos go to a team (by slug); the rest stay personal. */
    sessionRules: v.optional(v.array(v.object({ match: v.string(), team: v.string() }))),
    createdAt: v.number(),
  })
    .index("by_appleSub", ["appleSub"])
    .index("by_microsoftId", ["microsoftId"])
    .index("by_googleSub", ["googleSub"])
    .index("by_localId", ["localId"]),

  /**
   * A personal wiki connected to the user's own git repo. The token and the sync state (path →
   * hash of what both sides last agreed on) are encrypted with the user's data key.
   */
  repos: defineTable({
    userId: v.id("users"),
    url: v.string(),
    branch: v.string(),
    tokenIv: v.string(),
    tokenCt: v.string(),
    stateIv: v.optional(v.string()),
    stateCt: v.optional(v.string()),
    status: v.union(v.literal("ok"), v.literal("error")),
    lastSyncAt: v.optional(v.number()),
    lastError: v.optional(v.string()),
    createdAt: v.number(),
  }).index("by_user", ["userId"]),

  /** The personal worker's memory per user: which notes are folded in, how the last run went. */
  personalWork: defineTable({
    userId: v.id("users"),
    /** Note ids already consolidated into living pages. */
    done: v.array(v.string()),
    /** personalSeq after the last run; a newer seq means there is new input. */
    lastSeq: v.number(),
    lastRunAt: v.number(),
    lastStatus: v.string(),
    /** The last run's result (JobResult JSON), for the health check. */
    lastResult: v.optional(v.string()),
    /** Lint counts per run, newest last (kept short), so findings can be compared over time. */
    lintHistory: v.array(v.object({ at: v.number(), counts: v.record(v.string(), v.number()) })),
  }).index("by_user", ["userId"]),

  /** Per-user data key, wrapped (AES-256-GCM) by the gateway's master key. */
  userKeys: defineTable({
    userId: v.id("users"),
    masterKeyId: v.string(),
    wrapped: v.string(),
    createdAt: v.number(),
  }).index("by_user", ["userId"]),

  /**
   * A user's voice fingerprint: the speaker embedding the apps compute on the device from their
   * own recorded voice (numbers, never audio). Sealed with the user's data key (AAD = userId +
   * "voice"). The gateway hands it to the user's devices and to the apps of everyone in their
   * active teams, which match speakers on the device.
   */
  voices: defineTable({
    userId: v.id("users"),
    /** The model that made it (e.g. "fluidaudio-community-1"): only fingerprints of one model compare. */
    model: v.string(),
    iv: v.string(),
    ciphertext: v.string(),
    updatedAt: v.number(),
  }).index("by_user", ["userId"]),

  /** Encrypted personal wiki pages (AES-256-GCM, AAD = userId + path). */
  personalPages: defineTable({
    userId: v.id("users"),
    path: v.string(),
    hash: v.string(),
    iv: v.string(),
    ciphertext: v.string(),
    updated: v.string(),
    seq: v.number(),
    /**
     * Who wrote this version: "server" (Claude upkeep, overview, captures, merges),
     * "device:<id>" (one install of the app), or "phone" (app builds before per-device ids).
     * Every device pulls what the others wrote.
     */
    origin: v.optional(v.string()),
  })
    .index("by_user_path", ["userId", "path"])
    .index("by_user_seq", ["userId", "seq"]),

  /** A deleted personal page, so the user's other devices delete it too. Removed if the path is written again. */
  personalTombstones: defineTable({
    userId: v.id("users"),
    path: v.string(),
    seq: v.number(),
    origin: v.string(),
    at: v.number(),
  })
    .index("by_user_path", ["userId", "path"])
    .index("by_user_seq", ["userId", "seq"]),

  /**
   * Change counters for what the apps show, by key: `team:<teamId>` for a team's wiki (bumped
   * when the gateway delivers to it, and when the health check sees its git head move). A
   * user's personal pages count in `users.personalSeq`, their routines are fingerprinted in
   * `revisions.forUser`. The gateway streams `forUser` to open apps, which fetch only what
   * moved.
   */
  revisions: defineTable({
    key: v.string(),
    rev: v.number(),
    /** The team server's git head the health check last saw (`team:` keys). */
    head: v.optional(v.string()),
    updatedAt: v.number(),
  }).index("by_key", ["key"]),

  teams: defineTable({
    slug: v.string(),
    name: v.string(),
    status: teamStatus,
    /** Base URL of the team server, e.g. https://t-acme.fleet.example.com */
    serverUrl: v.optional(v.string()),
    /**
     * The company's Microsoft 365 tenant, once an admin connected it with Ambient's own Microsoft
     * app. The gateway gets tokens for this tenant only and hands them to this team's server.
     */
    microsoftTenantId: v.optional(v.string()),
    /**
     * How many people the team may have, set by us once they pay (`admin team seats`). Absent: the
     * server's free size (BRAIN_FREE_SEATS), or no limit where that isn't set.
     */
    seats: v.optional(v.number()),
    /** Its last member deleted their account: its rows are going (users.purgeBatch), nothing new is kept. */
    deletingAt: v.optional(v.number()),
    createdAt: v.number(),
  }).index("by_slug", ["slug"]),

  /**
   * Team servers ready for a team: provisioned and registered by us (ops/pool-add), claimed by
   * a team created in the app. `serverId` is also in the server's own config; the gateway's
   * claim is addressed to it.
   */
  /**
   * Work sessions uploaded by an agent integration (Claude Code), waiting to be summarized.
   * Holds the cut-down transcript sealed with the user's data key; deleted once the note exists.
   */
  sessionInbox: defineTable({
    userId: v.id("users"),
    sessionId: v.string(),
    iv: v.string(),
    ciphertext: v.string(),
    receivedAt: v.number(),
    attempts: v.number(),
    lastError: v.optional(v.string()),
    /** A worker holds the row until then; 0 when free. */
    leaseUntil: v.number(),
  })
    .index("by_user_session", ["userId", "sessionId"])
    .index("by_lease", ["leaseUntil"]),

  /**
   * One row per work-session note: where it is in the personal wiki, and its way to a team.
   * A share waits (`pending`, the note sealed) until `shareDueAt` so the user can keep it personal.
   */
  sessionNotes: defineTable({
    userId: v.id("users"),
    sessionId: v.string(),
    noteId: v.string(),
    /** Personal wiki path; empty for work logged on a team-only connection. */
    path: v.string(),
    title: v.string(),
    tool: v.string(),
    /** Hash of the cut-down text the note was written from: an unchanged block isn't summarized again. */
    contentHash: v.optional(v.string()),
    teamId: v.optional(v.id("teams")),
    share: v.optional(v.union(v.literal("pending"), v.literal("delivered"), v.literal("kept"))),
    shareDueAt: v.optional(v.number()),
    shareIv: v.optional(v.string()),
    shareCiphertext: v.optional(v.string()),
    shareAttempts: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_user_session", ["userId", "sessionId"])
    .index("by_user", ["userId", "updatedAt"])
    .index("by_share_due", ["share", "shareDueAt"]),

  teamServers: defineTable({
    serverId: v.string(),
    url: v.string(),
    status: v.union(v.literal("free"), v.literal("claimed")),
    /** Stays after the team is deleted, until the server is erased and taken down (teams.retiredServers). */
    teamId: v.optional(v.id("teams")),
    /** When it erased a deleted team's data. */
    erasedAt: v.optional(v.number()),
    createdAt: v.number(),
  })
    .index("by_status", ["status", "createdAt"])
    .index("by_server", ["serverId"]),

  members: defineTable({
    teamId: v.id("teams"),
    userId: v.id("users"),
    role,
    /** The member's page in the team wiki, e.g. people/anna-mueller */
    peopleSlug: v.string(),
    joinedAt: v.number(),
    /**
     * They agreed that their personal space (the upkeep of their own brain) runs on the team's
     * computer while they have none of their own; whoever runs it can see what runs there.
     */
    personalOnTeamComputer: v.optional(v.boolean()),
  })
    .index("by_team", ["teamId"])
    .index("by_user", ["userId"])
    .index("by_team_user", ["teamId", "userId"]),

  invites: defineTable({
    teamId: v.id("teams"),
    codeHash: v.string(),
    role,
    usesLeft: v.number(),
    expiresAt: v.number(),
    createdAt: v.number(),
    /** Who made it (from the app): it stops working once they no longer manage the team. */
    createdBy: v.optional(v.id("users")),
  })
    .index("by_code", ["codeHash"])
    .index("by_team", ["teamId"]),

  /**
   * Who an owner or admin took out of a team, and when: an invite made before that can't bring them
   * back. Also who left on their own (`at` 0, nothing to hold against them), for their people page.
   */
  removals: defineTable({
    teamId: v.id("teams"),
    userId: v.id("users"),
    at: v.number(),
    /** Their people page in the team wiki: never handed to someone else who joins. */
    peopleSlug: v.optional(v.string()),
  }).index("by_team_user", ["teamId", "userId"]),

  /** One-time codes the app shows so a user can approve an AI app (OAuth login). */
  pairingCodes: defineTable({
    userId: v.id("users"),
    codeHash: v.string(),
    expiresAt: v.number(),
    usedAt: v.optional(v.number()),
  })
    .index("by_code", ["codeHash"])
    .index("by_user", ["userId"]),

  /**
   * Where a user's push notifications go: one row per app install, by its APNs device token.
   * The app registers it at every launch while signed in and takes it back when signing out;
   * Apple refusing it (the app was deleted) removes it too. A token signed in to another account
   * moves to that account.
   */
  pushDevices: defineTable({
    userId: v.id("users"),
    token: v.string(),
    /** Builds run from Xcode get their tokens from APNs' sandbox; TestFlight and the App Store from production. */
    sandbox: v.boolean(),
    platform: v.union(v.literal("ios"), v.literal("macos")),
    /** The install's time zone (IANA, e.g. Europe/Vienna): morning pushes go out in its morning. */
    timeZone: v.optional(v.string()),
    updatedAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_token", ["token"]),

  /**
   * Where the Bots widget's reloads go (widgets.ts): WidgetKit's own token, one per device with the
   * widget. Apart from `pushDevices`: a notification sent to it would be refused.
   */
  widgetDevices: defineTable({
    userId: v.id("users"),
    token: v.string(),
    sandbox: v.boolean(),
    updatedAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_token", ["token"])
    .index("by_updated", ["updatedAt"]),

  /** What a person's widget was last told to show (widgets.ts, `shownTo`): one row per person. */
  widgetReloads: defineTable({
    userId: v.id("users"),
    urgent: v.string(),
    news: v.string(),
    sentAt: v.number(),
  }).index("by_user", ["userId"]),

  /**
   * The apps' own refresh tokens (hashed), until 2026-10-13. No longer written or read: the apps
   * sign in through the OAuth server now (its tokens live in `oauth`). Kept so the rows left
   * here still match a schema; drop the table once they're deleted.
   */
  appSessions: defineTable({
    userId: v.id("users"),
    tokenHash: v.string(),
    /** The token before `tokenHash`, accepted once more for a short while after a swap. */
    prevHash: v.optional(v.string()),
    rotatedAt: v.optional(v.number()),
    deviceName: v.string(),
    expiresAt: v.number(),
    revokedAt: v.optional(v.number()),
    createdAt: v.number(),
  })
    .index("by_token", ["tokenHash"])
    .index("by_prev", ["prevHash"])
    .index("by_user", ["userId"]),

  /** Personal access tokens for MCP clients without OAuth (hashed). */
  pats: defineTable({
    userId: v.id("users"),
    hash: v.string(),
    scopes: v.array(v.string()),
    resourceKind: v.union(v.literal("personal"), v.literal("team")),
    teamId: v.optional(v.id("teams")),
    label: v.string(),
    /** Who it was made for when that's Ambient itself ("ambient-chat": Amb's session on a computer); absent: a person's token. */
    client: v.optional(v.string()),
    createdAt: v.number(),
    expiresAt: v.optional(v.number()),
    revokedAt: v.optional(v.number()),
  })
    .index("by_hash", ["hash"])
    .index("by_user", ["userId"]),

  /**
   * A computer that runs routines: Linux with systemd and Claude Code, set up with a one-time
   * code (`ambient-runner setup <code>`). A user's own computer runs their personal routines;
   * a team's server (teamId) runs the team's. Only hashes are stored.
   */
  routineHosts: defineTable({
    /** The user whose computer it is; absent on a team's server. */
    userId: v.optional(v.id("users")),
    teamId: v.optional(v.id("teams")),
    /**
     * On a team's own computer: the person who runs it (who connected it; absent on rows from
     * before). While they're in the team it is their computer too: their personal space runs there
     * (docs/bots.md, "Every computer has a person"). Its stored keys stay sealed with the team's.
     */
    runBy: v.optional(v.id("users")),
    /**
     * On a team's own computer that was a person's until they deleted their account and left it to
     * the team: a computer connected for the team takes the bots before it, and the team's owner and
     * admins may remove it.
     */
    handedOver: v.optional(v.boolean()),
    name: v.string(),
    /** The one-time setup code, until it's used or expires. */
    codeHash: v.optional(v.string()),
    codeExpiresAt: v.optional(v.number()),
    /** The computer's own token, once set up. */
    tokenHash: v.optional(v.string()),
    info: v.optional(
      v.object({
        hostname: v.string(),
        os: v.string(),
        runner: v.string(),
        claude: v.string(),
        /** Codex's version on the computer, and how it's signed in there (runner 0.9.0 on). */
        codex: v.optional(v.string()),
        codexLogin: v.optional(v.union(v.literal("chatgpt"), v.literal("api_key"), v.literal("none"))),
        /** Its person's own brain there: its version, and whether it answers (runner 0.21.0 on). */
        personalBrain: v.optional(v.object({ version: v.string(), ok: v.boolean() })),
      }),
    ),
    lastSeenAt: v.optional(v.number()),
    /**
     * How its runs and Ambient sign in to Claude (docs/bots.md): a stored plan token or API key,
     * sealed with the owner's data key, and which one is used. Absent: the computer's own sign-in.
     */
    claude: v.optional(
      v.object({
        use: v.union(v.literal("plan"), v.literal("key"), v.literal("computer")),
        plan: v.optional(claudeCredential),
        key: v.optional(claudeCredential),
      }),
    ),
    /**
     * How its Codex bots sign in to OpenAI (docs/bots.md, "Codex next to Claude Code"): "plan" is
     * the computer's own Codex sign-in (a ChatGPT plan, signed in there with a device code); "key"
     * a stored OpenAI API key, sealed with the owner's data key. Absent: "plan".
     */
    openai: v.optional(v.object({ use: v.union(v.literal("plan"), v.literal("key")), key: v.optional(claudeCredential) })),
    /** The default model for its runs and Ambient there; absent: Claude Code's own. */
    model: v.optional(modelChoice),
    /** What Ambient may do there: standard (its tools), admin (root after an approval), full (root). */
    access: v.optional(v.union(v.literal("standard"), v.literal("admin"), v.literal("full"))),
    /**
     * Its Claude account hit a usage limit (docs/bots.md, "When Claude's limit is reached"): until
     * then its Claude runs don't start, and those asked for start once it's over.
     */
    claudeHeldUntil: v.optional(v.number()),
    /** Root commands approved with "Always" (exact command lines). */
    allowed: v.optional(v.array(v.string())),
    createdAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_team", ["teamId"])
    .index("by_code", ["codeHash"])
    .index("by_token", ["tokenHash"]),

  /**
   * A prompt Claude Code runs on a schedule: a personal one on one of the user's computers, a
   * team's (teamId) on the team's server. The prompt is sealed with the user's or the team's
   * data key; the computer gets it through the gateway.
   */
  routines: defineTable({
    /** Who made it; for a personal routine also whose it is. */
    userId: v.id("users"),
    teamId: v.optional(v.id("teams")),
    name: v.string(),
    promptIv: v.string(),
    promptCt: v.string(),
    schedule: routineSchedule,
    hostId: v.optional(v.id("routineHosts")),
    /** Working folder on the computer; the runner's own folder when absent. */
    folder: v.optional(v.string()),
    enabled: v.boolean(),
    /**
     * Only its owner may turn it on (in the app): an AI app made it, changed what it runs or where,
     * or set a secret its runs get. Cleared when the owner turns it on. Without it, an AI app may
     * turn a paused routine back on: it runs nothing the owner hasn't already approved.
     */
    approvalNeeded: v.optional(v.boolean()),
    /** "Run now": the computer starts a run within a minute and clears it. */
    runRequestedAt: v.optional(v.number()),
    /** Display name of whoever pressed "Run now" (looked up at request time). */
    runRequestedBy: v.optional(v.string()),
    /** Where it was last created or changed: "app" or "mcp" plus the client. */
    source: v.string(),
    /** `heldUntil`: the run stopped at the computer's Claude limit, and runs again once it's over. */
    lastRun: v.optional(v.object({ status: runStatus, startedAt: v.number(), finishedAt: v.optional(v.number()), heldUntil: v.optional(v.number()) })),
    /** When its owner was last sent a push about a failed run (finishRun keeps it to news). */
    failureNoticeAt: v.optional(v.number()),
    /** A bot: a loop with a face, a thread and a runtime (docs/bots.md). Absent on plain loops. */
    bot: v.optional(botSettings),
    /** The bot's question nobody has answered yet. */
    openQuestionId: v.optional(v.id("botMessages")),
    /** An answer or message the next run starts with (the run resumes `lastSessionId`). */
    pendingMessageId: v.optional(v.id("botMessages")),
    /** The runtime's session of the last run, to continue a conversation. */
    lastSessionId: v.optional(v.string()),
    /** Hash of the last result that reached the thread (report "news" skips a repeat). */
    lastResultHash: v.optional(v.string()),
    /** When someone last read the bot's thread: a result after it is news ("done"), docs/bots.md. */
    seenAt: v.optional(v.number()),
    /** Its next wake-up (botWakes), kept by the wake-up mutations; absent with none booked. */
    nextWakeAt: v.optional(v.number()),
    /** Another bot's question waits for it (botAsks): its computer starts a run that answers it when nothing of its own is due. */
    askRequestedAt: v.optional(v.number()),
    /** Another bot's work waits for it, its owner said yes (botHandovers): its computer starts a run with it when nothing of its own is due. */
    handedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_team", ["teamId"])
    .index("by_host", ["hostId"]),

  /** One run of a routine. The summary (Claude's last message, or the error) is sealed. */
  routineRuns: defineTable({
    routineId: v.id("routines"),
    userId: v.id("users"),
    hostId: v.id("routineHosts"),
    trigger: v.union(v.literal("schedule"), v.literal("manual")),
    status: runStatus,
    /** Display name of whoever pressed "Run now" (null for scheduled runs). */
    startedByName: v.optional(v.string()),
    startedAt: v.number(),
    finishedAt: v.optional(v.number()),
    exitCode: v.optional(v.number()),
    summaryIv: v.optional(v.string()),
    summaryCt: v.optional(v.string()),
    costUsd: v.optional(v.number()),
    turns: v.optional(v.number()),
    sessionId: v.optional(v.string()),
    /** A bot's run: the hash of its run token (asks the owner while the run is going). */
    runTokenHash: v.optional(v.string()),
    /**
     * When its runner last said it's still going (runner 0.22.0 on, every minute). A run that stops
     * saying so was cut off with its computer (docs/bots.md, "A run its computer lost").
     */
    aliveAt: v.optional(v.number()),
    /** The thread message it started with, to start again with when it's held. */
    messageId: v.optional(v.id("botMessages")),
    /** It stopped at the computer's Claude limit, until then (docs/bots.md, "When Claude's limit is reached"). */
    heldUntil: v.optional(v.number()),
    /** It answers another bot's question, and does nothing else (docs/bots.md, "Bots ask each other"). */
    askId: v.optional(v.id("botAsks")),
    /** An answering run: the bot's lastRun from before it, put back when it ends (it isn't the bot's own work). */
    lastRunBefore: v.optional(v.object({ status: runStatus, startedAt: v.number(), finishedAt: v.optional(v.number()), heldUntil: v.optional(v.number()) })),
    /** A run that starts with another bot's answer goes on with the work that asked: that work's first run (asks.ts counts by it). */
    chain: v.optional(v.string()),
    /** It works on something another bot handed over (docs/bots.md, "Bots hand work over"). */
    handoverId: v.optional(v.id("botHandovers")),
  })
    .index("by_routine", ["routineId", "startedAt"])
    .index("by_run_token", ["runTokenHash"])
    .index("by_status_alive", ["status", "aliveAt"]),

  /**
   * A bot's thread: its results, questions and failures, and what people wrote to it. The text
   * (with a question's choices) is sealed with the owner's data key, like the routine's prompt.
   */
  botMessages: defineTable({
    routineId: v.id("routines"),
    teamId: v.optional(v.id("teams")),
    /** ambient: Ambient answered for the bot's owner (docs/bots.md, "Decisions"). */
    role: v.union(v.literal("bot"), v.literal("user"), v.literal("ambient")),
    kind: botMessageKind,
    iv: v.string(),
    ct: v.string(),
    runId: v.optional(v.id("routineRuns")),
    /** Who wrote it (user messages). */
    authorId: v.optional(v.id("users")),
    authorName: v.optional(v.string()),
    /** Questions: when they were answered, and by which message. */
    answeredAt: v.optional(v.number()),
    answerId: v.optional(v.id("botMessages")),
    /** An answer to an older question than the open one: that question (shown as an inline reply). */
    replyTo: v.optional(v.id("botMessages")),
    /** Part of an exchange between two bots: the question. */
    askId: v.optional(v.id("botAsks")),
    /** Work one bot hands to another: the task in the one's thread, how it went in the other's. */
    handoverId: v.optional(v.id("botHandovers")),
    /** What a person it asked said: that question. */
    personAskId: v.optional(v.id("botPersonAsks")),
    /** In the asked bot's thread: another bot's question and the answer to it, or the work it handed over. Shown there, but not the bot's own news and nothing its other runs act on. */
    aside: v.optional(v.boolean()),
    createdAt: v.number(),
  }).index("by_routine", ["routineId", "createdAt"]),

  /**
   * GitHub Apps besides the one in the gateway's config (docs/bots.md, "GitHub Apps"): the
   * template roles' apps (Ambient Builder, Reviewer, Wiki keeper), and a bot's own. Made through
   * GitHub's manifest flow; the private key and the webhook secret are sealed with the gateway's
   * master key (the gateway alone opens them).
   */
  githubApps: defineTable({
    /** "builder", "reviewer" or "wiki_keeper" for a role's app; its slug for a bot's own. */
    key: v.string(),
    role: v.union(v.literal("builder"), v.literal("reviewer"), v.literal("wiki_keeper"), v.literal("bot")),
    slug: v.string(),
    appId: v.string(),
    name: v.string(),
    /** The GitHub account (organization or user) it belongs to. */
    account: v.string(),
    /** Its webhook's path part: /v1/hooks/github-app/<hookId>. */
    hookId: v.string(),
    /** A bot's own app: whose bot. */
    routineId: v.optional(v.id("routines")),
    keyIv: v.string(),
    keyCt: v.string(),
    secretIv: v.string(),
    secretCt: v.string(),
    createdAt: v.number(),
  })
    .index("by_key", ["key"])
    .index("by_hook", ["hookId"])
    .index("by_routine", ["routineId"]),

  /**
   * When each person last read a team bot's thread (a group chat: one person reading doesn't make
   * it read for the others). A personal bot keeps `routines.seenAt`.
   */
  botReads: defineTable({
    routineId: v.id("routines"),
    userId: v.id("users"),
    at: v.number(),
  })
    .index("by_routine_user", ["routineId", "userId"])
    .index("by_user", ["userId"]),

  /**
   * A wake-up a bot booked for itself (docs/bots.md, "Wake-ups"): at `at` its thread gets the
   * note (role user, author "Wake-up") and a run starts with it. The note is sealed with the
   * owner's data key, like the thread.
   */
  botWakes: defineTable({
    routineId: v.id("routines"),
    teamId: v.optional(v.id("teams")),
    at: v.number(),
    iv: v.string(),
    ct: v.string(),
    status: v.union(v.literal("pending"), v.literal("fired"), v.literal("cancelled")),
    /** The run that booked it; absent when its owner booked it (the app, MCP). */
    runId: v.optional(v.id("routineRuns")),
    /** Who cancelled it: the bot, or its owner's name. */
    cancelledBy: v.optional(v.string()),
    firedAt: v.optional(v.number()),
    createdAt: v.number(),
  })
    .index("by_routine", ["routineId", "status", "at"])
    .index("by_due", ["status", "at"]),

  /**
   * One bot's question to another bot of the same owner (docs/bots.md, "Bots ask each other").
   * The question and the answer are messages in the asked bot's thread, sealed there.
   */
  botAsks: defineTable({
    fromId: v.id("routines"),
    toId: v.id("routines"),
    /** The run that asked, and the one that answers. */
    fromRunId: v.id("routineRuns"),
    runId: v.optional(v.id("routineRuns")),
    /** The work it was asked for: the first run of it (routineRuns.chain). */
    chain: v.string(),
    /** The question's hash: the same one asked again while it waits isn't a second one. */
    hash: v.string(),
    status: v.union(v.literal("queued"), v.literal("running"), v.literal("answered"), v.literal("failed"), v.literal("expired")),
    questionId: v.optional(v.id("botMessages")),
    answerId: v.optional(v.id("botMessages")),
    /** The conversation it was asked in, sealed with the owner's data key: the answer goes back there. */
    placeIv: v.optional(v.string()),
    placeCt: v.optional(v.string()),
    /** The run that waits for the answer itself, and until when. */
    waitingRunId: v.optional(v.id("routineRuns")),
    waitingUntil: v.optional(v.number()),
    /** Over, and the bot that asked hasn't heard yet; absent before and after. */
    undelivered: v.optional(v.literal(true)),
    deliveredAt: v.optional(v.number()),
    finishedAt: v.optional(v.number()),
    /** What the bot that asked said about the answer (rate_answer), once. */
    helped: v.optional(v.union(v.literal("yes"), v.literal("partly"), v.literal("no"))),
    createdAt: v.number(),
    expiresAt: v.number(),
  })
    .index("by_from", ["fromId", "createdAt"])
    .index("by_to", ["toId", "status", "createdAt"])
    .index("by_chain", ["chain"])
    .index("by_status", ["status", "expiresAt"])
    .index("by_undelivered", ["undelivered"]),

  /**
   * Work one bot proposes to hand to another of the same owner (docs/bots.md, "Bots hand work
   * over"): given when the owner says yes to the question it's asked with, or at once when they
   * set the bot to. The task as they
   * read it, and how it went, are sealed with the owner's data key.
   */
  botHandovers: defineTable({
    fromId: v.id("routines"),
    toId: v.id("routines"),
    /** The run that proposed it, and the newest one that works on it. */
    fromRunId: v.id("routineRuns"),
    runId: v.optional(v.id("routineRuns")),
    chain: v.string(),
    hash: v.string(),
    /** Given without asking: the bot's owner set it to (botSettings.handovers). */
    auto: v.optional(v.boolean()),
    status: v.union(v.literal("proposed"), v.literal("declined"), v.literal("answered"), v.literal("given"), v.literal("running"), v.literal("done"), v.literal("failed"), v.literal("expired")),
    /** The question to the owner, in the thread of the bot that proposes. */
    questionId: v.optional(v.id("botMessages")),
    /** The task in the other bot's thread, once given. */
    messageId: v.optional(v.id("botMessages")),
    iv: v.string(),
    ct: v.string(),
    resultIv: v.optional(v.string()),
    resultCt: v.optional(v.string()),
    /** The conversation it was proposed in: how it went goes back there. */
    placeIv: v.optional(v.string()),
    placeCt: v.optional(v.string()),
    undelivered: v.optional(v.literal(true)),
    deliveredAt: v.optional(v.number()),
    finishedAt: v.optional(v.number()),
    createdAt: v.number(),
    expiresAt: v.number(),
  })
    .index("by_from", ["fromId", "createdAt"])
    .index("by_to", ["toId", "status", "createdAt"])
    .index("by_question", ["questionId"])
    .index("by_status", ["status", "expiresAt"])
    .index("by_undelivered", ["undelivered"]),

  /**
   * A bot's question to a person in its owner's team (docs/bots.md, "Bots ask people"). `proposed`
   * until its owner says yes to it, `approved` until it's with the person as a decision of theirs.
   * The question and the answer are sealed with the bot's owner's data key.
   */
  botPersonAsks: defineTable({
    fromId: v.id("routines"),
    toUid: v.id("users"),
    fromRunId: v.id("routineRuns"),
    chain: v.string(),
    hash: v.string(),
    /** Asked without its owner's yes: they set the bot to (botSettings.people). */
    auto: v.optional(v.boolean()),
    /** changed: its owner answered with something else than yes or no; dismissed: the person said "Not now". */
    status: v.union(v.literal("proposed"), v.literal("declined"), v.literal("changed"), v.literal("approved"), v.literal("sent"), v.literal("answered"), v.literal("dismissed"), v.literal("expired"), v.literal("failed")),
    /** The question to the owner, in the bot's thread. */
    questionId: v.optional(v.id("botMessages")),
    decisionId: v.optional(v.id("decisions")),
    iv: v.string(),
    ct: v.string(),
    /** The conversation the bot was in (a Slack thread): the answer goes on there. */
    placeIv: v.optional(v.string()),
    placeCt: v.optional(v.string()),
    answerIv: v.optional(v.string()),
    answerCt: v.optional(v.string()),
    undelivered: v.optional(v.boolean()),
    createdAt: v.number(),
    sentAt: v.optional(v.number()),
    expiresAt: v.number(),
    finishedAt: v.optional(v.number()),
    deliveredAt: v.optional(v.number()),
    /** What the bot that asked said about the answer (rate_answer), once. */
    helped: v.optional(v.union(v.literal("yes"), v.literal("partly"), v.literal("no"))),
  })
    .index("by_from", ["fromId", "createdAt"])
    .index("by_to", ["toUid", "sentAt"])
    .index("by_question", ["questionId"])
    .index("by_status", ["status", "expiresAt"])
    .index("by_undelivered", ["undelivered"]),

  /**
   * A root command Ambient asked to run on a computer, waiting for the person who asked (or who
   * may change the computer) to allow it. The command and why are sealed with the computer's
   * owner's key.
   */
  approvals: defineTable({
    hostId: v.id("routineHosts"),
    uid: v.id("users"),
    iv: v.string(),
    ct: v.string(),
    status: v.union(v.literal("pending"), v.literal("approved"), v.literal("denied"), v.literal("expired")),
    decision: v.optional(v.union(v.literal("once"), v.literal("session"), v.literal("always"), v.literal("deny"))),
    decidedAt: v.optional(v.number()),
    createdAt: v.number(),
    expiresAt: v.number(),
  })
    .index("by_user", ["uid", "createdAt"])
    .index("by_host", ["hostId", "createdAt"]),

  /** A person's chat with Ambient (the master bot), sealed with their own data key. */
  /**
   * A file sent with a message (Ambient's chat, a bot's thread), so it shows there again: sealed
   * with its owner's key and kept in Convex file storage (`storageId`), its name and type sealed
   * here (`metaIv`/`metaCt`). A personal one has `userId`, a team bot's thread's `teamId`;
   * `routineId` says it's a bot's thread's, none: Ambient's chat. Goes with the chat's history
   * (forgetChat), the bot (routines.remove) and the account.
   */
  // Amb's turns in flight (turns.ts): picked up again after a gateway restart.
  turns: defineTable({
    kind: v.string(),
    ownerKind: v.union(v.literal("user"), v.literal("team")),
    ownerId: v.string(),
    iv: v.string(),
    ct: v.string(),
    attempts: v.number(),
    createdAt: v.number(),
  })
    .index("by_created", ["createdAt"])
    .index("by_owner", ["ownerKind", "ownerId"]),

  // A lane's Claude Code session, backed up sealed (sessionBackups.ts): one per lane.
  sessionBackups: defineTable({
    ownerKind: v.union(v.literal("user"), v.literal("team")),
    ownerId: v.string(),
    lane: v.string(),
    session: v.string(),
    storageId: v.id("_storage"),
    iv: v.string(),
    size: v.number(),
    updatedAt: v.number(),
  }).index("by_lane", ["ownerKind", "ownerId", "lane"]),

  attachments: defineTable({
    userId: v.optional(v.id("users")),
    teamId: v.optional(v.id("teams")),
    routineId: v.optional(v.id("routines")),
    storageId: v.id("_storage"),
    iv: v.string(),
    metaIv: v.string(),
    metaCt: v.string(),
    size: v.number(),
    createdAt: v.number(),
  })
    .index("by_user", ["userId", "routineId", "createdAt"])
    .index("by_routine", ["routineId"]),

  ambientChat: defineTable({
    userId: v.id("users"),
    role: v.union(v.literal("user"), v.literal("ambient")),
    iv: v.string(),
    ct: v.string(),
    /** A decision this message brings to the person (shown as a card). */
    decisionId: v.optional(v.id("decisions")),
    createdAt: v.number(),
  }).index("by_user", ["userId", "createdAt"]),

  /**
   * Something only the person decides: a bot's question Ambient didn't answer itself, or Ambient's
   * own (docs/bots.md, "Decisions"). Question, options and Ambient's suggestion are sealed with the
   * person's key; so is the answer.
   */
  decisions: defineTable({
    userId: v.id("users"),
    routineId: v.optional(v.id("routines")),
    questionId: v.optional(v.id("botMessages")),
    /** A question from a teammate's or the team's bot (docs/bots.md, "Bots ask people"): the answer goes to that bot. */
    personAskId: v.optional(v.id("botPersonAsks")),
    iv: v.string(),
    ct: v.string(),
    status: v.union(v.literal("open"), v.literal("answered"), v.literal("expired")),
    answerIv: v.optional(v.string()),
    answerCt: v.optional(v.string()),
    answeredBy: v.optional(v.string()),
    via: v.optional(v.string()),
    answeredAt: v.optional(v.number()),
    urgent: v.boolean(),
    createdAt: v.number(),
  })
    .index("by_user", ["userId", "status", "createdAt"])
    .index("by_question", ["questionId"]),

  /** Ambient's heartbeat for a person: when it last looked, what it already told them, how often today. */
  ambientState: defineTable({
    userId: v.id("users"),
    lastBeatAt: v.number(),
    day: v.string(),
    sentToday: v.number(),
    seen: v.array(v.string()),
    /** "New chat": the app shows the chat from here; older messages stay findable (docs/bots.md, "History"). */
    chatClearedAt: v.optional(v.number()),
    /** When the person last opened the chat in the app: Ambient's messages after it are unread. */
    chatSeenAt: v.optional(v.number()),
    /** The day (Vienna) Amb last went through the day to keep its memory. */
    memoryDay: v.optional(v.string()),
  }).index("by_user", ["userId"]),

  /**
   * Small sealed files with a version per change, for a person or a team: a bot's folder
   * (AGENTS.md history, skills, memory.md), its handoffs, Amb's memory. Generic on purpose: a new
   * kind of file needs no schema change and so no Convex deploy (docs/bots.md, "A bot's folder").
   * The gateway seals the content (and why) with the owner's key and decides who may read and
   * write; these functions only keep the versions.
   */
  records: defineTable({
    ownerKind: v.union(v.literal("user"), v.literal("team")),
    ownerId: v.string(),
    kind: v.string(),
    key: v.string(),
    version: v.number(),
    /** Only the newest version of a key is latest. */
    latest: v.boolean(),
    iv: v.string(),
    ct: v.string(),
    size: v.number(),
    byKind: v.union(v.literal("user"), v.literal("bot"), v.literal("amb")),
    byName: v.optional(v.string()),
    deleted: v.optional(v.boolean()),
    createdAt: v.number(),
  })
    .index("by_key", ["ownerKind", "ownerId", "kind", "key", "version"])
    .index("by_latest", ["ownerKind", "ownerId", "kind", "latest", "key"]),

  /**
   * Values a routine's runs get as environment variables (a GitHub token, say), per user or per
   * team. Sealed with the owner's data key; never shown again after they're set.
   */
  routineSecrets: defineTable({
    userId: v.optional(v.id("users")),
    teamId: v.optional(v.id("teams")),
    name: v.string(),
    valueIv: v.string(),
    valueCt: v.string(),
    updatedBy: v.id("users"),
    updatedAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_team", ["teamId"]),

  /** Per-team data key (for team routines and their secrets), wrapped by the gateway's master key. */
  teamKeys: defineTable({
    teamId: v.id("teams"),
    masterKeyId: v.string(),
    wrapped: v.string(),
    createdAt: v.number(),
  }).index("by_team", ["teamId"]),

  /**
   * oidc-provider storage (sessions, grants, codes, refresh tokens, clients). The gateway seals
   * `payload` with a key derived from the master key and stores `key`, `uid` and `userCode` as
   * HMACs ("h1:…"): codes, refresh tokens and session ids are bearer secrets, so the database
   * holds nothing usable. Rows from before that carry the raw id and a plain JSON payload until
   * they expire. `accountId`, `clientId` and `consumedAt` are copied out of the payload for the
   * few things Convex decides itself.
   */
  oauth: defineTable({
    model: v.string(),
    key: v.string(),
    payload: v.string(),
    expiresAt: v.number(),
    grantId: v.optional(v.string()),
    uid: v.optional(v.string()),
    userCode: v.optional(v.string()),
    accountId: v.optional(v.string()),
    clientId: v.optional(v.string()),
    consumedAt: v.optional(v.number()),
  })
    .index("by_model_key", ["model", "key"])
    .index("by_model_uid", ["model", "uid"])
    .index("by_model_userCode", ["model", "userCode"])
    .index("by_model_account", ["model", "accountId"])
    .index("by_model_client", ["model", "clientId"])
    .index("by_grant", ["grantId"])
    .index("by_expires", ["expiresAt"]),
});
