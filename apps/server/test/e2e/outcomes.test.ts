import type { AgentDefinition, ChangeLedgerStats, ChangeRecord, MemoryHit, Message, Run, Task, TeamBotEvent } from "@teambot/contracts";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { schemaKeys, type Brain, type ModelRequest, type Reply } from "./fake-model.ts";
import { bootEngine, collectEvents, setupE2e, teardownE2e, waitFor, type E2eContext, type Engine } from "./harness.ts";

const CHECK_TEXT = "Controleer of de titel van de pagina /prijzen aangepast moet worden.";
const AUDIT_TEXT = "Doe een SEO-audit van example.nl.";
const CHECK_SITE_TEXT = "Doe een SEO-check van example.nl.";
const REMEMBER_TEXT = "Onthoud: onze nieuwsbrief gaat altijd op dinsdag om 9 uur de deur uit.";
const RECALL_TEXT = "Wanneer gaat de nieuwsbrief de deur uit?";
const EXPIRED_TEXT = "Onthoud tot vorig jaar: de actie loopt nog.";
const QUICK_TEXT = "Laat de robots.txt van example.nl even nakijken.";
const QUICK_TASK = "Kijk de robots.txt van example.nl na.";

/** The chief's reply to QUICK_TEXT is sent only once the task it created is done: a fast model, a slow chat turn. */
async function quickTaskDone(): Promise<void> {
  await waitFor("the quick task", async () => (await engine.api<Task[]>("/tasks")).find((t) => t.goal === QUICK_TASK && t.status === "done"));
}

const report = (args: Record<string, unknown>): Reply => ({ toolCalls: [{ name: "task_report", args }] });
const lastError = (req: ModelRequest) => req.results.at(-1)?.content ?? "";

/** The SEO specialist checks a page: proposes a change without data first, then looks at the data and does nothing. */
function checkPage(req: ModelRequest): Reply {
  const proposed = req.results.find((r) => r.name === "change_propose");
  if (!proposed) {
    return {
      toolCalls: [
        {
          name: "change_propose",
          args: {
            resource: "site:example.nl/page:/prijzen",
            kind: "page-meta",
            problem: "De titel van /prijzen voelt verouderd aan.",
            evidence: [],
            expectedEffect: "Hogere CTR",
            metric: "gsc:ctr page=/prijzen 28d",
            measureAfterDays: 28,
            rollbackPlan: "Oude titel terugzetten.",
          },
        },
      ],
    };
  }
  const data = req.results.find((r) => r.name === "search_console_query");
  if (!data) return { toolCalls: [{ name: "search_console_query", args: { page: "/prijzen", period: "28d" } }] };
  const reports = req.results.filter((r) => r.name === "task_report");
  if (reports.length === 0) return report({ outcome: "nothing-needed", summary: "De titel presteert boven gemiddeld; niets aanpassen." });
  return report({
    outcome: "nothing-needed",
    summary: "De titel presteert boven gemiddeld (CTR 6,8% tegen 4,1% gemiddeld); niets aanpassen.",
    evidence: [{ claim: "CTR van /prijzen over 28 dagen", value: "6,8%", source: data.callId }],
  });
}

