// The admin CLI of a self-hosted server: accounts, AI-app sign-in codes, tokens, teams and team
// servers, without the iPhone or Mac app. Runs next to the gateway with the gateway's env:
//   node --import tsx gateway/src/admin-cli.ts user add you@example.com --name "You"
// (in Docker: `docker compose exec gateway admin …`). Everything goes through the same
// services the app API uses, so the rules (scopes, team servers, encryption) are the same.
import { createHash } from "node:crypto";
import { BOT_COLORS, BOT_SHAPES, slugify } from "@brain/spec";
import { BotFolder } from "./bots/folder.ts";
import { HasContent } from "@brain/wiki";
import { Pairing } from "./auth/pairing.ts";
import { PatService } from "./auth/pats.ts";
import type { GatewayConfig } from "./config.ts";
import { api, type Control } from "./control.ts";
import { Directory } from "./directory.ts";
import { PersonalStore } from "./personal.ts";
import { PersonalRepos } from "./repos/personal.ts";
import { Revisions } from "./revisions.ts";
import { RoutineKeys } from "./routines/keys.ts";
import { RoutineService } from "./routines/service.ts";
import { TeamLink } from "./teams.ts";
import { gatewayRelay, relayingFetch, type Relay } from "./relay.ts";
import { moveBack, MoveError, moveStatus, moveToBrain } from "./personal-move.ts";
import { CodeHasher } from "./auth/codes.ts";

export const ADMIN_USAGE = `Usage: admin <command>

Accounts
  user add <email> [--name <name>] [--upkeep]
      Create an account (or rename it). --upkeep lets Claude keep the personal wiki current.
  list
      Accounts, teams and team servers.

Connecting AI apps and tools
  connect-code <email>
      A code to type on the sign-in page when an AI app connects to <origin>/mcp (5 minutes).
  token <email> [--team <slug>] [--claude-code] [--label <label>]
      A personal access token, shown once. --claude-code adds sending work sessions (the plugin).
      --team makes a team-only token (it never reads personal notes).
  token list <email>
      The user's tokens: id, label, what they reach, when they were made.
  token revoke <email> <token-id>
      Revoke one of them (it stops working at once).
  computer-code <email> [--name <name>]
      Connect a computer that runs the user's routines (30 minutes).

Teams
  team create <name> --owner <email>
      A team, on a free team server from the pool.
  team add <slug> <email> [--role member|admin|owner]
      Put someone in a team, or change their role.
  team remove <slug> <email>
      Take someone out of a team (their access ends within a minute).
  team seats <slug> [<number>|free]
      How many people the team may have, once they pay. free: back to the free size
      (BRAIN_FREE_SEATS). Without a number: what it is now. Nobody already in it is taken out.
  share <email> <folder-or-repo> <team-slug>
      Send the user's work sessions from that folder or repo (e.g. ~/git/acme-*) to the team.
  server add <server-id> <url>
      Put a team server in the pool (the Docker setup does this for its own).

GitHub
  github-app new <builder|reviewer|wiki_keeper> --account <org-or-user> [--name <name>]
      A link to make a template role's GitHub App, each its own GitHub user with just its role's
      access. Open it, tap Create on GitHub: done. Names are unique across GitHub: by default
      "Ambient Reviewer (<account>)"; --name sets it.

Wikis in your own git repo (https; the access token comes on stdin, e.g. < token.txt)
  repo <email> <url> [--existing]
      Keep the user's personal wiki in step with their repo (synced every 15 minutes). A repo
      with a wiki of its own outside wiki/ is read from its top level.
  repo layout <email> top
      Read an already connected personal repo from its top level; Ambient's files move to .ambient/.
  personal brain <user> [--computer <id>] [--wait <seconds>]
      Move the user's personal wiki to a brain on their own computer (docs/design/personal-brain.md);
      run again to carry on. --status: where it is; --back: back to the encrypted store.
  team repo <slug> <url> [--existing] [--read-only]
      Keep the team wiki in step with the team's repo (pushed after every change), or with
      --read-only follow a repo another tool keeps (never written).
      A repo with files of its own needs --existing: run without it first to see what's there.
  team ignore <slug> [<path>...] [--clear]
      Folders and files of the team's repo that aren't knowledge (templates, scripts, a README):
      they stay out of the brain. Without paths: what's left out now. --clear: nothing is.

Bots
  bots adopt-loops <email> [--team <slug>] [--dry-run]
      With bots, every loop is a bot: turn the person's plain loops (or, with --team, the team's,
      as that person, who must own or admin it) into bots that run exactly as before: on the
      computer itself, with all of the owner's keys, reporting news. Safe to run again.

Work sessions
  sessions retry
      Work sessions that ran out of attempts (an outage, a key out of credit) are summarized
      again, each on its person's computer.

Personal pages
  pages seal <email or id> | --all
      Encrypt the paths (file names) of a person's pages stored before paths were encrypted, or
      everyone's. Accounts made since have none. Nothing changes in the apps. Can be stopped and
      run again. A gateway from before this can't read a wiki once its paths are encrypted.
`;

