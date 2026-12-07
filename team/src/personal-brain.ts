// A person's wiki as a brain on their own computer (docs/design/personal-brain.md): the team
// server's code, for one person. Its git checkout holds the pages, laid out like a team's (a page
// at the top, `people/anna.md`; a transcript under `raw/YYYY/MM/<id>.md`); the apps and the
// gateway see the store's paths (`wiki/people/anna.md`, `raw/…`), so the sync (wiki/src/
// personal-sync.ts) is the store's, unchanged. This is its PagePort: the pages from the checkout,
// and in SQLite next to it what git doesn't know: the wiki's seq, who wrote each page last, and
// the deletions other devices still have to make.
//
// Pages can change without a sync: a pull from a connected repo, Ambient's upkeep, an edit made
// on the computer. Each time git's head moved, the checkout is read again (`reconcile`) and
// what changed counts as the server's, so every device pulls it.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { frontmatterOf, isPersonalPath } from "@brain/spec";
import type { PagePort, PortOp } from "@brain/wiki";
import type { TeamWiki } from "./wiki.ts";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
/** A transcript, as the store names it (and the apps write it). */
const RAW_PATH = /^raw\/\d{4}\/\d{2}\/[0-9A-Za-z_-]+\.md$/;
/** At most this many pages and deletions per pull: as the store's changedSince. */
const BATCH = 500;

/** The store's path of a file in the checkout, or null for one that isn't a page or transcript. */
export function storePath(gitPath: string): string | null {
  if (RAW_PATH.test(gitPath)) return gitPath;
  const p = `wiki/${gitPath}`;
  return isPersonalPath(p) ? p : null;
}

/** Where a page or transcript of the store's lives in the checkout. */
export function gitPath(storePath: string): string {
  return storePath.startsWith("raw/") ? storePath : storePath.slice("wiki/".length);
}

export class PersonalBrain implements PagePort {
  private db: Database.Database;

