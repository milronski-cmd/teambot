import { rmSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { describeWith, nowIso, type AgentDefinition } from "@teambot/contracts";
import { createApprovalService, createAuditLog, createToolGate, createVault, fileProtector } from "../src/index.ts";
import { FREE, callOf, ctxOf, ok, setup, tool } from "./gate-fixtures.ts";
import { makeAgent, makeBus, tempDir } from "./helpers.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const ids = (tools: { id: string }[]) => tools.map((d) => d.id).sort();

describe("tool gate: visibility", () => {
  it("filters by access list, mcp server, exclusions, never-policy and disabled agents; deferred tools are included and flagged", () => {
    const { gate } = setup();
    gate.register(tool("web_fetch"), ok);
    gate.register(tool("mcp:gsc:query", { source: "mcp:gsc" }), ok);
    gate.register(tool("mcp:wp:publish", { source: "mcp:wp", action: "publish" }), ok);
    gate.register(tool("shell", { action: "system-change" }), ok);
    gate.register(tool("big_search", { deferred: true }), ok);

    const of = (a: AgentDefinition) => ids(gate.toolsFor(a));
    expect(of(makeAgent({ access: { tools: ["*", "!shell", "!big_search"] } }))).toEqual(["mcp:gsc:query", "mcp:wp:publish", "web_fetch"]);
    expect(of(makeAgent({ access: { tools: ["mcp:gsc", "web_fetch"] } }))).toEqual(["mcp:gsc:query", "web_fetch"]);
    expect(of(makeAgent({ access: { tools: [] } }))).toEqual([]);
    expect(of(makeAgent({ access: { tools: ["*"], policy: { publish: "never", "system-change": "never" } } }))).toEqual(["big_search", "mcp:gsc:query", "web_fetch"]);
    expect(of(makeAgent({ enabled: false }))).toEqual([]);
    expect(gate.toolsFor(makeAgent()).find((d) => d.id === "big_search")?.deferred).toBe(true);
  });

  it("offers base platform tools whatever access.tools says, but not non-base ones, and the never-list still wins", () => {
    const { gate } = setup({ policy: { denyTools: ["memory_save"] } });
    for (const id of ["task_report", "memory_search", "memory_save", "task_create"]) gate.register(tool(id), ok);
    gate.register(tool("web_fetch"), ok);
    const none = makeAgent({ access: { tools: [] } });
    expect(ids(gate.toolsFor(none))).toEqual(["memory_search", "task_report"]);
    const chief = makeAgent({ access: { tools: ["task_create", "!task_report"] } });
    expect(ids(gate.toolsFor(chief))).toEqual(["memory_search", "task_create", "task_report"]);
  });

  it("a base tool from another source is not a platform tool", () => {
    const { gate } = setup();
    gate.register(tool("task_report", { source: "agent-built:agt_x:task_report" }), ok);
    expect(gate.toolsFor(makeAgent({ access: { tools: [] } }))).toEqual([]);
  });

  it("platform tools get the action the contract gives them", () => {
    const { gate } = setup();
    gate.register(tool("memory_save", { action: "read" }), ok);
    gate.register(tool("skill_load", { action: "write" }), ok);
    expect(gate.descriptor("memory_save")?.action).toBe("internal");
    expect(gate.descriptor("skill_load")?.action).toBe("read");
  });

  it("search finds only the agent's deferred tools, best match first", () => {
    const { gate } = setup();
    gate.register(tool("keyword_research", { deferred: true, description: "Find search volume for keywords" }), ok);
    gate.register(tool("backlink_audit", { deferred: true, description: "Audit backlinks and keyword anchors" }), ok);
    gate.register(tool("hidden_tool", { deferred: true, description: "keyword tool the agent may not use" }), ok);
    gate.register(tool("keyword_now", { description: "keyword tool that is offered up front" }), ok);
    const agent = makeAgent({ access: { tools: ["*", "!hidden_tool"] } });
    expect(gate.search(agent, "keyword research").map((d) => d.id)).toEqual(["keyword_research", "backlink_audit"]);
    expect(gate.search(agent, "keyword", 1).map((d) => d.id)).toEqual(["keyword_research"]);
    expect(gate.search(agent, "").map((d) => d.id)).toEqual(["backlink_audit", "keyword_research"]);
    expect(gate.search(agent, "nothing matches this")).toEqual([]);
  });

  it("hides tools whose login is missing, not permitted or expired; either side of the login grant is enough", () => {
    const dir = tempDir();
    dirs.push(dir);
    const { db, bus, seen } = makeBus();
    const audit = createAuditLog({ db });
    const vault = createVault({ db, dir, protector: fileProtector(), events: bus });
    const gate = createToolGate({ db, events: bus, audit, approvals: createApprovalService({ db }), vault });
    gate.register(tool("gsc_query", { requiresLogin: "google-search-console" }), ok);
    const agent = makeAgent();
    expect(gate.toolsFor(agent)).toEqual([]);
    vault.upsertLogin({ id: "lgn_gsc", label: "GSC", service: "google-search-console", kind: "oauth", status: "ok", allowedAgentIds: ["agt_other"], sites: [], concurrency: "parallel", createdAt: nowIso() });
    expect(gate.toolsFor(agent)).toEqual([]);
    expect(ids(gate.toolsFor(makeAgent({ access: { tools: ["*"], logins: ["lgn_gsc"] } })))).toEqual(["gsc_query"]);
    vault.upsertLogin({ ...vault.logins()[0]!, allowedAgentIds: [agent.id] });
    expect(ids(gate.toolsFor(agent))).toEqual(["gsc_query"]);
    vault.upsertLogin({ ...vault.logins()[0]!, status: "expired" });
    expect(gate.toolsFor(agent)).toEqual([]);
    expect(seen.filter((e) => e.type === "login.status").map((e) => (e.data as { status: string }).status)).toEqual(["ok", "expired"]);
  });
});

describe("tool gate: policy", () => {
  it("runs an allowed read, with call/result events and one audit entry", async () => {
    const { gate, seen, audit } = setup();
    gate.register(tool("web_fetch"), ok);
    const agent = makeAgent();
    const res = await gate.call(callOf(agent, "web_fetch", { url: "https://example.com" }), ctxOf(agent));
    expect(res).toMatchObject({ ok: true, gate: "allowed", output: { echo: { url: "https://example.com" } } });
    expect(res.approvalId).toBeUndefined();
    expect(seen.map((e) => e.type)).toEqual(["run.tool.call", "run.tool.result"]);
    const entries = audit.list();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ actor: `agent:${agent.id}`, action: "tool.call", subject: "web_fetch", data: { gate: "allowed", ok: true } });
    expect(audit.verify()).toEqual({ ok: true });
  });

  it("denies unknown tools, tools outside the access list and calls for another agent, run or task", async () => {
    const { gate, audit, seen } = setup();
    gate.register(tool("web_fetch"), ok);
    const agent = makeAgent({ access: { tools: ["memory_search"] } });
    const unknown = await gate.call(callOf(agent, "nope"), ctxOf(agent));
    expect(unknown).toMatchObject({ ok: false, gate: "denied" });
    expect(unknown.blockedBy).toBeUndefined();
    expect(await gate.call(callOf(agent, "web_fetch"), ctxOf(agent))).toMatchObject({ ok: false, gate: "denied", blockedBy: "policy" });
    const other = makeAgent({ id: "agt_other" });
    expect(await gate.call(callOf(other, "web_fetch"), ctxOf(agent))).toMatchObject({ ok: false, gate: "denied" });
    const all = makeAgent();
    expect(await gate.call(callOf(all, "web_fetch", {}, { taskId: "tsk_a" }), ctxOf(all, { taskId: "tsk_b" }))).toMatchObject({ gate: "denied" });
    expect(audit.list().map((e) => e.data.gate)).toEqual(["denied", "denied", "denied", "denied"]);
    expect(seen.filter((e) => e.type === "run.tool.result")).toHaveLength(4);
  });

  it("never wins: a global never overrides an agent's always", async () => {
    const { gate } = setup({ policy: { actions: { publish: "never" } } });
    const handler = vi.fn(ok);
    gate.register(tool("wp_publish", { action: "publish" }), handler);
    const agent = makeAgent({ autonomy: 3, access: { policy: FREE } });
    expect(await gate.call(callOf(agent, "wp_publish"), ctxOf(agent))).toMatchObject({ ok: false, gate: "denied", blockedBy: "policy" });
    expect(handler).not.toHaveBeenCalled();
  });

  it("capability labels imply actions: a 'read' tool that costs money follows the spend-money policy", async () => {
    const { gate } = setup();
    gate.register(tool("buy_domain", { action: "read", capabilities: ["costs-money"] }), ok);
    const agent = makeAgent({ access: { policy: { ...FREE, "spend-money": "never" } } });
    expect(await gate.call(callOf(agent, "buy_domain"), ctxOf(agent))).toMatchObject({ gate: "denied" });
  });

  it("the never-list (Settings.security.denyTools) blocks a tool for everyone, read through a getter", async () => {
    const settings = { security: { denyTools: [] as string[] } };
    const { gate } = setup({ extra: { policy: () => ({ denyTools: settings.security.denyTools }) } });
    gate.register(tool("mcp:bank:transfer", { source: "mcp:bank" }), ok);
    const agent = makeAgent();
    expect(ids(gate.toolsFor(agent))).toEqual(["mcp:bank:transfer"]);
    settings.security.denyTools = ["mcp:bank"];
    expect(gate.toolsFor(agent)).toEqual([]);
    expect(await gate.call(callOf(agent, "mcp:bank:transfer"), ctxOf(agent))).toMatchObject({ gate: "denied", error: "mcp:bank:transfer is on the never list" });
  });

  it("autonomy 0 (advise only) may read and keep TeamBot's own state, but never write", async () => {
    const { gate } = setup();
    gate.register(tool("read_page"), ok);
    gate.register(tool("write_page", { action: "write" }), ok);
    gate.register(tool("memory_save"), ok);
    const agent = makeAgent({ autonomy: 0, access: { policy: FREE } });
    expect(ids(gate.toolsFor(agent))).toEqual(["memory_save", "read_page"]);
    expect(await gate.call(callOf(agent, "write_page"), ctxOf(agent))).toMatchObject({ gate: "denied" });
    expect(await gate.call(callOf(agent, "memory_save", { text: "x" }), ctxOf(agent))).toMatchObject({ ok: true, gate: "allowed" });
  });

  it("autonomy 1 asks before writing but not before internal bookkeeping", async () => {
    const { gate, approvals } = setup();
    gate.register(tool("write_page", { action: "write" }), ok);
    gate.register(tool("kpi_record"), ok);
    const agent = makeAgent({ autonomy: 1, access: { policy: FREE } });
    expect(await gate.call(callOf(agent, "kpi_record", { v: 1 }), ctxOf(agent))).toMatchObject({ ok: true });
    expect(await gate.call(callOf(agent, "write_page"), ctxOf(agent))).toMatchObject({ gate: "pending-approval" });
    expect(approvals.pending()[0]?.explanation).toContain("autonomieniveau");
  });
});

