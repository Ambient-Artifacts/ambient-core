// The team wiki's own repo (GitHub, GitLab, Azure DevOps, Bitbucket, any git over HTTPS),
// set by a team admin in the app. Two ways to connect one:
//   two-way    Ambient keeps the wiki: the team server keeps its local git repo as the working
//              copy, pulls (rebase) before every write and every few minutes, and pushes after
//              every commit.
//   read-only  another tool keeps the wiki (a company's own pipeline, say): the team server
//              follows the repo exactly (fetch, reset) and never writes, commits or pushes.
//   folder     another tool keeps the wiki, and Ambient writes into one folder of it only (its
//              notes, work sessions and transcripts, each commit by the person they're from), for
//              that tool to file. Like GBrain's slug-bound clients: the fence is enforced here,
//              in TeamWiki.write, not left to the writer.
// A repo with files of its own is connected only once someone has seen what's in it
// (`existing`). Then, two-way, Ambient never overwrites the repo's own AGENTS.md or index.md
// (`keep`). Connecting a different repo makes that repo the wiki: the pages the old one brought
// in leave (`fromRepo`), and what Ambient keeps itself (notes, sessions, transcripts, decisions)
// stays and goes into the new one. The token lives only on this server, in a file only the service user can read, and
// sealed there with BRAIN_TEAM_SECRET (from the env file, not the data directory) when it's set,
// so a backup or copy of the data alone doesn't hand out push access to the team's repo.
import { readFile, rm, writeFile } from "node:fs/promises";
import { checkRepoUrl, git, GitError, HasContent, remoteInfo, type GitOptions, type RemoteRepo } from "@brain/wiki";
import { sealer, type Sealer } from "./seal.ts";

export type RepoMode = "two-way" | "read-only" | "folder";

/** Where Ambient writes in a repo connected with mode "folder", unless the admin names another. */
export const DEFAULT_FOLDER = "ambient";

/**
 * A folder for Ambient in someone else's repo: one to three plain segments ("ambient",
 * "inbox/ambient"), no dots or hidden folders, never a path out of the repo. Null when it isn't one.
 */
export function cleanFolder(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const f = raw.trim().replace(/^\/+|\/+$/g, "");
  const parts = f.split("/");
  if (!f || f.length > 80 || parts.length > 3) return null;
  return parts.every((p) => /^[A-Za-z0-9][A-Za-z0-9 _-]{0,39}$/.test(p) && p.trim() === p) ? f : null;
}

interface RemoteConfig {
  url: string;
  token: string;
  branch: string;
  status: "ok" | "error";
  lastPushAt: string | null;
  lastPullAt: string | null;
  lastError: string | null;
  /**
   * Why the last push and the last pull failed; null or absent once one went through. Apart, so a
   * pull that works doesn't hide a push that's refused (a token that may only read: Ambient's
   * commits then pile up here while the app says "Connected"). `status` and `lastError` follow
   * from them.
   */
  pushError?: string | null;
  pullError?: string | null;
  /** Absent: two-way (connected before there was a choice). */
  mode?: RepoMode;
  /** Mode "folder": where Ambient writes. */
  folder?: string;
  /** Files the repo had of its own when it was connected, which Ambient never writes. */
  keep?: string[];
  /**
   * The repo came with folder indexes of its own (`_index.md`) when it was connected two-way:
   * they're its own, and Ambient writes and removes none (TeamWiki.write). Absent: the folder
   * indexes are Ambient's, as before. (Its own index.md and log.md are in `keep`.)
   */
  ownIndexes?: boolean;
  /**
   * Two-way: the files that came in from the repo (its files when it was connected, and the ones
   * its commits added since), as opposed to what Ambient wrote. They leave when a different repo
   * is connected. Absent: connected before this was kept (see `fromRepoFallback`).
   */
  fromRepo?: string[];
}

export type RemoteStatus = Omit<RemoteConfig, "token" | "fromRepo" | "pushError" | "pullError">;

/** The repo the wiki was connected to before it was disconnected, kept for the next connect. */
interface PreviousRepo {
  url: string;
  fromRepo?: string[];
}

