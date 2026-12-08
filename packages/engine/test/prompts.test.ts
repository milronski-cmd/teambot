import { describe, expect, it } from "vitest";
import { Prompts, renderTemplate, parseSections } from "../src/prompts.ts";
import { BRIDGE_TOOL_IDS, CORE_TOOL_IDS } from "../src/index.ts";
import { FakeGate, harness } from "./fakes.ts";

describe("engine prompts", () => {
  const prompts = Prompts.load();

  it("documents every engine tool and each of its parameters in tools.md", () => {
    const docs = prompts.toolDocs();
    const h = harness([], {
      skills: {} as never,
      memory: {} as never,
      delegate: async () => ({ taskId: "t", status: "queued" }),
      changes: {} as never,
      tools: new FakeGate(),
    });
    for (const id of [...CORE_TOOL_IDS, ...BRIDGE_TOOL_IDS]) {
      expect(docs.get(id)?.description, id).toBeTruthy();
    }
    for (const id of CORE_TOOL_IDS) {
      const d = h.gate.tools.get(id)?.d;
      expect(d, id).toBeDefined();
      const props = Object.keys((d?.inputSchema["properties"] as Record<string, unknown>) ?? {});
      for (const p of props) expect(docs.get(id)?.params[p], `${id}.${p}`).toBeTruthy();
    }
    expect(docs.get("changeProposalId-field")?.description).toBeTruthy();
  });

  it("has a text for every autonomy level", () => {
    const levels = prompts.sections("autonomy");
    for (const level of ["0", "1", "2", "3"]) expect(levels.get(level)).toBeTruthy();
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