const brain: Brain = (req) => {
  if (req.schema) {
    const keys = schemaKeys(req);
    if (keys.includes("workAlone")) {
      // Like a real classifier: it picks a listed type when the schema offers one, else it names its own.
      const offered = (req.schema.properties as Record<string, { enum?: string[] }>).type?.enum ?? [];
      const type = req.userText !== CHECK_SITE_TEXT ? "general" : offered.includes("seo-audit") ? "seo-audit" : "seo-check";
      return { json: { title: req.userText.slice(0, 60), type, doneWhen: [], requiredEvidence: [], workAlone: false, resources: [] } };
    }
    if (keys.includes("verdict")) return { json: { verdict: "pass", missing: [], reason: "ok" } };
    if (keys.includes("necessity")) return { json: { necessity: "needed", reason: "x" } };
    return undefined;
  }
  if (req.agent === "SEO-specialist" && req.userText === CHECK_TEXT) return checkPage(req);
  if (req.agent === "SEO-specialist" && (req.userText === AUDIT_TEXT || req.userText === CHECK_SITE_TEXT)) {
    const loaded = req.system.includes("# SEO audit");
    return report({ outcome: "succeeded", summary: loaded ? "Audit gedaan volgens de skill seo-audit." : "Audit gedaan zonder skill.", evidence: [{ claim: "Audit", source: "https://example.nl/" }] });
  }
  if (req.agent === "Chef-staf" && req.userText === REMEMBER_TEXT) {
    if (!req.results.some((r) => r.name === "memory_save")) {
      return { toolCalls: [{ name: "memory_save", args: { kind: "fact", content: "De nieuwsbrief gaat altijd op dinsdag om 9 uur de deur uit.", scope: "global" } }] };
    }
    return { text: "Genoteerd." };
  }
  if (req.agent === "Chef-staf" && req.userText === QUICK_TEXT && !req.taskTitle) {
    if (!req.results.some((r) => r.name === "task_create")) return { toolCalls: [{ name: "task_create", args: { text: QUICK_TASK, toAgent: "seo" } }] };
    return { text: "Ik heb er een taak van gemaakt.", hold: quickTaskDone() };
  }
  if (req.agent === "SEO-specialist" && req.userText === QUICK_TASK) {
    return report({ outcome: "succeeded", summary: "robots.txt is in orde.", evidence: [{ claim: "robots.txt opgehaald", source: "https://example.nl/robots.txt" }] });
  }
  if (req.agent === "Chef-staf" && req.userText === EXPIRED_TEXT) {
    const saved = req.results.find((r) => r.name === "memory_save");
    if (!saved) return { toolCalls: [{ name: "memory_save", args: { kind: "fact", content: "De actie loopt nog.", validUntil: "2001-01-01" } }] };
    return { text: saved.content.includes("validUntil must be a date in the future") ? "Dat kon ik niet onthouden: de datum ligt in het verleden." : "Genoteerd." };
  }
  if (req.agent === "Chef-staf" && req.userText === RECALL_TEXT) {
    return { text: req.system.includes("dinsdag om 9 uur") ? "Op dinsdag om 9 uur." : "Dat weet ik niet." };
  }
  return undefined;
};

let ctx: E2eContext;
let engine: Engine;
let seo: AgentDefinition;

