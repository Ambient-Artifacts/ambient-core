// Someone deleted their account and their team stays: its owner hears what that means for them, in
// Ambient's chat and as a push (or on the channel they picked). Who left isn't named: their name is
// being deleted, and the team knows.
import type { AmbientChat } from "./bots/ambient.ts";
import type { AmbReach } from "./channels/reach.ts";

export interface Handover {
  team: string;
  /** The team is theirs now; false: they already owned it. */
  newOwner: boolean;
  /** The computer the team ran on, when it was the leaver's own. */
  computer: { name: string; kept: boolean; /** The team's wiki was on it, not only its bots. */ wiki: boolean } | null;
}

export function handoverText(h: Handover): string {
  const first = h.newOwner ? `You now own ${h.team}: its owner deleted their account.` : `Someone in ${h.team} deleted their account.`;
  if (!h.computer) return first;
  return h.computer.kept
    ? `${first} The team still runs on the computer "${h.computer.name}", which is the team's own now. Connect a Claude account for it in the app, so its bots don't depend on the sign-in left there.`
    : `${first} The team ran on their computer, which is no longer connected. Connect a computer for ${h.team} so its bots run again.${h.computer.wiki ? " Its wiki is still on the old computer." : ""}`;
}

export async function tellOwner(d: { ambient?: AmbientChat; folders?: { reach?: AmbReach } }, uid: string, h: Handover): Promise<void> {
  const text = handoverText(h);
  const push = { title: h.team, body: text.length > 180 ? `${text.slice(0, 179)}…` : text, url: "ambient://ambient", thread: "ambient" };
  try {
    await d.ambient?.say(uid, text);
    if (d.folders?.reach) await d.folders.reach.tell(uid, text, push);
  } catch (err) {
    console.warn(`[account] a team's owner wasn't told: ${(err as Error).message}`);
  }
}
