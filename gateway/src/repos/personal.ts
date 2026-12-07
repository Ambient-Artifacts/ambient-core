// The encrypted store's own (personal-wiki.ts): for a person whose wiki is in the store. A wiki
// that is a brain on the person's computer does this itself (docs/design/personal-brain.md).
// Personal wikis in the user's own git repo. The encrypted copy in Convex stays the
// server's working store (MCP, upkeep, the phone's sync); the repo is kept in step with it
// in both directions by a three-way sync against what both sides last agreed on:
//   only Ambient changed a file → write it to the repo
//   only the repo changed it    → import it (the phone pulls it like any server write)
//   both changed it             → living pages merge (mergeLiving), other files: Ambient wins
// Generated files (index.md, _index.md, AGENTS.md) are rebuilt on every sync, never imported.
// So are the person's bots' folders under bots/ (docs/bots.md, "A bot's folder in git").
// Every sync works in a throwaway shallow clone; nothing stays on disk.
//
// Two layouts. A repo Ambient made has the store's own: wiki/ and raw/ at the top. A repo that
// had a wiki of its own keeps it where it is ("top"): its pages are read from the top level,
// named however it names them (wiki/People/Max.md in the store is People/Max.md there), and
// Ambient's own files (transcripts, bots, AGENTS.md) go under .ambient/, out of the way. No
// index files are written into such a repo: its folders are the person's.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { blockOf, outsideBlock, ownedByAmbient, parsePageLenient, refusalText, refusePersonalPage, tryMergeLiving } from "@brain/spec";
import { agentsDoc, attention, checkRepoUrl, checkout, commitAndPush, git, GitError, HasContent, remoteInfo, indexFilesIn, renderIndexFiles, WikiStore, type GitOptions, type RemoteRepo } from "@brain/wiki";
import { api, type Control } from "../control.ts";
import type { PersonalStore } from "../personal.ts";
import { BOTS_DIR, MANIFEST, safeInside, writeMirror } from "../bots/mirror.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const LIVING = /^wiki\/(people|orgs|projects|topics)\//;
/** Marker that tells us a non-empty repo is an Ambient wiki (safe to write into). */
const MARKER = "This wiki is written by Ambient";
/** Where Ambient's own files go in a repo with its own layout. */
export const OWN_DIR = ".ambient";

interface SyncState {
  /** store path → hash both sides last agreed on. */
  base: Record<string, string>;
  commit: string | null;
  /** The repo's own AGENTS.md or wiki/index.md, there before it was connected: never written. */
  keep?: string[];
  /** "top": the repo's own layout (see the top of this file). Absent: wiki/ and raw/ at the top. */
  layout?: "top";
  /** Set when the layout was just changed: the next sync first takes Ambient's files out of the old places. */
  moveFrom?: "wiki";
  /** What the last sync brought in and what it left out. */
  report?: SyncReport;
  /**
   * For pages Ambient keeps a block on (adopted.ts): a hash of their text outside the block, as
   * both sides last agreed. Tells "Ambient changed only its block" from an edit of theirs.
   */
  outside?: Record<string, string>;
}

/** A page Ambient didn't write (adopted.ts). */
const adoptedText = (text: string) => {
  const p = parsePageLenient(text);
  return !ownedByAmbient(p.frontmatter, p.body);
};
const outsideHash = (text: string) => sha(outsideBlock(text)).slice(0, 16);

/** What a sync brought in from the repo and what it left out, with why. */
export interface SyncReport {
  at: number;
  /** Pages and transcripts Ambient has from the repo (all of them, not just this sync's). */
  pages: number;
  /** Brought in by this sync. */
  imported: number;
  /** Markdown files left out, and a few of them with the reason. */
  skipped: number;
  examples: { path: string; reason: string }[];
}

/** Store path ↔ repo path for one layout. */
export class RepoLayout {
  constructor(readonly top: boolean) {}
  toRepo(storePath: string): string {
    if (!this.top) return storePath;
    return storePath.startsWith("raw/") ? `${OWN_DIR}/${storePath}` : storePath.slice("wiki/".length);
  }
  toStore(repoPath: string): string {
    if (!this.top) return repoPath;
    return repoPath.startsWith(`${OWN_DIR}/raw/`) ? repoPath.slice(OWN_DIR.length + 1) : `wiki/${repoPath}`;
  }
  get agents(): string {
    return this.top ? `${OWN_DIR}/AGENTS.md` : "AGENTS.md";
  }
}

