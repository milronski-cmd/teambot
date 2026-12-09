import { describe, expect, it } from "vitest";
import { PLATFORM_TOOLS, ToolFailure, type AgentDefinition, type ToolContext } from "@teambot/contracts";
import { Db, EventLog } from "@teambot/store";
import { createGatewayTools, createNotifier, type PushMessage } from "../src/index.ts";
import { quietLog } from "./helpers.ts";

function setup(agentLimits?: { changesPerDay?: number; infoPerDay?: number }) {
  const db = Db.memory();
  const bus = new EventLog(db);
  const pushed: PushMessage[] = [];
  const notifier = createNotifier({
    db,
    bus,
    log: quietLog,
    pushSenders: [{ kind: "apns", accepts: () => true, send: async (_d, m) => (pushed.push(m), { ok: true }) }],
    gateway: {
      pushTargets: () => [{ id: "dev_1", name: "iPhone", platform: "ios", pushToken: "ab".repeat(32), pairedAt: "2026-12-01T00:00:00Z", revoked: false }],
      setPushToken: () => undefined,
      sendToOwners: async () => 0,
      closeActions: async () => {},
    },
    ...(agentLimits ? { agentLimits } : {}),
  });
  const [tool] = createGatewayTools(notifier);
  const ctx = { agent: { id: "agt_seo", name: "SEO" } as AgentDefinition, runId: "run_1", taskId: "tsk_1", reportCost: () => {}, lookupCall: () => undefined } as ToolContext;
  /** What the model gets: the output, or the detail of a ToolFailure (a failed call for the gate). */
  const call = (input: Record<string, unknown>) =>
    tool!.handler(input, ctx).catch((err: unknown) => {
      if (err instanceof ToolFailure) return { failed: true, ...(err.output as object) };
      throw err;
    });
  return { tool: tool!, call, notifier, pushed };
}

describe("notify tool", () => {
  it("is the internal platform tool, with its description from the prompt file", () => {
    const { tool } = setup();
    expect(tool.descriptor).toMatchObject({ id: "notify", action: PLATFORM_TOOLS.notify.action, capabilities: [], source: "core", deferred: false, requiresChangeProposal: false });
    expect(tool.descriptor.action).toBe("internal");
    expect(tool.descriptor.description).toContain("ask_user");
    const props = tool.descriptor.inputSchema.properties as Record<string, { enum?: string[] }>;
    expect(props.reason?.enum).toEqual(["info", "important-change"]);
    expect(props.priority?.enum).toEqual(["low", "normal", "high"]);
  });

  it("refuses questions, approvals, urgent and empty notices as data the model can act on", async () => {
    const { call, pushed, notifier } = setup();
    for (const input of [
      { title: "Mag ik publiceren?", reason: "needs-you" },
      { title: "Site plat", reason: "important-change", priority: "urgent" },
      { title: "  ", reason: "info" },
      { reason: "info" },
    ]) {
      expect(await call(input)).toMatchObject({ failed: true, success: false, code: "invalid" });
    }
    await notifier.idle();
    expect(pushed).toEqual([]);
    expect(notifier.pendingSummary()).toEqual([]);
  });

  it("sends an important change to the phone and info to the summary", async () => {
    const { call, pushed, notifier } = setup();
    expect(await call({ title: "/pricing staat op 3", body: "Was 9 vorige week.", reason: "important-change" })).toEqual({
      success: true,
      status: "alert",
      note: "Sent. The person gets it as a notification; do not send it again.",
    });
    expect(await call({ title: "Sitemap opnieuw ingediend", reason: "info" })).toMatchObject({ success: true, status: "summary" });
    await notifier.idle();
    expect(pushed.map((p) => [p.title, p.link])).toEqual([["SEO: /pricing staat op 3", "/runs?task=tsk_1&run=run_1"]]);
    expect(notifier.pendingSummary().map((i) => i.title)).toEqual(["SEO: Sitemap opnieuw ingediend"]);
  });

  it("tells the agent when its limit moved a notice to the summary or stopped it", async () => {
    const { call } = setup({ changesPerDay: 1, infoPerDay: 2 });
    expect(await call({ title: "Een", reason: "important-change" })).toMatchObject({ status: "alert" });
    const capped = (await call({ title: "Twee", reason: "important-change" })) as { status: string; note: string };
    expect(capped.status).toBe("summary");
    expect(capped.note).toMatch(/limit of important-change/);
    expect(await call({ title: "Twee", reason: "important-change" })).toMatchObject({ success: true, status: "duplicate" });
    expect(await call({ title: "Drie", reason: "info" })).toMatchObject({ failed: true, success: false, code: "rate-limited" });
  });
});
