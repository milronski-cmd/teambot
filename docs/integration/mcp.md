# mcp (createMcpHub) - integration v2

## Change for contracts v2
- `McpServerConfig` and `McpServerStatus` are zod schemas in contracts (mcp.ts): delete the local
  `McpServerSettings`/status types. Add `requireChangeProposal` (true = every non-read-only tool, or a list):
  those descriptors get `requiresChangeProposal: true`.
- `McpHub` contract: `status(id?)`, `upsert` -> status, `remove`, `startAuth(id)`, `connectAll(gate)`,
  `serveTeamBotTools(gate)`, `issueRunAccess(scope)` -> `McpRunAccess { token, http, stdio, revoke }`.
  `reconnect`, `finishAuth`, `detectImports`, `importServers`, `close` stay on `TeamBotMcpHub`.
- Names from `TEAMBOT_MCP`: server id `teambot`, env `TEAMBOT_MCP_URL` / `TEAMBOT_MCP_TOKEN`, header
  `Authorization: Bearer`, tool names `mcpToolName(gateToolId)` (max `MCP_TOOL_NAME_MAX`).
- TeamBot's own server: the token maps to `{ agent, runId, taskId }`; never trust ids from the client. Calls go
  through `callWithApproval` with that context and the run's signal. Read the agent from the registry at call time
  (`deps.agents.get`), so access changes during a run apply.
- Publish `mcp.status` instead of overloading `system` / `login.status`.
- OAuth tokens and secret env/headers live in the vault (`vault:<loginId>#<field>` in the config).

## Finish in-package
- `${VAR}` expansion: only an allow-list of variables (PATH, HOME, APPDATA, ...) plus vault references; never the
  engine's provider keys.
- Add loopback to `NO_PROXY` for the stdio proxy and agent CLIs.
- Windows: kill stdio servers as a process tree on close (`taskkill /T /F` or a job object).
- Serialize `ConfigStore.save` per id; remove the empty login when the vault write fails.
- `finishAuth` without `state` is refused.
- Do not start a new authorization from automatic retries while a sign-in link is open.