describe("tool gate: the stored agent", () => {
  it("checks every call against the agent as stored now, not the copy the run started with", async () => {
    const stored = new Map<string, AgentDefinition>();
    const agent = makeAgent();
    stored.set(agent.id, agent);
    const { gate } = setup({ extra: { agents: { get: (id: string) => stored.get(id) } } });
    gate.register(tool("web_fetch"), ok);
    expect(await gate.call(callOf(agent, "web_fetch"), ctxOf(agent))).toMatchObject({ ok: true });
    stored.set(agent.id, makeAgent({ access: { tools: [] } }));
    expect(await gate.call(callOf(agent, "web_fetch"), ctxOf(agent))).toMatchObject({ gate: "denied", error: `agent has no access to web_fetch` });
    expect(gate.toolsFor(agent)).toEqual([]);
    stored.delete(agent.id);
    expect(await gate.call(callOf(agent, "web_fetch"), ctxOf(agent))).toMatchObject({ gate: "denied", error: `unknown agent ${agent.id}` });
  });
});

describe("tool gate: input schema", () => {
  const schema = {
    type: "object",
    properties: { url: { type: "string", format: "uri" }, limit: { type: "integer", minimum: 1 } },
    required: ["url"],
    additionalProperties: false,
  };

  it("refuses input that does not match the schema before any card or handler, and passes valid input unchanged", async () => {
    const { gate, approvals } = setup();
    const handler = vi.fn(ok);
    gate.register(tool("fetch", { action: "write", inputSchema: schema }), handler);
    const agent = makeAgent();
    const bad = await gate.call(callOf(agent, "fetch", { limit: 0, extra: true }), ctxOf(agent));
    expect(bad).toMatchObject({ ok: false, gate: "denied" });
    expect(bad.blockedBy).toBeUndefined();
    expect(bad.error).toMatch(/^invalid input for fetch: /);
    expect(bad.error).toContain("url");
    expect(approvals.pending()).toEqual([]);
    expect(handler).not.toHaveBeenCalled();

    const readOnly = setup();
    readOnly.gate.register(tool("fetch", { inputSchema: schema }), handler);
    expect(await readOnly.gate.call(callOf(agent, "fetch", { url: "not a uri but formats are annotations", limit: 2 }), ctxOf(agent))).toMatchObject({ ok: true });
    expect(handler).toHaveBeenCalledWith({ url: "not a uri but formats are annotations", limit: 2 }, expect.anything());
  });

  it("understands draft-07 definitions and tuples", async () => {
    const { gate } = setup();
    gate.register(tool("pair", {
      inputSchema: {
        $schema: "http://json-schema.org/draft-07/schema#",
        type: "object",
        properties: { p: { $ref: "#/definitions/pair" } },
        required: ["p"],
        definitions: { pair: { type: "array", items: [{ type: "string" }, { type: "number" }] } },
      },
    }), ok);
    const agent = makeAgent();
    expect(await gate.call(callOf(agent, "pair", { p: ["a", 1] }), ctxOf(agent))).toMatchObject({ ok: true });
    expect(await gate.call(callOf(agent, "pair", { p: [1, "a"] }), ctxOf(agent))).toMatchObject({ gate: "denied" });
  });

  it("a schema the converter cannot express leaves the check to the handler (noted in the audit log)", async () => {
    const { gate, audit } = setup();
    gate.register(tool("odd", { inputSchema: { type: "object", properties: { a: { not: { type: "string" } } } } }), ok);
    const agent = makeAgent();
    expect(await gate.call(callOf(agent, "odd", { a: "x" }), ctxOf(agent))).toMatchObject({ ok: true });
    expect(audit.list().at(-1)?.data.reasons).toContain("input-schema-unchecked");
  });
});

