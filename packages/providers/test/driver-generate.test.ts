import { describe, expect, test } from "vitest";
import type { DriverGenerateRequest, DriverGenerateResult, ExternalAgentDriver, RoutingPolicy } from "@teambot/contracts";
import { driverPrompt } from "../src/gateway.ts";
import { parseModelRef, RequiresDriverError, withCliSideRoles } from "../src/index.ts";
import { fakeBudget, gatewayWith, memoryBus, scripted, textParts, user } from "./helpers.ts";

const choice = (primary: string, fallback: string[] = []) => ({ primary, fallback, pauseInsteadOfWeakerFallback: false });
const routing = (roles: RoutingPolicy["roles"]): RoutingPolicy => ({ roles });
const usage = { inputTokens: 40, outputTokens: 8, cachedInputTokens: 30, costUsd: 0 };

function cli(answers: (req: DriverGenerateRequest) => DriverGenerateResult, over: Partial<ExternalAgentDriver> = {}): ExternalAgentDriver & { asked: DriverGenerateRequest[] } {
  const asked: DriverGenerateRequest[] = [];
  return {
    id: "cli:claude-code",
    label: "Claude Code",
    smallModel: "haiku",
    asked,
    async available() {
      return { ok: true, loggedIn: true };
    },
    async run() {
      return { usage, finish: "stop" as const };
    },
    async generate(req) {
      asked.push(req);
      return answers(req);
    },
    async close() {},
    ...over,
  };
}

describe("side roles on a subscription CLI (one-shot generate)", () => {
  test("a subscription-only setup runs cheap, critic and plain generate calls through the CLI, cheap on its small model", async () => {
    const driver = cli((req) => (req.responseSchema ? { text: "", json: { type: "seo-audit" }, usage, finish: "stop" } : { text: "Prima.", usage, finish: "stop" }));
    const budget = fakeBudget(true);
    const { gw } = gatewayWith({}, routing({ act: choice("cli:claude-code"), plan: choice("cli:claude-code") }), { drivers: [driver], budget });

    const classified = await gw.generate({ role: "cheap", system: "Classify.", messages: [user("Check SEO")], responseSchema: { type: "object", properties: { type: { type: "string" } }, required: ["type"] }, agentId: "agt_chief", runId: "run_1" });
    expect(classified).toMatchObject({ json: { type: "seo-audit" }, model: "cli:claude-code/haiku" });
    expect(driver.asked[0]).toMatchObject({ system: "Classify.", prompt: "Check SEO", model: "haiku" });

    expect((await gw.generate({ role: "critic", messages: [user("Is this right?")] })).text).toBe("Prima.");
    expect(driver.asked[1]?.model).toBeUndefined();
    expect(await gw.resolve("cheap")).toBe("cli:claude-code/haiku");
    expect(budget.records).toEqual([{ agentId: "agt_chief", runId: "run_1", usage, meta: { billing: "subscription", turns: 1 } }]);
  });

  test("a usage limit or failure moves on to the next candidate; tool calls still need the engine", async () => {
    const { bus, events } = memoryBus();
    const driver = cli((req) => (req.prompt.includes("limit") ? { text: "", usage, finish: "limit", error: "usage limit reached" } : { text: "ok", usage, finish: "stop" }));
    const sonnet = scripted("anthropic:claude-sonnet-5-5", [textParts("api answer")]);
    const { gw } = gatewayWith({ "anthropic:claude-sonnet-5-5": sonnet }, routing({ cheap: choice("cli:claude-code/haiku", ["anthropic:claude-sonnet-5-5"]) }), { drivers: [driver], events: bus });
    expect((await gw.generate({ role: "cheap", messages: [user("limit")] })).text).toBe("api answer");
    expect(events.some((e) => e.type === "system" && JSON.stringify(e.data).includes("usage limit"))).toBe(true);
    await expect(gw.generate({ role: "cheap", messages: [user("x")], tools: [{ id: "site_read", description: "read", inputSchema: {} }] })).rejects.toBeInstanceOf(RequiresDriverError);
  });

  test("a driver without generate still hands the call to the engine", async () => {
    const { generate: _none, ...plain } = cli(() => ({ text: "", usage, finish: "stop" }));
    const { gw } = gatewayWith({}, routing({ act: choice("cli:claude-code") }), { drivers: [plain] });
    await expect(gw.generate({ messages: [user("x")] })).rejects.toBeInstanceOf(RequiresDriverError);
    await expect(gw.generate({ role: "cheap", messages: [user("x")] })).rejects.toMatchObject({ code: "no-model-for-role" });
  });

  test("withCliSideRoles: cheap borrows the CLI's small model only when cheap has no model and act or plan runs on a CLI", () => {
    const small = (id: string) => (id === "cli:claude-code" ? "haiku" : undefined);
    expect(withCliSideRoles(routing({ act: choice("cli:claude-code/sonnet") }), small).roles.cheap?.primary).toBe("cli:claude-code/haiku");
    expect(withCliSideRoles(routing({ plan: choice("cli:claude-code") }), small).roles.cheap?.primary).toBe("cli:claude-code/haiku");
    expect(withCliSideRoles(routing({ act: choice("anthropic:claude-sonnet-5-5") }), small).roles.cheap).toBeUndefined();
    expect(withCliSideRoles(routing({ act: choice("cli:codex") }), small).roles.cheap).toBeUndefined();
    expect(withCliSideRoles(routing({ act: choice("cli:claude-code"), cheap: choice("ollama:qwen3") }), small).roles.cheap?.primary).toBe("ollama:qwen3");
  });

  test("cli refs carry an optional model part; acp commands keep their slashes", () => {
    expect(parseModelRef("cli:claude-code/haiku")).toMatchObject({ kind: "driver", provider: "cli:claude-code", command: "claude-code", model: "haiku" });
    expect(parseModelRef("cli:claude-code")).toMatchObject({ provider: "cli:claude-code", command: "claude-code" });
    expect(parseModelRef("cli:claude-code")).not.toHaveProperty("model");
    expect(parseModelRef("cli:claude-code/sonnet[1m]")).toMatchObject({ model: "sonnet[1m]" });
    expect(parseModelRef("acp:./bin/agent")).toMatchObject({ provider: "acp:./bin/agent", command: "./bin/agent" });
    expect(() => parseModelRef("cli:claude-code/has space")).toThrow(/cli:<name>\/<model>/);
  });

  test("driverPrompt: a lone user message as is, a conversation as labelled turns", () => {
    expect(driverPrompt([user("Hoi")])).toBe("Hoi");
    expect(driverPrompt([user("Vraag"), { role: "assistant", parts: [{ type: "text", text: "Antwoord" }] }, user("Nog een")])).toBe("### user\nVraag\n\n### assistant\nAntwoord\n\n### user\nNog een");
  });
});