/**
 * What Ambient keeps itself in a brain, whichever repo it's connected to: the records it made
 * (notes, work sessions, transcripts, decisions, a person's `me`) and its AGENTS.md. Everything
 * else is the wiki's pages, which belong to the repo.
 */
export function ambientsOwn(path: string): boolean {
  return /^(notes|sessions|raw|decisions)\//.test(path) || path === "me.md" || path === "AGENTS.md";
}

/** For a repo connected before `fromRepo` was kept: every file but Ambient's own came from it. */
export function fromRepoFallback(tracked: string[]): string[] {
  return tracked.filter((f) => !ambientsOwn(f) && !f.startsWith("."));
}

/** The pages that leave when a different repo is connected, as a sentence for the "connect it?" question. */
function leavingText(n: number, from: string): string {
  return ` The ${n} ${n === 1 ? "page" : "pages"} from ${from} leave the wiki; notes, work sessions and transcripts stay.`;
}

export class TeamRemote {
  private config: RemoteConfig | null = null;
  /** While connecting: the head before the old repo's pages were taken out. */
  private undo: string | null = null;

  private key: Sealer | null;

  constructor(
    private file: string,
    private wikiDir: string,
    private opts: GitOptions = {},
    secret?: string | null,
  ) {
    this.key = sealer(secret, "ambient team repo token");
  }

  async load(): Promise<void> {
    let stored: RemoteConfig & { tokenSealed?: string };
    try {
      stored = JSON.parse(await readFile(this.file, "utf8")) as RemoteConfig & { tokenSealed?: string };
    } catch {
      this.config = null;
      return;
    }
    if (stored.tokenSealed) {
      if (!this.key) {
        console.error("[team] the repo token is sealed but BRAIN_TEAM_SECRET isn't set: repo sync is off until it is");
        this.config = null;
        return;
      }
      const { tokenSealed, ...rest } = stored;
      try {
        this.config = { ...rest, token: this.key.open(tokenSealed) };
      } catch {
        // Sealed with another secret (changed, or mistyped): the server still starts.
        console.error("[team] the repo token doesn't open with this BRAIN_TEAM_SECRET (changed since it was sealed?): repo sync is off until the secret is right or the repo is connected again");
        this.config = null;
      }
      return;
    }
    this.config = stored;
    // Written before the secret was set: seal it now.
    if (this.key && this.config.token) await this.save();
  }

  get connected(): boolean {
    return this.config !== null;
  }

  /** Another tool keeps the wiki: nothing here may write it. */
  get readOnly(): boolean {
    return this.config?.mode === "read-only";
  }

  get mode(): RepoMode | null {
    return this.config ? (this.config.mode ?? "two-way") : null;
  }

  /** Mode "folder": the one folder Ambient may write (TeamWiki.write enforces it). */
  get fence(): string | null {
    return this.config?.mode === "folder" ? (this.config.folder ?? DEFAULT_FOLDER) : null;
  }

  /** Paths Ambient doesn't write in this wiki (the repo's own AGENTS.md, index.md or log.md). */
  get keep(): string[] {
    return this.config?.keep ?? [];
  }

  /** The repo keeps its own folder indexes (see RemoteConfig.ownIndexes). */
  get ownIndexes(): boolean {
    return this.config?.ownIndexes === true;
  }

  status(): RemoteStatus | null {
    if (!this.config) return null;
    const { token: _token, fromRepo: _fromRepo, pushError: _pushError, pullError: _pullError, ...rest } = this.config;
    return rest;
  }

  private get remote(): RemoteRepo {
    return { url: this.config!.url, token: this.config!.token };
  }

  private get previousFile(): string {
    return `${this.file}.previous`;
  }

  private async previous(): Promise<PreviousRepo | null> {
    try {
      return JSON.parse(await readFile(this.previousFile, "utf8")) as PreviousRepo;
    } catch {
      return null;
    }
  }

