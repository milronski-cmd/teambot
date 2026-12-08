import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { newId, nowIso, type ActionKind, type ChatPart, type DriverEvent, type ExternalAgentDriver, type McpServerConfig } from "@teambot/contracts";
import { paths } from "@teambot/store";
import { budgetAllows, escalate } from "./native.ts";
import type { Prompts } from "./prompts.ts";
import type { ActiveRun, EngineCtx } from "./state.ts";
import { addUsage, capOutput, emptyUsage, errorMessage, normalizeUsage } from "./util.ts";

/** Same rule as AgentDefinition.slug; the slug becomes a folder name under TEAMBOT_HOME. */
const SAFE_SLUG = /^[a-z0-9-]+$/;

/**
 * Environment variables the TeamBot MCP server reads to attribute calls to an agent and run.
 * CONTRACT-PROPOSAL: McpHub.serveTeamBotTools(gate, scope?: { agentId; runId; taskId? }) so the scoping is
 * part of the contract instead of this env/header convention.
 */
export const MCP_ENV = { agentId: "TEAMBOT_AGENT_ID", runId: "TEAMBOT_RUN_ID", taskId: "TEAMBOT_TASK_ID" } as const;

export function findDriver(drivers: ExternalAgentDriver[] | undefined, ref: string): ExternalAgentDriver | undefined {
  return drivers?.find((d) => d.id === ref);
}

/**
 * Runs the turn on an external agent CLI with its own loop. TeamBot's tools reach it through the MCP
 * server (calls go through the ToolGate there); the CLI's own tools ask onPermission, which applies the
 * agent's policy and, for "ask", the ApprovalService. Steers become follow-up turns on the same session
 * when the driver cannot steer a running turn.
 */
export async function externalLoop(ctx: EngineCtx, st: ActiveRun, prompts: Prompts, driver: ExternalAgentDriver, system: string): Promise<void> {
  const { deps, limits, store } = ctx;
  const agent = st.agent;
  const resume = st.threadId ? store.cliSession(agent.id, st.threadId, driver.id) : undefined;
  st.external = { driver, ...(resume ? { sessionId: resume } : {}) };
  if (!deps.workdirFor && !SAFE_SLUG.test(agent.slug)) throw new Error(`Agent slug "${agent.slug}" is not a valid folder name`);
  const cwd = deps.workdirFor?.(agent) ?? join(paths.agents(), agent.slug, "work");
  mkdirSync(cwd, { recursive: true });
  const mcpServers = await teambotMcp(ctx, st);
  let input = st.input;
  let nudged = false;

  while (true) {
    st.signal.throwIfAborted();
    if (st.modelCalls >= limits.maxSteps) {
      escalate(st, "max-steps", `Stopped after ${limits.maxSteps} turns without finishing. Needs a decision on how to continue.`);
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
        system,
        cwd,
        mcpServers,
        ...(st.external.sessionId ? { resumeSessionId: st.external.sessionId } : {}),
        signal: turn.signal,
        onEvent: (e) => recorder.onEvent(e),
        onPermission: (req) => permission(ctx, st, req),
      });
    } catch (err) {
      if (!(st.end && turn.signal.aborted && !st.signal.aborted)) throw err;
      res = { usage: emptyUsage(), finish: "stopped" };
    } finally {
      st.signal.removeEventListener("abort", onAbort);
      recorder.flush();
    }
    st.modelCalls++;
    st.run.model = driver.id;
    if (!recorder.sawUsage) recorder.addUsage(res.usage);
    if (res.sessionId) {
      st.external.sessionId = res.sessionId;
      if (st.threadId) store.saveCliSession(agent.id, st.threadId, driver.id, res.sessionId);
    }

    if (st.end) return;
    st.signal.throwIfAborted();
    switch (res.finish) {
      case "stopped":
        st.end = { status: "stopped", ...(res.error ? { error: res.error } : {}) };
        return;
      case "limit":
        st.end = { status: "paused", error: res.error ?? `${driver.label}: usage limit reached` };
        return;
      case "error":
        throw new Error(`${driver.label}: ${res.error ?? "the agent CLI failed"}`);
      case "stop":
        break;
    }
    if (st.steers.length) {
      input = st.steers.splice(0).join("\n\n");
    } else if (st.task && !st.report && !nudged && st.external.sessionId) {
      nudged = true;
      input = prompts.render("report-missing");
    } else {
      st.end = { status: "succeeded" };
      return;
    }
    st.transcript.push({ role: "user", parts: [{ type: "text", text: input }] });
  }
}

