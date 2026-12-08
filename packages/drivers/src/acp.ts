// Adapted from OpenMausBot server/drivers/acp/core.ts, acp/steer.ts, acp/prompt-usage.ts, acp/hermes.ts and turn-mcp.ts
// (Apache-2.0, Copyright Milind Soni and OpenMausBot contributors). One shared ACP client (JSON-RPC 2.0 over stdio);
// per-agent differences are data (AcpAgentConfig), not code.
import type { DriverEvent, McpServerConfig, Usage } from "@teambot/contracts";
import { JsonRpcPeer, readJsonLines, RpcError } from "./jsonl.ts";
import { childEnv, killTree, locateCli, runCapture, spawnCli, Tail, type Launch } from "./proc.ts";
import {
  askPermission, asNumber, asRecord, asString, composeTurn, describeCall, errorResult, LIMIT_WORDS, makeShared, mcpNames,
  mcpToolId, notifySession, planItems, UsageMeter, warn, zeroUsage, type Shared,
} from "./shared.ts";
import type { AcpAgentConfig, CommonDeps, DriverRunRequestWithContext, DriverRunResult, ManagedDriver } from "./types.ts";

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

/** session/new's mcpServers: stdio always; http only for agents that advertise it. */
export function acpMcpServers(servers: McpServerConfig[], http: boolean): { list: unknown[]; skipped: string[]; names: Map<string, string> } {
  const list: unknown[] = [];
  const skipped: string[] = [];
  const names = new Map<string, string>();
  for (const { name, server } of mcpNames(servers)) {
    const t = server.transport;
    const pairs = (rec: Record<string, string> | undefined) => Object.entries(rec ?? {}).map(([k, value]) => ({ name: k, value }));
    if (t.kind === "stdio") list.push({ name, command: t.command, args: t.args ?? [], env: pairs(t.env) });
    else if (http) list.push({ type: "http", name, url: t.url, headers: pairs(t.headers) });
    else {
      skipped.push(server.id);
      continue;
    }
    names.set(name, server.id);
  }
  return { list, skipped, names };
}

/** Canonical tool id from an ACP tool call: mcp__server__tool titles back to mcp:<id>:<tool>, else the ACP kind. */
export function acpToolId(toolCall: Record<string, unknown>, names: Map<string, string>): string {
  const title = asString(toolCall.title) ?? "";
  const mcp = /^mcp__([\w-]+?)__([\w.-]+)$/.exec(title) ?? /^([\w-]+)[.:/]([\w.-]+)$/.exec(title);
  if (mcp && names.has(mcp[1] ?? "")) return mcpToolId(names.get(mcp[1] ?? "") ?? "", mcp[2] ?? "");
  switch (toolCall.kind) {
    case "execute": return "shell";
    case "edit": case "delete": case "move": return "edit";
    case "read": return "read";
    case "search": return "search";
    case "fetch": return "web-fetch";
    case "think": return "think";
    default: return title ? `acp:${title.slice(0, 80)}` : "acp:tool";
  }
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

export function createAcpDriver(deps: AcpDriverDeps): ManagedDriver {
  return acpDriver(makeShared(deps), deps.agent);
}

export function acpDriver(shared: Shared, cfg: AcpAgentConfig): ManagedDriver {
  const id = `acp:${cfg.name}`;
  const label = cfg.label ?? cfg.name;
  const stopGraceMs = cfg.stopGraceMs ?? 5_000;
  const active = new Map<string, Active>();
  const children = new Set<ReturnType<typeof spawnCli>>();
  const warned = new Set<string>();
  const warnOnce = (key: string, message: string): void => {
    if (warned.has(key)) return;
    warned.add(key);
    warn(shared, message);
  };

  const launch = (): Launch | undefined => cfg.launch ?? locateCli(cfg.cli ?? cfg.command, shared.env);
  const env = (): Record<string, string> => childEnv(shared.env, { keep: cfg.keepEnv ?? [], set: { ...(cfg.env ?? {}) } });

  const driver: ManagedDriver = {
    id,
    label,

    async available() {
      const l = launch();
      if (!l) return { ok: false, detail: `${label} (${cfg.command}) not found on PATH` };
      const version = await runCapture(l, ["--version"], { env: env(), timeoutMs: 15_000 });
      if (version.code === null && version.error && version.error !== "timed out") return { ok: false, detail: version.error };
      return { ok: true, ...(version.code === 0 && version.stdout.trim() ? { detail: version.stdout.trim().split("\n")[0] } : {}) };
    },

    async run(req: DriverRunRequestWithContext): Promise<DriverRunResult> {
      if (req.signal?.aborted) return { usage: zeroUsage(), finish: "stopped" };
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
      let stopping = false;
      let names = new Map<string, string>();
      const started = new Set<string>();
      const ended = new Set<string>();
      const state: Active = { peer: undefined as unknown as JsonRpcPeer, sessionId: "", init: {}, commands: new Set(), steersOut: 0 };

      const onRequest = async (method: string, p: Record<string, unknown>): Promise<unknown> => {
        if (method !== "session/request_permission") throw new RpcError(-32601, `method not found: ${method}`);
        const toolCall = asRecord(p.toolCall);
        const options = (Array.isArray(p.options) ? p.options : []).map(asRecord);
        const input = asRecord(toolCall.rawInput);
        const toolId = acpToolId(toolCall, names);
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
              emit({ type: "tool-call", callId, toolId: acpToolId(u, names), input: asRecord(u.rawInput) });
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
      readJsonLines(child.stdout, (m) => peer.handle(m));
      const exited = new Promise<string>((resolve) => {
        const done = (why: string) => {
          children.delete(child);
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
        close();
        return r;
      };
      const failed = (message: string): DriverRunResult =>
        finish(stopping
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
        const mcp = acpMcpServers(req.mcpServers, asRecord(caps.mcpCapabilities).http === true);
        names = mcp.names;
        for (const s of mcp.skipped) warnOnce(`http:${s}`, `${label} cannot reach MCP server "${s}" (no HTTP MCP support); pass it as a stdio server`);
        if (req.resumeSessionId) {
          if (caps.loadSession === true) {
            try {
              await peer.request("session/load", { sessionId: req.resumeSessionId, cwd: req.cwd, mcpServers: mcp.list }, SESSION_TIMEOUT_MS);
              sessionId = req.resumeSessionId;
            } catch (err) {
              if (!(err instanceof RpcError)) throw err;
              warn(shared, `${label} could not load session ${req.resumeSessionId} (${err.message}); starting a new one`);
            }
          } else {
            warnOnce("no-load", `${label} cannot resume sessions; each turn starts a new one`);
          }
          if (!sessionId) composed = composeTurn(shared, id, { ...req, resumeSessionId: undefined }, { systemChannel: false });
        }
        if (!sessionId) {
          const created = asRecord(await peer.request("session/new", { cwd: req.cwd, mcpServers: mcp.list }, SESSION_TIMEOUT_MS));
          sessionId = asString(created.sessionId);
        }
        if (!sessionId) throw new Error(`${label} returned no session id`);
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
      if (stopping || req.signal?.aborted) {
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
      composed.commit(sessionId);
      const usage = meter.settle(acpPromptUsage(result));
      const reason = String(result.stopReason ?? "end_turn");
      if (reason === "cancelled" || stopping) return finish({ sessionId, usage, finish: "stopped" });
      if (reason === "end_turn") return finish({ sessionId, usage, finish: "stop" });
      return finish({ sessionId, usage, finish: "error", error: `${label} stopped: ${reason}` });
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
      for (const child of [...children]) killTree(child);
    },
  };
  return driver;
}