  private async save(): Promise<void> {
    if (!this.config) return;
    const { token, ...rest } = this.config;
    const stored = this.key ? { ...rest, tokenSealed: this.key.seal(token) } : this.config;
    await writeFile(this.file, JSON.stringify(stored, null, 2), { mode: 0o600 });
  }

  /** Commits here didn't get to the repo, though it can be read: worth another push. */
  get pushFailing(): boolean {
    return !this.readOnly && !!this.config?.pushError && !this.config.pullError;
  }

  private async record(what: "push" | "pull", error?: string): Promise<void> {
    const c = this.config;
    if (!c) return;
    const now = new Date().toISOString();
    const failed = error === undefined ? null : (error || "failed").slice(0, 300);
    if (what === "push") {
      c.pushError = failed;
      if (!failed) {
        c.lastPushAt = now;
        // It went through: whatever stopped the last pull is over.
        c.pullError = null;
      }
    } else {
      c.pullError = failed;
      if (!failed) c.lastPullAt = now;
    }
    // Nothing is pushed to a repo that's only followed.
    if (this.readOnly) c.pushError = null;
    c.lastError = c.pushError ?? c.pullError ?? null;
    c.status = c.lastError ? "error" : "ok";
    await this.save();
  }

  /**
   * Point the wiki at the team's repo. Two-way, the wiki's history goes there: into an empty repo,
   * onto one that shares history with it (reconnecting), or merged with one that has files of
   * its own once `existing` says someone has seen them (the repo's version wins where both have
   * a file, and its own AGENTS.md and index.md are never written after). Read-only, the wiki
   * becomes the repo's content, and only for a wiki that has no notes yet: they'd be lost.
   */
  async connect(rawUrl: string, token: string, opts: { mode?: RepoMode; existing?: boolean; folder?: string } = {}): Promise<RemoteStatus> {
    const mode = opts.mode ?? "two-way";
    // Another tool keeps it: the repo's content becomes the wiki, as it is.
    const adopt = mode !== "two-way";
    const folder = mode === "folder" ? (opts.folder === undefined ? DEFAULT_FOLDER : cleanFolder(opts.folder)) : undefined;
    if (folder === null) throw new GitError("The folder for Ambient is a plain path in the repo, like ambient or inbox/ambient.", "bad_url");
    const url = await checkRepoUrl(rawUrl, this.opts);
    if (!token.trim()) throw new GitError("Add an access token for the repo.", "auth");
    const remote: RemoteRepo = { url, token: token.trim() };
    const info = await remoteInfo(remote, this.opts);
    if (adopt && info.empty) throw new GitError("This repo is empty, so there's nothing to read. Connect it as \"Ambient keeps this wiki\" instead.", "bad_url");
    const g = (args: string[], withAuth = false) => git(args, { cwd: this.wikiDir, ...(withAuth ? { remote } : {}), ...this.opts });
    const forget = () => g(["remote", "remove", "origin"]).catch(() => undefined);
    await forget();
    await g(["remote", "add", "origin", url]);
    let keep: string[] = [];
    let ownIndexes = false;
    // The repo the wiki was a copy of until now: connected (another url), or disconnected before.
    const before = this.config ? { url: this.config.url, fromRepo: this.config.fromRepo } : await this.previous();
    let fromRepo: string[] = [];
    if (!info.empty) {
      await g(["fetch", "-q", "origin", info.branch], true);
      const shared = await g(["merge-base", "HEAD", "FETCH_HEAD"]).then(() => true, () => false);
      const files = (await g(["ls-tree", "-r", "--name-only", "FETCH_HEAD"])).split("\n").filter(Boolean);
      // Another repo than the one the wiki was: its pages give way to this one's (two-way; a repo
      // another tool keeps replaces the wiki whole, below).
      const leaving = !shared && !adopt && before ? await this.leaving(before) : [];
      // Shared history is a reconnect, but not a way to keep it: the repo may be one another tool
      // keeps. Until someone says how (a mode, or `existing`), ask, as for any repo with files.
      if (!opts.existing && (!shared || opts.mode === undefined)) {
        await forget();
        throw HasContent.of(files, leaving.length ? leavingText(leaving.length, repoName(before!.url)) : "");
      }
      if (shared) fromRepo = before?.url === url ? (before.fromRepo ?? []) : [];
      else fromRepo = files;
      if (leaving.length) {
        const head = (await g(["rev-parse", "HEAD"])).trim();
        try {
          for (let i = 0; i < leaving.length; i += 200) await g(["rm", "-q", "--ignore-unmatch", "--", ...leaving.slice(i, i + 200)]);
          await g(["commit", "-q", "-m", `The wiki is now ${repoName(url)}: ${leaving.length} pages from ${repoName(before!.url)} leave`]);
        } catch (err) {
          await g(["reset", "-q", "--hard", head]).catch(() => undefined);
          await forget();
          throw err;
        }
        // If the merge below fails, the wiki is put back as it was.
        this.undo = head;
      }
      if (!shared) {
        if (adopt) {
          const notes = (await g(["ls-files", "--", "notes"])).trim();
          if (notes) {
            await forget();
            throw new GitError("This team's brain already has notes, which the repo would replace. Connect a repo another tool keeps to a new team.", "not_empty");
          }
        } else {
          keep = ["AGENTS.md", "index.md", "log.md"].filter((f) => files.includes(f));
          ownIndexes = files.some((f) => f === "_index.md" || f.endsWith("/_index.md"));
          await g(["merge", "-q", "--allow-unrelated-histories", "-X", "theirs", "-m", "connect: the team's repo", "FETCH_HEAD"]).catch(async (err) => {
            await g(["merge", "--abort"]).catch(() => undefined);
            if (this.undo) await g(["reset", "-q", "--hard", this.undo]).catch(() => undefined);
            this.undo = null;
            await forget();
            throw err;
          });
          this.undo = null;
        }
      }
      if (adopt) {
        // The repo is the wiki: what was here (the new team's empty skeleton) gives way.
        await g(["reset", "-q", "--hard", "FETCH_HEAD"]);
      } else if (shared) {
        // The wiki's commits go on top of the repo's. Both sides may have changed the same lines
        // while sync was off (a refused token, a disconnect): the wiki's side wins those ("theirs"
        // in a rebase is the commit replayed), the repo's other changes stay.
        await g(["rebase", "-q", "-X", "theirs", "FETCH_HEAD"]).catch(async (err) => {
          await g(["rebase", "--abort"]).catch(() => undefined);
          await forget();
          // Not a race to retry (the default for a conflict): connecting again meets the same one.
          if (err instanceof GitError && err.code === "conflict") {
            throw new GitError("The wiki and the repo both changed the same files in ways that can't be joined (one side deleted what the other edited). Fix it in the repo, then connect again.", "conflict");
          }
          throw err;
        });
      }
    }
    if (mode === "two-way") await g(["push", "-q", "origin", `HEAD:refs/heads/${info.branch}`], true);
    const now = new Date().toISOString();
    this.config = { url, token: remote.token, branch: info.branch, status: "ok", lastPushAt: mode === "two-way" ? now : null, lastPullAt: now, lastError: null, mode, keep, ...(ownIndexes ? { ownIndexes } : {}), ...(folder ? { folder } : {}), ...(mode === "two-way" ? { fromRepo } : {}) };
    await this.save();
    await rm(this.previousFile, { force: true });
    return this.status()!;
  }

