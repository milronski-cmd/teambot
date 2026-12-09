import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentDefinition, Approval, Run, Settings, Task } from "@teambot/contracts";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { schemaKeys, type Brain } from "./fake-model.ts";
import { bootEngine, setupE2e, teardownE2e, waitFor, type E2eContext, type Engine, type FixtureTool } from "./harness.ts";

const TASK_TEXT = "Publiceer de nieuwe titel voor de contactpagina.";

const brain: Brain = (req) => {
  if (req.schema) {
    if (schemaKeys(req).includes("workAlone")) return { json: { title: "Titel contactpagina publiceren", type: "general", doneWhen: [], requiredEvidence: ["Publicatie"], workAlone: true, resources: [] } };
    if (schemaKeys(req).includes("verdict")) return { json: { verdict: "pass", missing: [], reason: "ok" } };
    return undefined;
  }
  if (req.agent === "SEO-specialist" && req.taskTitle) {
    const published = req.results.find((r) => r.name === "site_publish" && !r.content.includes('"error"'));
    if (!published) return { toolCalls: [{ name: "site_publish", args: { page: "/contact", title: "Contact | example.nl" } }] };
    return { toolCalls: [{ name: "task_report", args: { outcome: "succeeded", summary: "Gepubliceerd.", evidence: [{ claim: "Publicatie", source: published.callId }] } }] };
  }
  return undefined;
};

const publish: FixtureTool = {
  descriptor: {
    id: "site_publish",
    name: "site_publish",
    description: "Publish a change to a page of the website.",
    inputSchema: { type: "object", properties: { page: { type: "string" }, title: { type: "string" } }, required: ["page", "title"] },
    action: "publish",
  },
  handler: async () => ({ published: true }),
};

let ctx: E2eContext;
const engines: Engine[] = [];

beforeAll(async () => {
  ctx = await setupE2e(brain);
});

afterAll(async () => {
  for (const e of engines) await e.stop();
  await teardownE2e(ctx);
});

describe("restart of the app mid-task", () => {
  test("a task waiting for approval survives a restart and finishes after the approval", async () => {
    const home = mkdtempSync(join(tmpdir(), "tb5-e2e-restart-"));
    ctx.homes.push(home);
    const first = await bootEngine(ctx.model, { home, fixtures: [publish] });
    engines.push(first);
    const seo = await first.api<AgentDefinition>("/templates/seo/install", { json: {} });
    const task = await first.api<Task>("/tasks", { json: { text: TASK_TEXT, toAgentId: seo.id } });
    const pending = await waitFor("the approval", async () => (await first.api<Approval[]>("/approvals")).find((a) => a.status === "pending"));
    await waitFor("the waiting run", async () => (await first.api<Run[]>(`/runs?taskId=${task.id}`)).find((r) => r.status === "waiting-approval"));

    await first.stop();
    engines.pop();
    expect(first.executed).toEqual([]);

    const second = await bootEngine(ctx.model, { home, fixtures: [publish] });
    engines.push(second);
    // Settings, agents and the task came back from TEAMBOT_HOME.
    const settings = await second.api<Settings>("/settings");
    expect(Object.keys(settings.providers)).toEqual(["fake"]);
    expect((await second.api<{ agent: AgentDefinition }[]>("/agents")).map((a) => a.agent.slug).sort()).toEqual(["chief-of-staff", "seo"]);
    const resumed = await second.api<{ task: Task }>(`/tasks/${task.id}`);
    expect(["queued", "running", "waiting-approval"]).toContain(resumed.task.status);

    // The resumed run asks for the same publish again; the gate shows the same card instead of a second one.
    const again = await waitFor("the approval after the restart", async () => (await second.api<Approval[]>("/approvals")).find((a) => a.status === "pending"), 30_000);
    expect(again.id).toBe(pending.id);
    await second.api<Approval>(`/approvals/${again.id}`, { json: { approve: true, scope: "once" } });

    const done = await waitFor("the task to finish", async () => {
      const t = (await second.api<{ task: Task; runs: Run[] }>(`/tasks/${task.id}`));
      return t.task.status === "done" || t.task.status === "failed" ? t : undefined;
    }, 30_000);
    expect(done.task.status).toBe("done");
    expect(done.task.result?.outcome).toBe("succeeded");
    expect(second.executed).toHaveLength(1);
    expect(done.runs.length).toBeGreaterThanOrEqual(2);
    expect(done.runs.filter((r) => r.status === "running" || r.status === "waiting-approval")).toEqual([]);
    expect(ctx.net.blocked).toEqual([]);
  }, 120_000);
});
