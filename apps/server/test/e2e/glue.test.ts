import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentDefinition, AgentStatus, AuditEntry, ChangeRecord, Routine, Run, Task, TeamBotEvent } from "@teambot/contracts";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { schemaKeys, type Brain, type ModelRequest, type Reply } from "./fake-model.ts";
import { bootEngine, collectEvents, setupE2e, teardownE2e, waitFor, type E2eContext, type Engine, type FixtureTool } from "./harness.ts";

const DAY = 86_400_000;
const METRIC = "gsc:ctr page=/prijzen 28d";
const IMPROVE_TEXT = "Verbeter de titel van /prijzen.";

const fixtures: FixtureTool[] = [
  {
    descriptor: {
      id: "search_console_query",
      name: "search_console_query",
      description: "Search Console numbers for a page.",
      inputSchema: { type: "object", properties: { page: { type: "string" }, period: { type: "string" } }, required: ["page"] },
      action: "read",
    },
    handler: async () => ({ page: "/prijzen", ctr: 0.021, clicks: 100 }),
  },
  {
    descriptor: {
      id: "site_publish",
      name: "site_publish",
      description: "Publish a change to a page of the website.",
      inputSchema: { type: "object", properties: { page: { type: "string" }, title: { type: "string" } }, required: ["page", "title"] },
      action: "publish",
      requiresChangeProposal: true,
    },
    handler: async () => ({ published: true }),
  },
];

const call = (name: string, args: Record<string, unknown>): Reply => ({ toolCalls: [{ name, args }] });

/** Data first, then a change proposal on that data, then the publish under the proposal, then the report. */
function improveTitle(req: ModelRequest): Reply {
  const data = req.results.find((r) => r.name === "search_console_query");
  if (!data) return call("search_console_query", { page: "/prijzen", period: "28d" });
  const proposed = req.results.find((r) => r.name === "change_propose");
  if (!proposed) {
    return call("change_propose", {
      resource: "site:example.nl/page:/prijzen",
      kind: "page-meta",
      problem: "De CTR van /prijzen is 2,1%, onder het gemiddelde van de site.",
      evidence: [{ claim: "CTR van /prijzen over 28 dagen", value: "2,1%", source: { kind: "tool", ref: data.callId } }],
      expectedEffect: "Hogere CTR",
      metric: METRIC,
      metricDirection: "up",
      baseline: 100,
      measureAfterDays: 28,
      rollbackPlan: "Oude titel terugzetten.",
    });
  }
  const proposalId = (JSON.parse(proposed.content) as { changeProposalId?: string }).changeProposalId;
  const published = req.results.find((r) => r.name === "site_publish");
  if (!published) return call("site_publish", { page: "/prijzen", title: "Prijzen 2027 | Example", changeProposalId: proposalId });
  return call("task_report", { outcome: "succeeded", summary: "Nieuwe titel gepubliceerd.", evidence: [{ claim: "Titel gepubliceerd", source: published.callId }] });
}

const brain: Brain = (req) => {
  if (req.schema) {
    const keys = schemaKeys(req);
    if (keys.includes("workAlone")) return { json: { title: req.userText.slice(0, 60), type: "general", doneWhen: [], requiredEvidence: [], workAlone: true, resources: [] } };
    if (keys.includes("verdict")) return { json: { verdict: "pass", missing: [], reason: "ok" } };
    if (keys.includes("necessity")) return { json: { necessity: "needed", reason: "De CTR ligt onder het gemiddelde." } };
    return undefined;
  }
  if (req.agent === "SEO-specialist" && req.userText === IMPROVE_TEXT) return improveTitle(req);
  if (req.taskTitle) return call("task_report", { outcome: "succeeded", summary: "Gedaan.", evidence: [{ claim: "Gedaan", source: "https://example.nl/" }] });
  return { text: "Goed." };
};

let ctx: E2eContext;
beforeAll(async () => {
  ctx = await setupE2e(brain);
});
afterAll(() => teardownE2e(ctx));

