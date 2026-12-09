import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_PROMPTS_DIR, familyOfModelName, providerFamily, sameProvider } from "../src/index.ts";
import { extractJson } from "../src/critic.ts";
import { createPromptLoader, describeFields, parseToolDocs } from "../src/prompts.ts";
import { listLimit } from "../src/schema.ts";

describe("providerFamily", () => {
  it("maps routes and CLIs to the vendor behind the model", () => {
    expect(providerFamily("anthropic:claude-sonnet-5-5")).toBe("anthropic");
    expect(providerFamily("openrouter:anthropic/claude-opus-5")).toBe("anthropic");
    expect(providerFamily("cli:claude-code")).toBe("anthropic");
    expect(providerFamily("cli:codex")).toBe("openai");
    expect(providerFamily("acp:gemini --acp")).toBe("google");
    expect(providerFamily("openrouter:meta-llama/llama-4")).toBe("meta");
    expect(providerFamily("ollama:qwen3.8-27b")).toBe("alibaba");
    expect(providerFamily("openai-compatible:http://127.0.0.1:18434/v1#gemma-4-12b")).toBe("google");
    expect(providerFamily("ollama:my-own-finetune")).toBe("ollama:my-own-finetune");
    expect(providerFamily("acp:some-agent")).toBe("acp:some-agent");
  });

  it("recognises open-model hosts by the family of the model they serve", () => {
    expect(providerFamily("groq:llama-4-scout")).toBe("meta");
    expect(providerFamily("together:meta-llama/Llama-4-Maverick-17B")).toBe("meta");
    expect(providerFamily("fireworks:accounts/fireworks/models/llama-v3p1-70b-instruct")).toBe("meta");
    expect(providerFamily("deepinfra:Qwen/Qwen3-235B-A22B")).toBe("alibaba");
    expect(providerFamily("groq:openai/gpt-oss-120b")).toBe("openai");
    expect(providerFamily("together:moonshotai/Kimi-K2-Instruct")).toBe("moonshot");
    expect(providerFamily("deepinfra:deepseek-ai/DeepSeek-V3")).toBe("deepseek");
    expect(providerFamily("bedrock:us.anthropic.claude-sonnet-4-v1:0")).toBe("anthropic");
    expect(providerFamily("vertex:claude-opus-5")).toBe("anthropic");
    expect(providerFamily("azure:gpt-5.5")).toBe("openai");
    expect(providerFamily("mybox:mistral-small-3")).toBe("mistral");
    expect(sameProvider("groq:llama-4-scout", "ollama:llama3.3")).toBe(true);
    expect(sameProvider("deepseek:deepseek-v4-flash", "together:deepseek-ai/DeepSeek-R1")).toBe(true);
  });

  it("treats the same vendor over different routes as the same provider", () => {
    expect(sameProvider("openai:gpt-5.5", "openrouter:openai/gpt-5.5-mini")).toBe(true);
    expect(sameProvider("openai:gpt-5.5", "google:gemini-3-pro")).toBe(false);
    expect(sameProvider("google:gemma-4", "ollama:gemma-4-27b")).toBe(true);
  });

  it("reads vendor families from model names", () => {
    expect(familyOfModelName("gpt-4.1")).toBe("openai");
    expect(familyOfModelName("anthropic.claude-3-haiku")).toBe("anthropic");
    expect(familyOfModelName("nemotron-70b")).toBe("nvidia");
    expect(familyOfModelName("something-else")).toBeUndefined();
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
    expect(files).toEqual(["change-necessity.system.md", "change-necessity.user.md", "critic.system.md", "critic.user.md", "tools.md"]);
    const render = createPromptLoader();
    const system = render("critic.system", { language: "English" });
    expect(system).toContain("Write every text value in English.");
    expect(system).toContain("Is doing nothing better");
    expect(render("critic.user", { today: "2026-12-01", proposal: "{}", history: "[]", lessons: "[]" })).not.toMatch(/\{\{\w+\}\}/);
    expect(render("change-necessity.user", { today: "2026-12-01", change: "{}", history: "[]" })).not.toMatch(/\{\{\w+\}\}/);
  });

  it("parses tool docs and puts field descriptions into nested JSON Schemas", () => {
    const docs = parseToolDocs("intro\n## my_tool\nDoes things.\n\n- `items`: The list.\n- `items.name`: Name of one item.\n## other\nOther.");
    expect(docs["my_tool"]).toEqual({ description: "Does things.", fields: { items: "The list.", "items.name": "Name of one item." } });
    expect(docs["other"]?.description).toBe("Other.");
    const schema = describeFields(
      { type: "object", properties: { items: { type: "array", items: { type: "object", properties: { name: { type: "string" } } } } } },
      docs["my_tool"]!.fields,
    );
    expect(schema).toMatchObject({ properties: { items: { description: "The list.", items: { properties: { name: { description: "Name of one item." } } } } } });
  });
});

describe("list limits", () => {
  it("defaults to 100 and caps at 1000", () => {
    expect(listLimit(undefined)).toBe(100);
    expect(listLimit(5)).toBe(5);
    expect(listLimit(0)).toBe(1);
    expect(listLimit(50_000)).toBe(1000);
  });
});
