import { describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import type { Message, Run } from "@teambot/contracts";
import { LiveReplies } from "../src/live/live-replies.ts";
import { connectLive } from "../src/live/sync.ts";
import { MemoryBus, memoryLiveEvents } from "../src/mock/bus.ts";

const at = "2026-12-09T08:00:00.000Z";
const run = (id: string, threadId: string, status: Run["status"] = "running") =>
  ({ id, taskId: "tsk_1", agentId: "agt_mila", threadId, model: "m", status, startedAt: at, skillsLoaded: [], usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 } }) as unknown as Run;
const message = (id: string, threadId: string, text: string): Message => ({ id, threadId, role: "agent", agentId: "agt_mila", text, cards: [], at }) as Message;

describe("LiveReplies", () => {
  it("streams by message id, marks done, and drops the reply once the saved message arrives", () => {
    const bus = new MemoryBus(() => new Date(at));
    const replies = new LiveReplies();
    bus.subscribe((e) => replies.note(e));
    const listener = vi.fn();
    replies.subscribe("thr_1", listener);
    bus.publish({ type: "run.started", runId: "run_1", data: run("run_1", "thr_1") });
    bus.publish({ type: "run.text", runId: "run_1", agentId: "agt_mila", data: { delta: "Hallo ", messageId: "msg_1" } });
    bus.publish({ type: "run.text", runId: "run_1", data: { delta: "Ronnie", messageId: "msg_1" } });
    expect(replies.replies("thr_1")).toMatchObject([{ messageId: "msg_1", text: "Hallo Ronnie", done: false, agentId: "agt_mila" }]);
    bus.publish({ type: "run.finished", runId: "run_1", data: run("run_1", "thr_1", "succeeded") });
    expect(replies.replies("thr_1")[0]!.done).toBe(true);
    bus.publish({ type: "message.created", runId: "run_1", data: message("msg_1", "thr_1", "Hallo Ronnie") });
    expect(replies.replies("thr_1")).toEqual([]);
    expect(listener).toHaveBeenCalledTimes(4);
  });

  it("drops everything a run streamed once its saved message arrives under another id (the engine's ids)", () => {
    const bus = new MemoryBus(() => new Date(at));
    const replies = new LiveReplies();
    bus.subscribe((e) => replies.note(e));
    bus.publish({ type: "run.started", runId: "run_1", data: run("run_1", "thr_1") });
    bus.publish({ type: "run.text", runId: "run_1", data: { delta: "Even kijken. ", messageId: "msg_step1" } });
    bus.publish({ type: "run.text", runId: "run_1", data: { delta: "Klaar.", messageId: "msg_step2" } });
    bus.publish({ type: "run.finished", runId: "run_1", data: run("run_1", "thr_1", "succeeded") });
    expect(replies.replies("thr_1")).toHaveLength(2);
    bus.publish({ type: "message.created", runId: "run_1", data: { ...message("msg_saved", "thr_1", "Klaar."), runId: "run_1" } });
    expect(replies.replies("thr_1")).toEqual([]);
  });

  it("ignores late deltas for a message that is already saved", () => {
    const replies = new LiveReplies();
    replies.bindRun("run_1", "thr_1");
    replies.settle("thr_1", "msg_1");
    const bus = new MemoryBus();
    bus.subscribe((e) => replies.note(e));
    bus.publish({ type: "run.text", runId: "run_1", data: { delta: "te laat", messageId: "msg_1" } });
    expect(replies.replies("thr_1")).toEqual([]);
  });

  it("marks open replies as gapped after a reconnect and does not start half replies of older runs", () => {
    const replies = new LiveReplies();
    const bus = new MemoryBus();
    bus.subscribe((e) => replies.note(e));
    replies.bindRun("run_1", "thr_1");
    replies.bindRun("run_2", "thr_1");
    bus.publish({ type: "run.text", runId: "run_1", data: { delta: "Eerste", messageId: "msg_1" } });
    replies.gap();
    bus.publish({ type: "run.text", runId: "run_1", data: { delta: " deel", messageId: "msg_1" } });
    bus.publish({ type: "run.text", runId: "run_2", data: { delta: "midden in", messageId: "msg_2" } });
    expect(replies.replies("thr_1")).toMatchObject([{ messageId: "msg_1", text: "Eerste", gapped: true }]);
    bus.publish({ type: "run.started", runId: "run_3", data: run("run_3", "thr_1") });
    bus.publish({ type: "run.text", runId: "run_3", data: { delta: "Nieuw", messageId: "msg_3" } });
    expect(replies.replies("thr_1").map((r) => r.messageId)).toEqual(["msg_1", "msg_3"]);
  });

  it("forgets a run once it finished, so late deltas for it are ignored", () => {
    const replies = new LiveReplies();
    const bus = new MemoryBus();
    bus.subscribe((e) => replies.note(e));
    bus.publish({ type: "run.started", runId: "run_1", data: run("run_1", "thr_1") });
    bus.publish({ type: "run.finished", runId: "run_1", data: run("run_1", "thr_1", "failed") });
    bus.publish({ type: "run.text", runId: "run_1", data: { delta: "na afloop", messageId: "msg_9" } });
    expect(replies.replies("thr_1")).toEqual([]);
  });
});

