import { describe, expect, it } from "vitest";
import { ENGINE_BRIDGE_TOOLS, PLATFORM_TOOLS } from "@teambot/contracts";
import { jsonSchemaFor, ToolCallInput, ToolDescribeInput, ToolSearchInput } from "../src/schemas.ts";
import { Prompts, renderTemplate, parseSections } from "../src/prompts.ts";
import { ENGINE_TOOL_IDS } from "../src/index.ts";
import { harness } from "./fakes.ts";

describe("engine prompts", () => {
  const prompts = Prompts.load();

  it("owns exactly the platform tools contracts assign to the engine", () => {
    const owned = Object.entries(PLATFORM_TOOLS).filter(([, t]) => t.owner === "engine").map(([id]) => id);
    expect([...ENGINE_TOOL_IDS].sort()).toEqual(owned.sort());
  });

  it("documents every engine tool and each of its parameters in tools.md", () => {
    const docs = prompts.toolDocs();
    const h = harness([]);
    for (const id of [...ENGINE_TOOL_IDS, ...ENGINE_BRIDGE_TOOLS]) expect(docs.get(id)?.description, id).toBeTruthy();
    const schemas = [
      ...ENGINE_TOOL_IDS.map((id) => [id, h.gate.tools.get(id)?.d.inputSchema] as const),
      ["tool_search", jsonSchemaFor(ToolSearchInput, undefined)] as const,
      ["tool_describe", jsonSchemaFor(ToolDescribeInput, undefined)] as const,
      ["tool_call", jsonSchemaFor(ToolCallInput, undefined)] as const,
    ];
    for (const [id, schema] of schemas) {
      expect(schema, id).toBeDefined();
      for (const p of Object.keys((schema?.["properties"] as Record<string, unknown>) ?? {})) expect(docs.get(id)?.params[p], `${id}.${p}`).toBeTruthy();
    }
    expect(docs.get("changeProposalId-field")?.description).toBeTruthy();
  });

  it("has a text for every autonomy level", () => {
    const levels = prompts.sections("autonomy");
    for (const level of ["0", "1", "2", "3"]) expect(levels.get(level)).toBeTruthy();
  });

  it("keeps the stable system prompt free of per-run parts", () => {
    expect(prompts.raw("system")).not.toContain("{{date}}");
    expect(prompts.render("today", { date: "2026-12-09" })).toBe("Today is 2026-12-09.");
  });

  it("renders values and conditional sections", () => {
    expect(renderTemplate("a {{x}} b", { x: 1 })).toBe("a 1 b");
    expect(renderTemplate("{{#d}}Deadline: {{d}}{{/d}}{{^d}}none{{/d}}", { d: "2026-12-31" })).toBe("Deadline: 2026-12-31");
    expect(renderTemplate("{{#d}}Deadline: {{d}}{{/d}}{{^d}}none{{/d}}", { d: " " })).toBe("none");
    expect(renderTemplate("a\n\n\n\nb {{missing}}", {})).toBe("a\n\nb");
  });

  it("parses ## sections", () => {
    expect([...parseSections("intro\n## one\nA\n\n## two\nB\n").entries()]).toEqual([
      ["one", "A"],
      ["two", "B"],
    ]);
  });
});
