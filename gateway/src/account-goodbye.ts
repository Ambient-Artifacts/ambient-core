// Ending what an account reaches outside Ambient, right before it's deleted (DELETE /v1/app/me):
// its number comes off the iMessage line, sign-ins are revoked where the service allows it, its
// GitHub installations are removed, and its bots' own Slack and Teams apps are taken out. Needs the
// person's key, so it goes before the account is shut; it's given a short while and never holds
// the deletion up.
import type { Folders } from "./bots/files.ts";

const TIME_MS = 12_000;

/** Ends each; the ones that didn't (fully) work out, by name. */
export async function endOutsideAccess(folders: Pick<Folders, "imessage" | "mcp" | "githubApp" | "slack" | "teams"> | undefined, uid: string, timeMs = TIME_MS): Promise<string[]> {
  const owner = { kind: "user" as const, uid };
  const steps: Record<string, (() => Promise<boolean>) | undefined> = {
    imessage: folders?.imessage && (() => folders.imessage!.disconnect(uid)),
    connections: folders?.mcp && (() => folders.mcp!.leave(owner)),
    github: folders?.githubApp && (() => folders.githubApp!.leave(owner)),
    slack: folders?.slack && (() => folders.slack!.leave(owner)),
    teams: folders?.teams && (() => folders.teams!.leave(owner)),
  };
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>((r) => (timer = setTimeout(() => r(false), timeMs)));
  const out = await Promise.all(
    Object.entries(steps).map(async ([name, step]) => {
      if (!step) return null;
      const ok = await Promise.race([
        step().catch((err: Error) => {
          console.warn(`[account] ${name} wasn't ended: ${err.message}`);
          return false;
        }),
        late,
      ]);
      return ok ? null : name;
    }),
  );
  clearTimeout(timer);
  return out.filter((n): n is string => n !== null);
}