export interface RepoStatus {
  url: string;
  branch: string;
  status: "ok" | "error";
  lastSyncAt: number | null;
  lastError: string | null;
  /** "wiki": pages under wiki/ (a repo Ambient made); "top": the repo's own layout. */
  layout: "wiki" | "top";
  /** What the last sync brought in and left out; null before the first. */
  lastSync: SyncReport | null;
}

export interface RepoSyncResult {
  exported: number;
  imported: number;
  merged: number;
  commit: string | null;
  /** Markdown files in the repo left out of the wiki (see SyncReport). */
  skipped: number;
}

export class PersonalRepos {
  constructor(
    private control: Control,
    private personal: PersonalStore,
    private opts: GitOptions = {},
    /** The person's bots' files (bots/…), mirrored on every sync; absent: none are. */
    private bots?: { files: (uid: string) => Promise<Map<string, string>> },
  ) {}

  async status(uid: string): Promise<RepoStatus | null> {
    const r = await this.control.q(api.repos.get, { uid: uid as never });
    if (!r) return null;
    const state = await this.state(uid, r);
    return { url: r.url, branch: r.branch, status: r.status, lastSyncAt: r.lastSyncAt ?? null, lastError: r.lastError ?? null, layout: state.layout ?? "wiki", lastSync: state.report ?? null };
  }

  private async state(uid: string, r: { stateIv?: string | null; stateCt?: string | null }): Promise<SyncState> {
    return r.stateCt ? (JSON.parse(await this.personal.open(uid, "repo:state", r.stateIv!, r.stateCt)) as SyncState) : { base: {}, commit: null };
  }

  /**
   * Read this person's pages from the repo's top level from now on (its own layout), or from
   * wiki/ again. The next sync moves Ambient's files: the ones it wrote under wiki/ and raw/ come
   * out, and the store's pages are written where the repo keeps its own (admin `repo layout`).
   */
  async setLayout(uid: string, layout: "wiki" | "top"): Promise<RepoStatus> {
    const r = await this.control.q(api.repos.get, { uid: uid as never });
    if (!r) throw new GitError("No repo connected.");
    const state = await this.state(uid, r);
    if ((state.layout ?? "wiki") === layout) return (await this.status(uid))!;
    if (layout === "wiki") throw new GitError("Moving a repo back to wiki/ isn't supported: disconnect and connect a new repo.");
    const next: SyncState = { ...state, layout: "top", moveFrom: "wiki" };
    const sealed = await this.personal.seal(uid, "repo:state", JSON.stringify(next));
    await this.control.m(api.repos.record, { uid: uid as never, ok: true, stateIv: sealed.iv, stateCt: sealed.ciphertext, now: Date.now() });
    await this.sync(uid);
    return (await this.status(uid))!;
  }

  /**
   * Check the repo and token, store them, and push the wiki for the first time. A repo with files
   * of its own (not an Ambient wiki already) is connected only with `existing`, once the person
   * has seen what's in it; Ambient then keeps `wiki/` and `raw/` there, and never writes the
   * repo's own AGENTS.md or wiki/index.md.
   */
  async connect(uid: string, rawUrl: string, token: string, opts: { existing?: boolean } = {}): Promise<RepoStatus> {
    const url = await checkRepoUrl(rawUrl, this.opts);
    if (!token.trim()) throw new GitError("Add an access token for the repo.", "auth");
    const remote: RemoteRepo = { url, token: token.trim() };
    const info = await remoteInfo(remote, this.opts);
    const there = info.empty ? null : await this.whatsThere(remote, opts.existing === true);
    const sealed = await this.personal.seal(uid, "repo:token", remote.token);
    await this.control.m(api.repos.connect, { uid: uid as never, url, branch: info.branch, tokenIv: sealed.iv, tokenCt: sealed.ciphertext, now: Date.now() });
    if (there && (there.keep.length || there.top)) {
      const first: SyncState = { base: {}, commit: null, ...(there.keep.length ? { keep: there.keep } : {}), ...(there.top ? { layout: "top" as const } : {}) };
      const state = await this.personal.seal(uid, "repo:state", JSON.stringify(first));
      await this.control.m(api.repos.record, { uid: uid as never, ok: true, stateIv: state.iv, stateCt: state.ciphertext, now: Date.now() });
    }
    await this.sync(uid);
    return (await this.status(uid))!;
  }

