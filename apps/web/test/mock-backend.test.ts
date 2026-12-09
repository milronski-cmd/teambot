import { describe, expect, it } from "vitest";
import type { TeamBotEvent } from "@teambot/contracts";
import { createMockBackend } from "../src/mock/backend.ts";

const now = () => new Date("2026-12-09T09:30:00.000Z");

describe("mock backend", () => {
  it("serves every route on the contract (responses are parsed by the client)", async () => {
    const { api } = createMockBackend({ now });
    const today = await api.call("today");
    expect(today.agents.length).toBeGreaterThan(3);
    expect(today.waitingForYou.every((a) => a.status === "pending")).toBe(true);
    expect(today.recentResults.some((t) => t.result?.outcome === "nothing-needed")).toBe(true);
    await api.call("listAgents");
    await api.call("decisions");
    await api.call("changes");
    await api.call("skills");
    await api.call("routines");
    await api.call("logins");
    await api.call("providers");
    await api.call("settings");
    await api.call("audit");
    await api.call("devices");
    await api.call("learning");
    await api.call("knowledge", { query: {} });
    await api.call("calendar", { query: { from: "2026-12-07T00:00:00.000Z", to: "2026-12-14T00:00:00.000Z" } });
    const tasks = await api.call("listTasks");
    const detail = await api.call("getTask", { params: { id: tasks[0]!.id } });
    expect(detail.task.id).toBe(tasks[0]!.id);
  });

  it("streams a chat reply as run.text deltas and then saves it as one message", async () => {
    const mock = createMockBackend({ now });
    const events: TeamBotEvent[] = [];
    mock.bus.subscribe((e) => events.push(e));
    const { run, threadId } = await mock.api.call("chat", { body: { text: "Wat kostte het vandaag?" } });
    await mock.idle();
    const deltas = events.filter((e) => e.type === "run.text" && e.runId === run.id).map((e) => (e.type === "run.text" ? e.data.delta : ""));
    const saved = events.find((e) => e.type === "message.created" && e.data.role === "agent");
    expect(deltas.length).toBeGreaterThan(1);
    expect(saved?.type === "message.created" && saved.data.text).toBe(deltas.join(""));
    expect(saved?.type === "message.created" && saved.data.cards).toEqual([]);
    expect(saved?.type === "message.created" && saved.data.text).toMatch(/\| Agent \| Kosten \|/);
    expect(events.at(-1)).toMatchObject({ type: "agent.status", data: { state: "idle" } });
    const messages = await mock.api.call("messages", { params: { id: threadId } });
    expect(messages.map((m) => m.role)).toEqual(["user", "agent"]);
    expect(mock.bus.since(0).some((e) => e.type === "run.text")).toBe(false);
  });

  it("resolves an approval once and marks the linked decision", async () => {
    const { api } = createMockBackend({ now });
    const res = await api.call("decide", { params: { id: "apr_domain" }, body: { approve: false } });
    expect(res.status).toBe("denied");
    const decisions = await api.call("decisions");
    expect(decisions.find((d) => d.decision.id === "dec_domain")!.decision).toMatchObject({ status: "rejected", decidedBy: "user" });
    await expect(api.call("decide", { params: { id: "apr_domain" }, body: { approve: true } })).rejects.toMatchObject({ status: 409 });
  });

  it("forgets a memory item for good: no copy in the journal and no undo (as in the engine)", async () => {
    const { api } = createMockBackend({ now });
    const search = () => api.call("memorySearch", { body: { query: "per maand", limit: 20 } });
    expect((await search()).map((h) => h.item.id)).toEqual(["mem_vol"]);
    await api.call("memoryForget", { params: { id: "mem_vol" } });
    expect(await search()).toEqual([]);
    const journal = await api.call("memoryJournal");
    expect(journal[0]).toMatchObject({ op: "forget", itemId: "mem_vol", undone: false });
    expect(journal.filter((j) => j.itemId === "mem_vol").every((j) => !j.before && !j.after)).toBe(true);
    await expect(api.call("memoryUndo", { params: { id: journal[0]!.id } })).rejects.toMatchObject({ status: 409 });
    expect(await search()).toEqual([]);
  });

  it("blocks a skill whose source looks like it leaks secrets", async () => {
    const { api } = createMockBackend({ now });
    const blocked = await api.call("installSkill", { body: { kind: "github", ref: "someone/skills/curl-token-helper" } });
    expect(blocked.scan.verdict).toBe("block");
    expect(blocked.meta).toBeUndefined();
    const ok = await api.call("installSkill", { body: { kind: "github", ref: "someone/skills/review-digest" } });
    expect(ok.meta).toMatchObject({ id: "review-digest", status: "quarantine", trust: "unverified" });
  });

  it("creates short-lived pairing codes without ambiguous characters", async () => {
    const { api } = createMockBackend({ now });
    const p = await api.call("pairingCode");
    expect(p.code).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
    expect(Date.parse(p.expiresAt) - now().getTime()).toBe(5 * 60_000);
    expect(p.qrPayload).toContain(p.code);
  });
});
