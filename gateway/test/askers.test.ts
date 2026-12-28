// Who can ask a bot in Slack and Teams (bots/askers.ts): a person's own bot only them, a team's bot
// everyone in the company or the people its owners pick.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { api } from "../src/control.ts";
import { onlyLine } from "../src/bots/askers.ts";
import { appCall, INVITE, signIn, startStack, type AppSession, type Stack } from "./helpers.ts";

let s: Stack;
let lena: AppSession;
let mine: { kind: "user"; uid: string };
let team: { kind: "team"; teamId: string };
const max = { via: "teams" as const, id: "max-oid", name: "Max" };
const colleague = { installer: false, company: true };

beforeAll(async () => {
  s = await startStack({ ambient: {} });
  lena = await signIn(s, "apple-lena-askers", "Lena Vogel");
  mine = { kind: "user", uid: lena.user.uid };
  await appCall(s, lena.access_token, "POST", "/v1/app/teams/join", { code: INVITE });
  team = { kind: "team", teamId: await s.t.run(async (ctx) => String((await ctx.db.query("teams").collect())[0]!._id)) };
});
afterAll(() => s.close());

describe("a person's own bot", () => {
  it("is theirs only, and can't be opened", async () => {
    const ak = s.folders.askers!;
    const r = await ak.get(mine, "bot-1");
    expect(ak.allows(r, "teams", max.id, colleague)).toBe(false);
    expect(ak.allows(r, "teams", "lena-oid", { installer: true, company: true })).toBe(true);
    await expect(ak.set(mine, "bot-1", "everyone")).rejects.toMatchObject({ code: "personal_bot" });
    await expect(ak.set(mine, "bot-1", "selected", [max])).rejects.toMatchObject({ code: "personal_bot" });
    expect(onlyLine(mine, r, "teams", "Lena Vogel")).toBe("I'm a personal bot: I only take instructions from Lena Vogel.");
  });

  it("stays theirs when it had been opened before bots were personal", async () => {
    const sealed = await s.routines.keys.seal(mine, "record:bot:askers", JSON.stringify({ mode: "everyone", people: [max] }));
    await s.control.m(api.records.put, { ownerKind: "user", ownerId: mine.uid, kind: "bot:askers", key: "bot-2", iv: sealed.iv, ct: sealed.ciphertext, size: sealed.ciphertext.length, byKind: "user", keep: 1, now: Date.now() });
    const r = await s.folders.askers!.get(mine, "bot-2");
    expect(s.folders.askers!.allows(r, "teams", max.id, colleague)).toBe(false);
  });
});

describe("a team's bot", () => {
  it("takes everyone in the company by default, or only the people picked", async () => {
    const ak = s.folders.askers!;
    expect(ak.allows(await ak.get(team, "bot-3"), "teams", "ana-oid", colleague)).toBe(true);
    await ak.set(team, "bot-3", "selected", [max]);
    const r = await ak.get(team, "bot-3");
    expect(ak.allows(r, "teams", "ana-oid", colleague)).toBe(false);
    expect(ak.allows(r, "teams", max.id, colleague)).toBe(true);
    expect(onlyLine(team, r, "teams", "Lena Vogel")).toBe("I only take instructions from Lena Vogel and Max for now. My owner can change who can ask me in Ambient.");
  });
});
