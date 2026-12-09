import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  actor,
  DEFAULT_POLICY,
  driverRefParts,
  newId,
  TEAMBOT_MCP,
  type ActionKind,
  type ChatPart,
  type DriverEvent,
  type ExternalAgentDriver,
  type McpRunAccess,
  type Run,
} from "@teambot/contracts";
import { paths } from "@teambot/store";
import { cliApprovalText } from "./approval-text.ts";
import { budgetAllows, escalate, noReport } from "./native.ts";
import { historyAsContext, threadNews, type PreparedPrompt } from "./prepare.ts";
import type { Prompts } from "./prompts.ts";
import { ENGINE_NOTE, engineReport, type ActiveRun, type EngineCtx } from "./state.ts";
import { timeoutText } from "./person-text.ts";
import { addUsage, capOutput, emptyUsage, errorMessage, normalizeUsage, withTimeout } from "./util.ts";

/** Same rule as AgentDefinition.slug; the slug becomes a folder name under TEAMBOT_HOME. */
const SAFE_SLUG = /^[a-z0-9-]+$/;
const USAGE_EVENT_PERSIST_MS = 2000;

/** The driver of a cli:/acp: ref; "cli:<name>/<model>" names the driver "cli:<name>". */
export function findDriver(drivers: ExternalAgentDriver[] | undefined, ref: string): ExternalAgentDriver | undefined {
  const id = driverRefParts(ref).driver;
  return drivers?.find((d) => d.id === id);
}

/** A tool of TeamBot's own MCP server, as a CLI reports it; such calls already went through the ToolGate. */
export function isTeamBotTool(toolId: string): boolean {
  return toolId.startsWith(TEAMBOT_MCP.toolIdPrefix) || toolId.startsWith(`mcp__${TEAMBOT_MCP.serverId}__`);
}

/** Subscription windows at or above `max` used, with the earliest time one of them resets. */
export async function exhaustedWindows(ctx: EngineCtx, driver: ExternalAgentDriver): Promise<{ names: string[]; retryAt?: string } | undefined> {
  if (!driver.usageWindows) return undefined;
  let windows: Awaited<ReturnType<NonNullable<ExternalAgentDriver["usageWindows"]>>>;
  try {
    windows = await withTimeout(driver.usageWindows(), ctx.limits.driverCheckTimeoutMs, timeoutText(ctx, ctx.text("timeout.usageWindows", { label: driver.label }), ctx.limits.driverCheckTimeoutMs));
  } catch {
    return undefined;
  }
  const full = windows.filter((w) => w.usedFraction >= ctx.limits.usageWindowMax);
  if (!full.length) return undefined;
  const resets = full.map((w) => w.resetsAt).filter((r): r is string => typeof r === "string" && !Number.isNaN(Date.parse(r)));
  const retryAt = resets.sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  return { names: full.map((w) => w.name), ...(retryAt ? { retryAt } : {}) };
}

/**
 * Runs the turn on an external agent CLI with its own loop. The stable prompt is the CLI's system prompt; the
 * per-run parts go in DriverRunRequest.context on the first turn. TeamBot's tools reach the CLI through a per-run
 * MCP access (calls go through the ToolGate there); the CLI's own tools ask onPermission, which applies the agent's
 * policy and, for "ask", the ApprovalService. Steers become follow-up turns on the same session when the driver
 * cannot steer a running turn.
 */
