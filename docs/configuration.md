# Configuration

Every setting is an environment variable. With Docker Compose they come from `.env` ([.env.example](../.env.example) has them all), and each service gets only the ones it needs. On a plain VM with systemd, they live in `/etc/brain/*.env` ([ops/README.md](../ops/README.md)).

`node ops/gen-secrets.mjs` prints a fresh set of the gateway's secrets.

## Gateway

The gateway (`gateway/src/server.ts`) and its jobs (`gateway/src/worker/cli.ts`) read the same variables.

| Variable | Default | |
|---|---|---|
| `BRAIN_ORIGIN` | required | Public URL without a trailing slash, e.g. `https://ambient.example.com`. It's also the issuer of every token, so don't change it once people have signed in. |
| `CONVEX_URL` | required | The Convex deployment, e.g. `http://convex:3210` (self-hosted) or `https://<name>.convex.cloud`. |
| `BRAIN_SERVICE_SECRET` | required | At least 32 characters, shared with the Convex functions (set there too: `npx convex env set BRAIN_SERVICE_SECRET`). Every call to Convex carries it. |
| `BRAIN_MASTER_KEY` | required | 32 random bytes, base64. Wraps every user's and team's data key. **Losing it makes stored personal pages unreadable.** |
| `BRAIN_MASTER_KEY_ID` | `mk1` | Label stored with each wrapped key. |
| `BRAIN_SIGNING_JWKS` | required | `{"keys":[…]}` with private ES256 JWKs. The first one signs; the public halves are served at `/oauth/jwks`. To rotate, put a new key first and keep the old one until its tokens have expired. |
| `BRAIN_COOKIE_KEYS` | required | Comma-separated secrets for the sign-in cookies. Rotate by prepending. |
| `BRAIN_ACCESS_TOKEN_TTL` | `3600` | Seconds an OAuth access token lives. |
| `BRAIN_DIRECTORY_TTL_MS` | `60000` | How long membership is cached: a removed member loses access within this. |
| `PORT` | `8080` | |
| `BRAIN_LISTEN_HOST` | `127.0.0.1` | `0.0.0.0` in the Docker image. |
| `BRAIN_TRUST_PROXY` | `loopback` | Which proxies' `X-Forwarded-For` to believe, in Express's [trust proxy](https://expressjs.com/en/guide/behind-proxies.html) syntax. The compose file sets `loopback, uniquelocal`. Every limit per address (sign-in, client registration, failed tokens) goes by the address this yields, so name only proxies that replace `X-Forwarded-For`, and don't put the gateway's own port on the internet: whoever could reach it directly could make up any address. |

**Sign-in from the iPhone and Mac apps:**

| Variable | |
|---|---|
| `BRAIN_APPLE_AUDIENCES` | Comma-separated bundle ids accepted from Sign in with Apple. The compose file defaults to the App Store apps' `si.ambientartifacts.brain`; `none` turns Apple sign-in off. |
| `BRAIN_SIGNIN_NONCE` | `required`: Apple, Microsoft and Google sign-ins must carry a nonce this server issued (`GET /v1/app/sign-in-nonce`), so an ID token the app gave some other server can't be replayed here. Turn it on once every app in use sends one (`BRAIN_MIN_APP_VERSION`); until then tokens without a nonce are taken, one of this server's nonces works once and only while it's valid, and an Apple token with another server's nonce is refused. A Microsoft token from an app before nonces carries the app's own nonce, which can't be told from another server's, so replays from other servers are only shut out once this is `required`. |
| `BRAIN_SIGNUPS` | Who may make an account by signing in from the apps. Unset or `open`: anyone (Ambient Cloud); a server you run yourself outside the compose file should set it, since unset means open (the gateway says so in its log at start). `none` (the compose default): only people added with `admin user add`, matched by the email Apple confirms. Or a list of emails and domains, e.g. `@acme.com,anna@gmail.com`. New Microsoft accounts need `open`: Microsoft doesn't vouch for emails in every tenant. A Google sign-in counts where Google vouches for the email (a Gmail address, or one in the account's Google Workspace domain). |
| `BRAIN_FREE_SEATS` | How many people a team may have for free (Ambient Cloud: `2`). At that size, new invites are refused with a link to book a call and invites already out stop letting people in; `admin team seats <slug> <number>` gives a team more. People already in a larger team stay. Unset: no limit. |
| `BRAIN_ADMIN_CODES` | `true`: the AI-app sign-in page also says the server's admin hands out codes (`admin connect-code`). Set in the compose file. |
| `BRAIN_APPLE_TEAM_ID`, `BRAIN_APPLE_KEY_ID`, `BRAIN_APPLE_PRIVATE_KEY`, `BRAIN_APPLE_CLIENT_ID` | A Sign in with Apple key, to revoke a deleted account's Apple token. The private key is the `.p8` text on one line with `\n` for newlines. |
| `BRAIN_MICROSOFT_CLIENT_IDS` | Microsoft Entra app registration ids for "Continue with Microsoft"; the first is the one the apps use. |
| `BRAIN_GOOGLE_CLIENT_IDS` | Google OAuth client ids (type iOS) for "Continue with Google"; the first is the one the apps use. |
| `BRAIN_GOOGLE_SERVICES_CLIENT_ID`, `BRAIN_GOOGLE_SERVICES_SECRET` | Gmail, Google Calendar, Google Drive and Google Analytics under Connections ([bots.md](bots.md#mcp-connections)): a Google OAuth client of type Web application with the redirect URI `<origin>/v1/mcp/connected`, in a Google Cloud project with the Gmail, Google Calendar, Google Drive and Google Analytics Data APIs and their MCP APIs turned on (Google Analytics asks for `analytics.readonly`). Both or none; one without the other stops the gateway at start. Gmail's permissions are restricted: until Google verifies the app, people see Google's "unverified app" screen and at most 100 can sign in. Unset: those four services aren't offered. |
| `BRAIN_MICROSOFT_SERVICES_CLIENT_ID`, `BRAIN_MICROSOFT_SERVICES_SECRET` | Microsoft 365 (Outlook mail, calendar, OneDrive and SharePoint files) under Connections, through Ambient's own Microsoft 365 server at `<origin>/v1/microsoft/mcp` ([bots.md](bots.md#mcp-connections)): a multi-tenant Entra app (accounts in any organizational directory) of type Web with the redirect URI `<origin>/v1/mcp/connected`, a client secret, and the delegated Microsoft Graph permissions `offline_access`, `User.Read`, `Mail.ReadWrite`, `Mail.Send`, `Calendars.ReadWrite` and `Files.ReadWrite.All`; for Teams chats (a connection of its own, at `<origin>/v1/microsoft/teams/mcp`) also `Chat.Read`, `ChatMessage.Send`, `Team.ReadBasic.All`, `Channel.ReadBasic.All`, `ChannelMessage.Read.All` and `ChannelMessage.Send`, of which Microsoft lets only an admin allow `ChannelMessage.Read.All`: an admin of each company consents once before its people can connect it. It may be the Connect Microsoft 365 app with those added, or an app of its own (which keeps that app's narrow file permission as it is). Companies whose users may not consent to apps themselves need an admin's consent once. Both or none; one without the other stops the gateway at start. Unset: Microsoft 365 and Teams chats aren't offered and their servers aren't mounted. |
| `BRAIN_MICROSOFT_CONNECT_CLIENT_ID`, `BRAIN_MICROSOFT_CONNECT_CERT_FILE`, `BRAIN_MICROSOFT_CONNECT_SECRET` | "Connect Microsoft 365" for team folders: a multi-tenant Entra app of its own (a web app with the redirect URI `<origin>/connect/microsoft/callback`, the application permission `Files.SelectedOperations.Selected` and the default delegated `User.Read`; `Sites.FullControl.All` is asked for at sign-in, not listed on the app), and its credential: a PEM file with the private key and the certificate (readable by the gateway's user), or a client secret. Unset: teams connect their own Entra app. See ops/README.md. |
| `BRAIN_MSTEAMS_BOTS` | A team's bot in Microsoft Teams: a JSON list, one entry per bot: `team` (slug), `tenantId`, `appId` and `secret` of the customer's own single-tenant Entra app behind an Azure Bot whose messaging endpoint is `<origin>/teams/messages`, and optionally `anthropicApiKey` (the team's own), `model` (default `claude-sonnet-5-5`) and `language` (`en`, `de`). The bot answers as the person who asked (matched to their Ambient account by the email Teams gives): without `anthropicApiKey`, through the team's Amb on the team's computer (its Claude plan), one lane per conversation (with no computer, the server's `ANTHROPIC_API_KEY` when `BRAIN_USE_SERVER_KEY=true`; otherwise it says no computer runs the team's Ambient); with it, with Claude over the API and the team's own MCP tools. It takes an owner's click on a correction card as their own correction. The morning report and the cards come from the team's loops, which post with the same app id and secret. Unset: `/teams/messages` answers 401. |
| `BRAIN_AMBIENT_MODEL` | The model Ambient's chat answers with. Default `claude-sonnet-5-5`. |
| `BRAIN_TEAMS_APPS_CLIENT_ID`, `BRAIN_TEAMS_APPS_SECRET`, `BRAIN_TEAMS_APPS_WEBSITE` | Bots' own Microsoft Teams apps ([bots.md](bots.md#microsoft-teams)): Ambient's setup app, a multi-tenant Entra app (Accounts in any organizational directory) of its own, a web app with the redirect URI `<origin>/v1/teams/connected`, the delegated Microsoft Graph permissions `Application.ReadWrite.All`, `AppCatalog.ReadWrite.All`, `User.ReadBasic.All`, `offline_access`, `openid`, `profile` and Azure Service Management `user_impersonation`, and a client secret. `BRAIN_TEAMS_APPS_WEBSITE`: where the Teams apps' privacy and terms links point (`<site>/privacy`, `<site>/terms`; default: the origin). Unset: bots can't go to Teams, `/v1/app/teams` answers 404. |
| `BRAIN_LINQ_API_KEY`, `BRAIN_LINQ_WEBHOOK_SECRET`, `BRAIN_LINQ_NUMBER` | Ambient's iMessage line at [Linq](https://linqapp.com) ([bots.md](bots.md#imessage)): the API key, and the signing secret (`whsec_…`) of a webhook subscription for `message.received`, `poll.vote.added` and `phone_number.status_updated` at `<origin>/v1/hooks/linq?version=2026-02-03` (Linq shows the secret once, when the subscription is created). The key and the secret go together; one without the other stops the gateway at start. `BRAIN_LINQ_NUMBER` is the line's number (`+14155550123`), shown to people so they can text it; unset, the gateway asks Linq for it. `BRAIN_LINQ_ORG_ID`: the line is a **Shared line** (Linq's free tier, made with `linq signup` in Linq's CLI; the org id is `orgId` in `~/.linq/config.json` afterwards). Linq then passes a text on only from numbers on the account's contacts (20 at most), so connecting asks for the person's number and adds it there ([bots.md](bots.md#imessage)). All unset: no iMessage, `/v1/app/imessage` answers 404 and `/v1/hooks/linq` too. |
| `BRAIN_TRANSCRIBE_API_KEY`, `BRAIN_TRANSCRIBE_URL`, `BRAIN_TRANSCRIBE_MODEL` | Speech-to-text for voice memos texted to Ambient ([bots.md](bots.md#imessage)): the key of a service that speaks OpenAI's transcription API (`POST …/audio/transcriptions`), its address (default `https://api.openai.com/v1/audio/transcriptions`; any compatible service or a self-hosted Whisper server works) and the model (default `gpt-4o-transcribe`). The audio of each voice memo is sent there and billed to this key. Unset: voice memos aren't taken, and the person is told so. |
| `BRAIN_GITHUB_APP_ID`, `BRAIN_GITHUB_APP_SLUG`, `BRAIN_GITHUB_APP_KEY_FILE`, `BRAIN_GITHUB_APP_WEBHOOK_SECRET` | Ambient's GitHub App for Connect GitHub ([bots.md](bots.md#connect-github), [self-hosting.md](self-hosting.md#connect-github)): its App ID, its URL name (`github.com/apps/<slug>`), the path to its private key (PEM, readable by the gateway only) and its webhook secret. All four or none; a half-set App stops the gateway at start. Unset: Connect GitHub answers `app: null` and owners' own webhooks keep working. |
| `BRAIN_APNS_KEY_ID`, `BRAIN_APNS_PRIVATE_KEY`, `BRAIN_APNS_TEAM_ID`, `BRAIN_APNS_TOPIC` | An APNs key for push notifications and for keeping the iPhone's Bots widget current. Team id defaults to `BRAIN_APPLE_TEAM_ID`, topic to the first bundle id. |
| `BRAIN_MIN_APP_VERSION`, `BRAIN_APP_UPDATE_URL` | Older apps are asked to update, pointing at this link. |

**Jobs** (work sessions, personal upkeep, repo sync, health):

| Variable | Default | |
|---|---|---|
| `ANTHROPIC_API_KEY` | none | Claude writes notes from work sessions and keeps opted-in personal wikis current. Without it, those jobs skip and say so. |
| `BRAIN_SESSION_MODEL` | `claude-haiku-4-5` | Model for work-session notes. |
| `BRAIN_CONSOLIDATE_MODEL` | `claude-haiku-4-5` | Model for personal upkeep and overviews. |
| `BRAIN_ALERT_WEBHOOK` | none | Slack-compatible incoming webhook for health alerts. |
| `BRAIN_OPS_TOKEN` | none | At least 32 characters. Opens `GET /v1/ops/status` to whoever sends it as a bearer token: the health check's open problems and the gateway's recent warnings and errors, with emails and keys masked. Read-only; for a bot that looks into alerts. `problems` is `null` where the gateway can't read `BRAIN_HEALTH_STATE` (in Docker the health job has its own container). It names teams and people, so treat it as private. |
| `BRAIN_HEALTH_STATE` | `/var/lib/brain-health/state.json` | Which problems are open, so each is posted once. |
| `BRAIN_HEALTH_GATEWAY_URL` | `http://127.0.0.1:$PORT` | Where the health job finds the gateway. |
| `BRAIN_HEALTH_DAILY_AT` | `08:25` | Docker only (`ops/docker/jobs.mjs`): the daily summary, in `TZ`. |

## Team server

`team/src/server.ts` and its nightly job `team/src/cli.ts consolidate`.

| Variable | Default | |
|---|---|---|
| `BRAIN_SERVER_ID` | | A pool server's id: it waits until the gateway assigns it a team (`admin team create`), saves that to `team.json` and restarts as that team's server. |
| `BRAIN_TEAM_ID`, `BRAIN_TEAM_NAME` | | Instead of `BRAIN_SERVER_ID`: a server set up by hand for one team (its Convex id). |
| `BRAIN_PERSONAL_OWNER` | | A person's account id: the server is that person's own brain (their personal wiki on their computer, `/v1/personal/*`, only on their behalf), not a team's. The runner sets it in its personal slot ([architecture.md](architecture.md#a-personal-wiki-on-your-own-computer)). |
| `BRAIN_GATEWAY_ISSUER` | required | The gateway's `BRAIN_ORIGIN`. Only tokens it signed are accepted. |
| `BRAIN_GATEWAY_JWKS` | `$BRAIN_GATEWAY_ISSUER/oauth/jwks` | Where to fetch the gateway's public keys. The compose file uses the internal `http://gateway:8080/oauth/jwks`. |
| `BRAIN_DATA_DIR` | `/srv/brain` (`/data` in Docker) | `wiki/` (the git repo), `raw/` (the server's copy of transcripts, outside git), `out/` (job results), `outbox/` (files waiting for the team's destinations), `team.json`, `remote.json`, `settings.json` (destinations, Microsoft 365 connection). |
| `PORT` | `8090` | |
| `BRAIN_LISTEN_HOST` | `127.0.0.1` | `0.0.0.0` in the Docker image. |
| `ANTHROPIC_API_KEY` | none | For the nightly consolidation. In Docker: `TEAM_ANTHROPIC_API_KEY`, or else `ANTHROPIC_API_KEY`. |
| `BRAIN_TEAM_SECRET` | none | Seals the team repo's access token in `remote.json`, so a backup or copy of the data directory alone holds no usable token. Any long random string (`openssl rand -base64 32`); keep it in the env file, not the data directory. In Docker: `TEAM_SECRET`, which `init.sh` generates. A token saved before it was set is sealed the next time the server starts. |
| `BRAIN_CONSOLIDATE_MODEL` | `claude-haiku-4-5` | |
| `BRAIN_CONSOLIDATE_AT` | `02:00` | Docker only: when the nightly job runs, in `TZ`. |

## Convex functions

| Variable | |
|---|---|
| `BRAIN_SERVICE_SECRET` | The same value as the gateway's. Docker's `setup` service sets it on every start. |
| `BOTS_TOGETHER` | Whether bots ask each other, hand work over and ask people in the team: `on`, `off` (default), or the ids of the bots it's on for, with commas. Counts at once, without a deploy (docs/bots.md, "The switch"). |
| `POSTHOG_KEY` | A PostHog project token, to count what bots do with each other and with people: ids and numbers, no texts or names, and only about bots whose maker shares diagnostics in the app (docs/bots.md, "Watching it"). Not set: nothing is sent. |
| `POSTHOG_HOST` | Where to, default `https://eu.i.posthog.com`. |

## Docker Compose

| Variable | Default | |
|---|---|---|
| `BRAIN_DOMAIN` | | The name Caddy gets a certificate for. |
| `COMPOSE_PROFILES` | `caddy` | Empty: no Caddy, bring your own proxy. Add `dashboard` for Convex's dashboard. |
| `CONVEX_SELF_HOSTED_ADMIN_KEY` | | From `docker compose exec convex ./generate_admin_key.sh`, in single quotes (it contains `\|`). `setup` deploys the functions with it. |
| `TEAM_ANTHROPIC_API_KEY` | `ANTHROPIC_API_KEY` | The team server's own key. |
| `TZ` | `UTC` | For `BRAIN_CONSOLIDATE_AT` and `BRAIN_HEALTH_DAILY_AT`. |
| `GATEWAY_PORT`, `CONVEX_PORT`, `DASHBOARD_PORT` | `8080`, `3210`, `6791` | Published on `127.0.0.1` only. |
| `AMBIENT_IMAGE` | `ambient-platform:local` | Built from the checkout. |
| `CONVEX_BACKEND_IMAGE`, `CONVEX_DASHBOARD_IMAGE` | `ghcr.io/convex/…:latest` | Pin a tag to control upgrades. |
| `CONVEX_INSTANCE_NAME` | `convex-self-hosted` | Also the Postgres database name, with `-` as `_`. |
| `CONVEX_DISABLE_BEACON` | `true` | Convex's anonymous usage ping. |
| `CONVEX_DOCUMENT_RETENTION_DELAY` | `172800` | Seconds Convex keeps old document versions. |

## Routine runner

`runner/install.sh` (or `runner/ambient-runner.mjs setup <code>` by hand) writes `/etc/ambient-runner/runner.env`. Variables there or in the environment override it:

| Variable | Default | |
|---|---|---|
| `AMBIENT_SERVER` | the server it was downloaded from | |
| `AMBIENT_HOST_TOKEN` | set by `setup` | The computer's own token. |
| `AMBIENT_USER` | `ambient` (install.sh), else `root` | The user Ambient's sessions, bots and routines run as (`--user`). |
| `AMBIENT_CLAUDE`, `AMBIENT_CLAUDE_ARGS` | `claude`, `--permission-mode auto` | How Claude Code is started (`setup --claude-args`). |
| `AMBIENT_FOLDER` | `~/ambient-routines` | Where routines run unless they name a folder. |
| `AMBIENT_CLAUDE_CONFIG` | `isolated` | `own`: runs use the user's own Claude Code settings (`~/.claude`) even with a sign-in from Ambient. See [What the setup leaves alone](self-hosting.md#what-the-setup-leaves-alone). |

## Claude Code plugin

`token` and `server` (default `https://mcp.ambientartifacts.si`) under `/plugin` → ambient → configure, or `AMBIENT_TOKEN` and `AMBIENT_SERVER` in the environment. See [integrations/claude-code](../integrations/claude-code).
