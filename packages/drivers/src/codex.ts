// Adapted from OpenMausBot server/drivers/codex.ts, codex-mcp-mount.ts and codex-approval-config.ts
// (Apache-2.0, Copyright Milind Soni and OpenMausBot contributors). Reduced to one app-server process per turn and
// mapped onto TeamBot's DriverEvent contract.
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { DriverEvent, McpServerConfig } from "@teambot/contracts";
import { JsonRpcPeer, readJsonLines, RpcError } from "./jsonl.ts";
import { childEnv, killTree, locateCli, runCapture, spawnCli, Tail, type Launch } from "./proc.ts";
import {
  askPermission, asNumber, asRecord, asString, composeTurn, describeCall, epochToIso, errorResult, LIMIT_WORDS, makeShared,
  mcpNames, mcpToolId, notifySession, planItems, UsageMeter, warn, windowName, zeroUsage, type Shared,
} from "./shared.ts";
import type { CodexOptions, CommonDeps, DriverRunRequestWithContext, DriverRunResult, ManagedDriver, UsageWindow } from "./types.ts";

export const CODEX_DRIVER_ID = "cli:codex";
const INIT_TIMEOUT_MS = 30_000;
const CLIENT_INFO = { name: "teambot", title: "TeamBot", version: "5" };

/** Codex's rate-limit snapshot (primary/secondary windows, usedPercent 0..100, resetsAt in epoch seconds). */
export function codexWindows(rateLimits: unknown): UsageWindow[] {
  const rl = asRecord(rateLimits);
  const out: UsageWindow[] = [];
  for (const key of ["primary", "secondary"]) {
    const w = asRecord(rl[key]);
    const pct = asNumber(w.usedPercent);
    if (pct === undefined) continue;
    const resetsAt = epochToIso(w.resetsAt);
    out.push({ name: windowName(asNumber(w.windowDurationMins)), usedFraction: Math.min(1, Math.max(0, pct / 100)), ...(resetsAt ? { resetsAt } : {}) });
  }
  return out;
}

/** MCP servers as dotted keys of a thread's `config` (sent over stdin, so neither argv nor Codex's shell env carries tokens). */
export function codexMcpConfig(servers: McpServerConfig[], trust: boolean): { config: Record<string, unknown>; names: Map<string, string> } {
  const config: Record<string, unknown> = {};
  const names = new Map<string, string>();
  for (const { name, server } of mcpNames(servers)) {
    names.set(name, server.id);
    const prefix = `mcp_servers.${name}`;
    const t = server.transport;
    if (t.kind === "stdio") {
      config[`${prefix}.command`] = t.command;
      config[`${prefix}.args`] = t.args ?? [];
      if (t.env && Object.keys(t.env).length) config[`${prefix}.env`] = t.env;
    } else {
      config[`${prefix}.url`] = t.url;
      if (t.headers && Object.keys(t.headers).length) config[`${prefix}.http_headers`] = t.headers;
    }
    if (trust) config[`${prefix}.default_tools_approval_mode`] = "approve";
  }
  return { config, names };
}

const isLimit = (error: Record<string, unknown>): boolean => {
  const info = error.codexErrorInfo;
  const infoText = typeof info === "string" ? info : JSON.stringify(info ?? "");
  return /usageLimit/i.test(infoText) || LIMIT_WORDS.test(String(error.message ?? ""));
};

interface Active {
  threadId: string;
  turnId: string | undefined;
  peer: JsonRpcPeer;
}

export interface CodexDriverDeps extends CommonDeps {
  codex?: CodexOptions;
}

export function createCodexDriver(deps: CodexDriverDeps = {}): ManagedDriver {
  return codexDriver(makeShared(deps), deps.codex ?? {});
}