export class AdminError extends Error {}

export interface AdminDeps {
  config: GatewayConfig;
  control: Control;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** A secret piped in (a repo's access token), so it stays out of argv and shell history. */
  readSecret?: () => Promise<string>;
  /** How a person's computer is reached (relay.ts); default: the gateway's internal relay route. */
  relay?: Relay;
}

type Flags = Record<string, string | true>;
/** Flags that stand alone; every other flag takes a value. */
const SWITCHES = ["upkeep", "claude-code", "help", "existing", "read-only", "clear", "dry-run", "back", "status", "all"];

/** A face and colour for a loop that becomes a bot, picked from its id: the same every run. */
export function adoptedLook(id: string): { face: (typeof BOT_SHAPES)[number]; color: (typeof BOT_COLORS)[number] } {
  const h = createHash("sha256").update(id).digest();
  return { face: BOT_SHAPES[h[0]! % BOT_SHAPES.length]!, color: BOT_COLORS[h[1]! % BOT_COLORS.length]! };
}

function parse(args: string[]): { words: string[]; flags: Flags } {
  const words: string[] = [];
  const flags: Flags = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("--")) {
      words.push(a);
      continue;
    }
    const key = a.slice(2);
    if (SWITCHES.includes(key)) {
      flags[key] = true;
      continue;
    }
    const next = args[i + 1];
    // A forgotten value must not quietly change what's made (`token x --team` is no personal token).
    if (next === undefined || next.startsWith("--")) throw new AdminError(`--${key} needs a value.\n\n${ADMIN_USAGE}`);
    flags[key] = next;
    i++;
  }
  return { words, flags };
}

const text = (flags: Flags, key: string): string | undefined => (typeof flags[key] === "string" ? (flags[key] as string) : undefined);

function need(value: string | undefined, what: string): string {
  if (!value) throw new AdminError(`${what} is missing.\n\n${ADMIN_USAGE}`);
  return value;
}