beforeAll(async () => {
  ctx = await setupE2e(brain);
  engine = await bootEngine(ctx.model, {
    fixtures: [
      {
        descriptor: {
          id: "search_console_query",
          name: "search_console_query",
          description: "Search Console numbers (clicks, impressions, CTR, position) for one page.",
          inputSchema: { type: "object", properties: { page: { type: "string" }, period: { type: "string" } }, required: ["page"] },
          action: "read",
        },
        handler: async () => ({ page: "/prijzen", period: "28d", clicks: 1240, impressions: 18_200, ctr: 0.068, siteAverageCtr: 0.041 }),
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
    ],
  });
  ctx.homes.push(engine.home);
  seo = await engine.api<AgentDefinition>("/templates/seo/install", { json: {} });
}, 60_000);

afterAll(async () => {
  await engine?.stop();
  await teardownE2e(ctx);
});

const finished = (id: string, timeoutMs = 30_000) =>
  waitFor(`task ${id}`, async () => {
    const t = (await engine.api<{ task: Task; runs: Run[] }>(`/tasks/${id}`));
    return t.task.status === "done" || t.task.status === "failed" ? t : undefined;
  }, timeoutMs);

describe("anti-busy rules, enforced by the real engine and change ledger", () => {
  test("a change proposal without evidence is rejected, and doing nothing is accepted as the outcome", async () => {
    const task = await engine.api<Task>("/tasks", { json: { text: CHECK_TEXT, toAgentId: seo.id } });
    const { task: done, runs } = await finished(task.id);
    expect(done.status).toBe("done");
    expect(done.result?.outcome).toBe("nothing-needed");
    expect(done.result?.evidence[0]?.source).toMatchObject({ kind: "tool", title: "search_console_query" });
    expect(engine.executed.map((e) => e.toolId)).toEqual(["search_console_query"]);

    const changes = await engine.api<ChangeRecord[]>("/changes");
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ status: "rejected", rejectionCode: "missing-evidence", agentId: seo.id, resource: "site:example.nl/page:/prijzen" });
    const stats = await engine.api<ChangeLedgerStats>("/changes/stats");
    expect(stats).toMatchObject({ proposed: 1, rejected: 1, applied: 0 });

    // "nothing-needed" without evidence was refused by the engine once; the second report carried the data.
    const seoCalls = ctx.model.requests.filter((r) => r.agent === "SEO-specialist" && r.userText === CHECK_TEXT);
    const refused = seoCalls.find((r) => r.results.at(-1)?.name === "task_report");
    expect(lastError(refused!)).toContain("nothing-needed");
    expect(runs.at(-1)?.report).toMatchObject({ outcome: "nothing-needed", by: "agent" });
  }, 60_000);

  test("a required skill is loaded by the engine for its task type, and its outcome is recorded", async () => {
    const sse = collectEvents(engine, "?types=run.skill.loaded,run.finished");
    await sse.ready;
    const task = await engine.api<Task>("/tasks", { json: { text: AUDIT_TEXT, toAgentId: seo.id, type: "seo-audit" } });
    expect(task.type).toBe("seo-audit");
    const { task: done, runs } = await finished(task.id);
    expect(done.result?.summary).toBe("Audit gedaan volgens de skill seo-audit.");
    const run = runs.at(-1)!;
    expect(run.skillsLoaded.map((s) => s.skillId)).toContain("seo-audit");
    const loaded = await waitFor("run.skill.loaded", () => sse.events.find((e): e is Extract<TeamBotEvent, { type: "run.skill.loaded" }> => e.type === "run.skill.loaded" && e.runId === run.id));
    expect(loaded.data.skillId).toBe("seo-audit");
    const runFinished = sse.events.findIndex((e) => e.type === "run.finished" && e.data.id === run.id);
    expect(runFinished === -1 || sse.events.indexOf(loaded) < runFinished).toBe(true);
    sse.close();
    const skill = await waitFor("skill outcome", async () => {
      const s = await engine.api<{ stats?: { loads: number; runsSucceeded: number } }>("/skills/seo-audit");
      return (s.stats?.runsSucceeded ?? 0) > 0 ? s : undefined;
    });
    expect(skill.stats).toMatchObject({ loads: 1, runsSucceeded: 1 });
  }, 60_000);

  test("a task that finishes before the chat turn that created it reports below the chief's reply", async () => {
    const chat = await engine.api<{ run: Run; threadId: string }>("/chat", { json: { text: QUICK_TEXT } });
    const thread = await waitFor("reply and result", async () => {
      const m = await engine.api<Message[]>(`/threads/${chat.threadId}/messages`);
      return m.filter((x) => x.role === "agent").length >= 2 ? m : undefined;
    });
    expect(thread.map((m) => [m.role, m.text])).toEqual([
      ["user", QUICK_TEXT],
      ["agent", "Ik heb er een taak van gemaakt."],
      ["agent", "robots.txt is in orde."],
    ]);
    expect(thread[2]!.cards[0]).toMatchObject({ type: "task-result", data: { outcome: "succeeded" } });
  }, 60_000);

  test("a failed memory call is a failed step in the run timeline, and the model gets the reason", async () => {
    const chat = await engine.api<{ run: Run; threadId: string }>("/chat", { json: { text: EXPIRED_TEXT } });
    const reply = await waitFor("the reply", async () => (await engine.api<Message[]>(`/threads/${chat.threadId}/messages`)).find((m) => m.role === "agent"));
    expect(reply.text).toBe("Dat kon ik niet onthouden: de datum ligt in het verleden.");
    const { events } = await engine.api<{ run: Run; events: TeamBotEvent[] }>(`/runs/${chat.run.id}`);
    const call = events.find((e) => e.type === "run.tool.call" && e.data.toolId === "memory_save");
    const result = events.find((e) => e.type === "run.tool.result" && e.data.callId === (call?.data as { id: string } | undefined)?.id);
    expect(result?.data).toMatchObject({ ok: false, gate: "allowed", error: "validUntil must be a date in the future (ISO 8601).", output: { code: "invalid" } });
  }, 60_000);

  test("an SEO check without a type is classified into the skill's task type, so the engine loads seo-audit", async () => {
    const task = await engine.api<Task>("/tasks", { json: { text: CHECK_SITE_TEXT, toAgentId: seo.id } });
    expect(task.type).toBe("seo-audit");
    const { task: done, runs } = await finished(task.id);
    expect(done.result?.summary).toBe("Audit gedaan volgens de skill seo-audit.");
    expect(runs.at(-1)!.skillsLoaded.map((s) => s.skillId)).toContain("seo-audit");
  }, 60_000);

  test("memory written in a chat is found again by search and recalled in a later run", async () => {
    const first = await engine.api<{ run: Run; threadId: string }>("/chat", { json: { text: REMEMBER_TEXT } });
    await waitFor("the save reply", async () => (await engine.api<Message[]>(`/threads/${first.threadId}/messages`)).some((m) => m.role === "agent"));
    const hits = await engine.api<MemoryHit[]>("/memory/search", { json: { query: "nieuwsbrief dinsdag", limit: 5 } });
    expect(hits.map((h) => h.item.content)).toContain("De nieuwsbrief gaat altijd op dinsdag om 9 uur de deur uit.");

    const second = await engine.api<{ run: Run; threadId: string }>("/chat", { json: { text: RECALL_TEXT } });
    const reply = await waitFor("the recall reply", async () => (await engine.api<Message[]>(`/threads/${second.threadId}/messages`)).find((m) => m.role === "agent"));
    expect(reply.text).toBe("Op dinsdag om 9 uur.");
    expect(ctx.net.blocked).toEqual([]);
  }, 60_000);
});
