// Tells a team's owner and admins, on their devices, that the team's repo stopped syncing (a
// token that expired, a repo that moved). Only they can fix it, and until 2026-12-28 only the
// repo's own page in the app said so. Part of the health job, which already asks every team
// server how its repo is doing.
import { api, type Control } from "../control.ts";
import type { Notifier, PushMessage } from "../push.ts";

/** A team whose server answered this check, and whether its repo's last sync failed. */
export interface RepoCheck {
  teamId: string;
  slug: string;
  name: string;
  failing: boolean;
}

/** Per team id: failing at every check since `since`, and when its admins were last told. */
export type RepoNotices = Record<string, { since: number; toldAt?: number }>;

const HOUR = 3_600_000;
/** Git hosts refuse a good token now and then, and the next sync goes through: that's no news. */
export const REPO_FAILING_MS = 2 * HOUR;
/** Said again while nobody has fixed it. */
export const REPO_REMIND_MS = 7 * 24 * HOUR;

/** Whose admins to tell now, and what to remember. A team that didn't answer stays as it was. */
export function dueRepoNotices(before: RepoNotices, checks: RepoCheck[], now: number): { tell: RepoCheck[]; next: RepoNotices } {
  const next: RepoNotices = { ...before };
  const tell: RepoCheck[] = [];
  for (const c of checks) {
    if (!c.failing) {
      delete next[c.teamId];
      continue;
    }
    const known = before[c.teamId] ?? { since: now };
    const due = known.toldAt === undefined ? now - known.since >= REPO_FAILING_MS : now - known.toldAt >= REPO_REMIND_MS;
    if (due) tell.push(c);
    next[c.teamId] = due ? { ...known, toldAt: now } : known;
  }
  return { tell, next };
}

/** Goes through Apple, so it doesn't quote git's error or the repo's address: the app shows those. */
export function repoFailingPush(team: { slug: string; name: string }): PushMessage {
  return {
    title: `${team.name}'s repository stopped syncing`,
    body: "Changes no longer get through between it and the team's brain. Open Ambient to see why.",
    // Apps that don't know the page open Settings (AppLink).
    url: `ambient://team-settings/${team.slug}?page=repository`,
    thread: "team-repo",
    collapseId: `repo-${team.slug}`.slice(0, 64),
  };
}

/** Sends what's due and returns what to remember. Never throws: the job's alerts come first. */
export async function tellAboutRepos(d: { control: Control; notifier: Pick<Notifier, "notify"> }, before: RepoNotices, checks: RepoCheck[], now: number): Promise<RepoNotices> {
  const { tell, next } = dueRepoNotices(before, checks, now);
  for (const team of tell) {
    try {
      const uids = await d.control.q(api.teams.managers, { teamId: team.teamId as never });
      await Promise.all(uids.map((uid) => d.notifier.notify(String(uid), repoFailingPush(team))));
    } catch (err) {
      console.error(`couldn't tell ${team.slug}'s admins about their repo: ${(err as Error).message}`);
      // Not told: due again at the next check.
      next[team.teamId] = before[team.teamId] ?? { since: now };
    }
  }
  return next;
}
