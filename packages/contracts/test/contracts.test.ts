import { test, expect } from "vitest";
import * as C from "@teambot/contracts";

test("contracts v2: defaults, enums, events, routes and the approval helper", async () => {
  const now = C.nowIso();
  const agent = C.AgentDefinition.parse({ id: "agt_1", slug: "seo", name: "SEO", role: "seo", model: { primary: "role:act" }, createdAt: now, updatedAt: now });
  expect(agent.access.policy.internal).toBe("always");
  expect(C.AgentDefinition.parse({ ...agent, access: { ...agent.access, policy: { read: "always", write: "ask", publish: "ask", "spend-money": "ask", "message-people": "ask", "system-change": "ask" } } }).access.policy.internal).toBeUndefined();
  const s = C.Settings.parse({ locale: "nl", theme: "system", providers: { deepseek: { enabled: true, baseUrl: "https://api.deepseek.com/v1", compatible: "openai" } }, routing: { act: { primary: "anthropic:claude-sonnet-5-5" } }, notifications: { phone: true } });
  expect(s.channels).toEqual({});
  expect(s.security.denyTools).toEqual([]);
  expect(s.providers.deepseek?.hasKey).toBe(false);
  expect(C.RunOutcome.options).toContain("delegate");
  const run = C.Run.parse({ id: "run_1", agentId: "agt_1", model: "x", status: "succeeded", startedAt: now, report: { outcome: "nothing-needed", summary: "ok", by: "agent" } });
  expect(run.report?.subtasks).toEqual([]);
  const rec = C.ChangeRecord.parse({ resource: "site:x", kind: "page-meta", problem: "p", expectedEffect: "", metric: "m", measureAfterDays: 14, rollbackPlan: "r", id: "chg_1", agentId: "agt_1", status: "rejected", rejectionCode: "missing-evidence", createdAt: now });
  expect(rec.evidence).toEqual([]);
  const e = C.TeamBotEvent.parse({ id: "evt_1", seq: 1, at: now, type: "host.control", data: { state: "free" } });
  expect(e.type).toBe("host.control");
  C.TeamBotEvent.parse({ id: "evt_2", seq: 2, at: now, type: "budget.limit", data: { scope: "agent:agt_1", unit: "usd", limit: 1, spent: 2 } });
  C.TeamBotEvent.parse({ id: "evt_3", seq: 3, at: now, type: "job.updated", data: { id: "job_1", queue: "q", kind: "k", payload: {}, status: "succeeded", runAt: now, createdAt: now, updatedAt: now, result: { nothing: true } } });
  expect(C.Api.taskAction.params.parse({ id: "tsk_1", action: "pause" }).action).toBe("pause");
  expect(() => C.Api.skillAction.params.parse({ id: "s", action: "explode" })).toThrow();
  expect(C.modelErrorCode({ code: "paused-for-model" })).toBe("paused-for-model");
  expect(C.errorStatus(new C.ServiceError("not-found", 404))).toBe(404);
  expect(C.errorStatus(new Error("x"))).toBe(500);
  expect(C.loginUsableBy({ id: "lgn_1", allowedAgentIds: [] }, { id: "agt_1", access: { ...agent.access, logins: ["lgn_1"] } })).toBe(true);
  expect(C.waitKey.approval("apr_1")).toBe("approval:apr_1");
  expect(C.DeviceView.parse({ id: "dev_1", name: "p", platform: "ios", pairedAt: now, hasPush: true }).hasPush).toBe(true);
  const pending = { callId: "tcl_1", ok: false, gate: "pending-approval" as const, approvalId: "apr_1", durationMs: 0, costUsd: 0 };
  const calls: unknown[] = [];
  const gate = { call: async (c: C.ToolCall) => { calls.push(c); return calls.length === 1 ? pending : { callId: c.id, ok: true, gate: "allowed" as const, durationMs: 1, costUsd: 0 }; } };
  const approvals = { waitFor: async (id: string) => C.Approval.parse({ id, agentId: "agt_1", kind: "tool-call", title: "t", explanation: "e", status: "approved", createdAt: now }) };
  const call = C.ToolCall.parse({ id: "tcl_1", runId: "run_1", agentId: "agt_1", toolId: "x", input: {}, at: now });
  const res = await C.callWithApproval(gate, approvals, call, { agent, runId: "run_1" });
  expect(res.ok).toBe(true);
  expect((calls[1] as C.ToolCall).approvalId).toBe("apr_1");
  expect(C.MemorySearch.parse({ query: "" }).limit).toBe(12);
  expect(C.Routine.parse({ id: "rtn_1", name: "w", trigger: { kind: "cron", expr: "0 * * * *" }, instruction: "", job: { kind: "knowledge.watch" }, createdAt: now }).job?.payload).toEqual({});
});

