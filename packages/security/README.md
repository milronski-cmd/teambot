# @teambot/security

The one gate every tool call goes through, plus approvals, the login vault, the audit log and budgets.
Implements `ToolGate`, `ApprovalService`, `Vault`, `AuditLog` and `BudgetService` from `contracts/src/services.ts`
(contracts v2). Everything is enforced in code; nothing here relies on a sentence in a prompt. No model calls, so no
prompts (`prompts/security/` is intentionally absent). User-facing approval texts come from `i18n/nl.json` /
`i18n/en.json`.

## Factories and their deps
Each factory takes one deps object with `now?: Clock`. Tables are created with `db.migrate("security.<part>", …)`.
No package reads `TEAMBOT_*` itself: paths come in through deps.

| Factory | Required deps | Optional deps |
|---|---|---|
| `createAuditLog` | `db` | `anchorPath` (file outside the DB, e.g. `<home>/audit.anchor`), `now` |
| `createVault` | `db`, `dir` (`<home>/vault`) | `protector` (default DPAPI on Windows, 0600 file elsewhere), `events` (`login.status`), `audit`, `now` |
| `createBudgetService` | `db` | `agents: Pick<AgentRegistry,"get"\|"teams">`, `events` (`budget.limit`), `global: Budget \| () => Budget`, `now` |
| `createApprovalService` | `db` | `events` (`approval.*`), `audit`, `scheduler: Pick<Scheduler,"signal">` (`waitKey.approval(id)`), `ttlMs` (default 24 h, number or per kind), `now` |
| `createToolGate` | `db`, `events`, `audit`, `approvals` (the service above: it needs `expire`) | `budget`, `vault`, `changes: Pick<ChangeLedger,"authorize"\|"markApplied"\|"get">`, `agents: Pick<AgentRegistry,"get">`, `policy: GlobalPolicy \| () => GlobalPolicy`, `timeoutMs` (default for tools without `timeoutMs`, 120 s), `now` |
| `createSecuritySweep` | `approvals` | `gate`, `budget`, `retention` (days per table), `now` |

Wiring (apps/server, see `docs/integration/WIRING.md`): `audit → vault (call ensureKey() once at start) → budget →
approvals(scheduler) → gate(budget, vault, changes = ledger, agents = registry, policy = () => ({ denyTools:
settings.security.denyTools }))`. Register `createSecuritySweep({ approvals, gate, budget }).handler` for
`JOB_KIND.approvalsSweep` with an hourly system routine. POST /stop-all calls `gate.stopAll()` first, POST /resume-all
`gate.resumeAll()`. PUT /providers/:id/key can use `vault.setProviderKey(id, key, actor)`, `hasKey` is
`vault.hasProviderKey(id)`.

## ToolGate
`call()` checks, in this order (deny wins, cheapest first), and stops at the first block:
1. kill switch held → `denied`; the call must belong to `ctx.agent`, `ctx.runId` (and `ctx.taskId`). With `agents`
   the gate uses the agent as stored now (access, logins, policy, autonomy, enabled), so changes during a run apply
   at once; an unknown or disabled agent → `denied`.
2. unknown tool → `denied`. Access: base platform tools (`PLATFORM_TOOLS` with `base: true`, source `core`) always;
   everything else needs an `access.tools` entry: `"*"`, exact id, `"mcp:<server>"`, `"prefix*"`; `!` entries
   exclude and win. Platform tools always get the contract's `action`.
3. never-list (`policy.denyTools` = `Settings.security.denyTools`) → `denied`, also for base tools; a remembered
   denial (the person said no with scope task/always) → `denied`.
4. policy per `ActionKind`: the agent's policy (missing kinds from `DEFAULT_POLICY`) merged with the global policy,
   strictest wins (never > ask > always). Capability labels add actions (`costs-money` → spend-money,
   `messages-people` → message-people, `system-change` → system-change, `external-change` → write). Autonomy floor
   (default on): level 0 may only read, level 1 asks for everything else; `internal` is exempt at every level.
5. input against the tool's `inputSchema` (JSON Schema via zod `fromJSONSchema`; validation only, the handler gets
   the input as sent; `format` is an annotation; draft-07 `definitions` and tuples are understood). A schema the
   converter cannot express is skipped and noted as `input-schema-unchecked` in the audit entry.
6. `requiresLogin`: a login whose `service` (or id) matches, status `ok`, usable by the agent (contracts
   `loginUsableBy`: the login lists the agent OR the agent lists the login) → else `denied`.
