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

const drivers = createDrivers({ db, bus, now, promptsDir });   // ExternalAgentDriver[]
const claude = drivers.find((d) => d.id === "cli:claude-code")!;
const access = await mcp.issueRunAccess({ agent, runId, taskId, signal });
const res = await claude.run({
  agent, input, system, context, cwd, mcpServers: [access.http, access.stdio],
  onEvent, onSession, onPermission, resumeSessionId, signal,
});
access.revoke();
await Promise.all(drivers.map((d) => d.close()));               // shutdown: warm processes and in-flight children
```

Single-driver factories: `createClaudeCodeDriver(deps)`, `createCodexDriver(deps)`, `createAcpDriver({ ...deps, agent })`.

### Deps (one object, all optional)

| Field | Type | Used for |
|---|---|---|
| `db` | `Db` (`@teambot/store`) | Each CLI session's stable prefix, Claude cost snapshots and the last subscription usage windows (tables `drivers_sessions`, `drivers_costs`, `drivers_usage_windows`, migration namespace `drivers`). Without it: in memory (at most 1000 sessions). Sessions unused for 30 days are forgotten. |
| `bus` | `EventBus` | `system` warnings: an MCP server a CLI could not start or reach, a server left out of a mount, a session that could not be resumed. Configuration warnings are given once per driver. |
| `now` | `Clock` | Stored and compared times (session pruning, `updated_at`, usage-window cache). Default `systemClock`. |
| `env` | env record | Base environment for the CLIs (default `process.env`). |
| `promptsDir` | string | Driver prompts. Default `<repo>/prompts/drivers`; packaged builds pass `<resourcesDir>/prompts/drivers`. |
| `locale` | `() => Locale` | Settings.locale, read when a warning is written: the language of the `system` warnings (`i18n/*.json`). Default Dutch. |
| `claude` | `ClaudeCodeOptions \| false` | `permissionMode` (default `default`), `settingSources` (default none), `keepAliveMs` (600000), `maxWarmProcesses` (4), `steerSettleMs` (2000), `useApiKey`, `mcpHttp` (true), `launch`/`cli`, `extraArgs`, `stopGraceMs`. |
| `codex` | `CodexOptions \| false` | `approvalPolicy` (default `untrusted`), `sandbox` (default `workspace-write`), `useApiKey`, `usageCacheMs`, `mcpStartupTimeoutMs` (30000), `mcpHttp` (true), `launch`/`cli`, ... |
| `acp` | `AcpAgentConfig[]` | Extra ACP agents or overrides by name: `command`, `args`, `modelArgs` (`["-m", "{model}"]`), `keepEnv`, `mcpHttp`, ... |
| `acpDefaults` | boolean | Include the built-in ACP agents (default true). |

## Behaviour

- **Events.** Every CLI's stream is normalised to `DriverEvent`: `text`, `reasoning`, `tool-call`, `tool-result`, `plan`
  (Claude `TodoWrite`, Codex `turn/plan/updated`, ACP `plan`), `usage`. Tool ids are canonical: TeamBot's MCP tools come
  back as `mcp:teambot:<tool>` (Claude's `mcp__teambot__x` -> `mcp:teambot:x`), built-ins as `shell`, `edit`, `read`,
  `search`, `web-fetch`, `web-search`, `subagent`, others as `claude:<name>` / `acp:<title>`, and Codex's request for
  more sandbox permissions as `codex:permissions`. A Claude subagent's (`Task`) own tool calls and results are passed on
  (with their own call ids) and its model usage is counted; its text is not the agent's reply and is not passed on.
- **Usage.** `usage` events are increments; their sum always equals the `usage` that `run()` returns (the CLI's final
  figure tops up the per-call figures). `inputTokens` includes cached input; `cachedInputTokens` is the cached part.
  Codex usage reported before the `turn/start` response counts for the turn. `costUsd` is 0 on a subscription. Claude
  Code on an API key reports `total_cost_usd` as the process's running total, and on `--resume` restores the total of an
  earlier state; each turn's cost is the growth since the last result, and for a resumed process the restored base is
  found from the session's last cost snapshots (adapted from OpenMausBot), so a resumed turn is not billed twice.
- **MCP.** The request carries only TeamBot's own server (`TEAMBOT_MCP.serverId`, from `McpHub.issueRunAccess`),
  possibly twice (HTTP and stdio). Every driver mounts exactly one entry: HTTP when the CLI can use it (Claude and
  Codex; ACP agents that advertise `mcpCapabilities.http`; `mcpHttp: false` forces stdio), else the stdio entry. Any other
  server id is dropped with one warning per driver (OpenMausBot #1314: every agent gets the same TeamBot toolset). Claude:
  `--mcp-config` (private temp file) + `--strict-mcp-config`; Codex: dotted keys of the thread's `config` (sent over
  stdin, so tokens are not on the command line or in Codex's shell env); ACP: `session/new`/`session/load` `mcpServers`.
  Codex starts MCP servers with the thread and does not wait for them before sampling, so the driver waits for
  `mcpServer/startupStatus/updated` of TeamBot's server (ready, failed or cancelled; at most `mcpStartupTimeoutMs`;
  skipped for app-servers before 0.117) before it sends the turn. With a proxy in the environment, loopback is added to
  `NO_PROXY` so the CLIs reach TeamBot's server directly.
- **Permissions.** TeamBot's own tools are pre-approved and only those: their calls already go through the ToolGate
  inside TeamBot's MCP server, so asking in the CLI would ask the user twice. Claude: `--allowedTools mcp__teambot`;
  Codex: `default_tools_approval_mode = "approve"` for that server alone; ACP: the driver answers allow for a tool call
  of kind `other` whose whole title names a tool of the mounted server (`mcp__teambot__x`, `teambot_x`, ...). A call of
  a native kind (execute, edit, delete, move, read, search, fetch) is never read as an MCP tool, so an edit of a file
  named `teambot.md` is still asked. Everything else goes to `onPermission`; anything but an explicit `true` (a throw, a
  stop) is a denial. ACP picks an `allow`/`reject` option by kind and answers `cancelled` when none fits. Codex's
  `item/permissions/requestApproval` (more sandbox access) goes to `onPermission` as `codex:permissions` and grants the
  requested permissions for the turn only when allowed. Claude runs with no settings files by default, so allow rules
  or hooks in the user's own settings cannot bypass TeamBot's policy. Claude's own question tool is answered without
  asking the gate, pointing the model at TeamBot's `ask_user` tool (`prompts/drivers/question-unavailable.md`).
- **One run per session.** A second `run()` on a `resumeSessionId` that is still running throws
  `ServiceError("session-busy", 409)`. The lock covers the session id the run resumes and every id the CLI reports during
  the run (a new session, or a new thread after a failed resume), for Claude's warm processes and the Codex/ACP
  steering maps alike.
- **Stable prefix (prompt cache).** Against OpenMausBot #5295 (cache broken at the start of ~25% of turns) and #7540
  (60k tokens of setup rewritten per session): system prompt and tools come first and stay byte-identical for a
  session's lifetime. A resumed session keeps the system prompt it started with; changed instructions are delivered once
  as a note in the user message (`prompts/drivers/system-update.md`), and per-turn context (`req.context`) always rides in
  the user message (`turn-context.md`). The note counts as delivered only once the CLI took the message (Claude: the
  replay of the turn's own message, assistant output or a successful result; Codex: the `turn/start` response; ACP: any
  update or request for the prompt), so a turn the CLI refused sends it again. ACP has no system channel, so the
  instructions open the first prompt of a new session, before anything volatile. Claude Code keeps the CLI process of a
  finished turn warm (`keepAliveMs`) and the next turn of that session reuses it when the launch (system prompt, model,
  MCP mount) is the same.
- **Resume.** `resumeSessionId` resumes the CLI's own session (`--resume`, `thread/resume`, `session/load`). When a CLI
  cannot resume it, a new session is started with a warning on the bus. `onSession` reports the id as soon as the CLI
  confirms it, so a new session can be steered during its first turn.
- **Steering.** Claude: a user message on stdin during the turn. Whether the CLI takes it into the running turn or runs
  it as its next native turn, and whether it echoes it on receipt or when it runs it, a result while a steer is
  outstanding waits `steerSettleMs` for the steer's own turn before the run ends. A warm process that starts work after
  its run ended (a late steer) is closed instead of reused, so that work never mixes into the next run. Codex:
  `turn/steer`. ACP: OpenCode's `_session/steering` request when `initialize` reports it, an advertised `/steer` command
  (Hermes), otherwise `steer()` rejects so the caller can queue the message.
- **Stop and close.** A run stopped before its prompt reaches the CLI (while the CLI starts, opens its session or starts
  its MCP server) sends no prompt, so it spends no quota. `signal` abort during the turn: Claude `interrupt` control
  request, Codex `turn/interrupt`, ACP `session/cancel`; after `stopGraceMs` the process tree is killed (`taskkill /T /F`
  on Windows). Result `finish: "stopped"`. `close()` ends running turns as `stopped`, kills warm processes and in-flight
  children, and later runs return an error.
- **Limits.** A subscription/usage limit returns `finish: "limit"` (Claude `rate_limit_event` rejected or usage-limit
  error, Codex `usageLimitExceeded`, ACP quota errors), so the caller can use its fallback chain.
- **Availability.** `available()` reports `ok` (CLI found and `--version` works) and, where the CLI can tell without a
  model call, `loggedIn` (Claude `auth status --json`, Codex `login status`); the ModelGateway maps these to
  `not-installed` / `logged-out`.
- **Usage windows.** `usageWindows()` returns 0..1 fractions from the CLIs' own data: Claude's `rate_limit_event`
  (remembered from turns, persisted in the Db), Codex `account/rateLimits/read` (a short app-server start, no model call,
  cached 60 s) and `account/rateLimits/updated`. No credential files are read and no provider endpoints are called.
- **Windows.** CLIs are found on PATH (PATHEXT order) plus `%USERPROFILE%\.local\bin`, `%APPDATA%\npm` and
  `%LOCALAPPDATA%\pnpm`, which a background service's PATH often lacks. Everything is spawned with `shell: false` and
  `windowsHide: true`. npm/pnpm `.cmd` shims are read and their script is started with Node directly; other batch files
  are refused, because passing arguments (system prompts) through cmd.exe would allow command injection. Long Claude
  system prompts go through `--append-system-prompt-file` (32,767-character command line limit). A missing working
  folder is an error; the agent never runs somewhere else.
- **Environment.** Provider API keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, ...) and `TEAMBOT_*`
  secrets are removed from the CLIs' environment, so a subscription CLI never silently bills an API key. Keep one on
  purpose with `useApiKey` (Claude, Codex) or `keepEnv` (ACP). The MCP token travels only in the mount (stdio `env` or
  HTTP header), never in the CLI's own environment.

## Release check list (needs the real CLIs)

Tested only against fake CLIs (`test/fixtures`), per the test rules. Check before release:
- Claude Code: `--setting-sources ""` (no settings files), `--replay-user-messages` (replay carries our `uuid`),
  `--append-system-prompt-file`, `--allowedTools mcp__teambot` (server-level allow), `auth status --json`; when a steer
  sent mid-turn is echoed (on receipt or when run) and whether it runs in the same native turn; `total_cost_usd` as a
  running total per process and the restore on `--resume`.
- Codex: the dotted MCP keys in the thread `config` (`mcp_servers.teambot.command/args/env`, `.url/.http_headers`,
  `.default_tools_approval_mode`), `developerInstructions` and `config` on `thread/resume`,
  `mcpServer/startupStatus/updated` (`name`, `status`), the `item/permissions/requestApproval` answer shape
  (`{ permissions, scope }`), `login status` exit codes.
- ACP: the start flags (`gemini --acp` vs the older `--experimental-acp`, `grok agent stdio`, `copilot --acp --stdio`),
  the Hermes `/steer` acknowledgement lines, and how each agent titles MCP tool calls in `tool_call` and
  `session/request_permission` (Gemini may title them by their arguments; then TeamBot's own tools are asked through
  `onPermission` instead of pre-approved).

## Not done, and why

- **Needs another package or a contract change** (left out here on purpose, not faked):
  - Claude's warm process is reused only when the MCP mount is unchanged. With a fresh per-run token from
    `McpHub.issueRunAccess` the mount changes every run, so the warm process is replaced (still correct, the API-side
    prompt cache still holds; only the CLI's own start-up is repeated). Warm reuse across runs needs a token that stays
    valid for a session (mcp) or swapping the mount in a running CLI (to be verified against the real CLI).
  - Codex and ACP agents also load MCP servers from the user's own CLI config (`~/.codex/config.toml`, Gemini
    settings). Those are not pre-approved: their calls go to `onPermission` as `mcp:<name>:<tool>`. Excluding them needs a
    TeamBot-managed CLI home (login handling, server/desktop).
  - Sign-in flows (device code, `claude auth login`), CLI install and version management: need UI (server/web).
  - Image input: `DriverRunRequest.input` is text only (contract).
  - MCP elicitation forms and CLI questions (Codex `requestUserInput`): no UI channel in the contract; questions go
    through TeamBot's `ask_user` tool instead.
  - Per-agent model lists (`session/new` models, Codex model list): no method in `ExternalAgentDriver`.
  - Live command output (Codex `item/commandExecution/outputDelta`) and context size (ACP `usage_update`): no
    `DriverEvent` type for them.
- **No data source without spending quota or reading credentials:** usage windows for ACP agents, and for Claude before
  its first turn (only what `rate_limit_event` reported).
- **Not worth it with per-run tokens:** warm process reuse for Codex and ACP (one process per turn); each run would have
  to remount TeamBot's server anyway.

## Reused code

Adapted from OpenMausBot (Apache-2.0), see `THIRD_PARTY_NOTICES.md`: the canonical event normalisation of
`server/drivers/claude.ts`, `codex.ts` and `acp/core.ts`, rate-limit parsing (`claude-limits.ts`), cost splitting
(`claude-cost-history.ts`), MCP mounting and startup wait (`codex-mcp-mount.ts`, `codex-mcp-startup.ts`, `turn-mcp.ts`),
ACP steering (`acp/steer.ts`) and prompt usage (`acp/prompt-usage.ts`). Rewritten smaller and without the Agent SDK,
their cloud, billing and telemetry. No Bloks or OpenBot code.

## Tests

`pnpm vitest run packages/drivers`. Fake CLIs (`test/fixtures/fake-claude.mjs`, `fake-codex.mjs`, `fake-acp.mjs`) speak
each wire protocol; no real CLI is started, no network, no subscription quota. Covered: streaming, permissions (allow,
deny, throw, no matching option, TeamBot tools pre-approved, native calls titled like the server still asked, Codex
sandbox permissions), MCP mounting (TeamBot's server only, HTTP vs stdio, others dropped with one warning, nothing
mounted without it), Codex MCP startup wait and timeout, tool-id mapping, subagent tool events, plans, usage sums
(including Codex usage before the `turn/start` response), API-key cost on warm and resumed processes, limits,
stop/interrupt/kill, `close()`, the per-session lock (409), steering (each mechanism, both Claude echo timings, late
steer turns), resume and the stable-prefix notes (re-sent when the CLI refused the turn), warm-process reuse and cap,
crash errors, env stripping and loopback `NO_PROXY`, the injected clock, Windows cmd-shim resolution (and a full turn
through a shim on Windows), and doing nothing for an already-stopped run (no process, no quota).
