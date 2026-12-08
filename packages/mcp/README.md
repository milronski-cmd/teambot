# @teambot/mcp

TeamBot's MCP layer (plan 2.2 "Tools / apps", 8.3 "Tools"): an **MCP client** that turns every configured MCP server
into tools in the ToolGate, and an **MCP server** that gives agent CLIs (Claude Code, Codex, ACP agents) TeamBot's own
tools, with every call going through the gate.

```ts
import { createMcpHub } from "@teambot/mcp";

const mcp = createMcpHub({ db, vault, events });
await mcp.connectAll(gate);                        // never throws; waits at most startupTimeoutMs
const { httpUrl, stdioCommand } = await mcp.serveTeamBotTools(gate);
const access = await mcp.issueRunAccess({ agent, runId, taskId, signal });
driver.run({ ..., mcpServers: [access.http] });   // or access.stdio for stdio-only agents
```

## Deps (`createMcpHub(deps)`)

| Dep | Type | Required | Used for |
|---|---|---|---|
| `db` | `Db` (@teambot/store) | yes | tables `mcp_servers`, `mcp_tool_cache` (migration namespace `mcp`) |
| `vault` | `Vault` | no | API keys, auth headers, OAuth client secrets and tokens: one login `mcp_<serverId>` per server. Without it they go to a separate DB column (never returned by `servers()`). |
| `events` | `EventBus` | no | `system` (once per outage + recovery, not per retry), `login.status`, `notification` (sign-in needed, reason `needs-you`) |
| `locale` | `"nl" \| "en"` | no | OAuth callback page and notification text (`i18n/*.json`), default `nl` |
| `oauthRedirectUrl` | `string` | no | when apps/server handles the OAuth redirect itself and calls `finishAuth`; default is the hub's loopback `/oauth/callback` |
| `options` | `Partial<McpHubOptions>` | no | `startupTimeoutMs` 15 s, `callTimeoutMs` 120 s, `deferThreshold` 20, `maxConcurrentStarts` 4, `backoff` 1 s → 5 min, `host` 127.0.0.1, `port` 0 (free port), `nodePath`, `promptsDir` |
| `transportFactory`, `fetch` | test hooks | no | in-memory transports / custom fetch |

## What it does

**Client (`connectAll`, `upsert`, `remove`)**
- Transports: stdio (SDK `StdioClientTransport`: `shell: false`, `windowsHide`, minimal inherited env + the server's own
  env), Streamable HTTP, and the older SSE transport as automatic fallback (`httpTransport: "auto" | "streamable" | "sse"`).
- Tools are registered as `mcp:<server>:<tool>`, `source: "mcp:<server>"`. Labels are conservative: always
  `reads-untrusted`; plus `external-change` and action `write` unless the server marks the tool `readOnlyHint`
  (`trustAnnotations: false` ignores the hint). All tools of a server with more than `deferThreshold` tools get
  `deferred: true` (override per server with `deferTools`). `disabledTools` hides single tools.