7. `requiresChangeProposal`: `ChangeLedger.authorize(id, { agentId, taskId })`; a refusal maps to `cooldown` or
   `missing-evidence`. The id comes from `ToolCall.changeProposalId` or the `changeProposalId` input field (stripped
   before the handler sees the input). No ledger → refused (fail closed). After the first successful call of a
   `proposed` record the gate calls `markApplied` (it is the only caller).
8. budget: `budget.allow(agentId, tool.costEstimateUsd)` false → `over-budget`.
9. Rule of Two: per task (or run) the gate remembers, in SQLite, whether untrusted input (`reads-untrusted`) and
   sensitive data (`sensitive-data`; any tool behind a login counts) came in. A call with an external effect on top
   of both needs approval, even when the policy says always. Only a task grant given under the Rule of Two covers
   later such calls; an approval given without it does not.
10. approval when the decision is `ask`: an existing grant (task / always-for-agent) passes. Otherwise the gate
    never waits: it answers `gate: "pending-approval"` with `approvalId`. One card per exact call (agent + tool +
    input + change proposal): an identical call while the card is pending gets the same `approvalId`, also after a
    restart; an identical call the person denied is refused without a new card for 24 h. The caller waits with
    `ApprovalService.waitFor` and submits the same call again with `ToolCall.approvalId` (`callWithApproval`); it
    runs when that approval is approved, not expired, recent, and belongs to the same agent, tool and input. A
    "once" approval runs exactly one call; task/always decisions become grants once (a revoked grant stays revoked).
    The card's title says what the call will do, in Settings.locale ("SEO wil de titel of beschrijving van
    example.nl/kopen wijzigen"): the change it carries out when it comes with a change proposal, else the phrase of
    the tool's `describeCall` (`register(descriptor, handler, { describeCall })`; every core tool and each MCP
    tool has one), else the tool's action with its main input fields (`callFields`, secret fields left out).
11. login slot: `Login.concurrency` (`exclusive` = 1, `{ max: N }`, `parallel`) and at most one writing call (any
    action but read/internal) per login at a time. Calls queue first come first served, try another usable login of
    the same service first, and give up as `denied` ("busy") after the tool's time limit.
