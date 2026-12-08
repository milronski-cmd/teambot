# @teambot/drivers

Implements `ExternalAgentDriver` (`packages/contracts/src/services.ts`) for agent CLIs that run their own loop on the
user's own subscription login:

| Driver id | CLI | Protocol |
|---|---|---|
| `cli:claude-code` | `claude` | stream-json on stdin/stdout (`-p --input-format stream-json --output-format stream-json`), permission prompts over the stdio control channel |
| `cli:codex` | `codex app-server` | JSON-RPC 2.0 (NDJSON) app-server: `thread/start`, `thread/resume`, `turn/start`, `turn/steer`, `turn/interrupt` |
| `acp:<name>` | any ACP agent | Agent Client Protocol, JSON-RPC 2.0 over stdio: `initialize`, `session/new`, `session/load`, `session/prompt`, `session/cancel` |

Built-in ACP agents: `acp:gemini` (`gemini --acp`), `acp:hermes` (`hermes acp`), `acp:opencode` (`opencode acp`),
`acp:grok` (`grok agent stdio`), `acp:qwen` (`qwen --acp`), `acp:copilot` (`copilot --acp --stdio`). Any other ACP agent
is one config entry (`{ name, command, args }`), no code.

## Use

```ts
import { createDrivers } from "@teambot/drivers";

const drivers = createDrivers({ db, bus });          // ManagedDriver[] (ExternalAgentDriver + close())
const claude = drivers.find((d) => d.id === "cli:claude-code")!;
const res = await claude.run({ agent, input, system, cwd, mcpServers, onEvent, onPermission, resumeSessionId });
await Promise.all(drivers.map((d) => d.close()));    // on shutdown: stops warm CLI processes
```

Single-driver factories: `createClaudeCodeDriver(deps)`, `createCodexDriver(deps)`, `createAcpDriver({ ...deps, agent })`.

### Deps (one object, all optional)

| Field | Type | Used for |
|---|---|---|
| `db` | `Db` (`@teambot/store`) | Each CLI session's stable prefix and the last subscription usage windows (tables `drivers_sessions`, `drivers_usage_windows`, migration namespace `drivers`). Without it: in memory (at most 1000 sessions). Sessions unused for 30 days are forgotten. |
| `bus` | `EventBus` | `system` warnings: an MCP server a CLI could not start or reach, a session that could not be resumed. |
| `env` | env record | Base environment for the CLIs (default `process.env`). |
| `promptsDir` | string | Driver prompts (default `<repo>/prompts/drivers`). |
| `claude` | `ClaudeCodeOptions \| false` | `permissionMode` (default `default`), `settingSources` (default none), `keepAliveMs` (600000), `maxWarmProcesses` (4), `useApiKey`, `launch`/`cli`, `extraArgs`, `trustMcpServers` (true), `stopGraceMs`. |
| `codex` | `CodexOptions \| false` | `approvalPolicy` (default `untrusted`), `sandbox` (default `workspace-write`), `useApiKey`, `usageCacheMs`, `launch`/`cli`, ... |
| `acp` | `AcpAgentConfig[]` | Extra ACP agents or overrides by name: `command`, `args`, `modelArgs` (`["-m", "{model}"]`), `keepEnv`, ... |
| `acpDefaults` | boolean | Include the built-in ACP agents (default true). |

## Behaviour

- **Events.** Every CLI's stream is normalised to `DriverEvent`: `text`, `reasoning`, `tool-call`, `tool-result`, `plan`
  (Claude `TodoWrite`, Codex `turn/plan/updated`, ACP `plan`), `usage`. Tool ids are canonical: TeamBot's MCP tools come
  back as `mcp:<server id>:<tool>`, built-ins as `shell`, `edit`, `read`, `search`, `web-fetch`, `web-search`,
  `subagent`, others as `claude:<name>` / `acp:<title>`.
- **Usage.** `usage` events are increments; their sum always equals the `usage` that `run()` returns (the CLI's final
  figure tops up the per-call figures). `inputTokens` includes cached input; `cachedInputTokens` is the cached part.
  `costUsd` is 0 on a subscription; Claude Code on an API key reports its cost.
- **MCP.** Every driver mounts exactly the `mcpServers` of the request (OpenMausBot #1314: Hermes bots lacked the
  delegation tools). Claude: `--mcp-config` (private temp file) + `--strict-mcp-config`; Codex: the thread's `config`
  (sent over stdin, so tokens are not on the command line or in Codex's shell env); ACP: `session/new`/`session/load`
  `mcpServers` (HTTP servers only for agents that advertise HTTP MCP; others get a warning on the bus). These servers are
  TeamBot's own, already behind the ToolGate, so their tools are pre-approved in the CLI (`trustMcpServers`), to avoid
  asking the user twice.
- **Permissions.** The CLI's own permission prompts go to `onPermission`; anything but an explicit `true` (a throw, a
  stop) is a denial. ACP picks an `allow`/`reject` option by kind and answers `cancelled` when none fits. Claude runs with
  no settings files by default, so allow rules or hooks in the user's own settings cannot bypass TeamBot's policy.
  Claude's own question tool is answered without asking the gate.
- **Stable prefix (prompt cache).** Against OpenMausBot #5295 (cache broken at the start of ~25% of turns) and #7540
  (60k tokens of setup rewritten per session): system prompt and tools come first and stay byte-identical for a
  session's lifetime. A resumed session keeps the system prompt it started with; changed instructions are delivered once
  as a note in the user message (`prompts/drivers/system-update.md`), and per-turn context (`req.context`, see below)
  always rides in the user message. MCP servers are sorted by id. ACP has no system channel, so the instructions open the
  first prompt of a new session, before anything volatile. Claude Code keeps the CLI process of a finished turn warm
  (`keepAliveMs`) and the next turn of that session reuses it, so the CLI's own system prompt (date, environment) is not
  rebuilt between turns.