  /**
   * Between the two ways another tool keeps the wiki, without connecting again (the token stays):
   * read-only, or Ambient writing into `folder`. Ambient's commits are pushed before it stops
   * writing; from read-only the wiki is already the repo's.
   */
  async setMode(mode: "read-only" | "folder", rawFolder?: unknown): Promise<RemoteStatus> {
    if (!this.config) throw new GitError("Connect the repo first.", "bad_url");
    if (this.mode === "two-way") throw new GitError("Ambient keeps this wiki. To let another tool keep it, connect the repo again.", "bad_url");
    const folder = mode === "folder" ? (rawFolder === undefined ? (this.config.folder ?? DEFAULT_FOLDER) : cleanFolder(rawFolder)) : undefined;
    if (folder === null) throw new GitError("The folder for Ambient is a plain path in the repo, like ambient or inbox/ambient.", "bad_url");
    if (mode === "read-only") await this.push();
    this.config.mode = mode;
    // Kept while read-only, so switching back needs no folder again.
    if (folder) this.config.folder = folder;
    await this.save();
    await this.pull();
    return this.status()!;
  }

  async disconnect(): Promise<void> {
    await git(["remote", "remove", "origin"], { cwd: this.wikiDir, ...this.opts }).catch(() => undefined);
    // Remembered, so a different repo connected later replaces this one's pages (see connect).
    if (this.config && this.mode === "two-way") {
      const prev: PreviousRepo = { url: this.config.url, ...(this.config.fromRepo ? { fromRepo: this.config.fromRepo } : {}) };
      await writeFile(this.previousFile, JSON.stringify(prev), { mode: 0o600 });
    }
    await rm(this.file, { force: true });
    this.config = null;
  }

