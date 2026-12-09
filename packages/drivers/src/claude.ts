// Adapted from OpenMausBot server/drivers/claude.ts, claude-limits.ts, claude-turn-result.ts and claude-auth-status.ts
// (Apache-2.0, Copyright Milind Soni and OpenMausBot contributors). Rewritten for TeamBot's DriverEvent contract and for
// the CLI's stream-json protocol directly, without the Agent SDK.
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { TEAMBOT_MCP, type DriverEvent } from "@teambot/contracts";
import { claudeCostSnapshot, restoredCostBase, turnCostFromRunningTotal } from "./claude-cost.ts";
import { claudeOneShot, forgetClaudeSession } from "./claude-oneshot.ts";
import { readJsonLines } from "./jsonl.ts";
import { childEnv, killTree, locateCli, runCapture, spawnCli, Tail, type Launch } from "./proc.ts";
import {
  askPermission, asNumber, asRecord, asString, composeTurn, describeCall, epochToIso, errorResult, LIMIT_WORDS, makeShared,
  mcpToolId, mountWarnings, notifySession, planItems, sessionLocks, teamBotMount, UsageMeter, warn, zeroUsage,
  type McpMount, type SessionLock, type Shared,
} from "./shared.ts";
import { sha256 } from "./state.ts";
import type { ClaudeCodeOptions, CommonDeps, DriverGenerateRequest, DriverGenerateResult, DriverRunRequest, DriverRunResult, ExternalAgentDriver, UsageWindow } from "./types.ts";

export const CLAUDE_DRIVER_ID = "cli:claude-code";
const LABEL = "Claude Code";
/** Argv above this length goes through a file: Windows caps a command line at 32,767 characters. */
const ARGV_SYSTEM_MAX = 16_000;
/** Stream messages that belong to a native turn (anything else, such as rate-limit notices, may come between turns). */
const TURN_CONTENT = new Set(["assistant", "user", "stream_event", "result"]);

const BUILTIN_TOOLS: Record<string, string> = {
  Bash: "shell",
  BashOutput: "shell",
  KillShell: "shell",
  Edit: "edit",
  MultiEdit: "edit",
  Write: "edit",
  NotebookEdit: "edit",
  Read: "read",
  Glob: "search",
  Grep: "search",
  WebFetch: "web-fetch",
  WebSearch: "web-search",
  Task: "subagent",
  Agent: "subagent",
};

/** Canonical tool id: MCP tools as mcp:<server>:<tool>, well-known built-ins by kind, others as claude:<name>. */
export function claudeToolId(name: string, serverIds: Map<string, string> = new Map()): string {
  if (name.startsWith("mcp__")) {
    const [server = "", ...rest] = name.slice(5).split("__");
    return mcpToolId(serverIds.get(server) ?? server, rest.join("__"));
  }
  return BUILTIN_TOOLS[name] ?? `claude:${name}`;
}

/** A rate_limit_event's window as a usage window (utilization is 0..1; some builds send percent). */
export function claudeWindow(info: unknown): { window?: UsageWindow; rejected: boolean } {
  const i = asRecord(info);
  const rejected = i.status === "rejected" && i.isUsingOverage !== true;
  const name = asString(i.rateLimitType);
  const util = asNumber(i.utilization);
  const fraction = util !== undefined ? (util > 1 ? util / 100 : util) : rejected ? 1 : undefined;
  if (!name || fraction === undefined) return { rejected };
  const resetsAt = epochToIso(i.resetsAt);
  return { window: { name, usedFraction: Math.min(1, Math.max(0, fraction)), ...(resetsAt ? { resetsAt } : {}) }, rejected };
}

/** The --mcp-config entry for TeamBot's server, in Claude Code's own format. */
export function claudeMcpConfig(mount: McpMount): Record<string, unknown> {
  const s = mount.server;
  if (!s) return {};
  const t = s.transport;
  return {
    [TEAMBOT_MCP.serverId]: t.kind === "stdio"
      ? { type: "stdio", command: t.command, args: t.args ?? [], env: t.env ?? {} }
      : { type: "http", url: t.url, headers: t.headers ?? {} },
  };
}

