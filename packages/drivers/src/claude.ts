// Adapted from OpenMausBot server/drivers/claude.ts, claude-limits.ts, claude-turn-result.ts and claude-auth-status.ts
// (Apache-2.0, Copyright Milind Soni and OpenMausBot contributors). Rewritten for TeamBot's DriverEvent contract and for
// the CLI's stream-json protocol directly, without the Agent SDK.
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { DriverEvent } from "@teambot/contracts";
import { readJsonLines } from "./jsonl.ts";
import { childEnv, killTree, locateCli, runCapture, spawnCli, Tail, type Launch } from "./proc.ts";
import {
  askPermission, asNumber, asRecord, asString, composeTurn, describeCall, epochToIso, errorResult, LIMIT_WORDS, makeShared,
  mcpNames, mcpToolId, notifySession, planItems, UsageMeter, warn, type Shared,
} from "./shared.ts";
import { sha256 } from "./state.ts";
import type { ClaudeCodeOptions, CommonDeps, DriverRunRequestWithContext, DriverRunResult, ManagedDriver, UsageWindow } from "./types.ts";

export const CLAUDE_DRIVER_ID = "cli:claude-code";
/** Argv above this length goes through a file: Windows caps a command line at 32,767 characters. */
const ARGV_SYSTEM_MAX = 16_000;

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

interface Turn {
  req: DriverRunRequestWithContext;
  emit: (e: DriverEvent) => void;
  meter: UsageMeter;
  pendingSteers: Set<string>;
  streamed: Set<string>;
  usageCounted: Set<string>;
  hiddenTools: Set<string>;
  currentMessage: string | undefined;
  resultUsage: { inputTokens: number; outputTokens: number; cachedInputTokens: number };
  costAtStart: number | undefined;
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
  tmp: string;
  stderr: Tail;
  serverIds: Map<string, string>;
  turn: Turn | undefined;
  idle: ReturnType<typeof setTimeout> | undefined;
  idleSince: number;
  apiKeySource: string | undefined;
  cost: number;
  exited: boolean;
  /** The CLI confirmed the session (init) or it was resumed: only then is its id worth returning. */
  known: boolean;
}

export interface ClaudeDriverDeps extends CommonDeps {
  claude?: ClaudeCodeOptions;
}

export function createClaudeCodeDriver(deps: ClaudeDriverDeps = {}): ManagedDriver {
  return claudeDriver(makeShared(deps), deps.claude ?? {});
}

