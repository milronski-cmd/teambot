import { describe, expect, it } from "vitest";
import type { GenerateRequest, ToolCallContext } from "@teambot/contracts";
import { callTool, FakeGate, harness, makeAgent, makeTask, say, tool } from "./fakes.ts";

class ScopeGate extends FakeGate {
  readonly contexts: ToolCallContext[] = [];
  override async call(call: Parameters<FakeGate["call"]>[0], ctx: ToolCallContext) {
    this.contexts.push(ctx);
    return super.call(call, ctx);
  }
}

function gate(): ScopeGate {
  const g = new ScopeGate();
  g.register(tool("site_read"), async () => ({ title: "Kosten" }));
  g.register(tool("site_update_page", { action: "publish", requiresChangeProposal: true }), async () => "published");
  g.register(tool("file_write", { action: "write" }), async () => "written");
  g.register(tool("task_create", { action: "internal" }), async () => ({ taskId: "tsk_9" }));
  g.register(tool("change_propose", { action: "internal" }), async () => ({ id: "chg_1" }));
  return g;
}

const offered = (req: GenerateRequest | undefined) => (req?.tools ?? []).map((t) => t.id).sort();

describe("chat scope", () => {
  it("offers a chat run only reads and TeamBot's own tools, and marks its gate calls as chat", async () => {
    const g = gate();
    const h = harness([callTool("site_read"), say("De titel is Kosten.")], { tools: g });
    const run = await h.runtime.run({ agent: makeAgent(), input: "Wat is de titel van de kostenpagina?", threadId: "thr_1" });
    expect(run.status).toBe("succeeded");
    expect(offered(h.model.requests[0])).toEqual(["ask_user", "site_read", "task_create"]);
    expect(g.contexts[0]).toMatchObject({ chat: true });
    expect(g.contexts[0]?.taskId).toBeUndefined();
  });

  it("keeps the full offer for task runs, without the chat mark", async () => {
    const g = gate();
    const h = harness([callTool("site_read"), say("ok")], { tools: g });
    await h.runtime.run({ agent: makeAgent(), input: "x", task: makeTask() });
    expect(offered(h.model.requests[0])).toEqual(expect.arrayContaining(["change_propose", "file_write", "site_read", "site_update_page", "task_report"]));
    expect(g.contexts[0]?.chat).toBeUndefined();
  });

  it("still sends a chat call of a task-only tool to the gate, marked as chat, so the refusal is on record", async () => {
    const g = gate();
    const h = harness([callTool("site_update_page", { page: "/" }), say("Dat doe ik via een taak.")], { tools: g });
    await h.runtime.run({ agent: makeAgent(), input: "Pas de titel aan" });
    expect(g.calls.map((c) => c.toolId)).toEqual(["site_update_page"]);
    expect(g.contexts[0]).toMatchObject({ chat: true });
  });
});
