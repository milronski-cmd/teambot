// Adapted from OpenMausBot server/drivers/acp/core.ts, acp/steer.ts, acp/prompt-usage.ts, acp/hermes.ts and turn-mcp.ts
// (Apache-2.0, Copyright Milind Soni and OpenMausBot contributors). One shared ACP client (JSON-RPC 2.0 over stdio);
// per-agent differences are data (AcpAgentConfig), not code.
import { TEAMBOT_MCP, type DriverEvent, type Usage } from "@teambot/contracts";
import { JsonRpcPeer, readJsonLines, RpcError } from "./jsonl.ts";
import { childEnv, killTree, locateCli, runCapture, spawnCli, Tail, type Launch } from "./proc.ts";
import {
  askPermission, asNumber, asRecord, asString, composeTurn, describeCall, errorResult, LIMIT_WORDS, makeShared, mcpToolId,
  mountWarnings, notifySession, planItems, sessionLocks, teamBotMount, UsageMeter, warn, warnOnce, zeroUsage,
  type McpMount, type SessionLock, type Shared,
} from "./shared.ts";
import type { AcpAgentConfig, CommonDeps, DriverRunRequest, DriverRunResult, ExternalAgentDriver } from "./types.ts";

const INIT_TIMEOUT_MS = 60_000;
const SESSION_TIMEOUT_MS = 120_000;
const STEER_TIMEOUT_MS = 10_000;

/** ACP agents TeamBot knows how to start. A config with the same name replaces one of these. */
export const KNOWN_ACP_AGENTS: AcpAgentConfig[] = [
  { name: "gemini", label: "Gemini CLI", command: "gemini", args: ["--acp"], modelArgs: ["-m", "{model}"] },
  { name: "hermes", label: "Hermes", command: "hermes", args: ["acp"] },
  { name: "opencode", label: "OpenCode", command: "opencode", args: ["acp"] },
  { name: "grok", label: "Grok CLI", command: "grok", args: ["agent", "stdio"] },
  { name: "qwen", label: "Qwen Code", command: "qwen", args: ["--acp"], modelArgs: ["-m", "{model}"] },
  { name: "copilot", label: "GitHub Copilot CLI", command: "copilot", args: ["--acp", "--stdio"] },
];

/** hermes-agent answers its `/steer` command with one of these lines; they are acknowledgements, not reply text. */
const STEER_ANSWERS = ["⏩ Steer queued for the active turn:", "No active turn — queued for the next turn.", "⚠️ Steer failed:"];

/** Token usage a session/prompt result reports: at the root (opencode) or under `_meta` (grok, gemini). */
export function acpPromptUsage(result: unknown): Partial<Usage> | undefined {
  const r = asRecord(result);
  const u = asRecord(r.usage ?? r._meta);
  const input = asNumber(u.inputTokens);
  const output = asNumber(u.outputTokens);
  if (input === undefined && output === undefined) return undefined;
  const cachedRead = asNumber(u.cachedReadTokens) ?? 0;
  const total = asNumber(u.totalTokens);
  const exclusive = cachedRead > 0 && (total === undefined || total >= (input ?? 0) + (output ?? 0) + cachedRead);
  return {
    inputTokens: (input ?? 0) + (exclusive ? cachedRead : 0),
    outputTokens: output ?? 0,
    cachedInputTokens: exclusive ? cachedRead : Math.min(cachedRead, input ?? 0),
  };
}

/** session/new's mcpServers: TeamBot's server alone, in ACP's shape (env and headers as name/value pairs). */
export function acpMcpServers(mount: McpMount): unknown[] {
  const s = mount.server;
  if (!s) return [];
  const pairs = (rec: Record<string, string> | undefined) => Object.entries(rec ?? {}).map(([name, value]) => ({ name, value }));
  const t = s.transport;
  const name = TEAMBOT_MCP.serverId;
  return [t.kind === "stdio"
    ? { name, command: t.command, args: t.args ?? [], env: pairs(t.env) }
    : { type: "http", name, url: t.url, headers: pairs(t.headers) }];
}

/** ACP tool kinds that are the agent's own actions. A call of these kinds is never read as an MCP tool, whatever its title. */
const NATIVE_KINDS: Record<string, string> = {
  execute: "shell",
  edit: "edit",
  delete: "edit",
  move: "edit",
  read: "read",
  search: "search",
  fetch: "web-fetch",
};

