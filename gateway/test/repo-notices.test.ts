// A team's repo that stops syncing: when its owner and admins are told, and who that is.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PushMessage } from "../src/push.ts";
import { TeamLink } from "../src/teams.ts";
import { checkHealth, post } from "../src/worker/health.ts";
import { dueRepoNotices, repoFailingPush, tellAboutRepos, type RepoCheck, type RepoNotices } from "../src/worker/repo-notices.ts";
import { startStack, type Stack } from "./helpers.ts";

const H = 3_600_000;
const acme = (failing: boolean): RepoCheck => ({ teamId: "t1", slug: "acme", name: "Acme", failing });

/** Checks every half hour from `from` to `to` (hours); the hours at which the admins were told. */
function told(from: number, to: number, failing: (h: number) => boolean | null): number[] {
  let state: RepoNotices = {};
  const at: number[] = [];
  for (let h = from; h <= to; h += 0.5) {
    const f = failing(h);
    const out = dueRepoNotices(state, f === null ? [] : [acme(f)], h * H);
    if (out.tell.length) at.push(h);
    state = out.next;
  }
  return at;
}

describe("when a team is told its repo stopped syncing", () => {
  it("after two hours of failing, then once a week while it lasts", () => {
    expect(told(0, 24 * 15, () => true)).toEqual([2, 2 + 168, 2 + 336]);
  });

  it("not for a refusal that passes, however often it comes back", () => {
    expect(told(0, 48, (h) => h % 4 < 1.5)).toEqual([]);
  });

  it("anew when it breaks again after working", () => {
    expect(told(0, 10, (h) => h < 3 || h >= 5)).toEqual([2, 7]);
  });

  it("a server that doesn't answer in between changes nothing", () => {
    expect(told(0, 24, (h) => (h >= 1 && h < 4 ? null : true))).toEqual([4]);
  });

  it("links the team's repo page and keeps git's error out of the push", () => {
    expect(repoFailingPush({ slug: "acme", name: "Acme" })).toMatchObject({ title: "Acme's repository stopped syncing", url: "ambient://team-settings/acme?page=repository", collapseId: "repo-acme" });
  });
});

describe("who is told", () => {
  let s: Stack;
  beforeAll(async () => {
    s = await startStack();
  });
  afterAll(() => s.close());

  it("the owner and admins of the failing team, not its members or someone deleting their account", async () => {
    const ids = await s.t.run(async (ctx) => {
      const add = async (name: string, role: "owner" | "admin" | "member", more = {}) => {
        const id = await ctx.db.insert("users", { name, createdAt: 1, personalSeq: 0, ...more } as never);
        await ctx.db.insert("members", { teamId: s.teamId as never, userId: id, role, peopleSlug: name.toLowerCase(), joinedAt: 1 });
        return String(id);
      };
      return { owner: await add("Olga", "owner"), admin: await add("Adam", "admin"), member: await add("Mia", "member"), leaving: await add("Lea", "admin", { deletingAt: 5 }) };
    });

    // The team server says its repo fails, as it does when GitHub refuses the token.
    vi.spyOn(s.teamWiki.remote!, "status").mockReturnValue({ url: "https://example.com/w.git", branch: "main", status: "error", lastError: "The token was refused.", lastPushAt: null, lastPullAt: null } as never);
    const link = new TeamLink(s.origin, s.config.signingKeys[0]!);
    const { repos } = await checkHealth({ control: s.control, gatewayUrl: s.origin, teamToken: (team) => link.token(team, "health") });
    expect(repos).toEqual([{ teamId: s.teamId, slug: "acme", name: "Acme", failing: true }]);

    const sent: { uid: string; message: PushMessage }[] = [];
    const notifier = { notify: async (uid: string, message: PushMessage) => void sent.push({ uid, message }) };
    const first = await tellAboutRepos({ control: s.control, notifier }, {}, repos, 0);
    expect(sent).toEqual([]);
    const second = await tellAboutRepos({ control: s.control, notifier }, first, repos, 2 * H);
    expect(sent.map((x) => x.uid).sort()).toEqual([ids.owner, ids.admin].sort());
    await tellAboutRepos({ control: s.control, notifier }, second, repos, 3 * H);
    expect(sent).toHaveLength(2);
  });

  it("tries again at the next check when it couldn't look up who to tell", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const broken = { q: async () => Promise.reject(new Error("offline")) } as never;
    const next = await tellAboutRepos({ control: broken, notifier: { notify: async () => undefined } }, { t1: { since: 0 } }, [acme(true)], 2 * H);
    expect(next).toEqual({ t1: { since: 0 } });
    quiet.mockRestore();
  });
});

describe("the alert webhook", () => {
  it("says so when a message is refused", async () => {
    const quiet = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await expect(post("https://hooks.example/x", "hi", async () => new Response("no_service", { status: 404 }))).rejects.toThrow("HTTP 404 no_service");
    await expect(post("https://hooks.example/x", "hi", async () => new Response("ok"))).resolves.toBeUndefined();
    quiet.mockRestore();
  });
});