export async function externalLoop(
  ctx: EngineCtx,
  st: ActiveRun,
  prompts: Prompts,
  driver: ExternalAgentDriver,
  prompt: PreparedPrompt,
  continued: Run | undefined,
  model?: string,
): Promise<void> {
  const { deps, limits, store } = ctx;
  const agent = st.agent;
  const sessionKey = st.threadId ?? (st.task ? `task:${st.task.id}` : undefined);
  const resume = sessionKey && (st.threadId || continued) ? store.cliSession(agent.id, sessionKey, driver.id) : undefined;
  st.external = { driver, ...(resume ? { sessionId: resume } : {}) };
  const remember = (sessionId: string) => {
    if (!st.external) return;
    st.external.sessionId = sessionId;
    if (sessionKey) store.saveCliSession(agent.id, sessionKey, driver.id, sessionId);
  };
  if (!deps.workdirFor && !SAFE_SLUG.test(agent.slug)) throw new Error(ctx.text("run.badSlug", { slug: agent.slug }));
  const cwd = deps.workdirFor?.(agent) ?? join(paths.agents(), agent.slug, "work");
  mkdirSync(cwd, { recursive: true });

  const access = await runAccess(ctx, st, driver);
  try {
    let input = st.input;
    const history = resume ? threadNews(ctx, st, prompts) : historyAsContext(st.history, prompts);
    let context: string[] | undefined = [...(history ? [history] : []), ...prompt.volatile];
    let nudged = false;

    while (true) {
      st.signal.throwIfAborted();
      if (st.modelCalls >= limits.maxSteps) {
        escalate(st, "max-steps", ctx.text("run.maxTurns", { count: limits.maxSteps }));
        return;
      }
      if (!budgetAllows(ctx, st)) return;

      const turn = new AbortController();
      const onAbort = () => turn.abort(st.signal.reason);
      st.signal.addEventListener("abort", onAbort, { once: true });
      const recorder = new TurnRecorder(ctx, st, turn);
      let res: Awaited<ReturnType<ExternalAgentDriver["run"]>>;
      try {
        res = await driver.run({
          agent,
          input,
          system: prompt.stable,
          ...(context?.length ? { context } : {}),
          cwd,
          mcpServers: access ? [access.http, access.stdio] : [],
          ...(st.external.sessionId ? { resumeSessionId: st.external.sessionId } : {}),
          ...(model ? { model } : {}),
          signal: turn.signal,
          onEvent: (e) => recorder.onEvent(e),
          onSession: remember,
          onPermission: (req) => (inScope(st, req.toolId) ? permission(ctx, st, req) : Promise.resolve(false)),
        });
      } catch (err) {
        if (!(st.end && turn.signal.aborted && !st.signal.aborted)) throw err;
        res = { usage: emptyUsage(), finish: "stopped" };
      } finally {
        st.signal.removeEventListener("abort", onAbort);
        recorder.flush();
      }
      context = undefined;
      st.modelCalls++;
      st.run.model = model ? `${driver.id}/${model}` : driver.id;
      if (!recorder.sawUsage) recorder.addUsage(res.usage);
      deps.budget?.record(agent.id, emptyUsage(), st.run.id, { billing: driver.billing ?? "subscription", turns: 1 });
      if (res.sessionId) remember(res.sessionId);
      ctx.syncSkills(st);
      ctx.update(st);

      if (st.end) return;
      st.signal.throwIfAborted();
      switch (res.finish) {
        case "stopped":
          st.finish("stopped", res.error ? { error: res.error } : {});
          return;
        case "limit": {
          const windows = await exhaustedWindows(ctx, driver);
          const summary = res.error ?? ctx.text("run.cliLimit", { label: driver.label });
          st.finish("paused", { report: engineReport("paused", summary, { reason: "usage-limit", ...(windows?.retryAt ? { retryAt: windows.retryAt } : {}) }), error: summary });
          return;
        }
        case "error":
          throw new Error(res.error ? ctx.text("run.cliFailed", { label: driver.label, error: res.error }) : ctx.text("run.cliFailedPlain", { label: driver.label }));
        case "stop":
          break;
      }
      let author: string = actor.user;
      if (st.steers.length) {
        input = st.steers.splice(0).join("\n\n");
      } else if (st.task && !st.run.report && st.external.sessionId) {
        if (nudged) {
          noReport(ctx, st);
          return;
        }
        nudged = true;
        input = prompts.render("report-missing");
        author = ENGINE_NOTE;
      } else {
        if (st.task && !st.run.report) noReport(ctx, st);
        st.end ??= { status: "succeeded" };
        return;
      }
      st.transcript.push({ role: "user", parts: [{ type: "text", text: input }], author });
    }
  } finally {
    access?.revoke();
    forgetTaskSession(st, driver, cwd);
  }
}

/**
 * A task turn's CLI session is only resumed by the next run when this one paused (a question, an approval, a limit) or
 * delegated; otherwise TeamBot never uses it again and the CLI's stored copy goes. Chat sessions stay for their thread.
 */
function forgetTaskSession(st: ActiveRun, driver: ExternalAgentDriver, cwd: string): void {
  const sessionId = st.external?.sessionId;
  if (!st.task || st.threadId || !sessionId || !driver.forgetSession) return;
  if (st.end?.status === "paused" || st.run.report?.outcome === "delegate" || st.run.report?.outcome === "ask-user") return;
  void driver.forgetSession(sessionId, cwd).catch(() => {});
}

