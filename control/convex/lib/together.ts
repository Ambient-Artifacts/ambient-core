// The one switch for what bots do with each other and with people: asking each other, handing work
// over, asking teammates (docs/bots.md, "The switch"). Whoever runs Ambient sets it on Convex, and it
// counts from the next call on, without a deploy:
//
//   npx convex env set BOTS_TOGETHER off | on | <bot id>,<bot id>
//
// Not set, or anything it doesn't know: off.
export function together(routineId: string): boolean {
  const set = (process.env.BOTS_TOGETHER ?? "").trim();
  if (set.toLowerCase() === "on") return true;
  return set.split(/[\s,]+/).includes(routineId);
}