export function claudeDriver(shared: Shared, opts: ClaudeCodeOptions): ManagedDriver {
  const procs = new Set<Proc>();
  const keepAliveMs = opts.keepAliveMs ?? 600_000;
  const maxWarm = opts.maxWarmProcesses ?? 4;
  const stopGraceMs = opts.stopGraceMs ?? 5_000;
  const steerSettleMs = opts.steerSettleMs ?? 2_000;

  const launch = (): Launch | undefined => opts.launch ?? locateCli(opts.cli ?? "claude", shared.env);
  const env = (): Record<string, string> =>
    childEnv(shared.env, {
      keep: opts.useApiKey ? ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] : [],
      set: { DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ...(opts.env ?? {}) },
    });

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

  const finishTurn = (p: Proc, finish: DriverRunResult["finish"], error?: string): void => {
    const t = p.turn;
    if (!t || t.finished) return;
    t.finished = true;
    if (t.settleTimer) clearTimeout(t.settleTimer);
    p.turn = undefined;
    const cost = p.apiKeySource && p.apiKeySource !== "none" && t.costAtStart !== undefined ? Math.max(0, p.cost - t.costAtStart) : 0;
    const usage = t.meter.settle({
      inputTokens: t.resultUsage.inputTokens,
      outputTokens: t.resultUsage.outputTokens,
      cachedInputTokens: t.resultUsage.cachedInputTokens,
      costUsd: cost,
    });
    t.done({ ...(p.known ? { sessionId: p.sessionId } : {}), usage, finish, ...(error ? { error } : {}) });
    if (p.exited) return;
    if (finish === "stopped" || keepAliveMs <= 0) {
      closeProc(p);
      return;
    }
    p.idleSince = Date.now();
    p.idle = setTimeout(() => closeProc(p), keepAliveMs);
    p.idle.unref();
    const idle = [...procs].filter((x) => !x.turn && !x.exited).sort((a, b) => a.idleSince - b.idleSince);
    for (const old of idle.slice(0, Math.max(0, idle.length - maxWarm))) closeProc(old);
  };

  const onPermission = async (p: Proc, t: Turn, requestId: string, request: Record<string, unknown>): Promise<void> => {
    const tool = asString(request.tool_name) ?? "unknown";
    const input = asRecord(request.input);
    const respond = (response: Record<string, unknown>) =>
      write(p, { type: "control_response", response: { subtype: "success", request_id: requestId, response } });
    if (tool === "AskUserQuestion") {
      respond({ behavior: "deny", message: shared.prompts.render("question-unavailable", {}) });
      return;
    }
    const toolId = claudeToolId(tool, p.serverIds);
    const allowed = await askPermission(t.req.onPermission, { toolId, input, description: describeCall(toolId, input) }, t.req.signal);
    respond(allowed && !t.stopping ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: shared.prompts.render("permission-denied", {}) });
  };

  const handle = (p: Proc, o: Record<string, unknown>): void => {
    const t = p.turn;
    if (o.type === "control_response") return;
    if (o.type === "control_request") {
      const requestId = asString(o.request_id) ?? "";
      const request = asRecord(o.request);
      if (request.subtype === "can_use_tool" && t) {
        void onPermission(p, t, requestId, request).catch(() =>
          write(p, { type: "control_response", response: { subtype: "success", request_id: requestId, response: { behavior: "deny", message: "" } } }));
      } else {
        write(p, { type: "control_response", response: { subtype: "error", request_id: requestId, error: `unsupported control request ${String(request.subtype)}` } });
      }
      return;
    }
    if (!t || t.finished) return;
    if (t.settleTimer && o.type !== "result") {
      clearTimeout(t.settleTimer);
      t.settleTimer = undefined;
    }
    if (o.parent_tool_use_id) return;
    switch (o.type) {
      case "system": {
        if (o.subtype === "init") {
          const sid = asString(o.session_id);
          if (sid) p.sessionId = sid;
          p.known = true;
          notifySession(t.req, p.sessionId);
          p.apiKeySource = asString(o.apiKeySource) ?? p.apiKeySource;
          const failed = (Array.isArray(o.mcp_servers) ? o.mcp_servers : [])
            .map(asRecord)
            .filter((s) => s.status === "failed" && p.serverIds.has(String(s.name)));
          for (const s of failed) warn(shared, `Claude Code could not start MCP server "${String(s.name)}"`);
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
        if (t.stopping) return;
        const id = asString(msg.id);
        if (!id || !t.streamed.has(id)) {
          for (const b of content) {
            if (b.type === "text" && typeof b.text === "string" && b.text) t.emit({ type: "text", delta: b.text });
            if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking) t.emit({ type: "reasoning", delta: b.thinking });
          }
        }
        for (const b of content) {
          if (b.type !== "tool_use") continue;
          const callId = String(b.id ?? "");
          const name = String(b.name ?? "");
          const input = asRecord(b.input);
          if (name === "TodoWrite") {
            t.hiddenTools.add(callId);
            t.emit({ type: "plan", items: planItems(input.todos, (e) => e.content, (e) => e.status === "completed") });
            continue;
          }
          t.emit({ type: "tool-call", callId, toolId: claudeToolId(name, p.serverIds), input });
        }
        const u = asRecord(msg.usage);
        if (id && Object.keys(u).length && !t.usageCounted.has(id)) {
          t.usageCounted.add(id);
          const cacheRead = asNumber(u.cache_read_input_tokens) ?? 0;
          t.meter.add({
            inputTokens: (asNumber(u.input_tokens) ?? 0) + cacheRead + (asNumber(u.cache_creation_input_tokens) ?? 0),
            outputTokens: asNumber(u.output_tokens) ?? 0,
            cachedInputTokens: cacheRead,
          });
        }
        return;
      }
      case "user": {
        if (o.isReplay === true) {
          const uuid = asString(o.uuid);
          if (uuid) t.pendingSteers.delete(uuid);
          return;
        }
        const msg = asRecord(o.message);
        for (const b of (Array.isArray(msg.content) ? msg.content : []).map(asRecord)) {
          if (b.type !== "tool_result") continue;
          const callId = String(b.tool_use_id ?? "");
          if (t.hiddenTools.delete(callId)) continue;
          t.emit({ type: "tool-result", callId, output: b.content, ...(b.is_error === true ? { isError: true } : {}) });
        }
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
        }
        const u = asRecord(o.usage);
        const cacheRead = asNumber(u.cache_read_input_tokens) ?? 0;
        t.resultUsage.inputTokens += (asNumber(u.input_tokens) ?? 0) + cacheRead + (asNumber(u.cache_creation_input_tokens) ?? 0);
        t.resultUsage.outputTokens += asNumber(u.output_tokens) ?? 0;
        t.resultUsage.cachedInputTokens += cacheRead;
        const cost = asNumber(o.total_cost_usd);
        if (cost !== undefined) {
          if (t.costAtStart === undefined) t.costAtStart = p.cost;
          p.cost = cost;
        }
        const failed = o.is_error === true || (typeof o.subtype === "string" && o.subtype !== "success");
        if (failed) {
          const errors = Array.isArray(o.errors) ? o.errors.map(String).join("; ") : "";
          t.resultError = asString(o.result) || errors || t.apiError || String(o.subtype ?? "error");
          if (LIMIT_WORDS.test(t.resultError)) t.limit = true;
        } else {
          t.resultError = undefined;
        }
        const end = () => {
          if (t.stopping) finishTurn(p, "stopped");
          else if (t.limit && (failed || t.apiError)) finishTurn(p, "limit", t.resultError ?? t.apiError);
          else if (failed) finishTurn(p, "error", t.resultError);
          else finishTurn(p, "stop");
        };
        if (t.pendingSteers.size && !t.stopping) {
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

  const spawnProc = (l: Launch, req: DriverRunRequestWithContext, system: string, key: string): Proc => {
    const tmp = mkdtempSync(join(tmpdir(), "teambot-claude-"));
    const named = mcpNames(req.mcpServers);
    const mcpServers: Record<string, unknown> = {};
    for (const { name, server } of named) {
      const t = server.transport;
      mcpServers[name] = t.kind === "stdio"
        ? { type: "stdio", command: t.command, args: t.args ?? [], env: t.env ?? {} }
        : { type: "http", url: t.url, headers: t.headers ?? {} };
    }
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
      ...(named.length && opts.trustMcpServers !== false ? ["--allowedTools", named.map((n) => `mcp__${n.name}`).join(",")] : []),
      ...(req.model ? ["--model", req.model] : []),
      ...(req.resumeSessionId ? ["--resume", req.resumeSessionId] : ["--session-id", sessionId]),
    ];
    let child: ChildProcessWithoutNullStreams;
    try {
      writeFileSync(mcpFile, JSON.stringify({ mcpServers }), { mode: 0o600 });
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
      child, key, sessionId, tmp, stderr: new Tail(),
      serverIds: new Map(named.map((n) => [n.name, n.server.id])),
      turn: undefined, idle: undefined, idleSince: 0, apiKeySource: undefined, cost: 0, exited: false, known: Boolean(req.resumeSessionId),
    };
    procs.add(p);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d: string) => p.stderr.push(d));
    child.stdin.on("error", () => {});
    readJsonLines(child.stdout, (o) => handle(p, o));
    const gone = (why: string) => {
      if (p.exited) return;
      p.exited = true;
      procs.delete(p);
      if (p.idle) clearTimeout(p.idle);
      try {
        rmSync(p.tmp, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // a locked temp file is left for the OS to clean up
      }
      const t = p.turn;
      if (t && !t.finished) {
        if (t.stopping) finishTurn(p, "stopped");
        else if (t.limit) finishTurn(p, "limit", t.apiError ?? why);
        else finishTurn(p, "error", t.apiError ?? (p.stderr.toString().slice(-500) || why));
      }
    };
    child.on("error", (err) => gone(`Claude Code could not start: ${err.message}`));
    child.on("close", (code, signal) => gone(`Claude Code exited (${signal ?? code}) before its result`));
    return p;
  };

  const stopTurn = (p: Proc): void => {
    const t = p.turn;
    if (!t || t.stopping) return;
    t.stopping = true;
    const id = `stop_${randomUUID()}`;
    write(p, { type: "control_request", request_id: id, request: { subtype: "interrupt" } });
    const timer = setTimeout(() => {
      if (p.turn === t && !t.finished) {
        finishTurn(p, "stopped");
        closeProc(p);
      }
    }, stopGraceMs);
    timer.unref();
  };

  const driver: ManagedDriver = {
    id: CLAUDE_DRIVER_ID,
    label: "Claude Code",

    async available() {
      const l = launch();
      if (!l) return { ok: false, detail: "Claude Code (claude) not found on PATH" };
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

    async run(req: DriverRunRequestWithContext): Promise<DriverRunResult> {
      if (req.signal?.aborted) return { usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 }, finish: "stopped" };
      const l = launch();
      if (!l) return errorResult("Claude Code (claude) not found on PATH");
      let composed: ReturnType<typeof composeTurn>;
      try {
        composed = composeTurn(shared, CLAUDE_DRIVER_ID, req, { systemChannel: true });
      } catch (err) {
        return errorResult(`Claude Code turn could not be prepared: ${(err as Error).message}`);
      }
      const key = sha256(JSON.stringify({
        l, cwd: req.cwd, model: req.model ?? null, system: composed.system,
        mcp: mcpNames(req.mcpServers).map((n) => [n.name, n.server.transport]),
        mode: opts.permissionMode ?? "default", sources: opts.settingSources ?? [], extra: opts.extraArgs ?? [],
      }));
      let p: Proc | undefined;
      if (req.resumeSessionId) {
        for (const warm of procs) {
          if (warm.sessionId !== req.resumeSessionId || warm.exited) continue;
          if (warm.turn) return errorResult("This Claude Code session is already running a turn", undefined, warm.sessionId);
          if (warm.key === key) p = warm;
          else closeProc(warm);
        }
      }
      if (p?.idle) {
        clearTimeout(p.idle);
        p.idle = undefined;
      }
      try {
        p ??= spawnProc(l, req, composed.system, key);
      } catch (err) {
        return errorResult(`Claude Code could not start: ${(err as Error).message}`);
      }
      const proc = p;
      return await new Promise<DriverRunResult>((resolve) => {
        const emit = (e: DriverEvent) => {
          try {
            req.onEvent(e);
          } catch {
            // a failing listener must not break the CLI protocol
          }
        };
        const turn: Turn = {
          req, emit, meter: new UsageMeter(emit), pendingSteers: new Set(), streamed: new Set(), usageCounted: new Set(),
          hiddenTools: new Set(), currentMessage: undefined, resultUsage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
          costAtStart: proc.cost, results: 0, limit: false, apiError: undefined, resultError: undefined, stopping: false,
          settleTimer: undefined, finished: false,
          done: (r) => {
            req.signal?.removeEventListener("abort", onAbort);
            composed.commit(r.sessionId);
            resolve(r);
          },
        };
        const onAbort = () => stopTurn(proc);
        req.signal?.addEventListener("abort", onAbort, { once: true });
        proc.turn = turn;
        if (proc.known) notifySession(req, proc.sessionId);
        write(proc, userMessage(proc, composed.text, randomUUID()));
      });
    },

    async steer(sessionId: string, text: string): Promise<void> {
      const p = [...procs].find((x) => x.sessionId === sessionId && x.turn && !x.turn.finished);
      if (!p || !p.turn) throw new Error("No running Claude Code turn for this session");
      const uuid = randomUUID();
      p.turn.pendingSteers.add(uuid);
      write(p, userMessage(p, text, uuid));
    },

    async usageWindows() {
      return shared.state.windows(CLAUDE_DRIVER_ID) ?? [];
    },

    async close() {
      for (const p of [...procs]) {
        if (p.turn) finishTurn(p, "stopped");
        closeProc(p);
      }
    },
  };
  return driver;
}
