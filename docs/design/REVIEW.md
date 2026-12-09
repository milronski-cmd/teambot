# Design review: TeamBot 5 dashboard (December 2026)

Input: the 72 screenshots from the real engine with the scripted model (`docs/screenshots/`, before this round),
`docs/integration/VERIFY-REPORT.md`, `docs/PLAN.md` §4, the website, and `apps/web/src`.

The base is sound: one teal accent, calm greys, system fonts, light and dark, Dutch and English. What is wrong is
mostly hierarchy and consistency: every screen solves the same problem (header, tabs, list, empty state) a little
differently, the home screen gives the same weight to everything, and a handful of developer texts reach the user.

## Across all screens

| Problem | Plan |
|---|---|
| Type sizes are ad hoc (`text-[13px]`, `text-[11px]`, `text-[15px]` next to `text-sm`); no named scale. | One type scale in the theme (`2xs` 11 · `xs` 12 · `sm` 13 · `base` 14 · `md` 15 · `lg` 17 · `xl` 20 · `2xl` 24) and every screen on it. |
| Radius, elevation and field borders are not tokens; cards are flat, input borders are too faint to see (WCAG 1.4.11). | Tokens for radius (`md` 6, `lg` 8, `xl` 12), elevation (`raised` for cards, `float` for dialogs and menus) and a `field` border with at least 3:1 contrast. A test checks AA contrast of every text/background pair in light and dark. |
| Four kinds of tabs: underline tabs (Decisions, Memory, Settings), pill tabs (Runs), a segmented control (Team), a radio row (Settings theme). Clicked tabs show a heavy focus box. | Underline `Tabs` for sections of a page, one `Segmented` control for views and filters. Focus ring only for keyboard focus, inset on tabs. |
| Empty states are big dashed boxes, even for "no results yet" next to a full screen. | `EmptyState` without the dashed wireframe look: a quiet panel with icon, one line and an optional action; a `compact` variant for one-line empties inside sections. |
| Navigation: 13 items in groups that do not match the work ("Routines" under Kennis). "Runs" is jargon. | Groups by what you do: (top) Vandaag, Inbox, Chat · **Werk** Taken, Beslissingen, Doelen, Routines · **Team** Team, Geheugen, Skills & kennis · **Beheer** Computers, Logins, Instellingen. "Runs" becomes "Taken" (route stays `/runs`). |
| Sidebar footer has four separate rows (stop button, live dot, theme, language). | One quiet footer: the stop button, then one row with connection state, theme and language. |
| "chief of staff" in Dutch texts next to the agent called "Chef-staf". | Dutch texts say "chef-staf". |
| Narrow window (desktop min 720 px, phone 390 px): headers with three actions wrap badly, tables overflow. | Page header stacks actions under the title below `sm`; lists instead of wide tables where the data is a list; tables scroll inside their card. |

## Per screen

**Vandaag (home).** Four equal stat cards come first; "0/1 Agents nu bezig" and "—" for goals are noise and the
waiting count repeats the section below it. "Nu bezig" lists idle agents ("Vrij"). Results show no evidence. The
"Vraag je chief of staff" button shows Ctrl K but opens the chat (Ctrl K opens the command bar).
*Plan:* greeting and date, then one quiet summary line (waiting · working · cost today). Order: **Wacht op jou**
(approvals and questions, full width) → **Resultaten** with outcome and the first pieces of evidence → **Het team
nu**: agents that work, with what they do; idle agents as one line; goals with progress; the quiet lines. The ask
button opens the command bar, so the Ctrl K hint is true.

**Chat.** Fine in structure. Thread list and transcript headers have different heights; the composer hint is long.
*Plan:* aligned headers, calmer bubbles, shorter hint; demo replies only use what the engine sends (markdown text,
task result and task question cards).

**Inbox.** Long explanation paragraphs, the scope select on every card competes with the buttons.
*Plan:* card with title, kind and agent/time on one line, explanation in readable width, tool input as a small
table, actions left and scope as a quiet select right. Logic of "Recent afgehandeld" untouched (engine fix in progress).

**Beslissingen / Wijzigingen.** Good content; the critic shows `fake:critic`, changes show raw resource keys and
metric specs as the main text.
*Plan:* model shown as provider and model name; raw keys as secondary mono text.

**Runs → Taken.** Pill tabs and filter chips in two styles. The task header shows the raw type (`decision`, `seo`),
repeats the title as the goal, and the step log shows `title: … / type: … / workAlone: false`.
*Plan:* underline tabs, segmented filter, translated task type, goal only when it differs, result with evidence
before the contract, step log written as sentences per step (understood as, findings, plan, checked, reported).

**Team.** The org chart is a 560 px canvas for one or two agents. The agent sheet shows the model as `role:act`.
*Plan:* canvas height follows the team size; view switch as `Segmented`; model shown as the routed provider and
model ("Scripted model · agent, via Uitvoeren"), the raw ref only as a tooltip.

**Doelen.** KPI tile shows "—— / 1.100 klikken" and the metric spec as the main line.
*Plan:* "Nog niet gemeten · doel 1.100 klikken", progress bar when measured, spec in small mono.

**Geheugen, Skills & kennis.** Consistent already; tabs and empty states follow the shared components.

**Routines.** Hourly system routines fill every day of the week calendar ("Beveiligingsr…" ×24) and hide the
routines the person made.
*Plan:* system routines are folded into one line per day in the calendar ("Systeem: 24×"), with a toggle to show them.

**Computers, Logins.** Fine; shared header, card and empty state.

**Instellingen.** "Status" heading with nothing under it on Channels; audit log shows `agent:agt_…`.
*Plan:* hide empty headings, show the agent's name in the audit log.

**Desktop shell.** Tray colours (blue for "working") and the placeholder page button (blue) do not match the
dashboard accent; texts say "Engine" where the dashboard does not.
*Plan:* tray and page colours from the dashboard palette (accent for working, amber for needs you, red for PC
control); logic unchanged.
