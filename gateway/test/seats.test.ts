// Teams are free up to BRAIN_FREE_SEATS people; more need seats, given with `admin team seats` after
// a call. The app's route and the AI apps' tool refuse the same way, with the link to book one.
import { afterAll, beforeAll, expect, it } from "vitest";
import { runAdmin } from "../src/admin.ts";
import { parseFreeSeats, type GatewayConfig } from "../src/config.ts";
import { BOOKING_URL } from "../src/people.ts";
import { appCall, mcpClient, signIn, startStack, text, type AppSession, type Stack } from "./helpers.ts";

let s: Stack;
let lena: AppSession;
let slug: string;
const admin = (...args: string[]) => runAdmin(args, { config: { origin: s.origin, freeSeats: 2 } as GatewayConfig, control: s.control });
const invite = () => appCall(s, lena.access_token, "POST", `/v1/app/teams/${slug}/invites`, { role: "member" });
const join = async (who: AppSession, code: string) => appCall(s, who.access_token, "POST", "/v1/app/teams/join", { code });

beforeAll(async () => {
  delete process.env.BRAIN_TEAM_POOL;
  s = await startStack({ freeSeats: 2 });
  lena = await signIn(s, "apple-lena-seats", "Lena Vogel");
  slug = ((await appCall(s, lena.access_token, "POST", "/v1/app/teams", { name: "Rowing Club" })).json.team as { slug: string }).slug;
});
afterAll(() => s.close());

it("reads BRAIN_FREE_SEATS, and refuses a typo", () => {
  expect(parseFreeSeats(undefined)).toBeUndefined();
  expect(parseFreeSeats("")).toBeUndefined();
  expect(parseFreeSeats("2")).toBe(2);
  for (const bad of ["0", "two", "-1", "2.5"]) expect(() => parseFreeSeats(bad)).toThrow(/BRAIN_FREE_SEATS/);
});

it("lets one more person in for free, then asks to book a call until the team has seats", async () => {
  const ben = await signIn(s, "apple-ben-seats", "Ben Weiss");
  const cara = await signIn(s, "apple-cara-seats", "Cara Lind");
  const first = await invite();
  expect(first).toMatchObject({ status: 200, json: { uses: 1 } });
  const spare = await invite();
  expect((await join(ben, String(first.json.code))).status).toBe(200);

  const full = await invite();
  expect(full).toMatchObject({ status: 402, json: { error: "team_full", bookingUrl: BOOKING_URL, freeSeats: 2 } });
  expect(full.json.message).toContain(BOOKING_URL);
  expect(await join(cara, String(spare.json.code))).toMatchObject({ status: 409, json: { error: "team_full", message: "Rowing Club is full. Ask its owner for more seats." } });

  expect(await appCall(s, cara.access_token, "POST", "/v1/app/teams/join/preview", { code: String(spare.json.code) })).toMatchObject({ status: 409, json: { error: "team_full" } });

  // An AI app gets the same refusal, with the link to pass on.
  const token = (await s.pats.create({ uid: lena.user.uid, scopes: ["personal:read", "team:read", "team:write"], resource: { kind: "personal" }, label: "Claude" })).token;
  const mcp = await mcpClient(`${s.origin}/mcp`, token);
  const refused = await mcp.callTool({ name: "team_people", arguments: { team: slug, action: "invite" } });
  expect(refused.isError).toBe(true);
  expect(text(refused)).toContain(BOOKING_URL);

  expect(await admin("team", "seats", slug)).toBe(`Rowing Club (${slug}): the free size, 2 seats, 2 taken.`);
  expect(await admin("team", "seats", slug, "5")).toBe(`Rowing Club (${slug}): 5 seats, 2 taken.`);
  await expect(admin("team", "seats", slug, "0")).rejects.toThrow(/whole number/);
  await expect(admin("team", "seats", "nope", "5")).rejects.toThrow(/no team/);
  expect((await join(cara, String(spare.json.code))).status).toBe(200);
  expect(await invite()).toMatchObject({ status: 200, json: { uses: 2 } });
});
