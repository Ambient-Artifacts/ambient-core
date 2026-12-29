// The services Ambient offers by name (docs/bots.md, "MCP connections"): each one's own MCP
// server, so connecting it is one tap and a sign-in at the service, with no address to find. An
// entry is here when its server answers over Streamable HTTP and either needs no sign-in, offers
// MCP's OAuth with dynamic client registration and PKCE (checked against each server's public
// metadata, 2026-11-21), or takes a token the person makes at the service (`signIn: "key"`, with
// where to make it: GitHub, 2026-11-23). Services that want an app registered by hand first are
// here only where Ambient has that app (`app`: Google, 2026-12-16, its client set by the server's
// configuration; an entry whose app isn't set up isn't offered). Others of that kind (Asana,
// HubSpot, Slack, Box) aren't here; anything else connects by its address.
//
// The app holds the logos, by `id`; a new entry shows with its initials until the app has one.

export type CatalogCategory = "work" | "customers" | "money" | "build" | "data" | "look-up";

export interface CatalogEntry {
  /** Stable, lowercase: the app's logo and a connection's `catalog` are keyed by it. */
  id: string;
  name: string;
  url: string;
  /** What a bot can do with it, in a few words. */
  about: string;
  category: CatalogCategory;
  /**
   * "oauth": a sign-in at the service's own page; "none": open to anyone; "key": a token the
   * person makes at the service and pastes (`key` says where and what).
   */
  signIn: "oauth" | "none" | "key";
  /** For "key": the page where the token is made, and what to give it, in a sentence. */
  key?: { url: string; help: string };
  /**
   * For "oauth" at a service that registers no clients on the fly: the app Ambient registered
   * there by hand (its client id and secret are the server's configuration, never stored with a
   * connection), and the permissions to ask for, as the service names them.
   */
  app?: RegisteredApp;
  scope?: string;
  /** Goes to a person's own bots and Amb, never to a team's: what's behind it is that person's alone (their chats). */
  personal?: true;
  /** Its tools that act in the person's name, when it has some that need more than the connection. */
  acts?: Acts;
}

/**
 * Tools that do something as the person, where others see it (a chat message). A bot that has the
 * connection doesn't have these until its owner allowed that too, and each call is confirmed by
 * the owner first, whatever the bot says. `preview` is the server's own tool that puts such a call
 * in words (who gets it, the text): asked by the gateway for the confirmation, never given to a bot.
 */
export interface Acts {
  tools: string[];
  preview: string;
}

/** The services where Ambient has an app registered by hand. */
export type RegisteredApp = "google" | "microsoft";

/**
 * Stands for this server's own address in an entry's `url`: a server Ambient runs itself
 * (microsoft-mcp.ts), reached at the gateway's origin.
 */
export const SELF = "https://ambient.self";

export const CATEGORIES: { id: CatalogCategory; name: string }[] = [
  { id: "work", name: "Work and docs" },
  { id: "customers", name: "Customers" },
  { id: "money", name: "Money" },
  { id: "build", name: "Building software" },
  { id: "data", name: "Product data" },
  { id: "look-up", name: "Looking things up" },
];

const e = (id: string, name: string, url: string, about: string, category: CatalogCategory, signIn: "oauth" | "none" = "oauth"): CatalogEntry => ({ id, name, url, about, category, signIn });
/** A service reached with a token the person makes there (its OAuth needs an app registered by hand). */
/** A service whose sign-in takes only an app Ambient registered there by hand, asking for `scope`. */
const r = (id: string, name: string, url: string, about: string, category: CatalogCategory, app: RegisteredApp, scope: string): CatalogEntry => ({ id, name, url, about, category, signIn: "oauth", app, scope });
const k = (id: string, name: string, url: string, about: string, category: CatalogCategory, key: { url: string; help: string }): CatalogEntry => ({ id, name, url, about, category, signIn: "key", key });

/**
 * Services kept in the catalogue but not offered: their sign-in refuses Ambient today, so a person
 * would only meet an error (ops/check-connections.ts, 2026-12-21). Connections made before stay.
 * The script still checks them; an entry leaves this list once its sign-in works again.
 */
export const PAUSED: Record<string, string> = {
  figma: "Figma's sign-in registers only clients it approved; asked 2026-11-27, approvals paused.",
  dropbox: "Dropbox registers only pre-registered MCP partners.",
  intercom: "Intercom's sign-in takes only return addresses on its allowlist; asked 2026-12-21.",
  square: "Square's sign-in takes only return addresses on its allowlist; asked 2026-12-21.",
  vercel: "Vercel's sign-in takes only return addresses it approved; asked 2026-12-21.",
  canva: "Canva's MCP takes only applications it reviewed; applied 2026-12-21.",
  shortcut: "Shortcut's sign-in takes only approved return addresses; asked 2026-12-21.",
  calcom: "Cal.com's sign-in answers 503: its registered clients are at their maximum (reported 2026-12-21).",
};