describe("tool gate: approval card texts", () => {
  it("titles the card with what the call will do: the tool's own phrase, else its action and main input", async () => {
    let locale: "nl" | "en" = "nl";
    const { gate, approvals } = setup({ policy: { actions: { write: "ask", publish: "ask" } }, extra: { locale: () => locale } });
    gate.register(tool("file_write", { action: "write" }), ok, { describeCall: describeWith({ nl: "het bestand {path} schrijven", en: "write the file {path}" }) });
    gate.register(tool("site_update_page", { action: "publish" }), ok);
    gate.register(tool("broken_phrase", { action: "write" }), ok, {
      describeCall: () => {
        throw new Error("bug in a describer");
      },
    });
    const a = makeAgent();
    const titleOf = async (toolId: string, input: Record<string, unknown>) => {
      const res = await gate.call(callOf(a, toolId, input), ctxOf(a));
      return approvals.get(res.approvalId!)!.title;
    };
    expect(await titleOf("file_write", { path: "site/robots.txt", content: "User-agent: *" })).toBe("SEO wil het bestand site/robots.txt schrijven");
    expect(await titleOf("site_update_page", { url: "/warmtepomp-kosten/", title: "Warmtepomp kosten 2026", description: "Wat kost een warmtepomp?" })).toBe(
      "SEO wil via site_update_page iets publiceren (url: /warmtepomp-kosten/, title: Warmtepomp kosten 2026, description: Wat kost een warmtepomp?)",
    );
    expect(await titleOf("broken_phrase", { name: "x" })).toBe("SEO wil via broken_phrase iets schrijven of wijzigen (name: x)");
    locale = "en";
    expect(await titleOf("file_write", { path: "site/sitemap.xml", content: "" })).toBe("SEO wants to write the file site/sitemap.xml");
    // A describer without the fields it needs gives way to the generic phrase.
    expect(await titleOf("file_write", { content: "x" })).toBe("SEO wants to write or change something with file_write (content: x)");
  });

  it("writes the card in the person's language (Settings.locale, read per card), whatever the agent's language", async () => {
    let locale: "nl" | "en" = "nl";
    const { gate, approvals } = setup({ policy: { actions: { internal: "ask" } }, extra: { locale: () => locale } });
    gate.register(tool("memory_save"), ok);
    const en = makeAgent({ id: "agt_en", slug: "en", language: "en" });
    await gate.call(callOf(en, "memory_save", { text: "a" }), ctxOf(en));
    locale = "en";
    await gate.call(callOf(en, "memory_save", { text: "b" }), ctxOf(en));
    const first = approvals.pending().find((x) => x.payload.input && (x.payload.input as { text: string }).text === "a");
    const second = approvals.pending().find((x) => x.payload.input && (x.payload.input as { text: string }).text === "b");
    expect(first!.explanation).toContain("(eigen gegevens van TeamBot bijwerken)");
    expect(first!.title).toContain(" wil ");
    expect(second!.explanation).toContain("(update TeamBot's own data)");
    expect(second!.title).toContain(" wants to ");
    expect([first!.explanation, second!.explanation].join(" ")).not.toContain("action.");
  });
});