  constructor(
    private wiki: TeamWiki,
    dbFile: string,
  ) {
    this.db = new Database(dbFile);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pages (path TEXT PRIMARY KEY, hash TEXT NOT NULL, updated TEXT NOT NULL, origin TEXT NOT NULL, seq INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS pages_seq ON pages (seq);
      CREATE TABLE IF NOT EXISTS tombstones (path TEXT PRIMARY KEY, seq INTEGER NOT NULL, origin TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS tombstones_seq ON tombstones (seq);
    `);
  }

  private meta(k: string): string | undefined {
    return (this.db.prepare("SELECT v FROM meta WHERE k = ?").get(k) as { v: string } | undefined)?.v;
  }

  private setMeta(k: string, v: string): void {
    this.db.prepare("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(k, v);
  }

  private currentSeq(): number {
    return Number(this.meta("seq") ?? 0);
  }

  /** Start from the store's seq when a person moves here, so their devices notice nothing. */
  startAt(seq: number): void {
    if (seq > this.currentSeq()) this.setMeta("seq", String(seq));
  }

  /**
   * Every page and transcript in the checkout, by the store's path: the pages the brain reads,
   * its transcripts, and any file a device synced here that the brain doesn't read as a page
   * (a top-level AGENTS.md, say), as long as it's there.
   */
  private files(): Map<string, string> {
    const out = new Map<string, string>();
    for (const p of this.wiki.store.entries().map((e) => `${e.ref}.md`)) {
      const sp = storePath(p);
      if (sp) out.set(sp, this.wiki.read(p));
    }
    for (const { path } of this.db.prepare("SELECT path FROM pages").all() as { path: string }[]) {
      if (out.has(path)) continue;
      const file = join(this.wiki.dir, gitPath(path));
      if (existsSync(file)) out.set(path, readFileSync(file, "utf8"));
    }
    const raw = join(this.wiki.dir, "raw");
    const walk = (dir: string, rel: string) => {
      for (const name of existsSync(dir) ? readdirSync(dir) : []) {
        if (name.startsWith(".")) continue;
        const p = join(dir, name);
        const r = `${rel}/${name}`;
        if (statSync(p).isDirectory()) walk(p, r);
        else if (RAW_PATH.test(r)) out.set(r, readFileSync(p, "utf8"));
      }
    };
    walk(raw, "raw");
    return out;
  }

  /**
   * The checkout as the sync knows it: when git's head moved since it was last read, pages that
   * changed or appeared there are the server's writes, and ones gone from it the server's deletions.
   */
  async reconcile(): Promise<void> {
    // Lets a connected repo's pull start (every few minutes), then reads git as it is, alone: no
    // pull or write rewrites the checkout while it's read.
    await this.wiki.refresh().catch(() => undefined);
    await this.wiki.exclusive(async () => {
      const head = (await this.wiki.repo.head()) ?? "";
      if (this.meta("head") === head) return;
      this.wiki.reload();
      const files = this.files();
      const rows = new Map((this.db.prepare("SELECT path, hash FROM pages").all() as { path: string; hash: string }[]).map((r) => [r.path, r.hash]));
      const today = new Date().toISOString().slice(0, 10);
      this.db.transaction(() => {
        let seq = this.currentSeq();
        for (const [path, text] of files) {
          const hash = sha256(text);
          if (rows.get(path) === hash) continue;
          seq++;
          const updated = String(frontmatterOf(text).updated ?? today).slice(0, 10);
          this.db.prepare("INSERT INTO pages (path, hash, updated, origin, seq) VALUES (?, ?, ?, 'server', ?) ON CONFLICT(path) DO UPDATE SET hash = excluded.hash, updated = excluded.updated, origin = 'server', seq = excluded.seq").run(path, hash, updated, seq);
          this.db.prepare("DELETE FROM tombstones WHERE path = ?").run(path);
        }
        for (const path of rows.keys()) {
          if (files.has(path)) continue;
          seq++;
          this.db.prepare("DELETE FROM pages WHERE path = ?").run(path);
          this.db.prepare("INSERT INTO tombstones (path, seq, origin) VALUES (?, ?, 'server') ON CONFLICT(path) DO UPDATE SET seq = excluded.seq, origin = 'server'").run(path, seq);
        }
        this.setMeta("seq", String(seq));
        this.setMeta("head", head);
      })();
    });
  }

  async seq(): Promise<number> {
    await this.reconcile();
    return this.currentSeq();
  }

  async get(paths: string[]): Promise<Map<string, { content: string; origin: string }>> {
    await this.reconcile();
    const out = new Map<string, { content: string; origin: string }>();
    for (const path of paths) {
      const row = this.db.prepare("SELECT origin FROM pages WHERE path = ?").get(path) as { origin: string } | undefined;
      const file = join(this.wiki.dir, gitPath(path));
      if (row && existsSync(file)) out.set(path, { content: readFileSync(file, "utf8"), origin: row.origin });
    }
    return out;
  }

  async all(): Promise<{ seq: number; pages: { path: string; hash: string; content: string; updated: string }[] }> {
    await this.reconcile();
    const rows = this.db.prepare("SELECT path, hash, updated FROM pages ORDER BY path").all() as { path: string; hash: string; updated: string }[];
    const pages = rows.flatMap((r) => {
      const file = join(this.wiki.dir, gitPath(r.path));
      return existsSync(file) ? [{ ...r, content: readFileSync(file, "utf8") }] : [];
    });
    return { seq: this.currentSeq(), pages };
  }

  async apply(ops: PortOp[], origin: string): Promise<{ seq: number; applied: number }> {
    await this.reconcile();
    let applied = 0;
    const out = await this.wiki.write(async (put, remove) => {
      for (const o of ops) {
        const row = this.db.prepare("SELECT hash FROM pages WHERE path = ?").get(o.path) as { hash: string } | undefined;
        if (o.op === "delete") {
          if (!row) continue;
          await remove(gitPath(o.path));
          const seq = this.currentSeq() + 1;
          this.db.transaction(() => {
            this.db.prepare("DELETE FROM pages WHERE path = ?").run(o.path);
            this.db.prepare("INSERT INTO tombstones (path, seq, origin) VALUES (?, ?, ?) ON CONFLICT(path) DO UPDATE SET seq = excluded.seq, origin = excluded.origin").run(o.path, seq, origin);
            this.setMeta("seq", String(seq));
          })();
          applied++;
          continue;
        }
        if (row?.hash === o.hash) continue;
        await put(gitPath(o.path), o.content, { index: !o.path.startsWith("raw/") });
        const seq = this.currentSeq() + 1;
        this.db.transaction(() => {
          this.db.prepare("INSERT INTO pages (path, hash, updated, origin, seq) VALUES (?, ?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET hash = excluded.hash, updated = excluded.updated, origin = excluded.origin, seq = excluded.seq").run(o.path, o.hash, o.updated, origin, seq);
          this.db.prepare("DELETE FROM tombstones WHERE path = ?").run(o.path);
          this.setMeta("seq", String(seq));
        })();
        applied++;
      }
      return { message: `sync: ${applied} ${applied === 1 ? "page" : "pages"} from ${origin === "server" ? "Ambient" : "a device"}`, result: {} };
    });
    // The write pulled the repo first: what came with it is the server's. Our own pages already
    // have their hashes here, so reading the checkout again finds only that.
    if (out.commit) await this.reconcile();
    return { seq: this.currentSeq(), applied };
  }

  /**
   * Take over pages from the encrypted store when a person moves here: as they were, with who
   * wrote each, and the store's seq, so their devices, already up to that seq, pull nothing again.
   */
  async import(pages: { path: string; hash: string; content: string; updated: string; origin: string }[], storeSeq: number): Promise<{ seq: number; imported: number }> {
    await this.reconcile();
    let imported = 0;
    await this.wiki.write(async (put) => {
      for (const p of pages) {
        if (!isPersonalPath(p.path) || sha256(p.content) !== p.hash) continue;
        await put(gitPath(p.path), p.content, { index: !p.path.startsWith("raw/") });
        this.db.prepare("INSERT INTO pages (path, hash, updated, origin, seq) VALUES (?, ?, ?, ?, 0) ON CONFLICT(path) DO UPDATE SET hash = excluded.hash, updated = excluded.updated, origin = excluded.origin").run(p.path, p.hash, p.updated, p.origin);
        imported++;
      }
      return { message: `move: ${imported} pages from the encrypted store`, result: {} };
    });
    this.startAt(storeSeq);
    // What the commit brought is in the table already; reading the checkout again finds nothing new.
    await this.reconcile();
    return { seq: this.currentSeq(), imported };
  }

  async changedSince(since: number, device: string | undefined) {
    await this.reconcile();
    const pages = this.db.prepare("SELECT path, hash, origin, seq FROM pages WHERE seq > ? ORDER BY seq LIMIT ?").all(since, BATCH) as { path: string; hash: string; origin: string; seq: number }[];
    const tombs = device ? (this.db.prepare("SELECT path, origin, seq FROM tombstones WHERE seq > ? ORDER BY seq LIMIT ?").all(since, BATCH) as { path: string; origin: string; seq: number }[]) : [];
    const mine = (origin: string) => (device ? origin === device : origin !== "server");
    const through = Math.min(pages.length === BATCH ? pages[pages.length - 1]!.seq : Infinity, tombs.length === BATCH ? tombs[tombs.length - 1]!.seq : Infinity);
    const within = (seq: number) => seq <= through;
    return {
      pages: pages.filter((p) => !mine(p.origin) && within(p.seq)).flatMap((p) => {
        const file = join(this.wiki.dir, gitPath(p.path));
        return existsSync(file) ? [{ path: p.path, hash: p.hash, seq: p.seq, content: readFileSync(file, "utf8") }] : [];
      }),
      deleted: tombs.filter((t) => !mine(t.origin) && within(t.seq)).map((t) => ({ path: t.path, seq: t.seq })),
      through: Number.isFinite(through) ? through : null,
    };
  }

  close(): void {
    this.db.close();
  }
}