test("Settings.embeddings: downloading the local embedding model is off unless the person turns it on", () => {
  const base = { locale: "nl", theme: "system", providers: {}, routing: {}, notifications: { phone: true } };
  expect(C.Settings.parse(base).embeddings).toEqual({ allowModelDownload: false });
  expect(C.Settings.parse({ ...base, embeddings: {} }).embeddings.allowModelDownload).toBe(false);
  expect(C.Settings.parse({ ...base, embeddings: { allowModelDownload: true } }).embeddings.allowModelDownload).toBe(true);
  expect(() => C.Settings.parse({ ...base, embeddings: { allowModelDownload: "yes" } })).toThrow();
  const status = C.LocalEmbeddingStatus.parse({ model: "transformers:Xenova/multilingual-e5-small", inUse: true, allowDownload: false, state: "missing", source: "huggingface.co", sizeMb: 130 });
  expect(status.progress).toBeUndefined();
  expect(() => C.LocalEmbeddingStatus.parse({ ...status, state: "downloading", progress: 1.5 })).toThrow();
  expect(() => C.LocalEmbeddingStatus.parse({ ...status, state: "half" })).toThrow();
  expect(C.Api.embeddingModel).toMatchObject({ method: "GET", path: "/embeddings/model" });
  expect(C.Api.downloadEmbeddingModel).toMatchObject({ method: "POST", auth: "local" });
});

test("approval phrases: callValue, callFields and describeWith", () => {
  expect(C.callValue("  a\n b  ")).toBe("a b");
  expect(C.callValue("x".repeat(100), 10)).toBe(`${"x".repeat(9)}…`);
  expect(C.callValue(["a", 2, { no: 1 }])).toBe("a, 2");
  expect(C.callValue({ a: 1 })).toBeUndefined();
  expect(C.callValue("   ")).toBeUndefined();
  expect(C.callFields({ extra: 1, title: "T", url: "/p", nested: { a: 1 }, more: "m" })).toBe("url: /p, title: T, extra: 1");
  expect(C.callFields({ changeProposalId: "chg_1", page: "/" }, 3, ["changeProposalId"])).toBe("page: /");
  expect(C.callFields({})).toBeUndefined();
  expect(C.callFields({ username: "sam", password: "hunter22", api_key: "sk-1", accessToken: "t" })).toBe("username: sam");
  const d = C.describeWith({ nl: "{path} schrijven", en: "write {path}" }, { nl: "iets schrijven", en: "write something" });
  expect(d({ path: "a.md" }, "en")).toBe("write a.md");
  expect(d({ path: "" }, "nl")).toBe("iets schrijven");
  expect(C.describeWith({ nl: "{x}", en: "{x}" })({}, "nl")).toBeUndefined();
  expect(C.resourceLabel("site:example.nl/page:/kopen")).toBe("example.nl/kopen");
  expect(C.resourceLabel("site:warmtewijzer.example/warmtepomp-kosten/:title")).toBe("warmtewijzer.example/warmtepomp-kosten");
});

test("normalizeResourceKey gives one key per page, whatever the agent wrote (run 2: '/warmtepomp-kosten/:title')", () => {
  const page = "site:warmtewijzer.example/page:/warmtepomp-kosten";
  for (const written of [
    "site:warmtewijzer.example/warmtepomp-kosten/:title",
    "site:warmtewijzer.example/warmtepomp-kosten/:meta-description",
    "site:warmtewijzer.example/page:/warmtepomp-kosten/",
    "site:warmtewijzer.example/page:/warmtepomp-kosten",
    " Site:https://www.Warmtewijzer.example/warmtepomp-kosten/?utm=x#top ",
    "site:warmtewijzer.example//warmtepomp-kosten",
  ]) expect(C.normalizeResourceKey(written)).toBe(page);
  expect(C.normalizeResourceKey("site:example.nl/")).toBe("site:example.nl/page:/");
  expect(C.normalizeResourceKey("site:example.nl/:title")).toBe("site:example.nl/page:/");
  expect(C.normalizeResourceKey("site:Example.nl")).toBe("site:example.nl");
  expect(C.normalizeResourceKey("site:example.nl/page:/a/b/")).toBe("site:example.nl/page:/a/b");
  expect(C.normalizeResourceKey("GBP:listing-123")).toBe("gbp:listing-123");
  expect(C.normalizeResourceKey("file:C:/Rapporten/Q4.xlsx")).toBe("file:C:/Rapporten/Q4.xlsx");
  expect(C.normalizeResourceKey("ads")).toBe("ads");
  expect(C.normalizeResourceKey(page)).toBe(page);
});