interface Turn {
  req: DriverRunRequest;
  emit: (e: DriverEvent) => void;
  meter: UsageMeter;
  lock: SessionLock;
  /** uuid of the turn's own user message; its replay means the CLI took the message into the session. */
  inputUuid: string;
  /** The CLI handled the message: only then is the turn's update note committed as delivered. */
  accepted: boolean;
  /** Steers sent whose own native turn has not been seen; a result then waits steerSettleMs for that turn. */
  steers: number;
  streamed: Set<string>;
  usageCounted: Set<string>;
  hiddenTools: Set<string>;
  currentMessage: string | undefined;
  resultUsage: { inputTokens: number; outputTokens: number; cachedInputTokens: number };
  cost: number;
  results: number;
  limit: boolean;
  apiError: string | undefined;
  resultError: string | undefined;
  stopping: boolean;
  settleTimer: ReturnType<typeof setTimeout> | undefined;
  done: (r: DriverRunResult) => void;
  finished: boolean;
}

interface Proc {
  child: ChildProcessWithoutNullStreams;
  key: string;
  sessionId: string;
  /** The session this process was started with --resume of; undefined for a new session. */
  resumedFrom: string | undefined;
  tmp: string;
  stderr: Tail;
  turn: Turn | undefined;
  idle: ReturnType<typeof setTimeout> | undefined;
  idleSeq: number;
  apiKeySource: string | undefined;
  /** The process's running total_cost_usd at its last result. */
  costTotal: number | undefined;
  exited: boolean;
  /** The CLI confirmed the session (init) or it was resumed: only then is its id worth returning. */
  known: boolean;
}

export interface ClaudeDriverDeps extends CommonDeps {
  claude?: ClaudeCodeOptions;
}

export function createClaudeCodeDriver(deps: ClaudeDriverDeps = {}): ExternalAgentDriver {
  return claudeDriver(makeShared(deps), deps.claude ?? {});
}

/** close() waits this long for the CLI processes to exit, so their temp folders (MCP config, system prompt) are removed. */
const CLOSE_WAIT_MS = 5_000;

