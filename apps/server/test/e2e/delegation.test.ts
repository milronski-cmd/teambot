import type { AgentDefinition, Approval, Message, Run, Task, TaskStepRecord, TeamBotEvent } from "@teambot/contracts";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { schemaKeys, type Brain } from "./fake-model.ts";
import { bootEngine, collectEvents, setupE2e, teardownE2e, waitFor, type E2eContext, type Engine } from "./harness.ts";

const TASK_TEXT = "Verbeter de homepage-titel van example.nl zodat meer mensen doorklikken.";
const NEW_TITLE = "Zonnepanelen vergelijken | Eerlijk advies | example.nl";

/**
 * The scripted models: the chief of staff turns the chat message into a task and delegates it to the SEO specialist,
 * who publishes the new title (a tool on policy "ask") and reports it with the publish call as evidence.
 */
const brain: Brain = (req) => {
  if (req.schema) {
    const keys = schemaKeys(req);
    if (keys.includes("workAlone")) return { json: { title: "Homepage-titel verbeteren", type: "general", doneWhen: ["De nieuwe titel staat live"], requiredEvidence: [], workAlone: false, resources: [] } };
    if (keys.includes("verdict")) return { json: { verdict: "pass", missing: [], reason: "De publicatie is met een tool-aanroep aangetoond." } };
    return undefined;
  }
  if (req.agent === "Chef-staf" && !req.taskTitle) {
    if (!req.results.some((r) => r.name === "task_create")) return { toolCalls: [{ name: "task_create", args: { text: TASK_TEXT } }] };
    return { text: "Ik heb er een taak van gemaakt. De SEO-specialist pakt de titel op." };
  }
  if (req.agent === "Chef-staf" && req.taskTitle) {
    if (req.system.includes("The colleagues you delegated to have finished")) {
      return {
        toolCalls: [
          {
            name: "task_report",
            args: { outcome: "succeeded", summary: `De SEO-specialist heeft de nieuwe titel gepubliceerd: ${NEW_TITLE}`, evidence: [{ claim: "Nieuwe titel gepubliceerd door de SEO-specialist", value: NEW_TITLE, source: "subtask" }] },
          },
        ],
      };
    }
    return {
      toolCalls: [
        {
          name: "task_report",
          args: {
            outcome: "delegate",
            summary: "De titel is SEO-werk; de SEO-specialist doet het.",
            subtasks: [{ agent: "seo", title: "Homepage-titel herschrijven en publiceren", goal: `Schrijf en publiceer een betere titel voor de homepage van example.nl.`, doneWhen: ["De nieuwe titel staat live"], requiredEvidence: ["Publicatie van de nieuwe titel"] }],
          },
        },
      ],
    };
  }
  if (req.agent === "SEO-specialist" && req.taskTitle) {
    const published = req.results.find((r) => r.name === "site_publish");
    if (!published) return { toolCalls: [{ name: "site_publish", args: { page: "/", title: NEW_TITLE } }] };
    return {
      toolCalls: [{ name: "task_report", args: { outcome: "succeeded", summary: "Nieuwe titel gepubliceerd.", evidence: [{ claim: "Publicatie van de nieuwe titel", value: NEW_TITLE, source: published.callId }] } }],
    };
  }
  return undefined;
};

let ctx: E2eContext;
let engine: Engine;

beforeAll(async () => {
  ctx = await setupE2e(brain);
  engine = await bootEngine(ctx.model, {
    fixtures: [
      {
        descriptor: {
          id: "site_publish",
          name: "site_publish",
          description: "Publish a change to a page of the website (title or text).",
          inputSchema: { type: "object", properties: { page: { type: "string" }, title: { type: "string" } }, required: ["page", "title"] },
          action: "publish",
          capabilities: ["external-change"],
        },
        handler: async (input) => ({ published: true, page: (input as { page: string }).page, at: "2026-12-09T10:00:00.000Z" }),
      },
    ],
  });
  ctx.homes.push(engine.home);
}, 60_000);

afterAll(async () => {
  await engine?.stop();
  await teardownE2e(ctx);
});

