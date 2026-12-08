import type { DriverRunRequest, EventBus, ExternalAgentDriver, McpServerConfig, ProviderStatus, Usage } from "@teambot/contracts";
import type { Db } from "@teambot/store";
import type { Env, Launch } from "./proc.ts";

export type UsageWindow = ProviderStatus["usageWindows"][number];
export type DriverRunResult = Awaited<ReturnType<ExternalAgentDriver["run"]>>;
export type { DriverRunRequest, McpServerConfig, Usage };

// CONTRACT-PROPOSAL: add `context?: string[]` to DriverRunRequest. Per-turn context (memory recall, task contract,
// current date) changes every turn; mixed into `system` it breaks the CLI's prompt cache on every turn (OpenMausBot
// #5295/#7540). Drivers put it in the user message, after the stable system prompt and tools.
export interface DriverRunRequestWithContext extends DriverRunRequest {
  context?: string[];
  // CONTRACT-PROPOSAL: add `onSession?(sessionId)` to DriverRunRequest. steer(sessionId) needs the id while the turn
  // runs, but run() only returns it at the end; drivers call this as soon as the CLI confirms its session.
  onSession?: (sessionId: string) => void;
}

// CONTRACT-PROPOSAL: add `close(): Promise<void>` to ExternalAgentDriver so the composition root can stop warm CLI
// processes (kept alive between turns for the prompt cache) on shutdown.
export interface ManagedDriver extends ExternalAgentDriver {
  close(): Promise<void>;
}

/** Shared by every driver factory. All optional. */
export interface CommonDeps {
  /** Persists each CLI session's stable prefix and the last usage windows. Without it they live in memory. */
  db?: Db;
  /** Receives "system" warnings (an MCP server a CLI could not start, a CLI that exited unexpectedly). */
  bus?: EventBus;
  /** Base environment for the CLIs (default process.env). Provider API keys are removed unless kept on purpose. */
  env?: Env;
  /** Folder with the driver prompts (default: <repo>/prompts/drivers). */
  promptsDir?: string;
}

interface CliOptions {
  /** Explicit way to start the CLI (a path, or Node plus a script). Default: look the CLI up on PATH. */
  launch?: Launch;
  /** Name or path looked up when `launch` is not set. */
  cli?: string;
  /** Extra environment for this CLI only. */
  env?: Record<string, string>;
  /** Extra arguments after the driver's own. */
  extraArgs?: string[];
  /** Pre-approve the tools of the MCP servers in the run request: they are TeamBot's tools, already checked by the
   * ToolGate, so asking again in the CLI would ask the user twice. Default true. */
  trustMcpServers?: boolean;
  /** How long a stop waits for the CLI to end its turn before the process tree is killed. Default 5000. */
  stopGraceMs?: number;
}

export interface ClaudeCodeOptions extends CliOptions {
  /** Claude Code permission mode. Default "default": everything but reads is asked through onPermission. */
  permissionMode?: "default" | "acceptEdits" | "plan" | "bypassPermissions";
  /** Claude settings files loaded. Default none: allow rules or hooks in the user's settings would bypass onPermission. */
  settingSources?: ("user" | "project" | "local")[];
  /** Keep ANTHROPIC_API_KEY in the CLI's environment (bills that key instead of the subscription). Default false. */
  useApiKey?: boolean;
  /** Keep the CLI process of a finished turn warm this long so the next turn of the session reuses it. Default 600000; 0 = off. */
  keepAliveMs?: number;
  /** At most this many idle warm processes; the longest idle is closed first. Default 4. */
  maxWarmProcesses?: number;
  /** After a result with an unanswered steer, how long a silent CLI is given to start the steer's turn. Default 2000. */
  steerSettleMs?: number;
}

export interface CodexOptions extends CliOptions {
  /** Default "untrusted": every command that is not known to be safe is asked through onPermission. */
  approvalPolicy?: "untrusted" | "on-failure" | "on-request" | "never";
  sandbox?: "read-only" | "workspace-write" | "danger-full-access";
  /** Keep OPENAI_API_KEY / CODEX_API_KEY in the environment. Default false. */
  useApiKey?: boolean;
  /** How long usageWindows() reuses a rate-limit reading. Default 60000. */
  usageCacheMs?: number;
}

export interface AcpAgentConfig extends CliOptions {
  /** Driver id becomes "acp:<name>". */
  name: string;
  label?: string;
  /** Executable name or path, e.g. "gemini". */
  command: string;
  /** Arguments that put the CLI in ACP stdio mode, e.g. ["--acp"]. */
  args?: string[];
  /** Arguments that select a model; "{model}" is replaced. Without it a model is chosen with session/set_model. */
  modelArgs?: string[];
  /** Provider credential variables this agent may inherit (e.g. GEMINI_API_KEY for a key-based Gemini login). */
  keepEnv?: string[];
}

export interface DriversDeps extends CommonDeps {
  /** Claude Code options, or false to leave the driver out. */
  claude?: ClaudeCodeOptions | false;
  /** Codex options, or false to leave the driver out. */
  codex?: CodexOptions | false;
  /** Extra ACP agents, or overrides of the built-in ones by name. */
  acp?: AcpAgentConfig[];
  /** Include the built-in ACP agents (Gemini, Hermes, OpenCode, Grok, Qwen, Copilot). Default true. */
  acpDefaults?: boolean;
}
