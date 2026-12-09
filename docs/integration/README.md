# Integration v2: one guide per package

Contracts v2 is on branch `v5` (see `docs/CONTRACT-DECISIONS.md` for every decision and its reason). Each package
gets its own branch `int/<package>` with its own worktree (`tb5-int/<package>` next to the repository). In that branch:

1. Make the package compile and pass its tests against contracts v2 (`pnpm --filter @teambot/<package> typecheck`,
   `pnpm vitest run packages/<package>`). Apps: `--filter ./apps/<app>`, evals: `--filter ./evals`.
2. Move every local `// CONTRACT-PROPOSAL:` type to the contract type and delete the marker. A proposal that was
   rejected or kept package-level (see CONTRACT-DECISIONS.md) stays on the package's own extended type, without marker.
3. Finish the in-package items in your guide. Do not edit `packages/contracts` or `packages/store`; if v2 is still
   wrong, write it in your final report.
4. How everything is put together is in `WIRING.md`; apps/server owns the composition root.

Conventions for every package (v2):
- One deps object per factory, `now?: Clock` in it, no direct `new Date()` for stored or compared times.
- Expected failures throw `ServiceError(code, status)` (or an own error class with a 4xx `status` and string `code`).
- Actors in audit, journal and approvals follow `actor.*` from contracts (`user`, `user:<device>`,
  `channel:<kind>:<sender>`, `agent:<id>`, `system:<package>`).
- One publisher per event (header of `events.ts`). Do not publish events another package owns.
- Tools that only touch TeamBot's own journaled state use action `"internal"`. Platform tools use the ids in
  `PLATFORM_TOOLS`; the owning package exports descriptor + handler, the composition root registers them.
- Paths (prompts, templates, skills, data) come in through deps; packages never read `TEAMBOT_*` env vars themselves.
- Lifecycle methods (start, stop, close, recover, sweep) live on the package's extended type, not in services.ts.
- System routines are jobs registered by the composition root (`JOB_KIND`, `systemRoutineId`).
