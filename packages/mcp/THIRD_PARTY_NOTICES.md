# Third-party notices — @teambot/mcp

## OpenMausBot (Apache-2.0)

Copyright Milind Soni and OpenMausBot contributors. Licensed under the Apache License, Version 2.0
(https://www.apache.org/licenses/LICENSE-2.0). Reference clone: `teambot-ref/openmausbot` (commit `8d0fccd`).
Nothing was taken from `enterprise/`.

| Our file | Adapted from | What was taken |
|---|---|---|
| `src/connection.ts` | `server/drivers/chat-direct-mcp.ts` | `tools/list` paging bounds (page limit, tool-count limit, repeating-cursor check) |
| `src/import.ts` | `server/setup-import.ts` | Which files hold the MCP servers of Claude Code, Claude Desktop (per OS) and Cursor; import switched off |
| `src/config-store.ts` | `server/vault/mcp-keys.ts` | Config keeps vault pointers (ours: `vault:<loginId>#<field>`); secret values are swapped in only when the server is started |

All code was rewritten for TeamBot's contracts; no file was copied verbatim.

## Dependencies

- `@modelcontextprotocol/sdk` (MIT, Copyright Anthropic, PBC) — used as a library, not copied.