async function boot(opts: Parameters<typeof bootEngine>[1] = {}): Promise<{ engine: Engine; seo: AgentDefinition }> {
  const engine = await bootEngine(ctx.model, { fixtures, ...opts });
  if (!ctx.homes.includes(engine.home)) ctx.homes.push(engine.home);
  const agents = await engine.api<{ agent: AgentDefinition }[]>("/agents");
  const seo = agents.find((a) => a.agent.slug === "seo")?.agent ?? (await engine.api<AgentDefinition>("/templates/seo/install", { json: {} }));
  return { engine, seo };
}

const finished = (engine: Engine, id: string) =>
  waitFor(`task ${id} to finish`, async () => {
    const t = (await engine.api<{ task: Task }>(`/tasks/${id}`)).task;
    return ["done", "failed", "cancelled"].includes(t.status) ? t : undefined;
  });

describe("glue between the packages, end to end", () => {
  test("an applied change is measured from the goal's KPI reading once its measurement date has passed", async () => {
    let offset = 0;
    const { engine, seo } = await boot({ extra: { now: () => new Date(Date.now() + offset) } });
    try {
      const goal = await engine.api<{ id: string }>("/goals/gol_e2e_ctr", {
        method: "PUT",
        json: { id: "gol_e2e_ctr", title: "Betere CTR", kpis: [{ id: "kpi_e2e_ctr", name: "CTR /prijzen", target: 130, measure: METRIC }], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
      });
      const task = await engine.api<Task>("/tasks", { json: { text: IMPROVE_TEXT, toAgentId: seo.id } });
      const approval = await waitFor("the publish approval", async () => (await engine.api<{ id: string; status: string }[]>("/approvals")).find((a) => a.status === "pending"));
      await engine.api(`/approvals/${approval.id}`, { json: { approve: true, scope: "once" } });
      expect((await finished(engine, task.id)).status).toBe("done");
      expect(engine.executed.map((e) => e.toolId)).toEqual(["search_console_query", "site_publish"]);

      const [change] = await engine.api<ChangeRecord[]>("/changes");
      expect(change).toMatchObject({ status: "measuring", metric: METRIC, baseline: 100, agentId: seo.id });
      expect(change!.evidence[0]?.source.kind).toBe("tool");

      // A KPI tracker records the value after the measurement date; then the clock passes that date.
      engine.services.orchestrator.goals.recordReading({
        goalId: goal.id,
        kpiId: "kpi_e2e_ctr",
        value: 140,
        at: new Date(Date.parse(change!.measureAt!) + DAY).toISOString(),
        source: { kind: "api", ref: "gsc", at: new Date().toISOString() },
      });
      offset = 30 * DAY;
      const measured = await waitFor("the change to be measured", async () => {
        const c = (await engine.api<ChangeRecord[]>("/changes")).find((x) => x.id === change!.id);
        return c && c.status !== "measuring" ? c : undefined;
      });
      expect(measured).toMatchObject({ status: "kept", result: 140, verdict: "improved" });
      expect((await engine.api<{ proposed: number; applied: number }>(`/changes/stats?agentId=${seo.id}`)).applied).toBe(1);
    } finally {
      await engine.stop();
    }
  }, 60_000);

  test("an agent over its token budget is paused, shown as over-budget, and still is after a restart", async () => {
    const home = mkdtempSync(join(tmpdir(), "tb5-e2e-budget-"));
    ctx.homes.push(home);
    let { engine, seo } = await boot({ home });
    const statuses = collectEvents(engine, "?types=agent.status,budget.limit");
    await statuses.ready;
    try {
      // Understanding the task is one model call on the agent's account (120 tokens): it is allowed before the
      // call and over the limit after it, so the orchestrator pauses the task before a run starts.
      await engine.api(`/agents/${seo.id}`, { method: "PUT", json: { ...seo, budget: { tokensPerDay: 100 } } });
      const task = await engine.api<Task>("/tasks", { json: { text: "Eerste klus.", toAgentId: seo.id } });
      const held = await waitFor("the task to pause on the budget", async () => {
        const t = await engine.api<{ task: Task; runs: Run[] }>(`/tasks/${task.id}`);
        return t.task.status === "paused" ? t : undefined;
      });
      expect(held.runs).toEqual([]);
      expect(ctx.model.requests.filter((r) => r.agent === "SEO-specialist" && r.userText === "Eerste klus.")).toEqual([]);
      const state = async () => (await engine.api<{ agent: AgentDefinition; status: AgentStatus }[]>("/agents")).find((a) => a.agent.id === seo.id)!.status.state;
      await waitFor("over-budget status", async () => ((await state()) === "over-budget" ? true : undefined));
      await waitFor("the budget.limit event", async () => statuses.events.find((e) => e.type === "budget.limit" && e.agentId === seo.id));
      const seoStates = statuses.events.filter((e): e is Extract<TeamBotEvent, { type: "agent.status" }> => e.type === "agent.status" && e.agentId === seo.id).map((e) => e.data.state);
      expect(seoStates.at(-1)).toBe("over-budget");
      statuses.close();
      await engine.stop();

      ({ engine, seo } = await boot({ home }));
      expect(await state()).toBe("over-budget");
    } finally {
      statuses.close();
      await engine.stop();
    }
  }, 60_000);

  test("a CLI agent reaches exactly its own tools over TeamBot's MCP server, with a per-run token", async () => {
    const { engine, seo } = await boot();
    try {
      const access = await engine.services.mcp.issueRunAccess({ agent: seo, runId: "run_e2e_cli", taskId: "tsk_e2e_cli" });
      const transport = access.http.transport;
      if (transport.kind !== "http") throw new Error("expected the http transport");
      let id = 0;
      const rpc = async (method: string, params: Record<string, unknown>, headers = transport.headers ?? {}) => {
        const res = await fetch(transport.url, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
          body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
        });
        return { status: res.status, body: (await res.json()) as { result?: Record<string, unknown>; error?: { message: string } } };
      };
      const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } });
      expect(init.status).toBe(200);
      const list = await rpc("tools/list", {});
      const names = ((list.body.result?.["tools"] ?? []) as { name: string }[]).map((t) => t.name);
      expect(names).toEqual(expect.arrayContaining(["task_report", "memory_save", "search_console_query", "site_publish"]));

      const read = await rpc("tools/call", { name: "search_console_query", arguments: { page: "/prijzen" } });
      expect(read.body.result?.["isError"]).not.toBe(true);
      expect(engine.executed).toEqual([{ toolId: "search_console_query", input: { page: "/prijzen" } }]);
      const audit = await engine.api<AuditEntry[]>("/audit?from=0");
      expect(audit.some((e) => JSON.stringify(e).includes(seo.id) && JSON.stringify(e).includes("search_console_query"))).toBe(true);

      const publish = await rpc("tools/call", { name: "site_publish", arguments: { page: "/", title: "x" } });
      expect(JSON.stringify(publish.body)).toContain("changeProposalId");
      expect(engine.executed).toHaveLength(1);

      expect((await rpc("tools/list", {}, { authorization: "Bearer not-a-token" })).status).toBe(401);
      access.revoke();
      expect((await rpc("tools/list", {})).status).toBe(401);
    } finally {
      await engine.stop();
    }
  }, 60_000);

  test("a knowledge watcher gets its own quiet routine, which goes when the watcher goes", async () => {
    const { engine, seo } = await boot();
    try {
      const watcher = { id: "wat_e2e_blog", kind: "rss", target: "https://example.com/feed.xml", agentIds: [seo.id] };
      await engine.api(`/knowledge/watchers/${watcher.id}`, { method: "PUT", json: watcher });
      const mine = (rs: Routine[]) => rs.filter((r) => r.job?.kind === "knowledge.watch" && r.job.payload["watcherId"] === watcher.id);
      const [routine] = mine(await engine.api<Routine[]>("/routines"));
      expect(routine).toMatchObject({ enabled: true, quietWhenNothing: true, trigger: { kind: "cron" } });
      await engine.api(`/knowledge/watchers/${watcher.id}`, { method: "DELETE" });
      expect(mine(await engine.api<Routine[]>("/routines"))).toEqual([]);
      expect(ctx.net.blocked).toEqual([]);
    } finally {
      await engine.stop();
    }
  }, 60_000);
});