  async disconnect(uid: string): Promise<void> {
    await this.control.m(api.repos.disconnect, { uid: uid as never });
  }

  /** Sync every connected user (the worker, every 15 minutes). One failure doesn't stop the rest. */
  async syncAll(): Promise<{ uid: string; ok: boolean; result?: RepoSyncResult; error?: string }[]> {
    const out = [];
    for (const r of await this.control.q(api.repos.connected, {})) {
      try {
        out.push({ uid: r.uid, ok: true, result: await this.sync(r.uid) });
      } catch (err) {
        out.push({ uid: r.uid, ok: false, error: (err as Error).message });
      }
    }
    return out;
  }

  /** One three-way sync. Retries once if the repo moved while we were pushing. */
  async sync(uid: string): Promise<RepoSyncResult> {
    try {
      return await this.syncOnce(uid).catch((err) => {
        if (err instanceof GitError && err.code === "conflict") return this.syncOnce(uid);
        throw err;
      });
    } catch (err) {
      await this.control.m(api.repos.record, { uid: uid as never, ok: false, error: (err as Error).message, now: Date.now() });
      throw err;
    }
  }

  private async syncOnce(uid: string): Promise<RepoSyncResult> {
    const rec = await this.control.q(api.repos.get, { uid: uid as never });
    if (!rec) throw new GitError("No repo connected.");
    const remote: RemoteRepo = { url: rec.url, token: await this.personal.open(uid, "repo:token", rec.tokenIv, rec.tokenCt) };
    let state = await this.state(uid, rec);
    const layout = new RepoLayout(state.layout === "top");

    const dir = await mkdtemp(join(tmpdir(), "ambient-repo-"));
    try {
      const { branch } = await checkout(remote, dir, this.opts);
      if (state.moveFrom) state = await moveOutOfWiki(dir, state);
      const skipped: { path: string; reason: string }[] = [];
      const inRepo = new Map<string, string>();
      for (const [repoPath, text] of await readRepo(dir, MAX_REPO_READ_BYTES, { top: layout.top, skipped })) inRepo.set(layout.toStore(repoPath), text);
      const store = new Map((await this.personal.pages(uid)).pages.map((p) => [p.path, p.content]));

      // Two names that differ only in capitals are one file on a Mac (and in the app's copy): the
      // one Ambient has, or else the first, comes in; the other is left out and said so.
      const folded = new Map<string, string>();
      for (const p of store.keys()) folded.set(p.toLowerCase(), p);
      for (const p of [...inRepo.keys()].sort()) {
        const same = folded.get(p.toLowerCase());
        if (same !== undefined && same !== p) {
          inRepo.delete(p);
          skipped.push({ path: layout.toRepo(p), reason: `same name as ${layout.toRepo(same)} apart from capitals` });
        } else folded.set(p.toLowerCase(), p);
      }

      const imports: { path: string; content: string }[] = [];
      const writes = new Map<string, string>();
      const deletes = new Set<string>();
      const base: Record<string, string> = {};
      let merged = 0;
      for (const path of new Set([...inRepo.keys(), ...store.keys(), ...Object.keys(state.base)])) {
        const r = inRepo.get(path);
        const s = store.get(path);
        const b = state.base[path];
        const rh = r === undefined ? undefined : sha(r);
        const shash = s === undefined ? undefined : sha(s);
        if (rh === shash) {
          if (rh !== undefined) base[path] = rh;
          continue;
        }
        const refused = r !== undefined ? refusePersonalPage(path, r) : null;
        if (refused) {
          // Left out of the wiki, and never written over in the repo.
          if (b !== undefined) base[path] = b;
          skipped.push({ path: layout.toRepo(path), reason: refusalText(refused) });
          continue;
        }
        const repoChanged = rh !== b;
        const storeChanged = shash !== b;
        // Merging a page both sides changed (or first met, in a repo with its own wiki): a living
        // page Ambient keeps, or any page Ambient didn't write, merges without dropping a line of
        // either side (tryMergeLiving; for a page Ambient didn't write, its text from the repo and
        // Ambient's block from the store). When that can't be done, both stay as they are, and
        // it's said, until it's fixed in the repo.
        const bothSides = r !== undefined && s !== undefined && ((layout.top && b === undefined) || (repoChanged && storeChanged));
        let m: string | null | undefined;
        if (bothSides && (LIVING.test(path) || adoptedText(r) || adoptedText(s))) {
          m = tryMergeLiving(r, s, { ambient: "second", ...(state.outside?.[path] === outsideHash(s) ? { unchangedOutside: "second" as const } : {}) });
          if (m === null) {
            if (b !== undefined) base[path] = b;
            skipped.push({ path: layout.toRepo(path), reason: "changed in the repo and in Ambient in ways that can't both be kept: change it in the repo" });
            continue;
          }
        }
        if (layout.top && b === undefined && r !== undefined && s !== undefined) {
          // First meeting of a page both sides have, in a repo with its own wiki: the repo's
          // text wins (merged as above where it needs to be), nothing is lost from it.
          m ??= r;
          if (m !== r) writes.set(path, m);
          if (m !== s) imports.push({ path, content: m });
          base[path] = sha(m);
          merged++;
        } else if (!repoChanged) {
          // Only Ambient changed it: write it out, or remove it if Ambient deleted it.
          if (s === undefined) deletes.add(path);
          else {
            writes.set(path, s);
            base[path] = shash!;
          }
        } else if (!storeChanged) {
          // Only the repo changed it. Edits come in; a deletion there is undone (AGENTS.md says so).
          if (r === undefined) {
            writes.set(path, s!);
            base[path] = shash!;
          } else {
            imports.push({ path, content: r });
            base[path] = rh!;
          }
        } else if (r !== undefined && s !== undefined) {
          // Both changed: merged above; another page of Ambient's own: Ambient wins.
          m ??= s;
          writes.set(path, m);
          if (m !== s) imports.push({ path, content: m });
          base[path] = sha(m);
          merged++;
        } else if (s !== undefined) {
          writes.set(path, s);
          base[path] = shash!;
        } else if (r !== undefined) {
          imports.push({ path, content: r });
          base[path] = rh!;
        }
      }

      // Generated files: AGENTS.md, and in a repo Ambient made, indexes over the wiki as it will be after this sync.
      const generated = new Map<string, string>([[layout.agents, agentsDoc({ kind: "personal", name: "Ambient wiki", prefix: layout.top ? "" : "wiki/" })]]);
      if (!layout.top) {
        const wikiAfter = new WikiStore("personal");
        for (const [p, t] of store) if (p.startsWith("wiki/")) wikiAfter.upsert(p, t);
        for (const i of imports) if (i.path.startsWith("wiki/")) wikiAfter.upsert(i.path, i.content);
        for (const [p, t] of writes) if (p.startsWith("wiki/")) wikiAfter.upsert(p, t);
        for (const [p, t] of renderIndexFiles(wikiAfter.entries(), "Ambient wiki", attention(wikiAfter.lint()))) generated.set(`wiki/${p}`, t);
      }
      // The repo's own AGENTS.md or index.md, there before Ambient, stay as their people wrote them.
      for (const p of state.keep ?? []) generated.delete(p);

      for (const [p, t] of [...[...writes].map(([sp, t]) => [layout.toRepo(sp), t] as const), ...generated]) {
        await mkdir(dirname(join(dir, p)), { recursive: true });
        await writeFile(join(dir, p), t);
      }
      for (const p of deletes) await rm(join(dir, layout.toRepo(p)), { force: true });
      // A folder whose pages all moved or went keeps no index of nothing.
      if (!layout.top) for (const p of await indexFilesIn(join(dir, "wiki"))) if (!generated.has(`wiki/${p}`)) await rm(join(dir, "wiki", p), { force: true });
      // The person's bots, as Ambient has them (one-way: an edit made in the repo is overwritten).
      const bots = this.bots ? await writeMirror(layout.top ? join(dir, OWN_DIR) : dir, await this.bots.files(uid)) : 0;
      // The store first: if it fails, nothing has been pushed, and the next sync starts over.
      if (imports.length) await this.personal.serverWrite(uid, imports, { skipRefused: true });
      const commit = await commitAndPush(dir, remote, branch, `Ambient: sync (${writes.size + deletes.size} out, ${imports.length} in${bots ? `, ${bots} bot files` : ""})`, this.opts);

      const report: SyncReport = {
        at: Date.now(),
        pages: Object.keys(base).length,
        imported: imports.length,
        skipped: skipped.length,
        examples: skipped.slice(0, 20),
      };
      // The text outside Ambient's block on each page that has one, as agreed now.
      const outside: Record<string, string> = {};
      const imported = new Map(imports.map((i) => [i.path, i.content]));
      for (const path of Object.keys(base)) {
        const t = writes.get(path) ?? imported.get(path) ?? store.get(path);
        if (t !== undefined && sha(t) === base[path] && blockOf(t) !== null) outside[path] = outsideHash(t);
      }
      const next: SyncState = { base, commit: commit ?? state.commit, ...(Object.keys(outside).length ? { outside } : {}), ...(state.keep?.length ? { keep: state.keep } : {}), ...(layout.top ? { layout: "top" as const } : {}), report };
      const sealed = await this.personal.seal(uid, "repo:state", JSON.stringify(next));
      await this.control.m(api.repos.record, { uid: uid as never, ok: true, stateIv: sealed.iv, stateCt: sealed.ciphertext, now: Date.now() });
      return { exported: writes.size + deletes.size, imported: imports.length, merged, commit, skipped: skipped.length };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /**
   * What a non-empty repo holds: an Ambient wiki already (reconnecting) is fine as it is; one
   * with files of its own needs `existing` (HasContent tells the app what's there, so it can
   * ask). Returns the repo's own files Ambient mustn't write, and whether its pages are read from
   * its top level: a wiki of its own that isn't under wiki/ is read where it is.
   */
  private async whatsThere(remote: RemoteRepo, existing: boolean): Promise<{ keep: string[]; top: boolean } | null> {
    const dir = await mkdtemp(join(tmpdir(), "ambient-check-"));
    try {
      await checkout(remote, dir, this.opts);
      const agents = existsSync(join(dir, "AGENTS.md")) ? await readFile(join(dir, "AGENTS.md"), "utf8") : "";
      if (agents.includes(MARKER) || existsSync(join(dir, OWN_DIR, "AGENTS.md"))) return null;
      if (!existing) {
        const files = (await git(["ls-files"], { cwd: dir, ...this.opts })).split("\n").filter(Boolean);
        throw HasContent.of(files);
      }
      const underWiki = (await readRepo(dir)).size > 0;
      if (!underWiki) return { keep: [], top: true };
      return { keep: ["AGENTS.md", "wiki/index.md"].filter((p) => existsSync(join(dir, p))), top: false };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

/** Files a repo's wiki/ and raw/ may hold; more and the sync stops with a sentence. */
const MAX_REPO_FILES = 50_000;
/** Larger files aren't read: no page or transcript the app writes is that big. */
const MAX_REPO_FILE_BYTES = 600_000;
/**
 * All of them together, as read into memory. A few KB of git pack can check out as hundreds of
 * MB of pages (text compresses that well), each under the size above.
 */
export const MAX_REPO_READ_BYTES = 128 * 1024 * 1024;

/**
 * The repo's wiki pages and transcripts (generated files excluded), repo path → text. Regular
 * files only: a symlink (git checks them out as plain files, but never trust that alone) would read
 * a file of the gateway's own into the user's wiki. A file too large to be one of ours is left out
 * (so it's never imported; one Ambient has is written back over it).
 *
 * `top`: the repo's own layout, every Markdown file from its top level, Ambient's transcripts
 * from .ambient/raw/. Otherwise wiki/ and raw/ only. Markdown left out lands in `skipped`.
 */
export async function readRepo(dir: string, maxBytes = MAX_REPO_READ_BYTES, o: { top?: boolean; skipped?: { path: string; reason: string }[] } = {}): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const skip = (path: string, reason: string) => o.skipped?.push({ path, reason });
  let total = 0;
  const walk = async (d: string): Promise<void> => {
    for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) {
      const p = join(d, e.name);
      const rel = relative(dir, p).split(sep).join("/");
      if (e.name.startsWith(".")) {
        // Hidden: git's own and the person's tools' (.obsidian, .claude). Ambient's own folder holds its transcripts.
        if (o.top && rel === OWN_DIR) await walk(join(p, "raw"));
        continue;
      }
      if (e.isDirectory()) {
        if (!o.top && rel === BOTS_DIR) continue; // the bots' mirror: written, never read
        await walk(p);
      } else if (e.isFile() && e.name.endsWith(".md")) {
        if (o.top) {
          // The app lists folders and the whole wiki itself, and hides these names (AppModel's page list).
          if (rel === "index.md" || rel === "log.md") {
            skip(rel, "the app shows its own index and log in its place");
            continue;
          }
          if (e.name.startsWith("_")) {
            skip(rel, "names starting with _ are kept for folder indexes");
            continue;
          }
        } else {
          const generated = rel === "AGENTS.md" || rel === "wiki/index.md" || rel === "wiki/log.md" || e.name === "_index.md";
          if (generated) continue;
          if (!(rel.startsWith("wiki/") || rel.startsWith("raw/"))) {
            skip(rel, "outside wiki/ and raw/");
            continue;
          }
        }
        const size = (await stat(p)).size;
        if (size > MAX_REPO_FILE_BYTES) {
          skip(rel, `larger than ${Math.round(MAX_REPO_FILE_BYTES / 1000)} KB`);
          continue;
        }
        if (out.size >= MAX_REPO_FILES) throw new GitError(`The repo has more than ${MAX_REPO_FILES} pages. Use a repo for the wiki alone.`, "too_large");
        total += size;
        if (total > maxBytes) throw new GitError(`The repo's pages come to more than ${Math.round(maxBytes / 1024 / 1024)} MB. Use a repo for the wiki alone.`, "too_large");
        out.set(rel, await readFile(p, "utf8"));
      }
    }
  };
  await walk(dir);
  return out;
}

/**
 * A repo switched to its own layout: take out what Ambient wrote under wiki/ and raw/, its
 * generated indexes and AGENTS.md, and the bots' mirror. A page only goes if the repo still holds
 * what both sides agreed on (the store has the same text and writes it to its new place); one
 * edited in the repo since stays where it is. Everything is written again from the store.
 */
async function moveOutOfWiki(dir: string, state: SyncState): Promise<SyncState> {
  for (const [path, hash] of Object.entries(state.base)) {
    const file = join(dir, path);
    if (!existsSync(file)) continue;
    if (sha(await readFile(file, "utf8")) === hash) await rm(file, { force: true });
  }
  const keep = new Set(state.keep ?? []);
  const agents = join(dir, "AGENTS.md");
  if (!keep.has("AGENTS.md") && existsSync(agents) && (await readFile(agents, "utf8")).includes(MARKER)) await rm(agents, { force: true });
  if (!keep.has("wiki/index.md")) await rm(join(dir, "wiki", "index.md"), { force: true });
  for (const p of await indexFilesIn(join(dir, "wiki"))) await rm(join(dir, "wiki", p), { force: true });
  // writeMirror writes .ambient/bots/ from now on. The old mirror goes, only the files its
  // manifest lists: a bots/ folder of the person's own stays.
  const manifest = join(dir, BOTS_DIR, MANIFEST);
  if (existsSync(manifest)) {
    let listed: unknown = [];
    try {
      listed = JSON.parse(await readFile(manifest, "utf8"));
    } catch {
      // Unreadable: leave the folder as it is.
    }
    if (Array.isArray(listed)) {
      for (const p of listed) if (typeof p === "string" && p.startsWith(`${BOTS_DIR}/`) && (await safeInside(dir, p))) await rm(join(dir, p), { force: true });
      await rm(manifest, { force: true });
      await removeEmptyDirs(join(dir, BOTS_DIR));
    }
  }
  await removeEmptyDirs(join(dir, "wiki"));
  await removeEmptyDirs(join(dir, "raw"));
  return { base: {}, commit: state.commit, ...(state.keep?.length ? { keep: state.keep.filter((p) => p !== "wiki/index.md") } : {}), layout: "top" };
}

async function removeEmptyDirs(d: string): Promise<boolean> {
  let entries;
  try {
    entries = await readdir(d, { withFileTypes: true });
  } catch {
    return false;
  }
  let empty = true;
  for (const e of entries) if (!(e.isDirectory() && (await removeEmptyDirs(join(d, e.name))))) empty = false;
  if (empty) await rm(d, { recursive: true, force: true });
  return empty;
}