- **A failing server never blocks others or startup** (OpenMausBot #4786, #3591, #4334): servers start in parallel
  (bounded), each with its own startup timeout; `connectAll` returns after at most `startupTimeoutMs`. A failed server
  goes to `failed` and retries with exponential backoff + jitter; a crashed stdio process or dropped connection is
  restarted the same way. `tools/list_changed` re-registers.
- The last tool list is cached in the DB, so after a restart the tools are in the gate immediately (stable tool list
  for the prompt cache); a call waits for the connection up to the startup timeout and otherwise fails with a clear
  "unavailable, next retry at" error.
- Results: text joined (capped at 100k chars), `structuredContent` kept, images/audio/resource blobs kept up to 2 MB
  each and 8 MB per result; an MCP `isError` result becomes a failed call (`McpToolError`).
- `connectAll` with another gate moves the registrations to it; calling it again with the same gate is a no-op for
  connected servers.
- `status()` per server: state (`disabled | idle | connecting | connected | failed | needs-auth`), tool count, error,
  attempts, next retry, last stderr lines (secrets masked), sign-in URL.

**Secrets.** Env vars and headers that look secret (name or value pattern) and the OAuth client secret are stored in
the Vault; the config keeps `vault:env.NAME` / `vault:header.Name` pointers. Only an entry's own pointer is swapped in
at start; if storing a secret fails, the definition is not saved either. `servers()` returns the pointers; sending
a pointer back in `upsert` keeps the stored value. `${VAR}` / `${VAR:-default}` in imported configs expand from the
engine's environment at start.

**OAuth for remote servers.** On a 401 the SDK runs discovery (RFC 9728 / 8414), dynamic client registration and PKCE
(S256); the server goes to `needs-auth` with `authorizationUrl`, the vault login gets status `needs-login` and a
`needs-you` notification is published (once per due sign-in: with a Vault, an engine restart while the login still
says `needs-login` does not notify again). While a server waits for sign-in it is not retried in the background, so
the sign-in link stays valid. The redirect lands on the loopback `/oauth/callback` (state checked), tokens
go to the Vault, the server reconnects. Expired tokens are refreshed with the refresh token on the next 401.
`startAuth(id)` starts a sign-in on request; `finishAuth(id, code, state)` is for an app-hosted redirect.
Pre-registered clients: `oauth: { clientId, clientSecret?, scope? }`; `oauth: false` disables OAuth for a server.

**TeamBot tools as an MCP server (`serveTeamBotTools`, `issueRunAccess`).** Loopback HTTP (`/mcp`, stateless
Streamable HTTP, JSON responses) plus a stdio entry (`bin/teambot-mcp-stdio.mjs`, a dependency-free proxy to the same
endpoint). Each run gets its own bearer token (hashed in memory, revoked by `revokeRun`, the run's `AbortSignal` or a
TTL). The token maps to the run's agent context; the tool list is `gate.toolsFor(agent)` and every call is
`gate.call({ runId, agentId, taskId, toolId, input, changeProposalId })`. Requests with a non-loopback `Host` or a
foreign `Origin` are refused. Names are MCP/model safe (`mcp:github:create_issue` → `mcp__github__create_issue`).
Deferred tools are not listed; they are found with `teambot_tool_search` and called with `teambot_tool_call`. Tools that require a change
proposal get an extra `teambotChangeProposalId` input. Gate refusals come back as tool errors
(`[pending-approval] …`). Server instructions and bridge-tool descriptions are in `prompts/mcp/*.md`.

**Import ("bring what you already use").** `detectImports()` / `importServers()` read only `~/.claude.json`
(`mcpServers`), Claude Desktop's `claude_desktop_config.json` (`%APPDATA%\Claude` on Windows) and `~/.cursor/mcp.json`
(JSON with comments allowed). Everything is imported **switched off**, secrets into the Vault, duplicates (same
command+args or URL) skipped, id collisions suffixed.

## Reused
- OpenMausBot (Apache-2.0): paging bounds for `tools/list`, the list of config files to import, `vault:` pointers in
  the config. See `THIRD_PARTY_NOTICES.md`.
- `@modelcontextprotocol/sdk` 1.x (MIT) for client, server, transports and OAuth.
- Design notes from the research files: Hermes (env allow-list for stdio, untrusted annotations), old TeamBot
  (cached tools, health), OpenMausBot known bugs (no blocking on failing servers, no plaintext header secrets).

## Contract proposals (`// CONTRACT-PROPOSAL:` in `src/types.ts`)
1. `McpServerConfig`: optional `source`, `cwd`, `httpTransport`, `oauth`, `trustAnnotations`, `deferTools`,
   `disabledTools`, `callTimeoutMs` (now in the local `McpServerSettings`).
2. `McpHub.issueRunAccess(ctx) → { token, http, stdio, revoke }` and `revokeRun(runId)`: `serveTeamBotTools` only
   returns endpoints; a driver needs a per-run credential bound to runId/agentId for `DriverRunRequest.mcpServers`.
3. `McpHub.status()`, `reconnect(id)`, `startAuth(id)`, `finishAuth(id, code, state)`, `detectImports()`,
   `importServers()`, `close()`, and matching routes in `api.ts` (servers + status, sign-in start, import preview/apply).

## Nog niet gedaan
- MCP resources, prompts, MCP Apps (interactive cards), sampling, elicitation and roots: only tools are bridged; the
  client declares no client capabilities.
- Rug-pull guard: a changed tool description or schema is re-registered silently (no re-approval yet).
- Per-tool label overrides (capabilities/action/`requiresChangeProposal`); MCP tools never require a change proposal,
  the gate's policy for action `write` applies.
- Secrets inside `args` or URL query strings are not moved to the Vault (only env, headers, OAuth client secret).
- Lazy start / idle stop of heavy stdio servers; every enabled server starts at `connectAll`. One shared connection
  per server for all agents (no per-person connections).
- Tool health metrics (errors, latency) per tool.
- Import from Codex, Gemini CLI, VS Code, Windsurf, Hermes, OpenClaw, Claude Code project scopes / `.mcp.json`, and a
  "paste a `claude mcp add …` line" parser.
- OAuth: no client ID metadata documents (CIMD), no proactive refresh before expiry; pre-registered clients need a
  fixed `options.port` (or `oauthRedirectUrl`). Without a Vault, tokens sit in the DB column in plain text.
- Stdio child processes are not put in a Windows job object, so a hard-killed engine can leave them running.
- `teambot_tool_search` is keyword search (no embeddings).