/** Tool names on TeamBot's MCP server are MCP-safe (mcpToolName): no dots, spaces or path separators. */
const MCP_TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Canonical tool id of an ACP tool call. Only a call of kind "other" (or none) whose whole title names a tool of a
 * mounted server (mcp__<server>__<tool>, <server>__<tool>, <server>_<tool>, <server>:<tool> or <server>/<tool>, the
 * tool part MCP-safe) is an MCP tool; a native call titled "teambot.md" stays an edit, so it is never pre-approved.
 */
export function acpToolId(toolCall: Record<string, unknown>, servers: ReadonlySet<string>): string {
  const kind = asString(toolCall.kind);
  const title = asString(toolCall.title) ?? "";
  if (kind && NATIVE_KINDS[kind]) return NATIVE_KINDS[kind];
  if (!kind || kind === "other") {
    for (const server of [...servers].sort((a, b) => b.length - a.length)) {
      for (const prefix of [`mcp__${server}__`, `${server}__`, `${server}_`, `${server}:`, `${server}/`]) {
        if (!title.startsWith(prefix)) continue;
        const tool = title.slice(prefix.length);
        if (MCP_TOOL_NAME.test(tool)) return mcpToolId(server, tool);
      }
    }
  }
  if (kind === "think") return "think";
  return title ? `acp:${title.slice(0, 80)}` : "acp:tool";
}

const pickOption = (options: Record<string, unknown>[], want: "allow" | "reject"): string | undefined =>
  asString(options.find((o) => o.kind === `${want}_once`)?.optionId)
  ?? asString(options.find((o) => String(o.kind ?? "").startsWith(want))?.optionId);

interface Active {
  peer: JsonRpcPeer;
  sessionId: string;
  init: Record<string, unknown>;
  commands: Set<string>;
  steersOut: number;
}

export interface AcpDriverDeps extends CommonDeps {
  agent: AcpAgentConfig;
}

export function createAcpDriver(deps: AcpDriverDeps): ExternalAgentDriver {
  return acpDriver(makeShared(deps), deps.agent);
}