12. run: vault credentials only in `ctx.credentials`; output and errors are scrubbed of those values (also their JSON-,
    HTML-, URL- and form-encoded forms). Time limit per call: `ToolDescriptor.timeoutMs`, else the default; the abort
    signal goes to the handler. `ToolContext` also carries `approvalId` (fresh approval or grant), `reportCost(usd)`
    (booked at once in `BudgetService.record`, also when the tool fails afterwards, and summed in
    `ToolResult.costUsd`) and `lookupCall(callId)` (gated calls of the same run or task, with the gate's own time).

Every call, allowed or not, emits `run.tool.call` + `run.tool.result` (the gate is their only publisher, also for
MCP). A re-submitted call after approval publishes only its final `run.tool.result` with the same `callId`. One
`tool.call` audit entry per answer (actor `agent:<id>`, input as sha256; the full input is in the event log).

`toolsFor(agent)` = base platform tools + access list + login availability, minus never-list, policy "never" and
remembered "always" denials; deferred tools are included (flagged). `search(agent, query, limit)` searches only the
agent's deferred tools (id/name matches weigh double; an empty query lists them).

Kill switch: `stopAll({ reason?, by? })` aborts running calls (also calls waiting for a login), expires every pending
card the gate created and withdraws approved-but-unused ones, so a late approval can never let an identical call
through; the halt is stored and survives a restart until `resumeAll()`. Extras on `SecurityToolGate`:
`descriptor(id)`, `grants(agentId?)`, `revokeGrant(id, by?)`, `endRun(taskOrRunId)` (drops Rule-of-Two memory),
`prune(cutoffs)`.

## ApprovalService
SQLite-backed: pending approvals and decisions survive restarts; `waitFor` on a new process instance works. Every
approval has `expiresAt` (default 24 h; Hermes' unbounded pending queue is a known bug) and expiry counts as denial.
First decision wins (phone and dashboard racing is harmless). Each decision or expiry publishes `approval.resolved`,
writes an audit entry and signals `waitKey.approval(id)`. Actors: requests `agent:<id>`, decisions the person
(`decide(…, by?)`: `user` by default, `user:<device>`, `channel:<kind>:<sender>`; a non-person is refused with 403
unless via is `policy`), expiry `system:security`. Unknown ids throw `ServiceError` 404. Extras: `expire(id)`,
`sweep()`, `prune(before)`; `get()` and `pending()` expire overdue approvals on read.

## Vault
Login records in the DB. Secrets per login: AES-256-GCM with a fresh nonce, the login id bound as associated data (rows
cannot be swapped). The 32-byte master key is wrapped with Windows DPAPI (CurrentUser) via a PowerShell/.NET
`ProtectedData` helper (key material over stdin only, `powershell.exe` resolved under `%SystemRoot%`, ~0.3 s once per
process) and stored in `<dir>/master.key`; elsewhere a 0600 key file. The key file is created exclusively (written in
full, then hard-linked into place, `wx` where links are not supported): when two processes race, both use the
winner's key. If the key file is gone while secrets exist the vault refuses to mint a new key. Layouts the contracts
fix are checked: provider logins `provider-<id>` need `{ apiKey }`, `browser-session` logins need `storageState` as a
JSON object. Expected failures throw `ServiceError` (404 unknown login, 400 invalid login or secret). Audit actor
`system:security` unless the caller passes `by`. No secret is ever written to a config file (OpenMausBot's plaintext
`config.json` keys are the anti-example). `getSecret` is meant for the gate, computer, providers, gateway and mcp only.

## AuditLog
`hash = sha256(prevHash + canonicalJson({ seq, at, actor, action, subject?, data }))`, genesis `"0" * 64`.
`verify()` walks the chain in pages and returns the first broken seq (edit, delete, reorder). With `anchorPath` the
newest committed `{ seq, hash }` is also kept in a file outside the database (never for an entry still inside a
caller's transaction), so `verify()` also catches a cut-off tail or a database swapped for an older or rebuilt one.
Values under secret-looking keys (password, token, apiKey, …) are masked before hashing.

## BudgetService
Usage rows per agent (with its team at the time), USD and tokens (input + output). Limits from `AgentDefinition.budget`,
`Team.budget` and an optional global budget; days and months follow the local calendar. `allow(agentId, estimate)` is
false once any limit is reached (or would be passed by the estimate). `spent({ period })` without agent or team counts
everything. `budget.limit` (`{ scope, unit, limit, spent }`, USD and token limits) is published once per scope, unit
and period, also across restarts. Only the ModelGateway, the engine (CLI usage) and the gate (`reportCost`) book
spend. `Budget.usdPerTask` is the orchestrator's (it sums `Task.usage`). Extras: `usage(scope)`, `blockers(agentId)`,
`prune(before)`.

## security.sweep
`createSecuritySweep(...).handler` is the `JOB_KIND.approvalsSweep` job: expires overdue approvals and deletes rows
past retention (days: decided approvals 90, gate asks 30, task grants 30, recorded calls 90, Rule-of-Two memory 30,
usage 400). It always returns `{ nothing: true }`: housekeeping is not news, and expiries already reach the Notifier
as `approval.resolved`.

## Reuse
See `THIRD_PARTY_NOTICES.md`: secret scrubbing adapted from OpenMausBot (Apache-2.0); designs from OpenMausBot,
Hermes Agent (MIT) and Bloks (ideas only).

## Tests
`pnpm vitest run packages/security` — `Db.memory()` and temp dirs only, no network. The DPAPI test runs on Windows only.

## Not done here (needs another package or a decision)
- Folders, `sitesAllowed`/`sitesBlocked`, `mayContact` and `pc` access are content-level: only the tool that knows
  what a path, URL or recipient in its input means can check them (computer for sites/pc/folders, orchestrator and
  gateway for `mayContact`). A restore point before system changes belongs to the computer package (code runs in the
  agent's own computer, never on Windows).
- Vault key rotation and an encrypted export/backup need an API route and a dashboard screen that the contracts do
  not have; DPAPI CurrentUser scope means the Windows service must run under the user's account.
- A "security checkup" overview (grants, risky policies, logins needing attention, audit verify) needs a contract
  route and a dashboard screen.
- The audit log is tamper-evident, not tamper-proof: whoever can rewrite both the database and the anchor file can
  rewrite history; there are no signatures.
- `login.status` has no named publisher in `events.ts`; the vault publishes it on every stored status change, and the
  computer and mcp packages publish it too, so status changes made through them appear twice.
- The gate's error texts for the model are English (they go to the model, not to the person); approval cards are i18n.
