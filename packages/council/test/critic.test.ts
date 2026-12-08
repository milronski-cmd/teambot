import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_PROMPTS_DIR, providerFamily, sameProvider } from "../src/index.ts";
import { extractJson } from "../src/critic.ts";
import { createPromptLoader } from "../src/prompts.ts";

describe("providerFamily", () => {
  it("maps routes and CLIs to the vendor behind the model", () => {
    expect(providerFamily("anthropic:claude-sonnet-5-5")).toBe("anthropic");
    expect(providerFamily("openrouter:anthropic/claude-opus-5")).toBe("anthropic");
    expect(providerFamily("cli:claude-code")).toBe("anthropic");
    expect(providerFamily("cli:codex")).toBe("openai");
    expect(providerFamily("openrouter:meta-llama/llama-4")).toBe("meta");
    expect(providerFamily("ollama:qwen3.8-27b")).toBe("alibaba");
    expect(providerFamily("openai-compatible:http://127.0.0.1:18434/v1#gemma-4-12b")).toBe("google");
    expect(providerFamily("ollama:my-own-finetune")).toBe("ollama:my-own-finetune");
    expect(providerFamily("acp:some-agent")).toBe("acp:some-agent");
  });

  it("treats the same vendor over different routes as the same provider", () => {
    expect(sameProvider("openai:gpt-5.5", "openrouter:openai/gpt-5.5-mini")).toBe(true);
    expect(sameProvider("openai:gpt-5.5", "google:gemini-3-pro")).toBe(false);
  });
});

describe("extractJson", () => {
  it("reads JSON from fenced or chatty model output", () => {
    expect(extractJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJson('Here you go: {"a":{"b":2}} done')).toEqual({ a: { b: 2 } });
    expect(() => extractJson("no json")).toThrow();
  });
});

describe("prompts", () => {
  it("loads every council prompt from prompts/council and fills placeholders", () => {
    const files = readdirSync(DEFAULT_PROMPTS_DIR).sort();
    expect(files).toEqual(["change-necessity.system.md", "change-necessity.user.md", "critic.system.md", "critic.user.md"]);
    const render = createPromptLoader();
    const system = render("critic.system", { language: "English" });
    expect(system).toContain("Write every text value in English.");
    expect(system).toContain("Is doing nothing better");
    expect(render("critic.user", { today: "2026-12-01", proposal: "{}" })).not.toMatch(/\{\{\w+\}\}/);
  });
});
