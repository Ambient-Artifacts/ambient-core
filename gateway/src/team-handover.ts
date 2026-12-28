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
  computer: { kept: boolean; /** The team's wiki was on it, not only its bots. */ wiki: boolean } | null;
}

/**
 * The text goes into the owner's chat with Ambient, which reads it back: a team's name is somebody
 * else's words, so only plain letters and digits of it, on one line. The computer's name stays out.
 */
const plain = (name: string) => name.normalize("NFKC").replace(/[^\p{L}\p{M}\p{N} &'.-]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 60) || "your team";

export function handoverText(h: Handover): string {
  const team = plain(h.team);
  const first = h.newOwner ? `You now own the team "${team}": its owner deleted their account.` : `Someone in the team "${team}" deleted their account.`;
  if (!h.computer) return first;
  return h.computer.kept
    ? `${first} It still runs on the computer they left to the team. They may still have access to that computer, so change the team's secrets if you no longer trust it, or remove it under Bots and computers. Connect a Claude account for it too, so the bots don't depend on the sign-in left there.`
    : `${first} It ran on their computer, which is no longer connected. Connect a computer for the team so its bots run again.${h.computer.wiki ? " Its brain is still on the old computer." : ""}`;
}

export async function tellOwner(d: { ambient?: AmbientChat; folders?: { reach?: AmbReach } }, uid: string, h: Handover): Promise<void> {
  const text = handoverText(h);
  const push = { title: plain(h.team), body: text.length > 180 ? `${text.slice(0, 179)}…` : text, url: "ambient://ambient", thread: "ambient" };
  try {
    await d.ambient?.say(uid, text);
    if (d.folders?.reach) await d.folders.reach.tell(uid, text, push);
  } catch (err) {
    console.warn(`[account] a team's owner wasn't told: ${(err as Error).message}`);
  }
}
