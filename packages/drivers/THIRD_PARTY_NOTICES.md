# Third-party notices — @teambot/drivers

## OpenMausBot — Apache License 2.0

Copyright Milind Soni and OpenMausBot contributors. https://github.com/milind-soni/OpenMausBot
Licensed under the Apache License, Version 2.0 (see the repository `LICENSE`). Files below were adapted (rewritten and
reduced for TeamBot's contracts); each carries a header naming its sources.

| TeamBot file | Adapted from (OpenMausBot) |
|---|---|
| `src/claude.ts` | `server/drivers/claude.ts`, `server/drivers/claude-limits.ts`, `server/drivers/claude-turn-result.ts`, `server/drivers/claude-auth-status.ts` |
| `src/claude-cost.ts` | `server/drivers/claude-cost-history.ts` |
| `src/codex.ts` | `server/drivers/codex.ts`, `server/drivers/codex-mcp-mount.ts`, `server/drivers/codex-mcp-startup.ts`, `server/drivers/codex-approval-config.ts` |
| `src/acp.ts` | `server/drivers/acp/core.ts`, `server/drivers/acp/steer.ts`, `server/drivers/acp/prompt-usage.ts`, `server/drivers/acp/hermes.ts`, `server/drivers/turn-mcp.ts` |
| `src/proc.ts` | `server/env-path.ts` (npm/pnpm cmd-shim parsing, fallback install folders) |

Nothing was taken from OpenMausBot's `enterprise/` directory.

## Hermes Agent — MIT

Copyright (c) 2025 Nous Research. The `/steer` acknowledgement lines recognised in `src/acp.ts` are those printed by
hermes-agent's ACP adapter (`acp_adapter/`); no Hermes code is included.
