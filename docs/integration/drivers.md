# drivers (createDrivers) - integration v2

## Change for contracts v2
- `DriverRunRequest.context`, `onSession` and `ExternalAgentDriver.close()` are now in the contract: delete the
  local types and markers in `src/types.ts`.
- `req.mcpServers` holds only TeamBot's own server (id `TEAMBOT_MCP.serverId`), possibly twice (http and stdio).
  Mount exactly one per id, HTTP when the CLI supports it, else stdio. Pre-approve only that server
  (`--allowedTools mcp__teambot`, Codex approve mode for it alone) and drop any other id with a warning. This
  removes the `trustMcpServers` risk from the review.
- A second `run()` on a `resumeSessionId` that is still running throws `ServiceError("session-busy", 409)`
  (per-session lock covering the Claude warm process and the Codex/ACP `active` maps).
- `DriverEvent` tool ids are canonical: `mcp:<server>:<tool>` for MCP tools (Claude's `mcp__teambot__x` ->
  `mcp:teambot:x`), the CLI's own names for native tools. `usage` events are increments.
- `available()` reports `loggedIn`; the ModelGateway maps it to ProviderState logged-out / not-installed.

## Conventions
- Context goes into the user message after the stable prefix, never into `system` (prompt cache).
- Spawn with `shell: false`, `windowsHide: true`; `close()` stops warm processes and in-flight children (tree kill on
  Windows).

## Finish in-package
- Codex `item/permissions/requestApproval`: route to `onPermission` instead of answering with an empty grant.
- `composeTurn.commit` only after the CLI accepted the message, so an "instructions changed" note is not lost.
- Codex `thread/tokenUsage/updated` before the `turn/start` response: do not drop the first increment.
- ACP agents without HTTP MCP: use the stdio entry from `req.mcpServers` (no warning-only path).
- Release check list (needs the real CLIs, keep in README): Claude `--setting-sources ""`,
  `--replay-user-messages`, `--append-system-prompt-file`; Codex dotted MCP keys; ACP start flags.
