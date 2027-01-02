// The one switch for what bots do with each other and with people: asking each other, handing work
// over, asking teammates (docs/bots.md, "The switch"). Whoever runs Ambient sets it on Convex, and it
// counts from the next call on, without a deploy:
//
//   npx convex env set BOTS_TOGETHER off | on | <bot id>,<bot id>
//
// Not set, or anything it doesn't know: off.
export function together(routineId: string): boolean {
  const set = (process.env.BOTS_TOGETHER ?? "").trim();
  return set.toLowerCase() === "on" || listed(routineId);
}

/** Whether the switch names this bot, rather than being on for all. */
export function listed(routineId: string): boolean {
  return (process.env.BOTS_TOGETHER ?? "").split(/[\s,]+/).includes(routineId);
}