/** Per-run access to TeamBot's MCP server, bound to this agent, run and task by the hub. */
async function runAccess(ctx: EngineCtx, st: ActiveRun, driver: ExternalAgentDriver): Promise<McpRunAccess | undefined> {
  const mcp = ctx.deps.mcp;
  if (!mcp) return undefined;
  const pending = mcp.issueRunAccess({ agent: st.agent, runId: st.run.id, ...(st.task ? { taskId: st.task.id } : {}), signal: st.signal });
  try {
    return await withTimeout(pending, ctx.limits.mcpAccessTimeoutMs, timeoutText(ctx, ctx.text("timeout.mcp"), ctx.limits.mcpAccessTimeoutMs));
  } catch (err) {
    pending.then((late) => late.revoke(), () => {});
    if (st.signal.aborted) throw err;
    throw new Error(ctx.text("run.toolsUnavailable", { label: driver.label, error: errorMessage(err) }));
  }
}

/**
 * Maps DriverEvents to run.* events, the transcript, usage and the loop guard. Calls of TeamBot's own MCP tools
 * are traced by the ToolGate, so only the CLI's own tools are published here.
 */
class TurnRecorder {
  private readonly ctx: EngineCtx;
  private readonly st: ActiveRun;
  private readonly turn: AbortController;
  private messageId = newId("msg");
  private text = "";
  private assistant: ChatPart[] = [];
  private tool: ChatPart[] = [];
  private readonly calls = new Map<string, { id: string; toolId: string; input: Record<string, unknown>; traced: boolean }>();
  private lastPersist = 0;
  sawUsage = false;

  constructor(ctx: EngineCtx, st: ActiveRun, turn: AbortController) {
    this.ctx = ctx;
    this.st = st;
    this.turn = turn;
  }

  onEvent(e: DriverEvent): void {
    const { ctx, st } = this;
    switch (e.type) {
      case "text":
        if (this.tool.length) this.flushTool();
        this.text += e.delta;
        ctx.emit(st, "run.text", { delta: e.delta, messageId: this.messageId });
        break;
      case "reasoning":
        ctx.emit(st, "run.reasoning", { delta: e.delta });
        break;
      case "tool-call": {
        if (this.tool.length) this.flushTool();
        this.flushText();
        const id = e.callId.length >= 3 ? e.callId : newId("tcl");
        const input = e.input ?? {};
        const traced = !isTeamBotTool(e.toolId);
        this.calls.set(e.callId, { id, toolId: e.toolId, input, traced });
        this.assistant.push({ type: "tool-call", callId: e.callId, toolId: e.toolId, input });
        st.toolCalls++;
        if (traced) ctx.emit(st, "run.tool.call", { id, runId: st.run.id, agentId: st.agent.id, ...(st.task ? { taskId: st.task.id } : {}), toolId: e.toolId, input, at: ctx.nowIso() });
        const pre = st.guard.beforeCall(e.toolId, input);
        if (pre.kind === "loop") this.loop(pre.toolId, pre.count, false);
        break;
      }
      case "tool-result": {
        this.flushAssistant();
        const call = this.calls.get(e.callId);
        const toolId = call?.toolId ?? "unknown";
        const output = capOutput(e.output, ctx.limits.maxToolResultChars);
        this.tool.push({ type: "tool-result", callId: e.callId, toolId, output, ...(e.isError ? { isError: true } : {}) });
        if (call?.traced ?? !isTeamBotTool(toolId)) {
          const at = e.isError ? st.refusals.findIndex((r) => r.toolId === toolId) : -1;
          const refusal = at >= 0 ? st.refusals.splice(at, 1)[0] : undefined;
          const gate = refusal ? { gate: "denied" as const, blockedBy: refusal.by, error: refusal.by === "person" ? "the person denied this call" : "the agent's policy forbids this action" } : { gate: "allowed" as const };
          ctx.emit(st, "run.tool.result", { callId: call?.id ?? (e.callId.length >= 3 ? e.callId : newId("tcl")), ok: !e.isError, output, ...gate, durationMs: 0, costUsd: 0 });
        }
        const verdict = st.guard.afterCall(toolId, call?.input ?? {}, e.output);
        if (verdict.kind === "loop") this.loop(verdict.toolId, verdict.count, true);
        if (st.end?.status === "paused") this.turn.abort("paused");
        this.messageId = newId("msg");
        break;
      }
      case "usage":
        this.sawUsage = true;
        this.addUsage(e.usage);
        break;
      case "plan":
        break;
    }
  }