/** Runs one admin command and returns what to print. Throws AdminError for the user's mistakes. */
export async function runAdmin(args: string[], d: AdminDeps): Promise<string> {
  const { words, flags } = parse(args);
  const [cmd, sub] = words;
  const now = d.now ?? Date.now;
  const origin = d.config.origin;

  const findUser = async (ref: string | undefined) => {
    const out = await d.control.q(api.admin.findUser, { ref: need(ref, "The user's email") });
    if (out.matches > 1) throw new AdminError(`${out.matches} accounts have the email ${ref}. Use the user id from \`admin list\`.`);
    // Only Apple's and admin-entered emails identify an account (control/convex/admin.ts, lookup).
    if (!out.user) throw new AdminError(`No account for ${ref}. Accounts that signed in with Microsoft or Google are found by their id (admin list), not by email. To make one: admin user add ${ref}`);
    return out.user;
  };

  if (cmd === "user" && sub === "add") {
    const email = need(words[2], "The email");
    const out = await d.control.m(api.admin.upsertLocalUser, { email, name: text(flags, "name"), now: now() });
    if (!out.ok) throw new AdminError(`"${email}" isn't an email address.`);
    if (flags.upkeep) await d.control.m(api.users.setPrefs, { uid: out.user.uid, consolidate: true });
    return `${out.created ? "Created" : "Updated"} ${out.user.name} <${out.user.email}> (${out.user.uid})${flags.upkeep ? ", Claude upkeep on" : ""}.`;
  }

  if (cmd === "list" || (cmd === "user" && sub === "list")) {
    const o = await d.control.q(api.admin.overview, {});
    const lines = [`Accounts (${o.users.length})`];
    for (const u of o.users) lines.push(`  ${u.uid}  ${u.name} <${u.email ?? "no email"}>  ${u.signIn}${u.upkeep ? ", upkeep" : ""}${u.disabled ? ", disabled" : ""}`);
    lines.push(`Teams (${o.teams.length})`);
    for (const t of o.teams) lines.push(`  ${t.slug}  ${t.name}  ${t.status}, ${t.members} member(s)${t.seats !== null ? ` of ${t.seats} seats` : ""}, ${t.serverUrl ?? "no server"}`);
    lines.push(`Team servers (${o.servers.length})`);
    for (const s of o.servers) lines.push(`  ${s.serverId}  ${s.url}  ${s.status}`);
    return lines.join("\n");
  }

  if (cmd === "connect-code") {
    const u = await findUser(sub);
    const { code, expiresAt } = await new Pairing(d.control, new CodeHasher(d.config.masterKey)).create(u.uid);
    return [
      `Sign-in code for ${u.name}: ${code.slice(0, 4)}-${code.slice(4)}  (until ${new Date(expiresAt).toISOString()}, works once)`,
      `Add ${origin}/mcp as a connector in the AI app (Claude: Settings → Connectors → Add custom connector) and type the code when it asks.`,
    ].join("\n");
  }

  if (cmd === "token" && sub === "list") {
    const u = await findUser(words[2]);
    const tokens = await new PatService(d.control).list(u.uid);
    if (!tokens.length) return `${u.name} has no tokens.`;
    return tokens
      .map((t) => `${t.id}  ${t.label}  ${t.resourceKind === "team" ? `team ${t.teamId}` : "personal"} (${t.scopes.join(" ")})  made ${new Date(t.createdAt).toISOString().slice(0, 10)}`)
      .join("\n");
  }

  if (cmd === "token" && sub === "revoke") {
    const u = await findUser(words[2]);
    const id = need(words[3], "The token's id (from `admin token list`)");
    if (!(await new PatService(d.control).revoke(u.uid, id))) throw new AdminError(`${u.name} has no live token ${id}.`);
    return `Revoked ${id}. It stops working at once.`;
  }

  if (cmd === "token") {
    const u = await findUser(sub);
    const pats = new PatService(d.control);
    const label = text(flags, "label") ?? (flags["claude-code"] ? "Claude Code" : "Admin CLI");
    const slug = text(flags, "team");
    let made: { token: string };
    if (slug) {
      const team = (await new Directory(d.control, 0).teamsOf(u.uid)).find((t) => t.slug === slug);
      if (!team) throw new AdminError(`${u.name} isn't in a team "${slug}". Add them with: admin team add ${slug} ${u.email ?? u.uid}`);
      made = await pats.create({ uid: u.uid, scopes: ["team:read", "team:write"], resource: { kind: "team", teamId: team.id }, label });
    } else {
      const scopes = ["personal:read", "personal:write", "team:read", ...(flags["claude-code"] ? ["sessions:write"] : [])];
      made = await pats.create({ uid: u.uid, scopes, resource: { kind: "personal" }, label });
    }
    await d.control.m(api.users.markAppConnected, { uid: u.uid, now: now() });
    return [
      made.token,
      `Shown once. Send it as "Authorization: Bearer <token>" to ${origin}${slug ? `/t/${slug}` : ""}/mcp.`,
    ].join("\n");
  }

  // Work sessions that ran out of attempts (an outage, a key out of credit) get them back.
  if (cmd === "sessions" && sub === "retry") {
    const n = await d.control.m(api.sessions.unstick, { now: Date.now() });
    return n ? `${n} work session(s) will be summarized again, each on its person's computer.` : "No work session had run out of attempts.";
  }

  if (cmd === "pages" && sub === "seal") {
    const people = flags.all === true ? (await d.control.q(api.admin.overview, {})).users : [await findUser(words[2])];
    const personal = new PersonalStore(d.control, d.config.masterKey);
    const lines: string[] = [];
    let failed = 0;
    for (const u of people) {
      try {
        lines.push(`  ${u.uid}  ${await personal.sealPaths(String(u.uid))} path(s) encrypted`);
      } catch (err) {
        failed++;
        lines.push(`  ${u.uid}  failed: ${(err as Error).message}`);
      }
    }
    if (failed) throw new AdminError([`${failed} of ${people.length} account(s) failed; run it again.`, ...lines].join("\n"));
    return [`${people.length} account(s) have no readable path left.`, ...lines].join("\n");
  }

  // Loops become bots (docs/bots.md, "Loops are bots"): each keeps how it runs today.
  if (cmd === "bots" && sub === "adopt-loops") {
    const u = await findUser(words[2]);
    const slug = text(flags, "team");
    const dry = flags["dry-run"] === true;
    const personal = new PersonalStore(d.control, d.config.masterKey);
    const keys = new RoutineKeys({ control: d.control, personal, master: d.config.masterKey });
    const folder = new BotFolder({ control: d.control, keys });
    const routines = new RoutineService({ control: d.control, keys, codes: new CodeHasher(d.config.masterKey), origin, folder });
    const teams = await new Directory(d.control, 0).teamsOf(u.uid);
    if (slug && !teams.some((t) => t.slug === slug)) throw new AdminError(`${u.name} isn't in a team "${slug}".`);
    const actor = { uid: u.uid, teams, personal: true, canWritePersonal: true, canWriteTeams: true };
    const all = (await routines.list(actor)).routines.filter((r) => (slug ? r.team?.slug === slug : r.team === null));
    const loops = all.filter((r) => r.bot === null);
    if (!loops.length) return `${slug ? `The team "${slug}"` : u.name} has no plain loops left (${all.length} bot(s)).`;
    const owner = slug ? `team ${slug}` : u.name;
    const lines: string[] = [];
    for (const r of loops) {
      const where = r.team ? `${r.team.name}'s server` : r.computer ? r.computer.name : null;
      if (!where) {
        lines.push(`  skipped: "${r.name}" (${owner}): no computer, so it never runs; pick one in the app first.`);
        continue;
      }
      if (dry) {
        lines.push(`  would become a bot: "${r.name}" (${owner}), on ${where}, on the computer itself, all of the owner's keys, news only${r.enabled ? "" : ", paused"}.`);
        continue;
      }
      const look = adoptedLook(r.id);
      try {
        await routines.update(actor, r.id, { bot: { ...look, runtime: "claude-code", isolation: "host", secrets: null, report: "news" } }, "admin:adopt-loops");
        // Its prompt is its AGENTS.md: the first version, so later changes can be undone to it.
        const teamId = slug ? teams.find((t) => t.slug === slug)!.id : null;
        await folder.recordAgents(teamId ? { kind: "team", teamId } : { kind: "user", uid: u.uid }, r.id, r.prompt, null, { kind: "user", name: null }, "was a loop");
        lines.push(`  now a bot: "${r.name}" (${owner}), on ${where}.`);
      } catch (err) {
        lines.push(`  not changed: "${r.name}" (${owner}): ${(err as Error).message}`);
      }
    }
    return [`${dry ? "Dry run, nothing changed" : "Loops to bots"} for ${owner}:`, ...lines].join("\n");
  }

  if (cmd === "computer-code") {
    const u = await findUser(sub);
    const personal = new PersonalStore(d.control, d.config.masterKey);
    const routines = new RoutineService({
      control: d.control,
      keys: new RoutineKeys({ control: d.control, personal, master: d.config.masterKey }),
      codes: new CodeHasher(d.config.masterKey),
      origin,
    });
    const teams = await new Directory(d.control, 0).teamsOf(u.uid);
    const out = await routines.addComputer({ uid: u.uid, teams, personal: true, canWritePersonal: true, canWriteTeams: true }, text(flags, "name") ?? "Server");
    return [`Setup code for ${u.name}'s computer "${out.computer.name}", valid 30 minutes. On that computer (Linux with systemd), as root:`, out.commands].join("\n");
  }

  if (cmd === "team" && sub === "create") {
    const name = need(words[2], "The team's name");
    const owner = await findUser(need(text(flags, "owner"), "--owner <email>"));
    const made = await d.control.m(api.teams.createOwned, {
      uid: owner.uid,
      name,
      peopleSlug: `people/${slugify(owner.name) || "member"}`,
      now: now(),
      pool: true,
    });
    if (!made.ok || !made.server) {
      if (!made.ok && made.error === "one_team") throw new AdminError(`${owner.name} is in ${(made as { team?: string }).team ?? "a team"} already, and a person is in one team.`);
      if (!made.ok && made.error !== "no_server") throw new AdminError("Give the team a name.");
      throw new AdminError("No free team server. Start one and add it with: admin server add <server-id> <url>");
    }
    const link = new TeamLink(origin, d.config.signingKeys[0]!, d.fetchImpl, (team) => new Revisions(d.control).teamChanged(team.id));
    try {
      await link.claim(made.server, { id: made.team.id, name: made.team.name });
    } catch (err) {
      await d.control.m(api.teams.abandonCreate, { teamId: made.team.id as never });
      throw new AdminError(`The team server ${made.server.serverId} (${made.server.url}) didn't take the team: ${(err as Error).message}`);
    }
    const ready = await link.ready(made.server.url);
    return [
      `Created team "${made.team.name}" (slug ${made.team.slug}) on ${made.server.serverId}, owned by ${owner.name}.`,
      ready ? `Its server is up.` : `Its server is restarting as the team's; give it a few seconds.`,
      `Team MCP URL: ${origin}/t/${made.team.slug}/mcp`,
    ].join("\n");
  }

  if (cmd === "team" && sub === "seats") {
    const slug = need(words[2], "The team's slug");
    const want = words[3];
    if (want !== undefined) {
      if (want !== "free" && !/^[1-9]\d{0,3}$/.test(want)) throw new AdminError("Seats are a whole number from 1, or free.");
      const out = await d.control.m(api.admin.setSeats, { slug, seats: want === "free" ? null : Number(want) });
      if (!out.ok) throw new AdminError(`There's no team "${slug}".`);
    }
    const team = (await d.control.q(api.admin.overview, {})).teams.find((t) => t.slug === slug && t.status !== "canceled");
    if (!team) throw new AdminError(`There's no team "${slug}".`);
    const size = team.seats !== null ? `${team.seats} seats` : d.config.freeSeats ? `the free size, ${d.config.freeSeats} seats` : "no limit";
    return `${team.name} (${slug}): ${size}, ${team.members} taken.`;
  }

  if (cmd === "team" && sub === "add") {
    const slug = need(words[2], "The team's slug");
    const u = await findUser(words[3]);
    const role = text(flags, "role") ?? "member";
    if (!["member", "admin", "owner"].includes(role)) throw new AdminError("--role is member, admin or owner.");
    const out = await d.control.m(api.admin.setMember, {
      slug,
      uid: u.uid,
      role: role as "member" | "admin" | "owner",
      peopleSlug: `people/${slugify(u.name) || "member"}`,
      now: now(),
    });
    if (!out.ok) throw new AdminError(`No team "${slug}".`);
    return `${u.name} is ${out.created ? "now" : "still"} in ${slug}, as ${role}.`;
  }

  if (cmd === "team" && sub === "remove") {
    const slug = need(words[2], "The team's slug");
    const u = await findUser(words[3]);
    const out = await d.control.m(api.admin.removeMember, { slug, uid: u.uid });
    if (!out.ok) throw new AdminError(out.error === "no_team" ? `No team "${slug}".` : `${u.name} is the team's only owner. Make someone else owner first: admin team add ${slug} <email> --role owner`);
    return out.removed ? `${u.name} is out of ${slug}.` : `${u.name} wasn't in ${slug}.`;
  }

  if (cmd === "personal" && sub === "brain") {
    // A person's wiki to a brain on their own computer, or back (personal-move.ts).
    const u = await findUser(words[2]);
    const relay = d.relay ?? gatewayRelay(process.env.BRAIN_HEALTH_GATEWAY_URL || `http://127.0.0.1:${process.env.PORT ?? 8080}`, d.config.serviceSecret);
    const teams = new TeamLink(origin, d.config.signingKeys[0]!, relayingFetch(relay, d.fetchImpl ?? fetch));
    const md = { control: d.control, personal: new PersonalStore(d.control, d.config.masterKey), teams, now };
    const lines: string[] = [];
    const log = (l: string) => lines.push(l);
    try {
      if (flags.status === true) {
        const st = await moveStatus(md, u.uid);
        const where = st.brain ? `a brain on ${st.hosts.find((h) => String(h.id) === String(st.brain!.hostId))?.name ?? st.brain.hostId} (${st.brain.state})` : "the encrypted store";
        return [`${st.name}'s wiki is in ${where}.`, ...st.hosts.map((h) => `- ${h.name} (${h.id}): runner ${h.runner ?? "?"}${h.personalBrain ? `, brain ${h.personalBrain.ok ? "answers" : "doesn't answer"}` : ""}`)].join("\n");
      }
      if (flags.back === true) await moveBack(md, u.uid, { log });
      else await moveToBrain(md, u.uid, { ...(typeof flags.computer === "string" ? { hostId: flags.computer } : {}), ...(typeof flags.wait === "string" ? { waitMs: Number(flags.wait) * 1000 } : {}), log });
    } catch (err) {
      throw new AdminError(err instanceof MoveError ? err.message : `The move stopped: ${(err as Error).message}`);
    }
    return lines.join("\n");
  }

  if (cmd === "repo" && sub === "layout") {
    // A personal repo connected before Ambient could read a wiki's own layout: its pages are read
    // from the top level from now on, and Ambient's files move out of wiki/ and raw/.
    const u = await findUser(words[2]);
    const layout = need(words[3], "The layout (top)");
    if (layout !== "top") throw new AdminError("The layout can only become `top`: pages read from the repo's top level.");
    const personal = new PersonalStore(d.control, d.config.masterKey);
    const status = await new PersonalRepos(d.control, personal, { allowFile: d.config.allowFileRepos })
      .setLayout(u.uid, "top")
      .catch((err: Error) => {
        throw new AdminError(`The layout didn't change: ${err.message}`);
      });
    const r = status.lastSync;
    return `${u.name}'s repo ${status.url} is read from its top level now.${r ? ` ${r.pages} pages in step, ${r.imported} brought in, ${r.skipped} left out${r.examples.length ? ` (e.g. ${r.examples.slice(0, 3).map((e) => `${e.path}: ${e.reason}`).join("; ")})` : ""}.` : ""}`;
  }

  if (cmd === "repo" || (cmd === "team" && sub === "repo")) {
    const isTeam = cmd === "team";
    const url = need(words[isTeam ? 3 : 2], "The repo's https URL");
    const token = ((await d.readSecret?.()) ?? "").trim();
    if (!token) throw new AdminError("Pipe the repo's access token in on stdin, e.g. `admin repo you@example.com https://github.com/you/wiki.git < token.txt`.");
    if (!isTeam) {
      const u = await findUser(sub);
      const personal = new PersonalStore(d.control, d.config.masterKey);
      const status = await new PersonalRepos(d.control, personal, { allowFile: d.config.allowFileRepos }).connect(u.uid, url, token, { existing: flags.existing === true }).catch((err: Error) => {
        const there = err instanceof HasContent ? ` (e.g. ${err.sample.join(", ")}). Add --existing to connect it anyway` : "";
        throw new AdminError(`The repo didn't connect: ${err.message}${there}`);
      });
      return `${u.name}'s personal wiki is connected to ${status.url} (${status.branch}). It syncs every 15 minutes.`;
    }
    const slug = need(sub === "repo" ? words[2] : undefined, "The team's slug");
    const team = (await d.control.q(api.admin.overview, {})).teams.find((t) => t.slug === slug && t.status === "active");
    if (!team) throw new AdminError(`No active team "${slug}".`);
    const link = new TeamLink(origin, d.config.signingKeys[0]!, d.fetchImpl);
    const mode = flags["read-only"] === true ? "read-only" : "two-way";
    const out = await link.repo({ id: team.id, slug, name: team.name, status: "active", serverUrl: team.serverUrl }, "admin", "POST", { url, token, mode, existing: flags.existing === true });
    if (out.status === 409) {
      const j = out.json as { message?: string; sample?: string[] };
      throw new AdminError(`${j.message ?? "The repo has files of its own."} (e.g. ${(j.sample ?? []).join(", ")}). Add --existing to connect it anyway${mode === "two-way" ? ", or --read-only if another tool keeps it" : ""}.`);
    }
    if (out.status !== 200) throw new AdminError(`The team server refused: ${JSON.stringify(out.json)}`);
    return mode === "read-only"
      ? `The ${slug} team wiki follows ${url} now, read-only: Ambient reads it and never writes there.`
      : `The ${slug} team wiki is connected to ${url}. Every change is pushed there.`;
  }

  if (cmd === "team" && sub === "ignore") {
    const slug = need(words[2], "The team's slug");
    const team = (await d.control.q(api.admin.overview, {})).teams.find((t) => t.slug === slug && t.status === "active");
    if (!team) throw new AdminError(`No active team "${slug}".`);
    const link = new TeamLink(origin, d.config.signingKeys[0]!, d.fetchImpl);
    const asTeam = { id: team.id, slug, name: team.name, status: "active" as const, serverUrl: team.serverUrl };
    const paths = words.slice(3);
    const change = flags.clear === true ? [] : paths.length ? paths : null;
    const out = await link.settings(asTeam, "admin", change ? "PUT" : "GET", change ? { ignore: change } : undefined);
    if (out.status !== 200) throw new AdminError(`The team server refused: ${JSON.stringify(out.json)}`);
    const now = ((out.json as { settings?: { ignore?: string[] } }).settings?.ignore ?? []);
    return now.length ? `The ${slug} brain leaves out: ${now.join(", ")}.` : `The ${slug} brain leaves nothing out.`;
  }

  if (cmd === "share") {
    const u = await findUser(sub);
    const match = need(words[2], "The folder or repo");
    const slug = need(words[3], "The team's slug");
    if (!(await new Directory(d.control, 0).teamsOf(u.uid)).some((t) => t.slug === slug)) throw new AdminError(`${u.name} isn't in a team "${slug}".`);
    const rules = (await d.control.q(api.sessions.rules, { uid: u.uid })) as { match: string; team: string }[];
    const next = [...rules.filter((r) => r.match !== match), { match, team: slug }];
    await d.control.m(api.sessions.setRules, { uid: u.uid, rules: next });
    return `${u.name}'s work sessions in ${match} now go to ${slug} (after the 30-minute hold). Rules: ${next.map((r) => `${r.match} → ${r.team}`).join(", ")}`;
  }

  if (cmd === "github-app" && sub === "new") {
    const role = need(words[2], "The role (builder, reviewer or wiki_keeper)");
    const account = typeof flags.account === "string" ? flags.account : "";
    if (!account) throw new AdminError("Say whose GitHub account it's made under: --account <org-or-user>.");
    const { GitHubApps } = await import("./bots/github-apps.ts");
    const apps = new GitHubApps({ control: d.control, keys: undefined as never, master: d.config.masterKey, origin, github: undefined as never, apiBase: d.config.githubApp?.apiBase });
    const url = await apps.roleAppUrl(role as never, account, typeof flags.name === "string" ? flags.name : undefined).catch((err: Error) => {
      throw new AdminError(err.message);
    });
    return `Open this within an hour and tap Create on GitHub (it's made under ${account}):\n${url}`;
  }

  if (cmd === "server" && sub === "add") {
    const serverId = need(words[2], "The server id");
    const url = need(words[3], "The server's URL");
    if (!/^https?:\/\/[^\s/]+/.test(url)) throw new AdminError(`"${url}" isn't a URL.`);
    const out = await d.control.m(api.admin.registerServer, { serverId, url, now: now() });
    return `${out.created ? "Added" : "Updated"} team server ${serverId} at ${url.replace(/\/+$/, "")} (${out.status}).`;
  }

  if (!cmd || cmd === "help" || flags.help) return ADMIN_USAGE;
  throw new AdminError(`Unknown command "${words.join(" ")}".\n\n${ADMIN_USAGE}`);
}
