// What deleting an account does with each table (users.purgeBatch), in one place: a table added to
// the schema doesn't typecheck until it says here what becomes of a person's rows in it, and
// gateway/test/account-deletion.test.ts checks that it's true.
import type { TableNames } from "../_generated/dataModel.js";
import type { QueryCtx } from "../_generated/server.js";

/** "deleted": a person's rows go with their account. Anything else says why rows stay, or that none are a person's. */
export const ACCOUNT_DATA: Record<TableNames, "deleted" | { stays: string }> = {
  users: "deleted",
  repos: "deleted",
  personalWork: "deleted",
  userKeys: "deleted",
  voices: "deleted",
  personalPages: "deleted",
  personalTombstones: "deleted",
  sessionInbox: "deleted",
  sessionNotes: "deleted",
  members: "deleted",
  pairingCodes: "deleted",
  pushDevices: "deleted",
  widgetDevices: "deleted",
  widgetReloads: "deleted",
  appSessions: "deleted",
  pats: "deleted",
  routineHosts: "deleted",
  routines: "deleted",
  routineRuns: "deleted",
  botMessages: "deleted",
  githubApps: "deleted",
  botReads: "deleted",
  botWakes: "deleted",
  botAsks: "deleted",
  botHandovers: "deleted",
  botPersonAsks: "deleted",
  approvals: "deleted",
  turns: "deleted",
  sessionBackups: "deleted",
  attachments: "deleted",
  ambientChat: "deleted",
  decisions: "deleted",
  ambientState: "deleted",
  records: "deleted",
  routineSecrets: "deleted",
  oauth: "deleted",
  // A team's rows stay while someone else is in it; a team nobody else is in goes with the account.
  revisions: { stays: "Counts a team's changes; nothing of a person's." },
  teams: { stays: "The team's: it passes to another member." },
  teamServers: { stays: "Which server to erase and take down; nothing of a person's or a team's." },
  teamKeys: { stays: "The team's." },
  invites: { stays: "The team's; it stops working once its maker is gone." },
  removals: { stays: "Keeps the person's page in the team's wiki from going to someone else who joins." },
};

/** Whether `uid` was a person whose account is deleted, or being deleted: nothing new is kept for them. */
export async function accountGone(ctx: Pick<QueryCtx, "db">, uid: string): Promise<boolean> {
  const id = ctx.db.normalizeId("users", uid);
  if (!id) return false;
  const user = await ctx.db.get(id);
  return !user || user.deletingAt !== undefined;
}

/** For what a run or an answer still going writes after its person deleted the account. */
export async function assertAccount(ctx: Pick<QueryCtx, "db">, uid: string): Promise<void> {
  if (await accountGone(ctx, uid)) throw new Error("this account is deleted");
}

/** The same for what's kept for a person or a team: a team goes with its last member's account. */
export async function assertOwner(ctx: Pick<QueryCtx, "db">, ownerKind: "user" | "team", ownerId: string): Promise<void> {
  if (ownerKind === "user") return assertAccount(ctx, ownerId);
  // Lookup rows are kept under made-up owners ("_imessage"): no team's.
  const id = ctx.db.normalizeId("teams", ownerId);
  if (!id) return;
  const team = await ctx.db.get(id);
  if (!team || team.deletingAt !== undefined) throw new Error("this team is deleted");
}