export function claudeDriver(shared: Shared, opts: ClaudeCodeOptions): ExternalAgentDriver {
  const procs = new Set<Proc>();
  /** Every process that has not exited yet, also one that closeProc() already let go of. */
  const running = new Set<Proc>();
  const locks = sessionLocks(LABEL);
  const keepAliveMs = opts.keepAliveMs ?? 600_000;
  const maxWarm = opts.maxWarmProcesses ?? 4;
  const stopGraceMs = opts.stopGraceMs ?? 5_000;
  const steerSettleMs = opts.steerSettleMs ?? 2_000;
  let idleSeq = 0;
  let closed = false;

  const launch = (): Launch | undefined => opts.launch ?? locateCli(opts.cli ?? "claude", shared.env);
  const env = (): Record<string, string> =>
    childEnv(shared.env, {
      keep: opts.useApiKey ? ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] : [],
      // ENABLE_TOOL_SEARCH=false: TeamBot's MCP tools are loaded with the session, not fetched by a ToolSearch round
      // trip every turn (TeamBot's server already lists only the agent's direct tools plus its own search).
      set: { DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ENABLE_TOOL_SEARCH: "false", ...(opts.env ?? {}) },
    });
  const billsKey = (p: Proc): boolean => !!p.apiKeySource && p.apiKeySource !== "none";

  const closeProc = (p: Proc): void => {
    procs.delete(p);
    if (p.idle) clearTimeout(p.idle);
    p.idle = undefined;
    if (!p.exited) {
      try {
        p.child.stdin.end();
      } catch {
        // stdin already closed
      }
      killTree(p.child);
    }
  };

  const write = (p: Proc, obj: unknown): void => {
    if (p.exited || p.child.stdin.destroyed) return;
    p.child.stdin.write(JSON.stringify(obj) + "\n");
  };

  const userMessage = (p: Proc, text: string, uuid: string) => ({
    type: "user",
    message: { role: "user", content: [{ type: "text", text }] },
    parent_tool_use_id: null,
    session_id: p.sessionId,
    uuid,
  });

  const permissionAnswer = (p: Proc, requestId: string, response: Record<string, unknown>): void =>
    write(p, { type: "control_response", response: { subtype: "success", request_id: requestId, response } });

  const finishTurn = (p: Proc, finish: DriverRunResult["finish"], error?: string): void => {
    const t = p.turn;
    if (!t || t.finished) return;
    t.finished = true;
    if (t.settleTimer) clearTimeout(t.settleTimer);
    p.turn = undefined;
    const usage = t.meter.settle({
      inputTokens: t.resultUsage.inputTokens,
      outputTokens: t.resultUsage.outputTokens,
      cachedInputTokens: t.resultUsage.cachedInputTokens,
      costUsd: billsKey(p) ? t.cost : 0,
    });
    t.done({ ...(p.known ? { sessionId: p.sessionId } : {}), usage, finish, ...(error ? { error } : {}) });
    if (p.exited) return;
    if (finish === "stopped" || keepAliveMs <= 0 || closed) {
      closeProc(p);
      return;
    }
    p.idleSeq = ++idleSeq;
    p.idle = setTimeout(() => closeProc(p), keepAliveMs);
    p.idle.unref();
    const idle = [...procs].filter((x) => !x.turn && !x.exited).sort((a, b) => a.idleSeq - b.idleSeq);
    for (const old of idle.slice(0, Math.max(0, idle.length - maxWarm))) closeProc(old);
  };

  const onPermission = async (p: Proc, t: Turn, requestId: string, request: Record<string, unknown>): Promise<void> => {
    const tool = asString(request.tool_name) ?? "unknown";
    const input = asRecord(request.input);
    if (tool === "AskUserQuestion") {
      permissionAnswer(p, requestId, { behavior: "deny", message: shared.prompts.render("question-unavailable", {}) });
      return;
    }
    const toolId = claudeToolId(tool);
    const allowed = await askPermission(t.req.onPermission, { toolId, input, description: describeCall(toolId, input) }, t.req.signal);
    permissionAnswer(p, requestId, allowed && !t.stopping
      ? { behavior: "allow", updatedInput: input }
      : { behavior: "deny", message: shared.prompts.render("permission-denied", {}) });
  };

  const countUsage = (t: Turn, id: string | undefined, usage: Record<string, unknown>): void => {
    if (!id || !Object.keys(usage).length || t.usageCounted.has(id)) return;
    t.usageCounted.add(id);
    const cacheRead = asNumber(usage.cache_read_input_tokens) ?? 0;
    t.meter.add({
      inputTokens: (asNumber(usage.input_tokens) ?? 0) + cacheRead + (asNumber(usage.cache_creation_input_tokens) ?? 0),
      outputTokens: asNumber(usage.output_tokens) ?? 0,
      cachedInputTokens: cacheRead,
    });
  };

  const toolEvents = (t: Turn, o: Record<string, unknown>): void => {
    const content = (Array.isArray(asRecord(o.message).content) ? (asRecord(o.message).content as unknown[]) : []).map(asRecord);
    for (const b of content) {
      if (o.type === "assistant" && b.type === "tool_use") {
        const callId = String(b.id ?? "");
        const name = String(b.name ?? "");
        const input = asRecord(b.input);
        if (name === "TodoWrite") {
          t.hiddenTools.add(callId);
          if (!o.parent_tool_use_id) t.emit({ type: "plan", items: planItems(input.todos, (e) => e.content, (e) => e.status === "completed") });
          continue;
        }
        t.emit({ type: "tool-call", callId, toolId: claudeToolId(name), input });
      } else if (o.type === "user" && b.type === "tool_result") {
        const callId = String(b.tool_use_id ?? "");
        if (t.hiddenTools.delete(callId)) continue;
        t.emit({ type: "tool-result", callId, output: b.content, ...(b.is_error === true ? { isError: true } : {}) });
      }
    }
  };

  /** A subagent's (Task) own tool calls and model usage; its text is not the agent's reply. */
  const subagentMessage = (t: Turn, o: Record<string, unknown>): void => {
    if (o.type !== "assistant" && o.type !== "user") return;
    if (!t.stopping) toolEvents(t, o);
    if (o.type === "assistant") {
      const msg = asRecord(o.message);
      countUsage(t, asString(msg.id), asRecord(msg.usage));
    }
  };

  const recordCost = (p: Proc, t: Turn, o: Record<string, unknown>, u: Record<string, unknown>): void => {
    const snapshot = claudeCostSnapshot(o.total_cost_usd, o.modelUsage);
    if (!snapshot) return;
    let increment: number;
    if (p.costTotal !== undefined) increment = turnCostFromRunningTotal(snapshot.total, p.costTotal);
    else if (p.resumedFrom) {
      const tokens = {
        input: asNumber(u.input_tokens) ?? 0,
        cacheRead: asNumber(u.cache_read_input_tokens) ?? 0,
        cacheWrite: asNumber(u.cache_creation_input_tokens) ?? 0,
        output: asNumber(u.output_tokens) ?? 0,
      };
      increment = Math.max(0, snapshot.total - restoredCostBase(shared.state.costHistory(CLAUDE_DRIVER_ID, p.resumedFrom), snapshot, tokens));
    } else increment = snapshot.total;
    p.costTotal = snapshot.total;
    t.cost += increment;
    shared.state.recordCost(CLAUDE_DRIVER_ID, p.sessionId, snapshot);
  };

  const handle = (p: Proc, o: Record<string, unknown>): void => {
    const t = p.turn;
    if (o.type === "control_response") return;
    if (o.type === "control_request") {
      const requestId = asString(o.request_id) ?? "";
      const request = asRecord(o.request);
      if (request.subtype !== "can_use_tool") {
        write(p, { type: "control_response", response: { subtype: "error", request_id: requestId, error: `unsupported control request ${String(request.subtype)}` } });
      } else if (!t || t.finished) {
        permissionAnswer(p, requestId, { behavior: "deny", message: shared.prompts.render("permission-denied", {}) });
      } else {
        void onPermission(p, t, requestId, request).catch(() => permissionAnswer(p, requestId, { behavior: "deny", message: "" }));
      }
      return;
    }
    if (!t || t.finished) {
      // Work nobody waits for (a steer the CLI ran after its turn ended): reusing this process would mix it into the
      // next turn of the session.
      if (TURN_CONTENT.has(String(o.type)) && !p.exited) closeProc(p);
      return;
    }
    if (t.settleTimer && TURN_CONTENT.has(String(o.type))) {
      clearTimeout(t.settleTimer);
      t.settleTimer = undefined;
      t.steers = Math.max(0, t.steers - 1);
    }
    if (o.parent_tool_use_id) {
      subagentMessage(t, o);
      return;
    }
    switch (o.type) {
      case "system": {
        if (o.subtype === "init") {
          const sid = asString(o.session_id);
          if (sid) p.sessionId = sid;
          p.known = true;
          t.lock.add(p.sessionId);
          notifySession(t.req, p.sessionId);
          p.apiKeySource = asString(o.apiKeySource) ?? p.apiKeySource;
          const failed = (Array.isArray(o.mcp_servers) ? o.mcp_servers : [])
            .map(asRecord)
            .filter((s) => s.status === "failed" && s.name === TEAMBOT_MCP.serverId);
          for (const s of failed) warn(shared, shared.text("warn.mcpNotStarted", { label: LABEL, name: String(s.name) }));
        } else if (o.subtype === "compact_boundary") {
          shared.state.resetCurrent(CLAUDE_DRIVER_ID, p.sessionId);
        }
        return;
      }
      case "stream_event": {
        const ev = asRecord(o.event);
        if (ev.type === "message_start") {
          t.currentMessage = asString(asRecord(ev.message).id);
          return;
        }
        if (ev.type !== "content_block_delta" || t.stopping) return;
        const d = asRecord(ev.delta);
        if (d.type === "text_delta" && typeof d.text === "string" && d.text) {
          if (t.currentMessage) t.streamed.add(t.currentMessage);
          t.emit({ type: "text", delta: d.text });
        } else if (d.type === "thinking_delta" && typeof d.thinking === "string" && d.thinking) {
          if (t.currentMessage) t.streamed.add(t.currentMessage);
          t.emit({ type: "reasoning", delta: d.thinking });
        }
        return;
      }
      case "assistant": {
        const msg = asRecord(o.message);
        const content = Array.isArray(msg.content) ? msg.content.map(asRecord) : [];
        const text = content.filter((b) => b.type === "text").map((b) => String(b.text ?? "")).join("");
        if (o.is_api_error_message === true || typeof o.error === "string") {
          t.apiError = text || String(o.error);
          if (o.error === "rate_limit" || o.api_error === "usage_limit_reached" || LIMIT_WORDS.test(t.apiError)) t.limit = true;
          return;
        }
        t.accepted = true;
        const id = asString(msg.id);
        if (!t.stopping) {
          if (!id || !t.streamed.has(id)) {
            for (const b of content) {
              if (b.type === "text" && typeof b.text === "string" && b.text) t.emit({ type: "text", delta: b.text });
              if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking) t.emit({ type: "reasoning", delta: b.thinking });
            }
          }
          toolEvents(t, o);
        }
        countUsage(t, id, asRecord(msg.usage));
        return;
      }
      case "user": {
        if (o.isReplay === true) {
          if (asString(o.uuid) === t.inputUuid) t.accepted = true;
          return;
        }
        toolEvents(t, o);
        return;
      }
      case "rate_limit_event": {
        const { window, rejected } = claudeWindow(o.rate_limit_info);
        if (window) shared.state.mergeWindows(CLAUDE_DRIVER_ID, [window]);
        if (rejected) t.limit = true;
        return;
      }
      case "result": {
        t.results++;
        const sid = asString(o.session_id);
        if (sid) {
          p.sessionId = sid;
          p.known = true;
          t.lock.add(sid);
        }
        const u = asRecord(o.usage);
        const cacheRead = asNumber(u.cache_read_input_tokens) ?? 0;
        t.resultUsage.inputTokens += (asNumber(u.input_tokens) ?? 0) + cacheRead + (asNumber(u.cache_creation_input_tokens) ?? 0);
        t.resultUsage.outputTokens += asNumber(u.output_tokens) ?? 0;
        t.resultUsage.cachedInputTokens += cacheRead;
        recordCost(p, t, o, u);
        const failed = o.is_error === true || (typeof o.subtype === "string" && o.subtype !== "success");
        if (failed) {
          const errors = Array.isArray(o.errors) ? o.errors.map(String).join("; ") : "";
          t.resultError = asString(o.result) || errors || t.apiError || String(o.subtype ?? "error");
          if (LIMIT_WORDS.test(t.resultError)) t.limit = true;
        } else {
          t.resultError = undefined;
          t.accepted = true;
        }
        const end = () => {
          if (t.stopping) finishTurn(p, "stopped");
          else if (t.limit && (failed || t.apiError)) finishTurn(p, "limit", t.resultError ?? t.apiError);
          else if (failed) finishTurn(p, "error", t.resultError);
          else finishTurn(p, "stop");
        };
        if (t.steers > 0 && !t.stopping) {
          t.settleTimer = setTimeout(end, steerSettleMs);
          return;
        }
        end();
        return;
      }
      default:
        return;
    }
  };

  const spawnProc = (l: Launch, req: DriverRunRequest, mount: McpMount, system: string, key: string): Proc => {
    const tmp = mkdtempSync(join(tmpdir(), "teambot-claude-"));
    const mcpFile = join(tmp, "mcp.json");
    const sessionId = req.resumeSessionId ?? randomUUID();
    const args = [
      "-p",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--replay-user-messages",
      "--permission-prompt-tool", "stdio",
      "--permission-mode", opts.permissionMode ?? "default",
      "--setting-sources", (opts.settingSources ?? []).join(","),
      "--mcp-config", mcpFile,
      "--strict-mcp-config",
      ...(mount.server ? ["--allowedTools", `mcp__${TEAMBOT_MCP.serverId}`] : []),
      ...(req.model ? ["--model", req.model] : []),
      ...(req.resumeSessionId ? ["--resume", req.resumeSessionId] : ["--session-id", sessionId]),
    ];
    let child: ChildProcessWithoutNullStreams;
    try {
      writeFileSync(mcpFile, JSON.stringify({ mcpServers: claudeMcpConfig(mount) }), { mode: 0o600 });
      if (system.trim()) {
        if (system.length > ARGV_SYSTEM_MAX) {
          const file = join(tmp, "system.md");
          writeFileSync(file, system, { mode: 0o600 });
          args.push("--append-system-prompt-file", file);
        } else {
          args.push("--append-system-prompt", system);
        }
      }
      args.push(...(opts.extraArgs ?? []));
      child = spawnCli(l, args, { cwd: req.cwd, env: env() });
    } catch (err) {
      rmSync(tmp, { recursive: true, force: true });
      throw err;
    }
    const p: Proc = {
      child, key, sessionId, resumedFrom: req.resumeSessionId, tmp, stderr: new Tail(),
      turn: undefined, idle: undefined, idleSeq: 0, apiKeySource: undefined, costTotal: undefined, exited: false,
      known: Boolean(req.resumeSessionId),
    };
    procs.add(p);
    running.add(p);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d: string) => p.stderr.push(d));
    child.stdin.on("error", () => {});
    readJsonLines(child.stdout, (o) => handle(p, o));
    const gone = (why: string) => {
      if (p.exited) return;
      p.exited = true;
      procs.delete(p);
      running.delete(p);
      if (p.idle) clearTimeout(p.idle);
      try {
        rmSync(p.tmp, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // a locked temp file is left for the OS to clean up
      }
      const t = p.turn;
      if (t && !t.finished) {
        if (t.stopping || closed) finishTurn(p, "stopped");
        else if (t.limit) finishTurn(p, "limit", t.apiError ?? why);
        else finishTurn(p, "error", t.apiError ?? (p.stderr.toString().slice(-500) || why));
      }
    };
    child.on("error", (err) => gone(`${LABEL} could not start: ${err.message}`));
    child.on("close", (code, signal) => gone(`${LABEL} exited (${signal ?? code}) before its result`));
    return p;
  };

  const stopTurn = (p: Proc): void => {
    const t = p.turn;
    if (!t || t.stopping) return;
    t.stopping = true;
    write(p, { type: "control_request", request_id: `stop_${randomUUID()}`, request: { subtype: "interrupt" } });
    if (t.settleTimer) {
      finishTurn(p, "stopped");
      return;
    }
    const timer = setTimeout(() => {
      if (p.turn === t && !t.finished) finishTurn(p, "stopped");
    }, stopGraceMs);
    timer.unref();
  };

  const runTurn = async (req: DriverRunRequest, lock: SessionLock): Promise<DriverRunResult> => {
    const l = launch();
    if (!l) return errorResult(`${LABEL} (claude) not found on PATH`);
    let composed: ReturnType<typeof composeTurn>;
    try {
      composed = composeTurn(shared, CLAUDE_DRIVER_ID, req, { systemChannel: true });
    } catch (err) {
      return errorResult(`${LABEL} turn could not be prepared: ${(err as Error).message}`);
    }
    const mount = teamBotMount(req.mcpServers, { http: opts.mcpHttp !== false });
    mountWarnings(shared, CLAUDE_DRIVER_ID, LABEL, mount);
    const key = sha256(JSON.stringify({
      l, cwd: req.cwd, model: req.model ?? null, system: composed.system, mcp: mount.server?.transport ?? null,
      mode: opts.permissionMode ?? "default", sources: opts.settingSources ?? [], extra: opts.extraArgs ?? [],
    }));
    let p: Proc | undefined;
    if (req.resumeSessionId) {
      for (const warm of procs) {
        if (warm.sessionId !== req.resumeSessionId || warm.exited || warm.turn) continue;
        if (warm.key === key && !p) p = warm;
        else closeProc(warm);
      }
    }
    if (p?.idle) {
      clearTimeout(p.idle);
      p.idle = undefined;
    }
    try {
      p ??= spawnProc(l, req, mount, composed.system, key);
    } catch (err) {
      return errorResult(`${LABEL} could not start: ${(err as Error).message}`);
    }
    const proc = p;
    lock.add(proc.sessionId);
    return await new Promise<DriverRunResult>((resolve) => {
      const emit = (e: DriverEvent) => {
        try {
          req.onEvent(e);
        } catch {
          // a failing listener must not break the CLI protocol
        }
      };
      const onAbort = () => stopTurn(proc);
      const turn: Turn = {
        req, emit, meter: new UsageMeter(emit), lock, inputUuid: randomUUID(), accepted: false, steers: 0,
        streamed: new Set(), usageCounted: new Set(), hiddenTools: new Set(), currentMessage: undefined,
        resultUsage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 }, cost: 0, results: 0, limit: false,
        apiError: undefined, resultError: undefined, stopping: false, settleTimer: undefined, finished: false,
        done: (r) => {
          req.signal?.removeEventListener("abort", onAbort);
          if (turn.accepted) composed.commit(r.sessionId);
          resolve(r);
        },
      };
      req.signal?.addEventListener("abort", onAbort, { once: true });
      proc.turn = turn;
      if (proc.known) notifySession(req, proc.sessionId);
      write(proc, userMessage(proc, composed.text, turn.inputUuid));
    });
  };

  const smallModel = opts.smallModel === false ? undefined : (opts.smallModel ?? "haiku");

  return {
    id: CLAUDE_DRIVER_ID,
    label: LABEL,
    ...(smallModel ? { smallModel } : {}),
    billing: opts.useApiKey === true ? "api" : "subscription",

    async generate(req: DriverGenerateRequest): Promise<DriverGenerateResult> {
      if (closed) return { text: "", usage: zeroUsage(), finish: "error", error: `${LABEL} driver is closed` };
      const l = launch();
      if (!l) return { text: "", usage: zeroUsage(), finish: "error", error: `${LABEL} (claude) not found on PATH` };
      return claudeOneShot(l, req, {
        env: env(),
        prompts: shared.prompts,
        settingSources: opts.settingSources ?? [],
        billsKey: opts.useApiKey === true,
        timeoutMs: opts.generateTimeoutMs ?? 300_000,
      });
    },

    async forgetSession(sessionId: string, cwd: string): Promise<void> {
      const warm = [...procs].filter((p) => p.sessionId === sessionId && !p.exited);
      if (warm.some((p) => p.turn)) return;
      for (const p of warm) closeProc(p);
      try {
        forgetClaudeSession(sessionId, cwd, shared.env);
      } catch (err) {
        warn(shared, shared.text("warn.sessionNotRemoved", { label: LABEL, session: sessionId, error: (err as Error).message }));
      }
    },

    async available() {
      const l = launch();
      if (!l) return { ok: false, detail: `${LABEL} (claude) not found on PATH` };
      const version = await runCapture(l, ["--version"], { env: env(), timeoutMs: 15_000 });
      if (version.code !== 0) return { ok: false, detail: version.error ?? (version.stderr.slice(-300) || "claude --version failed") };
      const status = await runCapture(l, ["auth", "status", "--json"], { env: env(), timeoutMs: 15_000 });
      let loggedIn: boolean | undefined;
      try {
        const parsed = asRecord(JSON.parse(status.stdout));
        if (typeof parsed.loggedIn === "boolean") loggedIn = parsed.loggedIn;
      } catch {
        loggedIn = undefined;
      }
      return { ok: true, detail: version.stdout.trim(), ...(loggedIn === undefined ? {} : { loggedIn }) };
    },

    async run(req: DriverRunRequest): Promise<DriverRunResult> {
      if (req.signal?.aborted) return { usage: zeroUsage(), finish: "stopped" };
      if (closed) return errorResult(`${LABEL} driver is closed`);
      const lock = locks.take(req.resumeSessionId);
      try {
        return await runTurn(req, lock);
      } finally {
        lock.release();
      }
    },

    async steer(sessionId: string, text: string): Promise<void> {
      const p = [...procs].find((x) => x.sessionId === sessionId && x.turn && !x.turn.finished && !x.turn.stopping);
      if (!p || !p.turn) throw new Error(`No running ${LABEL} turn for this session`);
      p.turn.steers++;
      write(p, userMessage(p, text, randomUUID()));
    },

    async usageWindows() {
      return shared.state.windows(CLAUDE_DRIVER_ID) ?? [];
    },

    async close() {
      closed = true;
      const exits = [...running].map((p) => new Promise<void>((resolve) => p.child.once("close", () => resolve())));
      for (const p of [...procs]) {
        if (p.turn) finishTurn(p, "stopped");
        else closeProc(p);
      }
      for (const p of [...running]) if (!procs.has(p)) closeProc(p);
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.all(exits), new Promise<void>((resolve) => (timer = setTimeout(resolve, CLOSE_WAIT_MS)))]);
      clearTimeout(timer);
    },
  };
}
