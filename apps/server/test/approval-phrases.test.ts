import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { PLATFORM_TOOLS, type ToolCallDescriber } from "@teambot/contracts";
import { Db } from "@teambot/store";
import { loadPackageFactories, wireServices } from "../src/wire.ts";
import type { PackageFactories } from "../src/wiring/types.ts";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
let home: string | undefined;
afterEach(() => {
  if (home) rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  home = undefined;
});

/** A call of each core tool as an agent would make it. */
const SAMPLE: Record<string, Record<string, unknown>> = {
  task_report: { outcome: "succeeded", summary: "Titel aangepast" },
  ask_user: { question: "Welke pagina eerst?" },
  skill_load: { skillId: "seo-audit" },
  skill_read: { skillId: "seo-audit", path: "checklist.md" },
  skill_feedback: { skillId: "seo-audit", verdict: "helped", reason: "Vond de fout" },
  memory: { target: "memory", operations: [{ action: "add", content: "Klant wil geen pop-ups" }] },
  memory_search: { query: "pop-ups" },
  memory_save: { kind: "fact", content: "De klant heet Jansen" },
  memory_source: { id: "mem_1" },
  change_propose: { resource: "site:example.nl/page:/kopen", kind: "page-meta" },
  change_evaluate: { changeId: "chg_1" },
  council_deliberate: { question: "Nieuw domein kopen?" },
  task_create: { text: "Audit van de homepage", toAgent: "seo" },
  task_status: { taskId: "tsk_1" },
  resource_claim: { resources: ["site:example.nl/page:/"] },
  kpi_record: { goalId: "gol_1", kpi: "leads", value: 12 },
  knowledge_search: { query: "core web vitals" },
  notify: { title: "Ranking gestegen", reason: "info" },
  browser_navigate: { url: "https://example.nl" },
  browser_snapshot: {},
  browser_click: { ref: "e12" },
  browser_type: { ref: "e3", text: "warmtepomp" },
  browser_screenshot: {},
  browser_extract: {},
  file_read: { path: "notes.md" },
  file_write: { path: "notes.md", content: "x" },
  shell: { command: "dir" },
  computer_screenshot: {},
  computer_accessibility_tree: {},
  computer_click: { x: 10, y: 20 },
  computer_type: { text: "hallo" },
  computer_key: { keys: ["ctrl", "s"] },
};

describe("approval cards of the core tools", () => {
  it("every core tool registered by the real composition root describes its calls, in both languages", async () => {
    home = mkdtempSync(join(tmpdir(), "tb5-phrases-"));
    const real = await loadPackageFactories();
    const described = new Map<string, ToolCallDescriber | undefined>();
    const factories: PackageFactories = {
      ...real,
      createToolGate: (d) => {
        const gate = real.createToolGate(d);
        const register = gate.register.bind(gate);
        gate.register = (tool, handler, opts) => {
          described.set(tool.id, opts?.describeCall);
          register(tool, handler, opts);
        };
        return gate;
      },
    };
    const w = wireServices({ db: Db.memory(), home, resourcesDir: repo, factories, wakeTimer: false, log: () => {} });
    try {
      const core = [...described.keys()].filter((id) => !id.startsWith("mcp:"));
      expect(core).toEqual(expect.arrayContaining(Object.keys(PLATFORM_TOOLS)));
      for (const id of core) {
        const input = SAMPLE[id];
        expect(input, `a sample call of ${id}`).toBeDefined();
        const describe = described.get(id);
        expect(describe, `${id} has a describer`).toBeTypeOf("function");
        for (const locale of ["nl", "en"] as const) {
          const phrase = describe!(input!, locale);
          expect(phrase, `${id} (${locale})`).toBeTruthy();
          expect(phrase).not.toMatch(/[{}]/);
        }
      }
    } finally {
      await w.stop();
    }
  }, 30_000);
});