describe("connectLive", () => {
  it("patches agent status in place, appends saved messages and batches invalidation", async () => {
    const bus = new MemoryBus();
    const events = memoryLiveEvents(bus);
    const qc = new QueryClient();
    qc.setQueryData(["listAgents", {}, {}, {}], [{ agent: { id: "agt_mila" }, status: { agentId: "agt_mila", state: "idle", spentTodayUsd: 0 } }]);
    qc.setQueryData(["messages", { id: "thr_1" }, {}, {}], [message("msg_0", "thr_1", "eerder")]);
    qc.setQueryData(["threads", {}, {}, {}], []);
    const notify = vi.fn();
    const off = connectLive({ events, queryClient: qc, replies: new LiveReplies(), notify, batchMs: 5 });

    bus.publish({ type: "agent.status", agentId: "agt_mila", data: { agentId: "agt_mila", state: "working", spentTodayUsd: 0.2 } });
    bus.publish({ type: "message.created", data: message("msg_1", "thr_1", "nieuw") });
    bus.publish({ type: "message.created", data: message("msg_1", "thr_1", "nieuw") });
    bus.publish({ type: "budget.limit", data: { scope: "agent:agt_mila", unit: "usd", limit: 1, spent: 1.02 } });

    expect(qc.getQueryData<{ status: { state: string } }[]>(["listAgents", {}, {}, {}])![0]!.status.state).toBe("working");
    expect(qc.getQueryData<Message[]>(["messages", { id: "thr_1" }, {}, {}])!.map((m) => m.id)).toEqual(["msg_0", "msg_1"]);
    expect(notify).toHaveBeenCalledWith({ kind: "budget", scope: "agent:agt_mila", unit: "usd", limit: 1, spent: 1.02 });
    expect(qc.getQueryState(["threads", {}, {}, {}])!.isInvalidated).toBe(false);
    await vi.waitFor(() => expect(qc.getQueryState(["threads", {}, {}, {}])!.isInvalidated).toBe(true));
    off();
  });

  it("does not notify for informational events (staying quiet is the right answer)", () => {
    const bus = new MemoryBus();
    const notify = vi.fn();
    const off = connectLive({ events: memoryLiveEvents(bus), queryClient: new QueryClient(), replies: new LiveReplies(), notify });
    bus.publish({ type: "system", data: { level: "info", message: "Routine klaar, niets gevonden" } });
    bus.publish({ type: "notification", data: { title: "Weekrapport", body: "Alles rustig", priority: "low", reason: "summary" } });
    expect(notify).not.toHaveBeenCalled();
    off();
  });
});