/** Maps DriverEvents to run.* events, the transcript, usage and the loop guard. */
class TurnRecorder {
  private readonly ctx: EngineCtx;
  private readonly st: ActiveRun;
  private readonly turn: AbortController;
  private messageId = newId("msg");
  private text = "";
  private assistant: ChatPart[] = [];
  private tool: ChatPart[] = [];
  private readonly calls = new Map<string, { id: string; toolId: string; input: Record<string, unknown> }>();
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
        this.calls.set(e.callId, { id, toolId: e.toolId, input });
        this.assistant.push({ type: "tool-call", callId: e.callId, toolId: e.toolId, input });
        st.toolCalls++;
        ctx.emit(st, "run.tool.call", { id, runId: st.run.id, agentId: st.agent.id, ...(st.task ? { taskId: st.task.id } : {}), toolId: e.toolId, input, at: nowIso() });
        const pre = st.guard.beforeCall(e.toolId, input);
        if (pre.kind === "loop") this.loop(pre.toolId, pre.count, false);
        break;
      }
      case "tool-result": {
        this.flushAssistant();
        const call = this.calls.get(e.callId);
        const toolId = call?.toolId ?? "unknown";
        this.tool.push({ type: "tool-result", callId: e.callId, toolId, output: capOutput(e.output, ctx.limits.maxToolResultChars), ...(e.isError ? { isError: true } : {}) });
        ctx.emit(st, "run.tool.result", {
          callId: call?.id ?? (e.callId.length >= 3 ? e.callId : newId("tcl")),
          ok: !e.isError,
          output: capOutput(e.output, ctx.limits.maxToolResultChars),
          gate: "allowed",
          durationMs: 0,
          costUsd: 0,
        });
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

  addUsage(usage: Parameters<typeof addUsage>[1]): void {
    const { ctx, st } = this;
    if (!usage) return;
    const u = normalizeUsage(usage);
    st.run.usage = addUsage(st.run.usage, u);
    ctx.emit(st, "run.usage", u);
    ctx.deps.budget?.record(st.agent.id, u, st.run.id);
  }

  private loop(toolId: string, count: number, sameResult: boolean): void {
    if (this.st.end) return;
    escalate(this.st, "loop-detected", `Stopped: ${toolId} was called ${count} times with the same input${sameResult ? " and the same result" : ""}. Needs a decision on how to continue.`);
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

async function teambotMcp(ctx: EngineCtx, st: ActiveRun): Promise<McpServerConfig[]> {
  const mcp = ctx.deps.mcp;
  if (!mcp) return [];
  const serving = (ctx.served ??= mcp.serveTeamBotTools(ctx.deps.tools));
  let served: Awaited<typeof serving>;
  try {
    served = await serving;
  } catch (err) {
    if (ctx.served === serving) ctx.served = undefined;
    throw new Error(`TeamBot's MCP server could not be started: ${errorMessage(err)}`);
  }
  const [command, ...args] = served.stdioCommand;
  if (command) {
    const env: Record<string, string> = { [MCP_ENV.agentId]: st.agent.id, [MCP_ENV.runId]: st.run.id };
    if (st.task) env[MCP_ENV.taskId] = st.task.id;
    return [{ id: "teambot", label: "TeamBot", transport: { kind: "stdio", command, args, env }, enabled: true }];
  }
  const headers: Record<string, string> = { "x-teambot-agent-id": st.agent.id, "x-teambot-run-id": st.run.id };
  if (st.task) headers["x-teambot-task-id"] = st.task.id;
  return [{ id: "teambot", label: "TeamBot", transport: { kind: "http", url: served.httpUrl, headers }, enabled: true }];
}

const TEAMBOT_TOOL = /^(mcp__teambot__|teambot[:.]|mcp:teambot:)/i;
const READ_TOOLS = new Set(["read", "glob", "grep", "ls", "list", "view", "search", "websearch", "webfetch", "notebookread", "todowrite", "todoread", "read_file", "list_dir", "list_directory", "search_files", "fetch"]);
const WRITE_TOOLS = new Set(["edit", "write", "multiedit", "notebookedit", "apply_patch", "write_file", "edit_file", "create_file", "str_replace", "patch"]);

/** Policy kind for a CLI's own tool. Unknown tools count as system changes: the cautious default. */
export function cliToolAction(toolId: string): ActionKind {
  const name = toolId.toLowerCase().replace(/^.*[.:]/, "");
  if (READ_TOOLS.has(name)) return "read";
  if (WRITE_TOOLS.has(name)) return "write";
  return "system-change";
}

async function permission(ctx: EngineCtx, st: ActiveRun, req: { toolId: string; input: Record<string, unknown>; description: string }): Promise<boolean> {
  if (TEAMBOT_TOOL.test(req.toolId)) return true;
  const action = cliToolAction(req.toolId);
  if (st.agent.autonomy === 0 && action !== "read") return false;
  const decision = st.agent.access.policy[action] ?? "ask";
  if (decision === "always") return true;
  if (decision === "never") return false;
  const approvals = ctx.deps.approvals;
  if (!approvals) return false;
  try {
    const approval = approvals.request({
      agentId: st.agent.id,
      runId: st.run.id,
      ...(st.task ? { taskId: st.task.id } : {}),
      kind: "tool-call",
      title: `${st.agent.name}: ${req.toolId}`,
      explanation: req.description,
      payload: { toolId: req.toolId, input: req.input, action },
    });
    st.run.status = "waiting-approval";
    ctx.persist(st);
    const decided = await approvals.waitFor(approval.id, st.signal);
    return decided.status === "approved";
  } catch (err) {
    ctx.system(st, "warn", `approval for ${req.toolId} failed: ${errorMessage(err)}`);
    return false;
  } finally {
    if (st.run.status === "waiting-approval") {
      st.run.status = "running";
      ctx.persist(st);
    }
  }
}