export function acpDriver(shared: Shared, cfg: AcpAgentConfig): ExternalAgentDriver {
  const id = `acp:${cfg.name}`;
  const label = cfg.label ?? cfg.name;
  const stopGraceMs = cfg.stopGraceMs ?? 5_000;
  const active = new Map<string, Active>();
  const children = new Set<ReturnType<typeof spawnCli>>();
  const peers = new Set<JsonRpcPeer>();
  const locks = sessionLocks(label);
  let closed = false;

  const launch = (): Launch | undefined => cfg.launch ?? locateCli(cfg.cli ?? cfg.command, shared.env);
  const env = (): Record<string, string> => childEnv(shared.env, { keep: cfg.keepEnv ?? [], set: { ...(cfg.env ?? {}) } });

  const runTurn = async (req: DriverRunRequest, lock: SessionLock): Promise<DriverRunResult> => {
    const l = launch();
    if (!l) return errorResult(`${label} (${cfg.command}) not found on PATH`);
    const emit = (e: DriverEvent) => {
      try {
        req.onEvent(e);
      } catch {
        // a failing listener must not break the protocol
      }
    };
    const meter = new UsageMeter(emit);
    let composed: ReturnType<typeof composeTurn>;
    try {
      composed = composeTurn(shared, id, req, { systemChannel: false });
    } catch (err) {
      return errorResult(`${label} turn could not be prepared: ${(err as Error).message}`);
    }
    const modelArgs = req.model && cfg.modelArgs ? cfg.modelArgs.map((a) => a.replaceAll("{model}", req.model ?? "")) : [];
    let child: ReturnType<typeof spawnCli>;
    try {
      child = spawnCli(l, [...(cfg.args ?? []), ...modelArgs, ...(cfg.extraArgs ?? [])], { cwd: req.cwd, env: env() });
    } catch (err) {
      return errorResult(`${label} could not start: ${(err as Error).message}`);
    }
    children.add(child);
    const stderr = new Tail();
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d: string) => stderr.push(d));
    child.stdin.on("error", () => {});

    let sessionId: string | undefined;
    let promptSent = false;
    /** The agent started on the prompt (any update or request for it): only then is the update note delivered. */
    let accepted = false;
    let stopping = false;
    let servers = new Set<string>();
    const started = new Set<string>();
    const ended = new Set<string>();
    const state: Active = { peer: undefined as unknown as JsonRpcPeer, sessionId: "", init: {}, commands: new Set(), steersOut: 0 };

    const onRequest = async (method: string, p: Record<string, unknown>): Promise<unknown> => {
      if (method !== "session/request_permission") throw new RpcError(-32601, `method not found: ${method}`);
      if (promptSent) accepted = true;
      const toolCall = asRecord(p.toolCall);
      const options = (Array.isArray(p.options) ? p.options : []).map(asRecord);
      const input = asRecord(toolCall.rawInput);
      const toolId = acpToolId(toolCall, servers);
      const allowed = !stopping && promptSent
        && (await askPermission(req.onPermission, { toolId, input, description: describeCall(toolId, input, asString(toolCall.title)) }, req.signal));
      const optionId = pickOption(options, allowed ? "allow" : "reject");
      return optionId && !stopping ? { outcome: { outcome: "selected", optionId } } : { outcome: { outcome: "cancelled" } };
    };

    const onNotification = (method: string, p: Record<string, unknown>): void => {
      if (method !== "session/update" || !promptSent) return;
      if (sessionId && p.sessionId !== undefined && p.sessionId !== sessionId) return;
      if (asRecord(p._meta).isReplay === true) return;
      const u = asRecord(p.update);
      if (u.sessionUpdate !== "available_commands_update") accepted = true;
      switch (u.sessionUpdate) {
        case "agent_message_chunk": {
          const content = asRecord(u.content);
          const text = asString(content.text);
          if (!text || stopping) return;
          if (state.steersOut > 0 && STEER_ANSWERS.some((a) => text.startsWith(a))) return;
          emit({ type: "text", delta: text });
          return;
        }
        case "agent_thought_chunk": {
          const text = asString(asRecord(u.content).text);
          if (text && !stopping) emit({ type: "reasoning", delta: text });
          return;
        }
        case "tool_call":
        case "tool_call_update": {
          const callId = asString(u.toolCallId);
          if (!callId) return;
          if (!started.has(callId) && (u.sessionUpdate === "tool_call" || u.title || u.rawInput)) {
            started.add(callId);
            emit({ type: "tool-call", callId, toolId: acpToolId(u, servers), input: asRecord(u.rawInput) });
          }
          if ((u.status === "completed" || u.status === "failed") && started.has(callId) && !ended.has(callId)) {
            ended.add(callId);
            emit({ type: "tool-result", callId, output: u.rawOutput ?? u.content ?? null, ...(u.status === "failed" ? { isError: true } : {}) });
          }
          return;
        }
        case "plan":
          emit({ type: "plan", items: planItems(u.entries, (e) => e.content, (e) => e.status === "completed") });
          return;
        case "available_commands_update":
          state.commands = new Set((Array.isArray(u.availableCommands) ? u.availableCommands : []).map((c) => String(asRecord(c).name ?? "")));
          return;
        default:
          return;
      }
    };

    const peer = new JsonRpcPeer((line) => child.stdin.write(line), { request: onRequest, notification: onNotification });
    state.peer = peer;
    peers.add(peer);
    readJsonLines(child.stdout, (m) => peer.handle(m));
    const exited = new Promise<string>((resolve) => {
      const done = (why: string) => {
        children.delete(child);
        peers.delete(peer);
        peer.close(new Error(why));
        resolve(why);
      };
      child.on("error", (err) => done(`${label} could not start: ${err.message}`));
      child.on("close", (code, signal) => done(`${label} exited (${signal ?? code})${stderr.toString() ? `: ${stderr.toString().slice(-500)}` : ""}`));
    });
    const close = () => {
      if (sessionId) active.delete(sessionId);
      try {
        child.stdin.end();
      } catch {
        // already closed
      }
      const t = setTimeout(() => killTree(child), 1_000);
      t.unref();
    };
    let cancelTimer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      stopping = true;
      if (sessionId) peer.notify("session/cancel", { sessionId });
      cancelTimer = setTimeout(() => killTree(child), stopGraceMs);
      cancelTimer.unref();
    };
    req.signal?.addEventListener("abort", onAbort, { once: true });
    const finish = (r: DriverRunResult): DriverRunResult => {
      req.signal?.removeEventListener("abort", onAbort);
      if (cancelTimer) clearTimeout(cancelTimer);
      if (accepted && sessionId) composed.commit(sessionId);
      close();
      return r;
    };
    const failed = (message: string): DriverRunResult =>
      finish(stopping || closed
        ? { ...(sessionId ? { sessionId } : {}), usage: meter.settle(), finish: "stopped" }
        : { ...(sessionId ? { sessionId } : {}), usage: meter.settle(), finish: LIMIT_WORDS.test(message) ? "limit" : "error", error: message });

    try {
      const init = asRecord(await Promise.race([
        peer.request("initialize", {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: "teambot", title: "TeamBot", version: "5" },
        }, INIT_TIMEOUT_MS),
        exited.then((why) => { throw new Error(why); }),
      ]));
      state.init = init;
      const caps = asRecord(init.agentCapabilities);
      const mount = teamBotMount(req.mcpServers, { http: cfg.mcpHttp !== false && asRecord(caps.mcpCapabilities).http === true });
      mountWarnings(shared, id, label, mount);
      servers = new Set(mount.server ? [TEAMBOT_MCP.serverId] : []);
      const mcpServers = acpMcpServers(mount);
      if (req.resumeSessionId) {
        if (caps.loadSession === true) {
          try {
            await peer.request("session/load", { sessionId: req.resumeSessionId, cwd: req.cwd, mcpServers }, SESSION_TIMEOUT_MS);
            sessionId = req.resumeSessionId;
          } catch (err) {
            if (!(err instanceof RpcError)) throw err;
            warn(shared, `${label} could not load session ${req.resumeSessionId} (${err.message}); starting a new one`);
          }
        } else {
          warnOnce(shared, `${id}:no-load`, `${label} cannot resume sessions; each turn starts a new one`);
        }
        if (!sessionId) composed = composeTurn(shared, id, { ...req, resumeSessionId: undefined }, { systemChannel: false });
      }
      if (!sessionId) {
        const created = asRecord(await peer.request("session/new", { cwd: req.cwd, mcpServers }, SESSION_TIMEOUT_MS));
        sessionId = asString(created.sessionId);
      }
      if (!sessionId) throw new Error(`${label} returned no session id`);
      lock.add(sessionId);
      if (req.model && !cfg.modelArgs) {
        try {
          await peer.request("session/set_model", { sessionId, modelId: req.model }, SESSION_TIMEOUT_MS);
        } catch (err) {
          return failed(`${label} could not select model "${req.model}": ${(err as Error).message}`);
        }
      }
    } catch (err) {
      return failed((err as Error).message);
    }

    state.sessionId = sessionId;
    active.set(sessionId, state);
    if (stopping || closed || req.signal?.aborted) {
      stopping = true;
      return finish({ sessionId, usage: meter.settle(), finish: "stopped" });
    }
    notifySession(req, sessionId);
    promptSent = true;
    let result: Record<string, unknown>;
    try {
      result = asRecord(await peer.request("session/prompt", { sessionId, prompt: [{ type: "text", text: composed.text }] }));
    } catch (err) {
      return failed((err as Error).message);
    }
    accepted = true;
    const usage = meter.settle(acpPromptUsage(result));
    const reason = String(result.stopReason ?? "end_turn");
    if (reason === "cancelled" || stopping || closed) return finish({ sessionId, usage, finish: "stopped" });
    if (reason === "end_turn") return finish({ sessionId, usage, finish: "stop" });
    return finish({ sessionId, usage, finish: "error", error: `${label} stopped: ${reason}` });
  };

  return {
    id,
    label,

    async available() {
      const l = launch();
      if (!l) return { ok: false, detail: `${label} (${cfg.command}) not found on PATH` };
      const version = await runCapture(l, ["--version"], { env: env(), timeoutMs: 15_000 });
      if (version.code === null && version.error && version.error !== "timed out") return { ok: false, detail: version.error };
      return { ok: true, ...(version.code === 0 && version.stdout.trim() ? { detail: version.stdout.trim().split("\n")[0] } : {}) };
    },

    async run(req: DriverRunRequest): Promise<DriverRunResult> {
      if (req.signal?.aborted) return { usage: zeroUsage(), finish: "stopped" };
      if (closed) return errorResult(`${label} driver is closed`);
      const lock = locks.take(req.resumeSessionId);
      try {
        return await runTurn(req, lock);
      } finally {
        lock.release();
      }
    },

    async steer(sessionId: string, text: string): Promise<void> {
      const a = active.get(sessionId);
      if (!a) throw new Error(`No running ${label} turn for this session`);
      const steering = asRecord(asRecord(a.init._meta).steering);
      if (steering.supported === true) {
        const answer = asRecord(await a.peer.request("_session/steering", { sessionId, prompt: [{ type: "text", text }] }, STEER_TIMEOUT_MS));
        if (answer.outcome === "promptRequired") throw new Error(`${label} did not take the message into the running turn`);
        return;
      }
      if (a.commands.has("steer")) {
        a.steersOut++;
        void a.peer
          .request("session/prompt", { sessionId, prompt: [{ type: "text", text: `/steer ${text}` }] })
          .catch(() => {})
          .finally(() => { a.steersOut--; });
        return;
      }
      throw new Error(`${label} cannot take a message into a running turn`);
    },

    async close() {
      closed = true;
      for (const peer of [...peers]) peer.close(new Error(`${label} driver closed`));
      for (const child of [...children]) killTree(child);
    },
  };
}
