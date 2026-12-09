# @teambot/mcp

TeamBot's MCP layer (plan 2.2 "Tools / apps", 8.3 "Tools"): an **MCP client** that turns every configured MCP server
into tools in the ToolGate, and an **MCP server** that gives agent CLIs (Claude Code, Codex, ACP agents) TeamBot's own
tools, with every call going through the gate and its approvals. Implements `McpHub` from contracts v2
(`contracts/src/mcp.ts`, `services.ts`); integration notes in `docs/integration/mcp.md`.

```ts
import { createMcpHub } from "@teambot/mcp";

const mcp = createMcpHub({ db, vault, events, agents: registry, approvals, notifier });
await mcp.connectAll(gate);                        // never throws; waits at most startupTimeoutMs
await mcp.serveTeamBotTools(gate);
const access = await mcp.issueRunAccess({ agent, runId, taskId, signal });
driver.run({ ..., mcpServers: [access.http] });   // or access.stdio for stdio-only agents; access.revoke() when done
```

## Deps (`createMcpHub(deps)`)

| Dep | Type | Required | Used for |
|---|---|---|---|
| `db` | `Db` (@teambot/store) | yes | tables `mcp_servers`, `mcp_tool_cache`, `mcp_tool_pins` (migration namespace `mcp`) |
| `vault` | `Vault` | yes | every secret: one login `mcp_<serverId>` per server (API keys, auth headers, secret args and query values, OAuth client secret, tokens, sign-in state) |
| `events` | `EventBus` | no | `mcp.status` on every meaningful change (state, tool count, deferred count, sign-in link; not per background retry) |
| `agents` | `Pick<AgentRegistry, "get">` | for `serveTeamBotTools` | the run's agent, read on every request, so access changes apply during a run |
| `approvals` | `Pick<ApprovalService, "waitFor">` | for `serveTeamBotTools` | `callWithApproval`: a call that needs approval waits for the decision |
| `notifier` | `Pick<Notifier, "notify">` | no | `needs-you`: a server waits for sign-in, or a server changed its tool definitions |
| `now` | `Clock` | no | timestamps (status, cache, pins, token TTL) |
| `locale` | `"nl" \| "en"` or a getter | no | OAuth callback page, notifications, held-tool note (`i18n/*.json`), default `nl`; wire passes a getter of Settings.locale |
| `oauthRedirectUrl` | `string` | no | when apps/server handles the OAuth redirect and calls `finishAuth`; default the hub's loopback `/oauth/callback` |
| `options` | `Partial<McpHubOptions>` | no | `startupTimeoutMs` 15 s, `callTimeoutMs` 120 s, `deferThreshold` 20, `maxConcurrentStarts` 4, `backoff` 1 s → 5 min, `host` 127.0.0.1, `port` 0 (free port), `nodePath`, `promptsDir` |
| `transportFactory`, `fetch` | test hooks | no | in-memory transports / custom fetch |

`createMcpHub` returns `TeamBotMcpHub`: the contract plus `reconnect`, `finishAuth`, `detectImports`,
`importServers` and `close`. Expected failures are `ServiceError`s: 400 `invalid-config` / `reserved-id` /
`no-oauth` / `state-required` / `state-mismatch` / `sign-in-incomplete`, 404 `not-found` / `unknown-agent`,
409 `not-serving`.

## What it does

