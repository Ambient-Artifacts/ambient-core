// A service's confirmation form, filled for "yes", and the owner's answer read (bots/mcp-confirm.ts).
import { describe, expect, it } from "vitest";
import { formAnswer, kindOf, McpConfirmations } from "../src/bots/mcp-confirm.ts";

describe("filling the service's form for yes", () => {
  it("a yes/no is true, a default is kept, a one-option choice is taken", () => {
    expect(formAnswer({ type: "object", properties: { confirm: { type: "boolean" } }, required: ["confirm"] })).toEqual({ confirm: true });
    expect(formAnswer({ type: "object", properties: { scope: { type: "string", default: "thread" }, only: { type: "string", enum: ["read"] } } })).toEqual({ scope: "thread", only: "read" });
    expect(formAnswer({ type: "object", properties: {} })).toEqual({});
    expect(formAnswer({})).toEqual({});
  });

  it("a field only a person can fill in, when the service needs it, can't be confirmed from a question", () => {
    expect(formAnswer({ type: "object", properties: { reason: { type: "string" } }, required: ["reason"] })).toBeNull();
    expect(formAnswer({ type: "object", properties: { reason: { type: "string" } } })).toEqual({});
  });
});

describe("the owner's answer", () => {
  it("reads the choices and plain words; anything else is a no", () => {
    expect(kindOf("Allow")).toBe("allow");
    expect(kindOf("Allow for this run")).toBe("run");
    expect(kindOf("Don't allow")).toBe("deny");
    expect(kindOf("ja")).toBe("allow");
    expect(kindOf("what is this?")).toBe("deny");
  });

  it("unanswered in time, the service hears cancel; a form it can't fill is declined without asking", async () => {
    let t = 0;
    const asked: string[] = [];
    const c = new McpConfirmations({
      bots: { askAs: async (_h, q) => (asked.push(q), { id: "q1" }), answerAs: async () => ({ answer: null, author: null }) },
      now: () => t,
      sleep: async (ms) => void (t += ms),
      waitMs: 10_000,
    });
    const confirm = c.forRun("hash", "conn", "Gmail");
    expect(await confirm({ message: "Share?", schema: { type: "object", properties: { confirm: { type: "boolean" } } } })).toEqual({ action: "cancel" });
    expect(asked).toEqual(["Gmail asks for your confirmation: Share?"]);
    expect(await confirm({ message: "Why?", schema: { type: "object", properties: { why: { type: "string" } }, required: ["why"] } })).toEqual({ action: "decline" });
    expect(asked.length).toBe(1);
  });
});