export function codexDriver(shared: Shared, opts: CodexOptions): ManagedDriver {
  const active = new Map<string, Active>();
  const children = new Set<ChildProcessWithoutNullStreams>();
  const stopGraceMs = opts.stopGraceMs ?? 5_000;
  let windowsCache: { at: number; windows: UsageWindow[] } | undefined;

  const launch = (): Launch | undefined => opts.launch ?? locateCli(opts.cli ?? "codex", shared.env);
  const env = (): Record<string, string> =>
    childEnv(shared.env, { keep: opts.useApiKey ? ["OPENAI_API_KEY", "CODEX_API_KEY"] : [], set: { ...(opts.env ?? {}) } });

  /** Starts `codex app-server` and completes the initialize handshake. */
  const startServer = async (l: Launch, cwd: string, handlers: { request: (m: string, p: Record<string, unknown>) => Promise<unknown> | unknown; notification: (m: string, p: Record<string, unknown>) => void }) => {
    const child = spawnCli(l, ["app-server", ...(opts.extraArgs ?? [])], { cwd, env: env() });
    children.add(child);
    const stderr = new Tail();
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d: string) => stderr.push(d));
    child.stdin.on("error", () => {});
    const peer = new JsonRpcPeer((line) => child.stdin.write(line), handlers);
    readJsonLines(child.stdout, (m) => peer.handle(m));
    const exited = new Promise<string>((resolve) => {
      const done = (why: string) => {
        children.delete(child);
        peer.close(new Error(why));
        resolve(why);
      };
      child.on("error", (err) => done(`Codex could not start: ${err.message}`));
      child.on("close", (code, signal) => done(`Codex exited (${signal ?? code})${stderr.toString() ? `: ${stderr.toString().slice(-500)}` : ""}`));
    });
    const close = () => {
      try {
        child.stdin.end();
      } catch {
        // already closed
      }
      const t = setTimeout(() => killTree(child), 1_000);
      t.unref();
    };
    try {
      await peer.request("initialize", { clientInfo: CLIENT_INFO }, INIT_TIMEOUT_MS);
    } catch (err) {
      killTree(child);
      throw err;
    }
    peer.notify("initialized", {});
    return { child, peer, exited, close, stderr };
  };

  const driver: ManagedDriver = {
    id: CODEX_DRIVER_ID,
    label: "Codex",

    async available() {
      const l = launch();
      if (!l) return { ok: false, detail: "Codex (codex) not found on PATH" };
      const version = await runCapture(l, ["--version"], { env: env(), timeoutMs: 15_000 });
      if (version.code !== 0) return { ok: false, detail: version.error ?? (version.stderr.slice(-300) || "codex --version failed") };
      const login = await runCapture(l, ["login", "status"], { env: env(), timeoutMs: 15_000 });
      return { ok: true, detail: version.stdout.trim(), ...(login.error ? {} : { loggedIn: login.code === 0 }) };
    },

    async run(req: DriverRunRequestWithContext): Promise<DriverRunResult> {
      if (req.signal?.aborted) return { usage: zeroUsage(), finish: "stopped" };
      const l = launch();
      if (!l) return errorResult("Codex (codex) not found on PATH");
      const emit = (e: DriverEvent) => {
        try {
          req.onEvent(e);
        } catch {
          // a failing listener must not break the protocol
        }
      };
      const meter = new UsageMeter(emit);
      const { config, names } = codexMcpConfig(req.mcpServers, opts.trustMcpServers !== false);
      const items = new Map<string, Record<string, unknown>>();
      const streamed = new Set<string>();
      let threadId: string | undefined;
      let turnId: string | undefined;
      let lastError: Record<string, unknown> | undefined;
      let usageBase: { input: number; output: number; cached: number } | undefined;
      let stopping = false;
      let completed: (turn: Record<string, unknown>) => void = () => {};
      const turnDone = new Promise<Record<string, unknown>>((resolve) => { completed = resolve; });

      const toolOf = (item: Record<string, unknown>): { toolId: string; input: Record<string, unknown> } | undefined => {
        switch (item.type) {
          case "commandExecution":
            return { toolId: "shell", input: { command: item.command, ...(item.cwd ? { cwd: item.cwd } : {}) } };
          case "fileChange":
            return { toolId: "edit", input: { changes: item.changes } };
          case "mcpToolCall": {
            const server = String(item.server ?? "");
            return { toolId: mcpToolId(names.get(server) ?? server, String(item.tool ?? "")), input: asRecord(item.arguments) };
          }
          case "webSearch":
            return { toolId: "web-search", input: { query: item.query } };
          default:
            return undefined;
        }
      };

      const permission = async (toolId: string, input: Record<string, unknown>, title?: string) =>
        !stopping && (await askPermission(req.onPermission, { toolId, input, description: describeCall(toolId, input, title) }, req.signal));

      const onRequest = async (method: string, p: Record<string, unknown>): Promise<unknown> => {
        switch (method) {
          case "item/commandExecution/requestApproval":
          case "execCommandApproval": {
            const command = Array.isArray(p.command) ? p.command.map(String).join(" ") : p.command;
            const ok = await permission("shell", { command, ...(p.cwd ? { cwd: p.cwd } : {}), ...(p.reason ? { reason: p.reason } : {}) });
            return method === "execCommandApproval" ? { decision: ok ? "approved" : "denied" } : { decision: ok ? "accept" : "decline" };
          }
          case "item/fileChange/requestApproval":
          case "applyPatchApproval": {
            const item = items.get(String(p.itemId ?? ""));
            const ok = await permission("edit", { changes: item?.changes ?? p.fileChanges ?? p.changes, ...(p.reason ? { reason: p.reason } : {}) });
            return method === "applyPatchApproval" ? { decision: ok ? "approved" : "denied" } : { decision: ok ? "accept" : "decline" };
          }
          case "mcpServer/elicitation/request": {
            const meta = asRecord(p._meta);
            if (meta.codex_approval_kind !== "mcp_tool_call") return { action: "decline" };
            const server = String(p.serverName ?? "");
            const tool = / to run tool "(.*)"\?$/.exec(String(p.message ?? ""))?.[1] ?? "tool";
            const ok = await permission(mcpToolId(names.get(server) ?? server, tool), asRecord(meta.tool_params), String(p.message ?? ""));
            return ok ? { action: "accept", content: {} } : { action: "decline" };
          }
          case "item/permissions/requestApproval":
            return { permissions: {}, scope: "turn" };
          default:
            throw new RpcError(-32601, `Unsupported request: ${method}`);
        }
      };

      const onNotification = (method: string, p: Record<string, unknown>): void => {
        if (method === "account/rateLimits/updated") {
          const windows = codexWindows(p.rateLimits);
          if (windows.length) {
            shared.state.mergeWindows(CODEX_DRIVER_ID, windows);
            windowsCache = { at: Date.now(), windows: shared.state.windows(CODEX_DRIVER_ID) ?? windows };
          }
          return;
        }
        if (!threadId || (p.threadId !== undefined && p.threadId !== threadId)) return;
        const pTurn = asString(p.turnId) ?? asString(asRecord(p.turn).id);
        if (turnId && pTurn && pTurn !== turnId) return;
        switch (method) {
          case "item/agentMessage/delta": {
            const delta = asString(p.delta);
            if (delta && !stopping) {
              streamed.add(String(p.itemId ?? ""));
              emit({ type: "text", delta });
            }
            return;
          }
          case "item/reasoning/summaryTextDelta":
          case "item/reasoning/textDelta": {
            const delta = asString(p.delta);
            if (delta && !stopping) emit({ type: "reasoning", delta });
            return;
          }
          case "item/started": {
            const item = asRecord(p.item);
            const id = String(item.id ?? "");
            items.set(id, item);
            const tool = toolOf(item);
            if (tool) emit({ type: "tool-call", callId: id, ...tool });
            return;
          }
          case "item/completed": {
            const item = asRecord(p.item);
            const id = String(item.id ?? "");
            if (item.type === "agentMessage") {
              if (!streamed.has(id) && typeof item.text === "string" && item.text && !stopping) emit({ type: "text", delta: item.text });
            } else if (item.type === "contextCompaction") {
              shared.state.resetCurrent(CODEX_DRIVER_ID, threadId);
            } else if (toolOf(item)) {
              const failed = item.status === "failed" || item.status === "declined";
              const output = item.type === "commandExecution" ? { output: item.aggregatedOutput, exitCode: item.exitCode }
                : item.type === "mcpToolCall" ? (item.error ?? item.result)
                : item.type === "fileChange" ? item.changes : item.action;
              emit({ type: "tool-result", callId: id, output, ...(failed ? { isError: true } : {}) });
            }
            return;
          }
          case "turn/plan/updated":
            emit({ type: "plan", items: planItems(p.plan, (e) => e.step, (e) => e.status === "completed") });
            return;
          case "thread/tokenUsage/updated": {
            const usage = asRecord(p.tokenUsage);
            const total = asRecord(usage.total);
            const last = asRecord(usage.last);
            const now = { input: asNumber(total.inputTokens) ?? 0, output: asNumber(total.outputTokens) ?? 0, cached: asNumber(total.cachedInputTokens) ?? 0 };
            usageBase ??= turnId
              ? { input: now.input - (asNumber(last.inputTokens) ?? 0), output: now.output - (asNumber(last.outputTokens) ?? 0), cached: now.cached - (asNumber(last.cachedInputTokens) ?? 0) }
              : now;
            meter.add({ inputTokens: now.input - usageBase.input, outputTokens: now.output - usageBase.output, cachedInputTokens: now.cached - usageBase.cached });
            usageBase = now;
            return;
          }
          case "error": {
            const error = asRecord(p.error ?? { message: p.message });
            if (p.willRetry !== true && error.message) lastError = error;
            return;
          }
          case "turn/completed":
            completed(asRecord(p.turn));
            return;
          default:
            return;
        }
      };

      let composed: ReturnType<typeof composeTurn>;
      try {
        composed = composeTurn(shared, CODEX_DRIVER_ID, req, { systemChannel: true });
      } catch (err) {
        return errorResult(`Codex turn could not be prepared: ${(err as Error).message}`);
      }
      let server: Awaited<ReturnType<typeof startServer>>;
      try {
        server = await startServer(l, req.cwd, { request: onRequest, notification: onNotification });
      } catch (err) {
        return errorResult((err as Error).message);
      }
      const { peer, exited, close } = server;
      const threadParams = (system: string) => ({
        cwd: req.cwd,
        ...(req.model ? { model: req.model } : {}),
        approvalPolicy: opts.approvalPolicy ?? "untrusted",
        sandbox: opts.sandbox ?? "workspace-write",
        ...(system.trim() ? { developerInstructions: system } : {}),
        ...(Object.keys(config).length ? { config } : {}),
      });

      const onAbort = () => {
        stopping = true;
        if (threadId && turnId) void peer.request("turn/interrupt", { threadId, turnId }, stopGraceMs).catch(() => {});
        const t = setTimeout(() => completed({ status: "interrupted" }), stopGraceMs);
        t.unref();
      };
      try {
        if (req.resumeSessionId) {
          try {
            const resumed = asRecord(await peer.request("thread/resume", { threadId: req.resumeSessionId, ...threadParams(composed.system) }, INIT_TIMEOUT_MS));
            threadId = asString(asRecord(resumed.thread).id) ?? req.resumeSessionId;
          } catch (err) {
            if (!(err instanceof RpcError)) throw err;
            warn(shared, `Codex could not resume thread ${req.resumeSessionId} (${err.message}); starting a new one`);
            composed = composeTurn(shared, CODEX_DRIVER_ID, { ...req, resumeSessionId: undefined }, { systemChannel: true });
          }
        }
        if (!threadId) {
          const started = asRecord(await peer.request("thread/start", threadParams(composed.system), INIT_TIMEOUT_MS));
          threadId = asString(asRecord(started.thread).id);
        }
        if (!threadId) throw new Error("Codex returned no thread id");
        if (req.signal?.aborted) {
          close();
          return { sessionId: threadId, usage: meter.settle(), finish: "stopped" };
        }
        active.set(threadId, { threadId, turnId: undefined, peer });
        notifySession(req, threadId);
        req.signal?.addEventListener("abort", onAbort, { once: true });
        const started = asRecord(await peer.request("turn/start", { threadId, input: [{ type: "text", text: composed.text }] }, INIT_TIMEOUT_MS));
        turnId = asString(asRecord(started.turn).id);
        const a = active.get(threadId);
        if (a) a.turnId = turnId;
        if (req.signal?.aborted) onAbort();
      } catch (err) {
        req.signal?.removeEventListener("abort", onAbort);
        if (threadId) active.delete(threadId);
        close();
        return errorResult((err as Error).message, meter.settle(), threadId);
      }
      const outcome: Record<string, unknown> = await Promise.race([turnDone, exited.then((why) => ({ status: "exited", why }))]);
      req.signal?.removeEventListener("abort", onAbort);
      active.delete(threadId);
      close();
      composed.commit(threadId);
      const usage = meter.settle();
      const status = String(outcome.status ?? "");
      if (status === "completed") return { sessionId: threadId, usage, finish: "stop" };
      if (stopping) return { sessionId: threadId, usage, finish: "stopped" };
      const error = asRecord(outcome.error ?? lastError);
      const message = asString(error.message) ?? asString(outcome.why) ?? `Codex turn ${status || "failed"}`;
      if (isLimit(error)) return { sessionId: threadId, usage, finish: "limit", error: message };
      return { sessionId: threadId, usage, finish: "error", error: message };
    },

    async steer(sessionId: string, text: string): Promise<void> {
      const a = active.get(sessionId);
      if (!a?.turnId) throw new Error("No running Codex turn for this session");
      await a.peer.request("turn/steer", { threadId: a.threadId, input: [{ type: "text", text }], expectedTurnId: a.turnId }, 10_000);
    },

    async usageWindows() {
      const cacheMs = opts.usageCacheMs ?? 60_000;
      if (windowsCache && Date.now() - windowsCache.at < cacheMs) return windowsCache.windows;
      const l = launch();
      if (l) {
        let server: Awaited<ReturnType<typeof startServer>> | undefined;
        try {
          server = await startServer(l, process.cwd(), { request: () => { throw new RpcError(-32601, "not supported"); }, notification: () => {} });
          const read = asRecord(await server.peer.request("account/rateLimits/read", {}, 15_000));
          const windows = codexWindows(read.rateLimits);
          if (windows.length) shared.state.mergeWindows(CODEX_DRIVER_ID, windows);
        } catch {
          // fall back to the last windows a turn reported
        } finally {
          server?.close();
        }
      }
      const windows = shared.state.windows(CODEX_DRIVER_ID) ?? [];
      windowsCache = { at: Date.now(), windows };
      return windows;
    },

    async close() {
      for (const child of [...children]) killTree(child);
    },
  };
  return driver;
}