- **Resume.** `resumeSessionId` resumes the CLI's own session (`--resume`, `thread/resume`, `session/load`). When a CLI
  cannot resume it, a new session is started with a warning on the bus. `onSession` (proposal below) reports the id as
  soon as the CLI confirms it.
- **Steering.** Claude: a user message on stdin during the turn (a steer the CLI runs as its next native turn is waited
  for). Codex: `turn/steer`. ACP: OpenCode's `_session/steering` request when `initialize` reports it, an advertised
  `/steer` command (Hermes), otherwise `steer()` rejects so the caller can queue the message.
- **Stop.** A run stopped before its prompt reaches the CLI (while the CLI starts or opens its session) sends no
  prompt, so it spends no quota. `signal` abort during the turn: Claude `interrupt` control request, Codex `turn/interrupt`, ACP `session/cancel`; after
  `stopGraceMs` the process tree is killed (`taskkill /T /F` on Windows). Result `finish: "stopped"`.
- **Limits.** A subscription/usage limit returns `finish: "limit"` (Claude `rate_limit_event` rejected or usage-limit
  error, Codex `usageLimitExceeded`, ACP quota errors), so the caller can use its fallback chain.
- **Usage windows.** `usageWindows()` returns 0..1 fractions from the CLIs' own data: Claude's `rate_limit_event`
  (remembered from turns, persisted in the Db), Codex `account/rateLimits/read` (a short app-server start, no model call,
  cached 60 s) and `account/rateLimits/updated`. No credential files are read and no provider endpoints are called.
- **Windows.** CLIs are found on PATH (PATHEXT order) plus `%USERPROFILE%\.local\bin` and `%APPDATA%\npm`, which a
  background service's PATH often lacks. Everything is spawned with `shell: false` and `windowsHide: true`. npm/pnpm
  `.cmd` shims are read and their script is started with Node directly; other batch files are refused, because passing
  arguments (system prompts) through cmd.exe would allow command injection. Long Claude system prompts go through
  `--append-system-prompt-file` (32,767-character command line limit).
- **Environment.** Provider API keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, ...) and `TEAMBOT_*`
  secrets are removed from the CLIs' environment, so a subscription CLI never silently bills an API key. Keep one on
  purpose with `useApiKey` (Claude, Codex) or `keepEnv` (ACP).

## Contract proposals

Local types are marked `// CONTRACT-PROPOSAL:` in `src/types.ts`:
1. `DriverRunRequest.context?: string[]`: per-turn volatile context kept out of `system` (prompt cache).
2. `DriverRunRequest.onSession?(sessionId)`: the session id while the turn runs; `steer(sessionId)` needs it before
   `run()` returns, which is the only place the contract gives it today.
3. `ExternalAgentDriver.close(): Promise<void>`: stop warm CLI processes on shutdown.

## Reused code

Adapted from OpenMausBot (Apache-2.0), see `THIRD_PARTY_NOTICES.md`: the canonical event normalisation of
`server/drivers/claude.ts`, `codex.ts` and `acp/core.ts`, rate-limit parsing (`claude-limits.ts`), MCP mounting
(`codex-mcp-mount.ts`, `turn-mcp.ts`), ACP steering (`acp/steer.ts`) and prompt usage (`acp/prompt-usage.ts`). Rewritten
smaller and without the Agent SDK, their cloud, billing and telemetry. No Bloks or OpenBot code.

## Tests

`pnpm vitest run packages/drivers`. Fake CLIs (`test/fixtures/fake-claude.mjs`, `fake-codex.mjs`, `fake-acp.mjs`) speak
each wire protocol; no real CLI is started, no network, no subscription quota. Covered: streaming, permissions (allow,
deny, throw, no matching option), MCP mounting and tool-id mapping, plans, usage sums, limits, stop/interrupt/kill,
steering (each mechanism), resume and the stable-prefix notes, warm-process reuse and cap, crash errors, env stripping,
Windows cmd-shim resolution (and a full turn through a shim on Windows), same MCP toolset for every driver, and doing
nothing for an already-stopped run (no process, no quota).

## Nog niet gedaan

- Not verified against the real CLIs (only fake CLIs per the test rules). Flags and methods follow the documented
  protocols and OpenMausBot's driver; check before release: Claude `--setting-sources ""`, `--replay-user-messages`,
  `--append-system-prompt-file`; Codex thread `config` dotted MCP keys; Gemini's ACP flag (`--acp` vs the older
  `--experimental-acp`).
- No warm process reuse for Codex and ACP (one process per turn); Codex/ACP prompt caching relies on the stable prefix only.
- No wait for Codex MCP startup (`mcpServer/startupStatus/updated`) before the first turn.
- No usage windows for ACP agents (Gemini, OpenCode Go, ...), and none for Claude before its first turn (only what
  `rate_limit_event` reported; no active probe without spending quota).
- No sign-in flows (device code, `claude auth login`), CLI install or version management; `available()` only reports.
- No image input, no MCP elicitation forms, no answers to CLI questions (Codex `requestUserInput` is refused, Claude's
  question tool is denied with a hint to use TeamBot's own tool).
- No per-agent model catalogue (`session/new` models, Codex model list).
- Subagent (Claude `Task`) inner events are not forwarded, only the subagent call and its result.
- Codex `item/commandExecution/outputDelta` (live command output) and ACP `usage_update` (context size) are ignored.