describe("chat -> task -> delegation -> approval -> evidence (real engine, scripted model)", () => {
  test("the whole flow runs through the real packages and the API", async () => {
    const sse = collectEvents(engine);
    await sse.ready;
    // The desktop shell's subscription (apps/desktop SHELL_EVENT_TYPES; that package pulls in Electron).
    const shell = collectEvents(engine, "?types=agent.status,agent.updated,agent.removed,approval.requested,approval.resolved,host.control,notification");
    await shell.ready;
    const seo = await engine.api<AgentDefinition>("/templates/seo/install", { json: {} });
    expect(seo.slug).toBe("seo");

    const chat = await engine.api<{ run: Run; threadId: string }>("/chat", { json: { text: TASK_TEXT } });
    expect(chat.run.status).toBe("running");

    const parent = await waitFor("the task from the chat", async () => (await engine.api<Task[]>("/tasks")).find((t) => !t.parentTaskId));
    expect(parent.goal).toBe(TASK_TEXT);

    const approval = await waitFor("the publish approval", async () => (await engine.api<Approval[]>("/approvals")).find((a) => a.status === "pending"));
    expect(approval.agentId).toBe(seo.id);
    expect(engine.executed).toEqual([]);
    const child = (await engine.api<Task[]>("/tasks")).find((t) => t.parentTaskId === parent.id)!;
    expect(child.ownerAgentId).toBe(seo.id);
    await waitFor("the run waiting for approval", async () => (await engine.api<Run[]>(`/runs?taskId=${child.id}`)).find((r) => r.status === "waiting-approval"));

    const decided = await engine.api<Approval>(`/approvals/${approval.id}`, { json: { approve: true, scope: "once" } });
    expect(decided.status).toBe("approved");

    const done = await waitFor("the parent task to finish", async () => {
      const t = (await engine.api<{ task: Task }>(`/tasks/${parent.id}`)).task;
      return t.status === "done" || t.status === "failed" ? t : undefined;
    }, 30_000);
    expect(done.status).toBe("done");
    expect(done.result?.outcome).toBe("succeeded");
    expect(engine.executed).toEqual([{ toolId: "site_publish", input: { page: "/", title: NEW_TITLE } }]);

    // Exactly one owner per task: the chief owns the parent, the specialist the one subtask.
    const detail = await engine.api<{ task: Task; runs: Run[]; subtasks: Task[]; steps: TaskStepRecord[] }>(`/tasks/${parent.id}`);
    expect(detail.subtasks).toHaveLength(1);
    expect(detail.subtasks[0]!.ownerAgentId).toBe(seo.id);
    expect(detail.task.ownerAgentId).not.toBe(seo.id);
    const childDone = (await engine.api<{ task: Task; runs: Run[] }>(`/tasks/${child.id}`));
    expect(childDone.task.status).toBe("done");
    const evidence = childDone.task.result?.evidence ?? [];
    expect(evidence).toHaveLength(1);
    expect(evidence[0]!.source).toMatchObject({ kind: "tool", title: "site_publish" });
    expect(childDone.runs.at(-1)?.status).toBe("succeeded");

    // The chat reply landed in the thread.
    const messages = await waitFor("the chat reply", async () => {
      const m = await engine.api<Message[]>(`/threads/${chat.threadId}/messages`);
      return m.some((x) => x.role === "agent") ? m : undefined;
    });
    expect(messages.map((m) => m.role)).toContain("user");

    // The SSE stream showed it in order.
    await waitFor("the task.updated done event", () => sse.events.find((e) => e.type === "task.updated" && e.data.id === parent.id && e.data.status === "done"));
    sse.close();
    const at = (pred: (e: TeamBotEvent) => boolean, what: string) => {
      const i = sse.events.findIndex(pred);
      expect(i, what).toBeGreaterThanOrEqual(0);
      return i;
    };
    const order = [
      at((e) => e.type === "run.started" && e.data.id === chat.run.id, "chat run started"),
      at((e) => e.type === "task.created" && e.data.id === parent.id, "parent task created"),
      at((e) => e.type === "task.created" && e.data.id === child.id, "subtask created"),
      at((e) => e.type === "run.tool.call" && e.data.toolId === "site_publish", "publish call"),
      at((e) => e.type === "approval.requested" && e.data.id === approval.id, "approval requested"),
      at((e) => e.type === "approval.resolved" && e.data.id === approval.id, "approval resolved"),
      at((e) => e.type === "run.tool.result" && e.data.ok === true && sse.events.some((c) => c.type === "run.tool.call" && c.data.toolId === "site_publish" && c.data.id === e.data.callId), "publish result"),
      at((e) => e.type === "task.updated" && e.data.id === child.id && e.data.status === "done", "subtask done"),
      at((e) => e.type === "task.updated" && e.data.id === parent.id && e.data.status === "done", "parent done"),
    ];
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    const seqs = sse.events.map((e) => e.seq);
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
    expect(ctx.net.blocked).toEqual([]);
    const notices = sse.events.filter((e): e is Extract<TeamBotEvent, { type: "system" }> => e.type === "system").map((e) => `${e.data.level}: ${e.data.message}`);
    expect(notices.filter((n) => !n.startsWith("info"))).toEqual([]);

    // What the desktop indicator lives on: the agent's states, the approval, and a needs-you notice for it.
    const seoStates = () => shell.events.filter((e): e is Extract<TeamBotEvent, { type: "agent.status" }> => e.type === "agent.status" && e.agentId === seo.id).map((e) => e.data.state);
    await waitFor("the specialist back to idle", () => (seoStates().at(-1) === "idle" ? true : undefined));
    shell.close();
    expect(seoStates()).toEqual(expect.arrayContaining(["working", "waiting-approval", "idle"]));
    expect(seoStates().indexOf("waiting-approval")).toBeLessThan(seoStates().lastIndexOf("idle"));
    const shellAt = (pred: (e: TeamBotEvent) => boolean) => shell.events.findIndex(pred);
    const requested = shellAt((e) => e.type === "approval.requested" && e.data.id === approval.id);
    const needsYou = shellAt((e) => e.type === "notification" && e.data.reason === "needs-you" && e.data.title === approval.title);
    const resolved = shellAt((e) => e.type === "approval.resolved" && e.data.id === approval.id);
    expect([requested, needsYou, resolved].every((i) => i >= 0)).toBe(true);
    expect(requested).toBeLessThan(needsYou);
    expect(needsYou).toBeLessThan(resolved);
    const shellTypes = new Set(["agent.status", "agent.updated", "agent.removed", "approval.requested", "approval.resolved", "host.control", "notification"]);
    expect(shell.events.filter((e) => !shellTypes.has(e.type))).toEqual([]);
  }, 90_000);
});
