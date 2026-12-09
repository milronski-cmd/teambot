import { describe, expect, test } from "vitest";
import { modelErrorCode, type RoutingPolicy } from "@teambot/contracts";
import { InvalidModelRefError, NoModelForRoleError, PausedForModel, planFor } from "../src/index.ts";
import { apiError, gatewayWith, scripted, textParts, user } from "./helpers.ts";

const SONNET = "anthropic:claude-sonnet-5-5";
const OPUS = "anthropic:claude-opus-5-5";
const GPT = "openai:gpt-5.4";
const HAIKU = "anthropic:claude-haiku-5-5";
const LOCAL = "ollama:qwen3";

const choice = (primary: string, fallback: string[] = [], pause = false) => ({ primary, fallback, pauseInsteadOfWeakerFallback: pause });
const policy = (roles: RoutingPolicy["roles"]): RoutingPolicy => ({ roles });

describe("planFor", () => {
  const routing = policy({ act: choice(SONNET, [GPT]), plan: choice(OPUS, [SONNET], true), cheap: choice(HAIKU, [LOCAL]) });

  test("precedence: choice > model > role", () => {
    expect(planFor({ choice: choice(GPT), model: HAIKU, role: "plan" }, routing).candidates).toEqual([GPT]);
    expect(planFor({ model: HAIKU, role: "plan" }, routing).candidates).toEqual([HAIKU]);
    expect(planFor({ role: "plan" }, routing).candidates).toEqual([OPUS, SONNET]);
    expect(planFor({}, routing)).toMatchObject({ role: "act", candidates: [SONNET, GPT] });
  });

  test("an agent's default role:act choice runs on routing's act chain", () => {
    expect(planFor({ choice: choice("role:act") }, routing)).toMatchObject({ role: "act", primary: SONNET, candidates: [SONNET, GPT], pause: false });
  });

  test("a role primary brings that role's pause flag along", () => {
    expect(planFor({ choice: choice("role:plan") }, routing)).toMatchObject({ primary: OPUS, candidates: [OPUS, SONNET], pause: true });
  });

  test("role refs in a fallback expand in place, duplicates are dropped", () => {
    const p = planFor({ choice: choice(OPUS, ["role:act", "role:cheap", GPT]) }, routing);
    expect(p.candidates).toEqual([OPUS, SONNET, GPT, HAIKU, LOCAL]);
  });

  test("a model ref of the form role:<role> means that role's chain", () => {
    expect(planFor({ model: "role:cheap" }, routing)).toMatchObject({ role: "cheap", candidates: [HAIKU, LOCAL] });
  });

  test("an unconfigured role in a fallback is skipped and recorded; as primary it is an error", () => {
    const p = planFor({ choice: choice(SONNET, ["role:vision", GPT]) }, routing);
    expect(p.candidates).toEqual([SONNET, GPT]);
    expect(p.unresolved).toEqual([{ model: "role:vision", kind: "not-configured", message: "No model configured for role vision" }]);
    expect(() => planFor({ choice: choice("role:vision") }, routing)).toThrow(NoModelForRoleError);
  });

  test("routing that refers to itself in a cycle is an invalid ref, not an endless loop", () => {
    const looped = policy({ act: choice("role:plan"), plan: choice("role:act") });
    expect(() => planFor({ role: "act" }, looped)).toThrow(InvalidModelRefError);
    expect(() => planFor({ role: "act" }, looped)).toThrow(/cycle \(act -> plan -> act\)/);
  });

  test("an unknown role name is an invalid ref", () => {
    let err: unknown;
    try {
      planFor({ model: "role:boss" }, routing);
    } catch (e) {
      err = e;
    }
    expect(modelErrorCode(err)).toBe("invalid-model-ref");
  });

  test("critic borrows plan, cheap never borrows", () => {
    expect(planFor({ role: "critic" }, routing).candidates).toEqual([OPUS, SONNET]);
    expect(() => planFor({ role: "local" }, routing)).toThrow(NoModelForRoleError);
  });
});

describe("role refs through the gateway", () => {
  test("stream with an agent choice role:act falls back along routing's act chain", async () => {
    const sonnet = scripted(SONNET, [apiError(503)]);
    const gpt = scripted(GPT, [textParts("via act fallback")]);
    const { gw } = gatewayWith({ [SONNET]: sonnet, [GPT]: gpt }, policy({ act: choice(SONNET, [GPT]) }));
    const out = await gw.generate({ choice: choice("role:act"), messages: [user("x")] });
    expect(out).toMatchObject({ text: "via act fallback", model: GPT });
  });

  test("role:plan as primary pauses instead of a weaker fallback when routing says so", async () => {
    const opus = scripted(OPUS, [apiError(429, { "retry-after": "30" })]);
    const haiku = scripted(HAIKU, [textParts("weaker")]);
    const { gw } = gatewayWith({ [OPUS]: opus, [HAIKU]: haiku }, policy({ plan: choice(OPUS, [], true) }));
    const err = await gw.generate({ choice: choice("role:plan", [HAIKU]), messages: [user("x")] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PausedForModel);
    expect(err).toMatchObject({ model: OPUS, role: "plan" });
    expect(haiku.calls).toBe(0);
  });

  test("the pause reason is the primary's own failure, not an unconfigured fallback role", async () => {
    const opus = scripted(OPUS, [apiError(429, { "retry-after": "30" })]);
    const { gw } = gatewayWith({ [OPUS]: opus }, policy({ plan: choice(OPUS, ["role:vision", HAIKU], true) }));
    await expect(gw.generate({ role: "plan", messages: [user("x")] })).rejects.toMatchObject({ code: "paused-for-model", reason: "rate-limit" });
  });

  test("resolve expands role refs inside routing itself", async () => {
    const { gw } = gatewayWith({}, policy({ act: choice("role:plan"), plan: choice(SONNET) }));
    expect(await gw.resolve("act")).toBe(SONNET);
  });

  test("an unresolvable fallback is listed when everything fails", async () => {
    const sonnet = scripted(SONNET, [apiError(503)]);
    const { gw } = gatewayWith({ [SONNET]: sonnet }, policy({ act: choice(SONNET, ["role:vision"]) }));
    const err = await gw.generate({ messages: [user("x")] }).catch((e: unknown) => e);
    expect(modelErrorCode(err)).toBe("model-unavailable");
    expect((err as { failures: { model: string; kind: string }[] }).failures.map((f) => [f.model, f.kind])).toEqual([["role:vision", "not-configured"], [SONNET, "server"]]);
  });
});
