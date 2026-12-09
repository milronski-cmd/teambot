import { afterEach, describe, expect, it } from "vitest";
import { ToolFailure } from "@teambot/contracts";
import { createMemoryTools } from "../src/index.ts";
import { agent, fact, failureAsData, makeEnv, toolCtx, type Env } from "./helpers.ts";

let env: Env;
afterEach(() => env?.cleanup());

const seo = agent({ teamId: "tem_seo" });
const ctx = toolCtx(seo);

function tools(e: Env) {
  const list = createMemoryTools(e.memory);
  const by = Object.fromEntries(list.map((t) => [t.descriptor.id, t]));
  return { list, call: (id: string, input: Record<string, unknown>) => failureAsData(by[id]!.handler(input, ctx)) };
}

describe("memory tools", () => {
  it("expose descriptors with descriptions from prompts/memory/tools.md and JSON schemas", () => {
    env = makeEnv();
    const { list } = tools(env);
    expect(list.map((t) => t.descriptor.id)).toEqual(["memory", "memory_search", "memory_save", "memory_source"]);
    for (const t of list) {
      expect(t.descriptor.description.length).toBeGreaterThan(50);
      expect(t.descriptor.inputSchema).toMatchObject({ type: "object" });
    }
    expect(list.find((t) => t.descriptor.id === "memory_search")?.descriptor.action).toBe("read");
  });

  it("memory: batch edit of the agent's, team's and user's bounded memory", async () => {
    env = makeEnv();
    const { call } = tools(env);
    expect(await call("memory", { target: "memory", operations: [{ action: "add", content: "Sites: 14." }] })).toMatchObject({ success: true, done: true, entry_count: 1 });
    expect(await call("memory", { target: "team", operations: [{ action: "add", content: "Team rapporteert op vrijdag." }] })).toMatchObject({ success: true });
    expect(await call("memory", { target: "user", operations: [{ action: "add", content: "De gebruiker wil korte antwoorden." }] })).toMatchObject({ success: true });
    expect(env.memory.coreEntries({ kind: "core", scope: { level: "team", teamId: "tem_seo" } }).entries).toHaveLength(1);
    expect(env.memory.coreEntries({ kind: "profile" }).entries).toHaveLength(1);
    const ctxText = (await env.memory.contextFor(seo, ""))[0]!;
    expect(ctxText).toContain("Sites: 14.");
  });

  it("memory: errors come back as data the model can act on", async () => {
    env = makeEnv({ limits: { coreChars: 40 } });
    const { call } = tools(env);
    await call("memory", { target: "memory", operations: [{ action: "add", content: "Sites: 14, CMS: WordPress." }] });
    const over = await call("memory", { target: "memory", operations: [{ action: "add", content: "Hosting: TransIP, Amsterdam." }] });
    expect(over).toMatchObject({ success: false, code: "over-budget", currentEntries: ["Sites: 14, CMS: WordPress."] });
    expect(await call("memory", { target: "memory", operations: [{ action: "add", content: "Always reply in Dutch." }] })).toMatchObject({ success: false, code: "imperative" });
    expect(await call("memory", { target: "nope", operations: [] })).toMatchObject({ success: false, code: "invalid" });
  });

  it("a failed memory call throws a ToolFailure (a failed call for the gate and the timeline) with the detail for the model", async () => {
    env = makeEnv({ limits: { coreChars: 40 } });
    const handler = (id: string) => createMemoryTools(env.memory).find((t) => t.descriptor.id === id)!.handler;
    await handler("memory")({ target: "memory", operations: [{ action: "add", content: "Sites: 14, CMS: WordPress." }] }, ctx);
    const over = await handler("memory")({ target: "memory", operations: [{ action: "add", content: "Hosting: TransIP, Amsterdam." }] }, ctx).catch((e: unknown) => e);
    expect(over).toBeInstanceOf(ToolFailure);
    expect(over).toMatchObject({ message: expect.stringContaining("chars"), output: { success: false, code: "over-budget", currentEntries: ["Sites: 14, CMS: WordPress."] } });
    await expect(handler("memory_save")({ kind: "fact", content: "Actie loopt deze week.", validUntil: "2001-01-01" }, ctx)).rejects.toBeInstanceOf(ToolFailure);
    await expect(handler("memory_source")({ id: "mem_none" }, ctx)).rejects.toMatchObject({ output: { code: "not-found" } });
    await expect(handler("memory_search")({ query: "" }, ctx)).rejects.toMatchObject({ output: { code: "invalid" } });
  });

  it("memory_save + memory_search + memory_source: save with source, find it, explain where it came from", async () => {
    env = makeEnv();
    const { call } = tools(env);
    const saved = await call("memory_save", { kind: "fact", content: "Zoekvolume 'warmtepomp kopen' is 2.400 per maand.", sourceUrl: "https://example.com/report", confidence: 0.9, entities: ["warmtepomp kopen"] });
    expect(saved).toMatchObject({ success: true });
    const found = await call("memory_search", { query: "zoekvolume warmtepomp" });
    const results = found.results as { id: string; source: { kind: string; url?: string } }[];
    expect(results[0]).toMatchObject({ id: saved.id, source: { kind: "web", url: "https://example.com/report" } });
    const src = await call("memory_source", { id: saved.id as string });
    expect(src).toMatchObject({ success: true, item: { id: saved.id, scope: { level: "private", agentId: seo.id } } });
    expect((src.history as { op: string }[])[0]?.op).toBe("create");
  });

  it("memory_source does not reveal another agent's private memory", async () => {
    env = makeEnv();
    const other = env.memory.write(fact("Private note of another agent.", { scope: { level: "private", agentId: "agt_other" } }), "user");
    const { call } = tools(env);
    expect(await call("memory_source", { id: other.id })).toMatchObject({ success: false, code: "not-found" });
  });
});