  /** Books an increment (the engine books CLI usage; drivers bypass the ModelGateway). */
  addUsage(usage: Parameters<typeof addUsage>[1]): void {
    const { ctx, st } = this;
    if (!usage) return;
    const u = normalizeUsage(usage);
    st.run.usage = addUsage(st.run.usage, u);
    ctx.emit(st, "run.usage", u);
    ctx.deps.budget?.record(st.agent.id, u, st.run.id, { billing: st.external?.driver.billing ?? "subscription" });
    const now = Date.now();
    if (now - this.lastPersist >= USAGE_EVENT_PERSIST_MS) {
      this.lastPersist = now;
      ctx.update(st);
    }
  }

  private loop(toolId: string, count: number, sameResult: boolean): void {
    if (this.st.end) return;
    escalate(this.st, "loop-detected", this.ctx.text(sameResult ? "run.loopSameResult" : "run.loop", { tool: toolId, count }));
    this.turn.abort("loop-detected");
  }

  private flushText(): void {
    if (this.text) this.assistant.push({ type: "text", text: this.text });
    this.text = "";
  }

  private flushAssistant(): void {
    this.flushText();
    if (this.assistant.length) this.st.transcript.push({ role: "assistant", parts: this.assistant.splice(0) });
  }

  private flushTool(): void {
    this.flushAssistant();
    if (this.tool.length) this.st.transcript.push({ role: "tool", parts: this.tool.splice(0) });
  }

  flush(): void {
    this.flushAssistant();
    this.flushTool();
  }
}

/** Tool names without case, "-", "_" or spaces: the drivers send "web-search", a CLI may say "WebSearch" or "web_search". */
const plain = (name: string): string => name.toLowerCase().replace(/[-_\s]/g, "");
const READ_TOOLS = new Set(
  ["read", "glob", "grep", "ls", "list", "view", "search", "web-search", "web-fetch", "notebookread", "todowrite", "todoread", "read_file", "list_dir", "list_directory", "search_files", "fetch"].map(plain),
);
const WRITE_TOOLS = new Set(["edit", "write", "multiedit", "notebookedit", "apply_patch", "write_file", "edit_file", "create_file", "str_replace", "patch"].map(plain));

/** Policy kind for a CLI's own tool. Unknown tools count as system changes: the cautious default. */
export function cliToolAction(toolId: string): ActionKind {
  const name = plain(toolId.replace(/^.*[.:]/, ""));
  if (READ_TOOLS.has(name)) return "read";
  if (WRITE_TOOLS.has(name)) return "write";
  return "system-change";
}

/** Chat scope for a CLI's own tools: a chat run (no task) may only read; changes go through a task (allowedInChat). */
function inScope(st: ActiveRun, toolId: string): boolean {
  return st.task !== undefined || isTeamBotTool(toolId) || cliToolAction(toolId) === "read";
}

/**
 * Permission for a CLI's own tool: the agent's policy (missing kinds from DEFAULT_POLICY) with the same autonomy
 * floor as the ToolGate (level 0 only reads, level 1 asks for everything else). "ask" goes to the ApprovalService;
 * concurrent waits are counted, so the run is "running" again only when the last one is decided.
 */
async function permission(ctx: EngineCtx, st: ActiveRun, req: { toolId: string; input: Record<string, unknown>; description: string }): Promise<boolean> {
  if (isTeamBotTool(req.toolId)) return true;
  const action = cliToolAction(req.toolId);
  let decision = st.agent.access.policy[action] ?? DEFAULT_POLICY[action];
  const refuse = (by: "policy" | "person"): false => {
    st.refusals.push({ toolId: req.toolId, by });
    return false;
  };
  if (action !== "read") {
    if (st.agent.autonomy === 0) return refuse("policy");
    if (st.agent.autonomy === 1 && decision === "always") decision = "ask";
  }
  if (decision === "always") return true;
  if (decision === "never") return refuse("policy");
  const approvals = ctx.deps.approvals;
  if (!approvals) return refuse("policy");
  try {
    const approval = approvals.request({
      agentId: st.agent.id,
      runId: st.run.id,
      ...(st.task ? { taskId: st.task.id } : {}),
      kind: "tool-call",
      ...cliApprovalText({ agent: st.agent.name, toolId: req.toolId, input: req.input, description: req.description, action, locale: ctx.deps.locale?.() ?? "nl" }),
      payload: { toolId: req.toolId, input: req.input, action },
    });
    const decided = await ctx.waitingFor(st, approval.id, () => approvals.waitFor(approval.id, st.signal));
    if (decided.status === "denied") return refuse("person");
    return decided.status === "approved";
  } catch (err) {
    if (!st.signal.aborted) ctx.system(st, "warn", ctx.text("warn.approvalFailed", { tool: req.toolId, error: errorMessage(err) }));
    return false;
  }
}
