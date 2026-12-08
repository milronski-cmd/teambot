# @teambot/security

The one gate every tool call goes through, plus approvals, the login vault, the audit log and budgets.
Implements `ToolGate`, `ApprovalService`, `Vault`, `AuditLog` and `BudgetService` from `contracts/src/services.ts`.
Everything is enforced in code; nothing here relies on a sentence in a prompt. No model calls, so no prompts
(`prompts/security/` is intentionally absent). User-facing approval texts come from `i18n/nl.json` / `i18n/en.json`.

## Factories and their deps
Each factory takes one deps object. Tables are created with `db.migrate("security.<part>", …)`.

| Factory | Required deps | Optional deps |
|---|---|---|
| `createAuditLog` | `db: Db` | `now` |
| `createBudgetService` | `db: Db` | `agents: Pick<AgentRegistry,"get"\|"teams">` (agent/team budgets), `events: EventBus` (`budget.limit`), `global: Budget \| () => Budget`, `now` |
| `createApprovalService` | `db: Db` | `events: EventBus` (`approval.requested/resolved`), `audit: AuditLog`, `scheduler: Pick<Scheduler,"signal">` (signals `approval:<id>`), `ttlMs` (default 24 h, number or per kind), `now` |
| `createVault` | `db: Db` | `dir` (default `<TEAMBOT_HOME>/vault`), `protector: KeyProtector` (default DPAPI on Windows, 0600 file elsewhere), `events` (`login.status`), `audit` |
| `createToolGate` | `db: Db`, `events: EventBus`, `audit: AuditLog`, `approvals: ApprovalService` | `budget: BudgetService`, `vault: Vault`, `changes: ChangeLedger`, `policy: GlobalPolicy \| () => GlobalPolicy`, `timeoutMs` (default 120 s, number or per tool), `approvalWait: "block" \| "return"` |

Wiring sketch (apps/server): `audit → approvals(audit, events, scheduler) → vault(audit, events) → budget(agents, events)
→ gate(all of them, changes = ChangeLedger)`. Bind the stop hotkey to `gate.stopAll()`, the resume button to `gate.resumeAll()`.

## ToolGate
`call()` checks, in this order (deny wins, cheapest first), and stops at the first block:
1. kill switch held → `denied`; call must belong to `ctx.agent` and `ctx.runId`; disabled agent → `denied`
2. unknown tool, not in `access.tools` → `denied`. Patterns: `"*"`, exact id, `"mcp:<server>"` (all tools of that
   server, ids `mcp:<server>:<tool>`), `"prefix*"`; entries starting with `!` exclude and always win.
3. global never-list (`policy.denyTools`) → `denied`; a remembered denial (person said no with scope task/always) → `denied`
4. policy per `ActionKind`: agent policy merged with the global policy, strictest wins (never > ask > always).
   Capability labels add actions (`costs-money` → spend-money, `messages-people` → message-people,
   `system-change` → system-change, `external-change` → write) so a mislabelled tool cannot dodge a policy.
   Autonomy floor (default on, `policy.autonomyFloor: false` turns it off): level 0 may only read, level 1 asks for
   everything else.
5. `requiresLogin`: a login whose `service` (or id) matches, status `ok`, usable by the agent (the login lists the agent,
   or `agent.access.logins` lists the login) → else `denied`
6. `requiresChangeProposal`: `changeProposalId` must point to a ChangeRecord of this agent (or this task) with status
   `proposed`/`applied`; rejected in cooldown → `cooldown`; otherwise `missing-evidence`. Without a ChangeLedger
   these tools are refused (fail closed). After a successful call a `proposed` record is `markApplied`.
7. budget: `budget.allow(agentId)` false → `over-budget`
8. Rule of Two: per task (or run when there is no task) the gate remembers whether untrusted input
   (`reads-untrusted`) and sensitive data (`sensitive-data`; any tool behind a login counts) came in. A call with an
   external effect on top of both needs approval, even when the policy says always. Only a task-scoped approval given
   under the Rule of Two covers later such calls; an "always for this agent" grant never does.
9. approval when the decision is `ask`: an existing grant (task / always-for-agent) passes; otherwise one approval card
   per exact call (fingerprint of agent + tool + input + task). The same call again reuses that card (no duplicates
   after a restart); an exact call the person denied is refused without a new card for 24 h. `approvalWait: "block"`
   waits (abortable by `ctx.signal` and `stopAll`); `"return"` answers `pending-approval` with `{ approvalId }` at once
   and lets the identical call through once it is approved.