**Client (`connectAll`, `upsert`, `remove`)**
- Transports: stdio (`shell: false`, `windowsHide`, minimal inherited env + the server's own env), Streamable HTTP,
  and SSE as automatic fallback (`httpTransport: "auto" | "streamable" | "sse"`).
- Tools are registered as `mcp:<server>:<tool>`, `source: "mcp:<server>"`. Labels are conservative: always
  `reads-untrusted`; plus `external-change` and action `write` unless the server marks the tool `readOnlyHint`
  (`trustAnnotations: false` ignores the hint). `requireChangeProposal: true` makes every non-read-only tool require a
  change proposal, a list does so for the named tools. `callTimeoutMs` per server becomes the descriptor timeout.
  More than `deferThreshold` tools → all deferred (override with `deferTools`). `disabledTools` hides single tools.
- **A failing server never blocks others or startup** (OpenMausBot #4786, #3591, #4334): servers start in parallel
  (bounded), each with its own startup timeout; `connectAll` returns after at most `startupTimeoutMs`. A failed server
  retries with exponential backoff + jitter; a crashed stdio process or dropped connection is restarted the same way.
  `tools/list_changed` re-registers. The last tool list is cached, so after a restart the tools are in the gate at once.
- Approval cards: each tool registers a `describeCall` built from its title (or name), the server's label and the
  main input fields (`describeMcpCall`), so a card reads "SEO wil “Update page” van Mijn site gebruiken (url: /kosten/)".
- Results: text joined (capped at 100k chars), `structuredContent` kept, images/audio/blobs kept up to 2 MB each and
  8 MB per result; an MCP `isError` result becomes a failed call.
- **Rug-pull guard.** The first tool list of a server is trusted and its definitions (description, title, schema,
  annotations) are pinned by hash. A tool whose definition changes later is held: not registered, the status error says
  which tools, and one `needs-you` notification is sent. Saving the server again (`upsert`, the dashboard's save)
  accepts the new definitions. Held tools stay held across restarts without a second alert.
- **Windows process trees.** `close()`, `remove()` and restarts end a stdio server as a tree: stdin closes, and after
  1.5 s `taskkill /T /F` runs while the launcher is still alive (the SDK alone kills only a cmd.exe shim and leaves
  the real server running). Servers installed with npm/pnpm (`*.cmd` shims, including Node's own `npx.cmd`) are started
  with Node directly instead of through cmd.exe, so they sit in Node's kill-on-close job and end with a crashed engine.

**Secrets.** Secret env vars and headers (by name or value pattern), secret arguments (`--api-key=…`, the value after
`--token`, secret-looking values), secret URL query values and the OAuth client secret are stored in the Vault login
`mcp_<id>`. The config keeps pointers: `vault:mcp_<id>#env.NAME`, `vault:mcp_<id>#header.Name`, and inline
`${vault:mcp_<id>#arg.<flag>}` / `${vault:mcp_<id>#query.<name>}`. `servers()` returns the pointers; sending a pointer
back keeps the stored value; removing an entry deletes its secret. A reference to another login (e.g. a provider key)
or to a non-config field (OAuth tokens) is refused (400). If the vault write fails the definition is not saved and no
empty login is left behind. Saves are serialized per server id.
`${VAR}` / `${VAR:-default}` expand only from an allow-list of system variables (`ENV_ALLOW_LIST`: PATH, HOME,
USERPROFILE, APPDATA, TEMP, …) plus this server's own vault references; anything else stays unexpanded and the
status error names it (provider keys in the engine's env never reach a server).

**OAuth for remote servers.** On a 401 the SDK runs discovery (RFC 9728 / 8414), dynamic client registration and PKCE
(S256); the server goes to `needs-auth` with `authorizationUrl`, the vault login gets `needs-login` and a `needs-you`
notification is sent (once per due sign-in, also across engine restarts). While a sign-in link is open, automatic
attempts (backoff, `reconnect`, list changes) do not start a new authorization, so the link stays valid; only
`startAuth(id)` replaces it. The redirect lands on the loopback `/oauth/callback`; the state is checked against the
vault (also after an engine restart when `options.port` is fixed). `finishAuth` without or with a different state is
refused. Tokens go to the vault; expired tokens are refreshed with the refresh token on the next 401.
Pre-registered clients: `oauth: { clientId, clientSecret?, scope? }`; `oauth: false` disables OAuth for a server.

**TeamBot tools as an MCP server (`serveTeamBotTools`, `issueRunAccess`).** Loopback HTTP (`/mcp`, stateless
Streamable HTTP, JSON responses) plus a stdio entry (`bin/teambot-mcp-stdio.mjs`, a dependency-free proxy on
`node:http`: no fetch timeouts, no proxy). Names come from `TEAMBOT_MCP` (server id `teambot`, env
`TEAMBOT_MCP_URL` / `TEAMBOT_MCP_TOKEN`, `Authorization: Bearer`). Each run gets its own token (hashed in memory, ended
by `revoke()`, the run's `AbortSignal` or a TTL) that maps to `{ agent, runId, taskId }`; ids sent by the client are
ignored. The agent is read from the registry on every request (403 once it is gone). The tool list is
`gate.toolsFor(agent)`; deferred tools are found with `teambot_tool_search` (`gate.search`) and called with
`teambot_tool_call`. Every call is `callWithApproval(gate, approvals, call, ctx)` with the run's signal, so a call that
needs approval waits and a stopped run stops waiting. Tools that require a change proposal get a required
`changeProposalId` input. Successful results end with the gate's call id (`TeamBot call id: …`, also in
`_meta["teambot/callId"]`) so CLI agents can cite it as evidence. Gate refusals come back as tool errors
(`[denied] …`). Names are MCP safe (`mcpToolName`, max 64 chars, hash suffix when shortened). Non-loopback `Host` and
foreign `Origin` are refused. Loopback is added to `NO_PROXY` for the stdio entry and for the engine's own env, which
agent CLIs inherit. Instructions and bridge-tool texts are in `prompts/mcp/*.md`.

**Import ("bring what you already use").** `detectImports()` / `importServers()` read `~/.claude.json`
(`mcpServers`), Claude Desktop's `claude_desktop_config.json` (`%APPDATA%\Claude` on Windows) and `~/.cursor/mcp.json`
(JSON with comments). Everything is imported **switched off**, secrets into the vault, duplicates (same command+args or
URL, secrets ignored) skipped, id collisions suffixed (`teambot` is reserved), invalid entries reported as skipped.

## Reused
- OpenMausBot (Apache-2.0): paging bounds for `tools/list`, the list of config files to import, `vault:` pointers in
  the config. See `THIRD_PARTY_NOTICES.md`.
- `@modelcontextprotocol/sdk` 1.x (MIT) for client, server, transports and OAuth.
- Design notes from the research files: Hermes (env allow-list for stdio, untrusted annotations), old TeamBot
  (cached tools, health), OpenMausBot known bugs (no blocking on failing servers, no plaintext header secrets).

## Needs other packages
- **apps/server (WIRING row 18):** pass `notifier` to `createMcpHub` as well; without it sign-in requests and held
  tools only show in `mcp.status` / `status()`, never as a `needs-you` alert. Accepting held tools is a save of the
  server (`PUT /mcp/servers/:id`); the dashboard should show the status error and offer that save.
- **drivers:** calls through the TeamBot server can wait for an approval, so set a long MCP tool timeout for server
  `teambot` (Codex `tool_timeout_sec` defaults to 60 s). Keep loopback in the CLI's `NO_PROXY` (drivers' `childEnv`
  already does).
- **contracts:** Claude Code shows MCP tools as `mcp__teambot__<name>` (14 extra chars); with
  `MCP_TOOL_NAME_MAX` = 64 that can exceed a model's 64-char tool-name limit. A lower max (50) would avoid it.

## Not done yet
- MCP resources, prompts, MCP Apps (interactive cards), sampling, elicitation and roots: only tools are bridged.
- Per-tool label overrides (capabilities/action) beyond `requireChangeProposal`.
- Secrets in a URL path or user-info part are not moved to the vault (query values, args, env and headers are).
- Lazy start / idle stop of heavy stdio servers; one shared connection per server for all agents.
- Tool health metrics (errors, latency) per tool.
- Import from Codex, Gemini CLI, VS Code, Windsurf, Hermes, OpenClaw, project `.mcp.json`, and a
  "paste a `claude mcp add …` line" parser.
- OAuth: no client ID metadata documents (CIMD), no proactive refresh before expiry; with the default random port a
  sign-in link from before an engine restart cannot complete (pre-registered clients need a fixed `options.port` or
  `oauthRedirectUrl`).
- Hard engine crash: servers behind a batch file that is not an npm/pnpm shim, and packages that `npx` itself starts
  through cmd.exe, can still outlive a killed engine; there is no orphan cleanup at the next start.