  /** The wiki's files that came from `from` (or, not known, everything but Ambient's own) and are still here. */
  private async leaving(from: PreviousRepo): Promise<string[]> {
    const tracked = (await git(["ls-files"], { cwd: this.wikiDir, ...this.opts })).split("\n").filter(Boolean);
    if (!from.fromRepo) return fromRepoFallback(tracked);
    const here = new Set(tracked);
    return from.fromRepo.filter((f) => here.has(f) && !ambientsOwn(f));
  }

  /**
   * Bring in commits made in the repo (people, Claude Code, Obsidian). True when HEAD moved.
   * Read-only, the wiki follows the repo exactly: nothing here is ever kept against it.
   */
  async pull(): Promise<boolean> {
    if (!this.config) return false;
    const before = (await git(["rev-parse", "HEAD"], { cwd: this.wikiDir, ...this.opts })).trim();
    try {
      if (this.readOnly) {
        await git(["fetch", "-q", "origin", this.config.branch], { cwd: this.wikiDir, remote: this.remote, ...this.opts });
        await git(["reset", "-q", "--hard", "FETCH_HEAD"], { cwd: this.wikiDir, ...this.opts });
      } else {
        await git(["pull", "-q", "--rebase", "origin", this.config.branch], { cwd: this.wikiDir, remote: this.remote, ...this.opts });
        // Files the repo's commits added are the repo's (Ambient's own commits were in `before`).
        if (this.config.fromRepo) {
          const added = (await git(["diff", "--name-only", "--diff-filter=A", before, "HEAD"], { cwd: this.wikiDir, ...this.opts })).split("\n").filter(Boolean);
          if (added.length) this.config.fromRepo = [...new Set([...this.config.fromRepo, ...added])];
        }
      }
      await this.record("pull");
    } catch (err) {
      await git(["rebase", "--abort"], { cwd: this.wikiDir, ...this.opts }).catch(() => undefined);
      await this.record("pull", (err as Error).message);
      return false;
    }
    return (await git(["rev-parse", "HEAD"], { cwd: this.wikiDir, ...this.opts })).trim() !== before;
  }

  /** Push the wiki's commits; if the repo moved meanwhile, rebase once and retry. */
  async push(): Promise<void> {
    if (!this.config || this.readOnly) return;
    const push = () => git(["push", "-q", "origin", `HEAD:refs/heads/${this.config!.branch}`], { cwd: this.wikiDir, remote: this.remote, ...this.opts });
    try {
      await push().catch(async (err) => {
        if (!(err instanceof GitError) || err.code !== "conflict") throw err;
        if (!(await this.pull()) && this.config?.pullError) throw err;
        await push();
      });
      await this.record("push");
    } catch (err) {
      await this.record("push", (err as Error).message);
    }
  }
}

/** A repo's name for people: "acme/wiki" from its URL. */
function repoName(url: string): string {
  const parts = url.replace(/\.git$/, "").split("/").filter(Boolean);
  return parts.slice(-2).join("/") || url;
}
