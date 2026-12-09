# security (createToolGate, createApprovalService, createBudgetService, createVault, createAuditLog) - integration v2

## Change for contracts v2
- ToolGate:
  - Never blocks on approvals: remove `approvalWait: "block"`. Return `gate: "pending-approval"` with `approvalId`.
    A re-submitted call with `ToolCall.approvalId` runs when that approval is approved, not expired, and belongs to
    the same agent, tool and input hash. An identical call while an approval is pending gets the same approvalId
    (no second card).
  - Handlers get `ToolContext` with `approvalId` (fresh approval or remembered grant), `reportCost(usd)` (books
    `BudgetService.record` and `ToolResult.costUsd`) and `lookupCall(callId)` (gated calls of the same run or task).
  - `toolsFor`: `PLATFORM_TOOLS` with `base: true` always, plus the access list, plus login availability via
    `loginUsableBy` (OR rule), minus `Settings.security.denyTools` (the never-list wins everywhere).
  - `search(agent, query, limit)`, `stopAll()`, `resumeAll()`, `halted()` are contract methods.
  - requiresChangeProposal: `ChangeLedger.authorize(id, { agentId, taskId })` before the call, `markApplied` after
    the first success. You are the only caller of markApplied.
  - You are the only publisher of `run.tool.call` / `run.tool.result`, for every gated call (also from MCP).
  - Respect `ToolDescriptor.timeoutMs` (default 120 s) and pass `costEstimateUsd` to `BudgetService.allow`.
- ApprovalService: `get(id)`, `expiresAt` in the contract; `decide` signals `waitKey.approval(id)` on the scheduler
  (also on expiry). Expiry and cleanup of old rows (approvals, gate asks, task grants, usage) run as the system job
  `security.sweep`.
- BudgetService: `spent({ period })` without agent/team = everything (Today); `budget.limit` events carry
  `{ scope, unit, limit, spent }` (also token limits). Spend is booked only by the ModelGateway, the engine (CLI
  usage) and the gate (`reportCost`). No task scope (the orchestrator enforces usdPerTask).
- Vault: provider keys in logins `provider-<id>` with `{ apiKey }`; browser sessions per the Login doc.
- Actors via `actor.*` in audit and approvals.

## Finish in-package
- `stopAll()` expires the pending tool-call approvals of the runs it stops (a late approval must not let an
  identical call through later).
- Enforce `Login.concurrency` (exclusive / max N) and one writer per login in the gate.
- Vault master key: create with exclusive file creation (`wx`) so two processes cannot both write one.
