# TeamBot 5 — notes for everyone (people and agents) working in this repo

TeamBot 5 is a local-first platform for teams of AI agents, run on the user's own Windows PC as a background
service, with a dashboard, a phone app and chat channels. The full plan is in `docs/PLAN.md` (Dutch). Read the
sections for your part before you start.

## Principles that shape the code
- **Slim, niet druk (smart, not busy).** Agents are judged on results, never on activity. "Nothing needed" is a valid
  task outcome (`TaskOutcome "nothing-needed"`). Changes to the outside world go through the change ledger
  (`contracts/src/change.ts`): reason + evidence + expected effect + metric + measurement date + cooldown. Routines
  that find nothing stay silent. Learning loops must be allowed to produce nothing (Hermes' review prompt that
  demanded "at least one update" is a known anti-pattern; do not copy it).
- **Enforced by the engine, not by the prompt.** Skill use, policies, budgets, approvals, evidence requirements are
  checked in code. A sentence in a prompt is never the enforcement.
- **Contradict with data.** The decision council uses a critic on a different provider and mandatory data tools.
- **Generic platform.** Nothing hard-coded for one user, one business or one language. Agent behaviour comes from
  definition files, templates and skills.
- **Local, no extra cloud services.** Data in `~/.teambot` (override `TEAMBOT_HOME`). AI providers are the only external
  services, and only those the user configures. Paid data sources are always optional with a free fallback.

## Repo layout and ownership
```
packages/contracts   shared zod schemas + service interfaces (services.ts) + HTTP API (api.ts) + events
packages/store       node:sqlite wrapper (Db, DocTable, migrations), EventLog (EventBus), paths
packages/<name>      one package per service interface, see services.ts
apps/server          composition root: HTTP API + SSE + wiring + Windows background service
apps/web             dashboard (React 19 + Vite + TanStack + shadcn/ui + Tailwind 4)
apps/desktop         Electron shell (engine runs in a utilityProcess)
prompts/<package>/   every prompt as a Markdown file (versioned, evaluated); never prompt strings in code
templates/agents/    agent templates (*.agent.md)
evals/               scenario suite: contradiction, skill use, doing-nothing, delegation, memory
```
- **Contracts are shared.** Do not change `packages/contracts` or `packages/store` from a feature branch. If you need
  a contract change, write it as a proposal in your final report (and, if unavoidable, keep a local type in your
  package marked `// CONTRACT-PROPOSAL:` so integration can move it).
- Only edit files inside your own package (plus `prompts/<your-package>/` and `evals/<your-package>/`).
- Packages talk to each other only through the interfaces in `contracts/src/services.ts`. In tests, use fakes.

## Tech rules
- Node >= 26, TypeScript 7, ESM. **No build step for Node packages**: Node runs `.ts` directly (type stripping), so
  use only erasable syntax (no enums, namespaces, parameter properties, `declare` fields with initialisers) and
  import relative files with the `.ts` extension. `tsconfig.base.json` enforces this.
- Package manifest: `"exports": { ".": "./src/index.ts" }`, scripts `typecheck` (`tsc --noEmit -p .`).
- Storage: `node:sqlite` via `@teambot/store` (`Db`, `DocTable`, `db.migrate("<your-package>", [...])`). No
  better-sqlite3, no ORMs. Vectors: `sqlite-vec` loadable extension (optional; fall back to brute-force cosine in SQL/JS).
- Validation with zod 4 (`import { z } from "zod"`). Note zod 4: `.default()` does not parse the default; use
  `.prefault()` when the default must be parsed.
- Tests with vitest, in `<package>/test/*.test.ts`. Run from the repo root: `pnpm vitest run --project <dir>` or
  `pnpm vitest run packages/<name>`. Tests never touch the user's real data: use `Db.memory()` or a temp
  `TEAMBOT_HOME`. Tests never call paid APIs; use fakes. Live checks may use a local model if one is running
  (OpenAI-compatible endpoint, e.g. llama.cpp at http://127.0.0.1:18434/v1) and must skip cleanly when it is not.
- Windows first: paths with `node:path`, no bash-only scripts, spawn with `shell: false` and `windowsHide: true`.
- Code, identifiers and comments in English. User-facing text in Dutch and English via i18n files, never inline.
- Comments only for what the code cannot say (licence/attribution, external constraints, public contract docs,
  security invariants). No narrating comments, no commented-out code.

## Reusing code from other projects (licences checked 8 Dec 2026)
Reference clones live in a local `teambot-ref/` folder next to this repository (read-only, never edit them):
- `openmausbot/` — **Apache-2.0**: you may copy and adapt code. Never copy from `enterprise/` (separate licence).
  Same stack as ours (TypeScript, Node, node:sqlite, React 19, Electron). Put
  `// Adapted from OpenMausBot <path> (Apache-2.0, Copyright Milind Soni and OpenMausBot contributors)` at the top of
  each adapted file and add a line to `THIRD_PARTY_NOTICES.md` in your package.
- `hermes-agent/` — **MIT** (Python): port designs and logic to TypeScript. Keep the MIT notice
  (`Copyright (c) 2025 Nous Research`) in a header comment of ported files and list them in `THIRD_PARTY_NOTICES.md`.
- `bloks/` — **FSL-1.1 (non-compete)**: ideas only, **never copy code**.
- OpenBot (nightly-labs) — non-commercial licence: ideas only, no code (not cloned).
Copy deliberately: take the proven part, leave out what we do not need (their cloud services, Composio, Boat,
billing, telemetry), and do not copy their known bugs (see the research notes in the local `teambot-plan/research/*.md`,
section "Known weaknesses").

## Definition of done for a package
1. Implements its interface from `contracts/src/services.ts` (or the API/UI for apps).
2. `pnpm -r typecheck` is clean for the package; its tests pass; meaningful tests for the core behaviour,
   including at least one "doing nothing is the right answer" case where relevant.
3. No secrets in code or logs. No network calls in tests.
4. A short `README.md` in the package: what it does, what it reuses from where, what is not done yet.
