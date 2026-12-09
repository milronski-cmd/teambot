import { describe, expect, it } from "vitest";
import { allowedInChat, CHAT_SCOPE_ERROR } from "@teambot/contracts";
import { FREE, callOf, ctxOf, ok, setup, tool } from "./gate-fixtures.ts";
import { makeAgent } from "./helpers.ts";

describe("tool gate: chat scope", () => {
  it("refuses tools that change the outside world in a chat call, before any approval is asked", async () => {
    const { gate, approvals } = setup({ policy: { actions: FREE } });
    gate.register(tool("site_read"), ok);
    gate.register(tool("memory_save", { action: "internal" }), ok);
    gate.register(tool("task_create", { action: "internal" }), ok);
    gate.register(tool("site_update_page", { action: "publish", requiresChangeProposal: true }), ok);
    gate.register(tool("file_write", { action: "write" }), ok);
    gate.register(tool("odd_read", { capabilities: ["external-change"] }), ok);
    gate.register(tool("change_propose", { action: "internal" }), ok);
    const agent = makeAgent({ access: { tools: ["*"], policy: { publish: "ask", write: "ask" } } });
    const chat = (toolId: string) => gate.call(callOf(agent, toolId, { page: "/x/" }), { ...ctxOf(agent), chat: true });

    for (const id of ["site_read", "memory_save", "task_create"]) expect((await chat(id)).ok, id).toBe(true);
    for (const id of ["site_update_page", "file_write", "odd_read", "change_propose"]) {
      const res = await chat(id);
      expect(res, id).toMatchObject({ ok: false, gate: "denied", error: CHAT_SCOPE_ERROR });
    }
    expect(approvals.pending()).toHaveLength(0);
  });

  it("leaves task calls and callers that do not mark a chat as before", async () => {
    const { gate } = setup({ policy: { actions: FREE } });
    gate.register(tool("file_write", { action: "write" }), ok);
    const agent = makeAgent({ access: { tools: ["*"], policy: FREE } });
    expect((await gate.call(callOf(agent, "file_write", {}, { taskId: "tsk_1" }), ctxOf(agent, { taskId: "tsk_1" }))).ok).toBe(true);
    expect((await gate.call(callOf(agent, "file_write"), ctxOf(agent))).ok).toBe(true);
  });

  it("allowedInChat: reads and TeamBot's own state, never changes, proposals or task-only platform tools", () => {
    const d = (over: Parameters<typeof tool>[1] = {}) => tool("x", over);
    expect(allowedInChat(d())).toBe(true);
    expect(allowedInChat(d({ action: "internal" }))).toBe(true);
    expect(allowedInChat(d({ capabilities: ["reads-untrusted", "sensitive-data"] }))).toBe(true);
    for (const action of ["write", "publish", "spend-money", "message-people", "system-change"] as const) expect(allowedInChat(d({ action })), action).toBe(false);
    expect(allowedInChat(d({ requiresChangeProposal: true }))).toBe(false);
    expect(allowedInChat(d({ capabilities: ["costs-money"] }))).toBe(false);
    for (const id of ["change_propose", "change_evaluate", "council_deliberate", "resource_claim", "task_report"]) {
      expect(allowedInChat(tool(id, { action: "internal" })), id).toBe(false);
    }
  });
});