10. run: credentials from the vault go only into `ctx.credentials` of the handler; output and errors are scrubbed of
    those values (also their JSON-, HTML-, URL- and form-encoded forms) before they reach the model, events or audit. Time limit per call (abort signal is passed to the
    handler). Handlers can call `ctx.reportCost(usd)` (see `GateToolContext`); cost is booked in the budget and in
    `ToolResult.costUsd`.

Every call, allowed or not, emits `run.tool.call` + `run.tool.result` and one `tool.call` audit entry (input stored as
a sha256 only; the full input is in the event log).

Extra methods (`SecurityToolGate`): `stopAll({ hold?, reason? })` (kill switch: aborts running calls and approval
waits; `hold` (default) refuses new calls until `resumeAll()`), `halted()`, `search(agent, query)` (finds deferred
tools), `descriptor(id)`, `grants(agentId?)`, `revokeGrant(id)`, `endRun(taskOrRunId)` (drops Rule-of-Two memory).

## ApprovalService
SQLite-backed: pending approvals and decisions survive restarts; `waitFor` on a new process instance works. Every
approval expires (default 24 h; Hermes' unbounded pending queue is a known bug). First decision wins (phone and
dashboard racing is harmless). Each decision/expiry publishes `approval.resolved`, writes an audit entry and calls
`scheduler.signal("approval:<id>")` so parked jobs resume. Extras: `get(id)`, `expiresAt(id)`, `sweep()`.

## Vault
Login records in the DB. Secrets per login: AES-256-GCM with a fresh nonce, the login id bound as associated data (rows
cannot be swapped). The 32-byte master key is wrapped with Windows DPAPI (CurrentUser) via a PowerShell/.NET
`ProtectedData` helper (key material over stdin only, `powershell.exe` resolved under `%SystemRoot%`, ~0.3 s once per
process) and stored in `<dir>/master.key`; elsewhere a 0600 key file. If the key file is gone while secrets exist the
vault refuses to mint a new key. No secret is ever written to a config file (OpenMausBot's plaintext `config.json`
keys are the anti-example). `getSecret` is meant for the gate and the computer package only; never expose it via API.

## AuditLog
`hash = sha256(prevHash + canonicalJson({ seq, at, actor, action, subject?, data }))`, genesis `"0" * 64`.
`verify()` walks the chain in pages and returns the first broken seq (edit, delete, reorder). Tamper-evident, not
tamper-proof: whoever can rewrite the whole DB can rewrite the whole chain, and cutting off the tail is not detected.
Values under secret-looking keys (password, token, apiKey, …) are masked before hashing.

## BudgetService
Usage rows per agent (with its team at the time), USD and tokens (input + output). Limits from `AgentDefinition.budget`,
`Team.budget` and an optional global budget; days and months follow the local calendar. `allow(agentId, estimate)` is
false once any limit is reached (or would be passed by the estimate). `budget.limit` is published once per scope and
period when a USD limit is crossed. Extras: `usage(scope)` (USD + tokens), `blockers(agentId)`.

## Tests
`pnpm vitest run packages/security` — Db.memory() and temp dirs only, no network. The DPAPI test runs on Windows only.

## Nog niet gedaan
- `Budget.usdPerTask` is not enforced (BudgetService has no task scope in the contract); token limits do not publish
  `budget.limit` (the event only carries USD).
- Login `concurrency` (exclusive / max N) is not enforced by the gate; no "one writer per login" here (computer package).
- No JSON-Schema validation of tool input against `inputSchema` (handlers validate their own input).
- Folders, sites allowed/blocked, `mayContact` and `pc` access are not checked by the gate (content-level checks belong
  in the tools / computer package); no restore point before system changes.
- Rule-of-Two memory is in-process: after a restart a resumed task starts clean.
- Audit log has no external anchor (tail truncation is not detected) and no signatures.
- No grant-list cap, no UI-facing "security checkup".
- A `proposed` ChangeRecord becomes `applied` after the first successful call, and an `applied` record stays valid for
  further calls by the same agent (multi-step changes); the gate does not tie the record's `resource` to the tool input.
- No retention for `security_approvals`, `security_gate_asks`, task-scoped grants and `security_usage` (they grow
  with use; small rows, but a cleanup routine is still to be wired).
- Two processes creating the vault's first master key at the same moment could race (last rename wins); the
  composition root should create the vault once.
- Vault: no key rotation, no export/backup of secrets, DPAPI scope is CurrentUser only (a Windows service running as
  another account cannot read the key — install the service under the user's account or re-wrap).
