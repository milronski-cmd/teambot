# apps/web (dashboard) - integration v2

## Change for contracts v2
- Use the typed `Api` table: `params` schemas and enums for `:action` routes (tasks pause|resume|cancel, skills
  `SkillAction`, learning `LearningAction` = approve|reject|rollback; "accept" is gone). Delete `src/api/actions.ts`
  local types.
- `getRun.events` is `TeamBotEvent[]`; `listRuns` exists (GET /runs); decisions are `DecisionRecord[]`; decide a
  decision through its approval (`Decision.approvalId`, POST /approvals/:id).
- Cards: render known types with the `CardData` schemas (table, approval, proposal, goal, change); unknown types as
  key/value. Delete the local card schemas.
- New screens/data the API now supports: task answer (POST /tasks/:id/answer) and steps, change stats (anti-busy
  metric), memory history and undo of a whole night (batches), channels settings + status + paired senders, devices
  as `DeviceView` (`hasPush`), MCP servers with status and sign-in, Computers with live view (`<img>` on the MJPEG
  route with `?access_token`), login station, host control (allow/stop), stop-all/resume-all, eval summary.
- Providers: custom OpenAI-compatible entries in Settings; show `ProviderStatus.state` through i18n.
- New events to handle: run.updated, job.updated, goal.updated, agent.removed, knowledge.added, skill.version,
  change.measured, pairing.changed (close the QR dialog when paired), mcp.status, host.control, computer.session,
  login.station.
- SSE: connect with `?since=<lastSeq>` (0 for a full replay) and `types=` when a view needs only a few types.
- Auth: the token comes from GET /session (cookie) on loopback; no meta-tag injection.
- Audit check: GET /audit/verify (the server recomputes hashes), drop the client-side link check.

## Finish in-package
- Main bundle under Vite's default 500 kB warning: lazy-load the markdown renderer and the command bar, restore
  `chunkSizeWarningLimit`.
- Debounce the knowledge search; error state on the devices list.
- KPI progress for "down" KPIs without baseline (no 0% when current is above target).