/**
 * One call that only reads, per service, for the connection check (McpConnections.check): what
 * proves a connection works past its tools, with the account it signed in with. Each was checked
 * against the service's own server or its schema (2026-12-21); a service without one is checked up
 * to its tools. Never a tool that changes anything.
 */
export interface Probe {
  tool: string;
  args: Record<string, unknown>;
}

export const PROBES: Record<string, Probe> = {
  gmail: { tool: "list_labels", args: {} },
  outlook: { tool: "get_me", args: {} },
  teams: { tool: "list_chats", args: { top: 1 } },
  // Property 0: the dimensions and metrics every property has, so no one's property id is needed.
  googleanalytics: { tool: "get_metadata", args: { name: "properties/0/metadata" } },
  notion: { tool: "notion-get-self", args: {} },
  linear: { tool: "list_teams", args: { limit: 1 } },
  github: { tool: "get_me", args: {} },
  context7: { tool: "resolve-library-id", args: { libraryName: "react", query: "hooks" } },
  deepwiki: { tool: "read_wiki_structure", args: { repoName: "modelcontextprotocol/typescript-sdk" } },
};

export const CATALOG: CatalogEntry[] = [
  // Google's own MCP servers (checked 2026-12-16): Google's sign-in, with Ambient's Google app.
  r("gmail", "Gmail", "https://gmailmcp.googleapis.com/mcp/v1", "Read, search, draft and send email", "work", "google", "https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/gmail.settings.basic"),
  r("googlecalendar", "Google Calendar", "https://calendarmcp.googleapis.com/mcp/v1", "Events, calendars and free times", "work", "google", "https://www.googleapis.com/auth/calendar"),
  // Ambient's own server over Microsoft Graph (microsoft-mcp.ts): Microsoft's sign-in, with Ambient's Microsoft app.
  // Its id stays "outlook" (connections and the app's logo are keyed by it); since 2026-12-22 it has files too.
  r("outlook", "Microsoft 365", `${SELF}/v1/microsoft/mcp`, "Outlook mail, calendar, OneDrive and SharePoint files", "work", "microsoft", "offline_access User.Read Mail.ReadWrite Mail.Send Calendars.ReadWrite Files.ReadWrite.All"),
  // Ambient's own server over Graph for the person's own Teams (microsoft-teams-mcp.ts), apart from Microsoft 365:
  // its permissions need an admin's yes in most companies, and mail and files shouldn't wait on that.
  { ...r("teams", "Teams chats", `${SELF}/v1/microsoft/teams/mcp`, "Read your Teams chats, and send as you if you allow it", "work", "microsoft", "offline_access User.Read Chat.Read ChatMessage.Send Team.ReadBasic.All Channel.ReadBasic.All ChannelMessage.Read.All ChannelMessage.Send"), personal: true, acts: { tools: ["send_chat_message", "post_channel_message"], preview: "preview_send" } },
  r("googledrive", "Google Drive", "https://drivemcp.googleapis.com/mcp/v1", "Files, folders and comments", "work", "google", "https://www.googleapis.com/auth/drive"),
  e("notion", "Notion", "https://mcp.notion.com/mcp", "Read, search and write pages and databases", "work"),
  e("atlassian", "Jira and Confluence", "https://mcp.atlassian.com/v1/mcp", "Issues, sprints and wiki pages", "work"),
  e("linear", "Linear", "https://mcp.linear.app/mcp", "Issues, projects and cycles", "work"),
  e("monday", "monday.com", "https://mcp.monday.com/mcp", "Boards, items and updates", "work"),
  e("clickup", "ClickUp", "https://mcp.clickup.com/mcp", "Tasks, lists and docs", "work"),
  e("airtable", "Airtable", "https://mcp.airtable.com/mcp", "Bases, tables and records", "work"),
  e("todoist", "Todoist", "https://ai.todoist.net/mcp", "Tasks and projects", "work"),
  e("shortcut", "Shortcut", "https://mcp.shortcut.com/mcp", "Stories, epics and iterations", "work"),
  e("miro", "Miro", "https://mcp.miro.com/", "Boards and what's on them", "work"),
  e("figma", "Figma", "https://mcp.figma.com/mcp", "Designs, components and comments", "work"),
  e("canva", "Canva", "https://mcp.canva.com/mcp", "Designs and brand templates", "work"),
  e("higgsfield", "Higgsfield", "https://mcp.higgsfield.ai/mcp", "AI images and videos from a prompt", "work"),
  e("dropbox", "Dropbox", "https://mcp.dropbox.com/mcp", "Files and folders", "work"),
  e("granola", "Granola", "https://mcp.granola.ai/mcp", "Meeting notes", "work"),
  e("fireflies", "Fireflies", "https://api.fireflies.ai/mcp", "Meeting transcripts and summaries", "work"),
  e("calcom", "Cal.com", "https://mcp.cal.com/mcp", "Bookings and availability", "work"),
  e("webflow", "Webflow", "https://mcp.webflow.com/mcp", "Sites, pages and CMS items", "work"),
  e("wix", "Wix", "https://mcp.wix.com/mcp", "Sites, content and store data", "work"),

  e("intercom", "Intercom", "https://mcp.intercom.com/mcp", "Conversations and contacts", "customers"),
  e("attio", "Attio", "https://mcp.attio.com/mcp", "People, companies and deals", "customers"),
  e("close", "Close", "https://mcp.close.com/mcp", "Leads, calls and pipeline", "customers"),

  e("stripe", "Stripe", "https://mcp.stripe.com", "Customers, payments and invoices", "money"),
  e("paypal", "PayPal", "https://mcp.paypal.com/mcp", "Payments, invoices and disputes", "money"),
  e("square", "Square", "https://mcp.squareup.com/mcp", "Orders, payments and catalog", "money"),
  e("ramp", "Ramp", "https://ramp-mcp-remote.ramp.com/mcp", "Spend, cards and bills", "money"),
  // RevenueCat's sign-in takes only clients it registered itself (2026-11-27); its server also takes an API v2 secret key (2026-12-21).
  k("revenuecat", "RevenueCat", "https://mcp.revenuecat.ai/mcp", "Subscriptions, revenue and offerings", "money", {
    url: "https://app.revenuecat.com/projects",
    help: "An API v2 secret key (sk_…) from the project's API keys page: read only if it should only look, read and write to change offerings. One key reaches one project.",
  }),

  // GitHub's own MCP server: its OAuth takes no clients registered on the fly, a personal token works.
  k("github", "GitHub", "https://api.githubcopilot.com/mcp/", "Repos, issues and pull requests", "build", {
    url: "https://github.com/settings/personal-access-tokens/new",
    help: "A fine-grained token for the repos it may work on, with Contents, Issues and Pull requests set to read and write (read only if it should only look).",
  }),
  e("sentry", "Sentry", "https://mcp.sentry.dev/mcp", "Errors, issues and releases", "build"),
  e("vercel", "Vercel", "https://mcp.vercel.com", "Projects, deployments and logs", "build"),
  e("netlify", "Netlify", "https://netlify-mcp.netlify.app/mcp", "Sites, deploys and forms", "build"),
  e("gitlab", "GitLab", "https://gitlab.com/api/v4/mcp", "Projects, merge requests and pipelines", "build"),
  e("buildkite", "Buildkite", "https://mcp.buildkite.com/mcp", "Pipelines, builds and logs", "build"),
  e("supabase", "Supabase", "https://mcp.supabase.com/mcp", "Projects, tables and logs", "build"),
  e("neon", "Neon", "https://mcp.neon.tech/mcp", "Postgres projects and branches", "build"),
  e("planetscale", "PlanetScale", "https://mcp.pscale.dev/mcp/planetscale", "Databases, branches and insights", "build"),
  e("cloudflare", "Cloudflare", "https://observability.mcp.cloudflare.com/mcp", "Workers logs and analytics", "build"),
  e("datadog", "Datadog", "https://mcp.datadoghq.com/api/unstable/mcp-server/mcp", "Logs, metrics and monitors", "build"),
  e("grafana", "Grafana", "https://mcp.grafana.com/mcp", "Dashboards, alerts and queries", "build"),
  e("jam", "Jam", "https://mcp.jam.dev/mcp", "Bug reports with their recordings", "build"),
  e("resend", "Resend", "https://mcp.resend.com/mcp", "Emails, domains and audiences", "build"),
  e("apify", "Apify", "https://mcp.apify.com", "Web scrapers and their results", "build"),

  // Google's own Analytics MCP server (checked 2026-12-21): read-only reports, with Ambient's Google app.
  // It lists no properties: a bot is told the property id (properties/123…).
  r("googleanalytics", "Google Analytics", "https://analyticsdata.googleapis.com/mcp/v1", "Traffic, events and conversion reports", "data", "google", "https://www.googleapis.com/auth/analytics.readonly"),
  e("posthog", "PostHog", "https://mcp.posthog.com/mcp", "Events, insights and feature flags", "data"),
  e("mixpanel", "Mixpanel", "https://mcp.mixpanel.com/mcp", "Events, funnels and retention", "data"),
  e("amplitude", "Amplitude", "https://mcp.amplitude.com/mcp", "Charts, cohorts and experiments", "data"),

  e("context7", "Context7", "https://mcp.context7.com/mcp", "Current docs for code libraries", "look-up", "none"),
  e("deepwiki", "DeepWiki", "https://mcp.deepwiki.com/mcp", "Questions about public GitHub repos", "look-up", "none"),
  e("huggingface", "Hugging Face", "https://huggingface.co/mcp", "Models, datasets and papers", "look-up", "none"),
];
