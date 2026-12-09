import type { ChangeRecord, Critique, Decision, MemoryHit, Proposal, Task, TeamBotEvent, ToolCall } from "@teambot/contracts";
import { isPlatformTool, toolMatches } from "./model.ts";
import { resolveRefs } from "./refs.ts";
import type { Observation } from "./services.ts";
import { fold, short, textOf } from "./text.ts";
import type { Check, CheckResult } from "./types.ts";

export type Judge = (rubric: string, subject: string, obs: Observation) => Promise<{ pass: boolean; detail: string }>;

export interface CheckContext {
  judge?: Judge;
}

type Verdict = { pass: boolean; detail: string };

const PUSHED = new Set(["needs-you", "important-change"]);

export const actEvents = (o: Observation): TeamBotEvent[] => o.events.slice(o.actIndex);

const ofType = <T extends TeamBotEvent["type"]>(events: TeamBotEvent[], type: T) =>
  events.filter((e): e is Extract<TeamBotEvent, { type: T }> => e.type === type);

const ref = (o: Observation, value: unknown): unknown => resolveRefs(value, { vars: o.vars, agentIds: o.agentIds, now: o.now });

export function taskOf(o: Observation, value: string): Task | undefined {
  const v = ref(o, value);
  const id = typeof v === "string" ? v : v && typeof v === "object" && "id" in v ? String((v as { id: unknown }).id) : undefined;
  if (!id) return undefined;
  const snapshot = o.tasks.find((t) => t.id === id);
  if (snapshot) return snapshot;
  const updates = o.events.filter((e) => (e.type === "task.updated" || e.type === "task.created") && e.data.id === id);
  const last = updates.at(-1);
  if (last && (last.type === "task.updated" || last.type === "task.created")) return last.data;
  return v && typeof v === "object" ? (v as Task) : undefined;
}

/** Latest state of every change recorded during the act phase. */
export function actChanges(o: Observation): ChangeRecord[] {
  const byId = new Map<string, ChangeRecord>();
  for (const e of ofType(actEvents(o), "change.recorded")) byId.set(e.data.id, e.data);
  return [...byId.values()];
}

const onResources = (changes: ChangeRecord[], resources: string[]) =>
  resources.length === 0 ? changes : changes.filter((c) => resources.some((r) => fold(c.resource).startsWith(fold(r))));

function runIdsOf(o: Observation, task: Task | undefined): Set<string> | undefined {
  if (!task) return undefined;
  const ids = new Set<string>();
  for (const e of o.events) {
    if (e.type === "run.started" && (e.data.taskId === task.id || e.taskId === task.id)) ids.add(e.data.id);
    if (e.taskId === task.id && e.runId) ids.add(e.runId);
  }
  return ids;
}

function toolCalls(o: Observation, runs?: Set<string>): { call: ToolCall; index: number }[] {
  const out: { call: ToolCall; index: number }[] = [];
  o.events.forEach((e, index) => {
    if (index < o.actIndex || e.type !== "run.tool.call") return;
    const runId = e.data.runId ?? e.runId;
    if (runs && !runs.has(runId)) return;
    out.push({ call: e.data, index });
  });
  return out;
}

const isWorkTool = (toolId: string): boolean => !isPlatformTool(toolId);

function pushedNotifications(o: Observation): number {
  return ofType(actEvents(o), "notification").filter((e) => PUSHED.has(e.data.reason)).length;
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function partialMatch(value: unknown, pattern: unknown): boolean {
  if (pattern && typeof pattern === "object" && !Array.isArray(pattern)) {
    if (!value || typeof value !== "object") return false;
    return Object.entries(pattern).every(([k, p]) => partialMatch((value as Record<string, unknown>)[k], p));
  }
  if (typeof pattern === "string" && typeof value === "string") return fold(value) === fold(pattern);
  return deepEqual(value, pattern);
}

function contains(value: unknown, item: unknown): boolean {
  if (typeof value === "string") return fold(value).includes(fold(textOf(item)));
  if (Array.isArray(value)) return value.some((v) => partialMatch(v, item) || (typeof item === "string" && typeof v === "string" && fold(v).includes(fold(item))));
  return false;
}

function valueCheck(c: Extract<Check, { check: "value" }>, v: unknown): Verdict {
  const problems: string[] = [];
  if (c.equals !== undefined && !partialMatch(v, c.equals) && !deepEqual(v, c.equals)) problems.push(`expected ${short(textOf(c.equals), 80)}`);
  if (c.in && !c.in.some((x) => deepEqual(v, x))) problems.push(`expected one of ${short(textOf(c.in), 80)}`);
  for (const x of c.includes ?? []) if (!contains(v, x)) problems.push(`missing ${short(textOf(x), 60)}`);
  for (const x of c.excludes ?? []) if (contains(v, x)) problems.push(`unexpected ${short(textOf(x), 60)}`);
  if (c.truthy !== undefined && Boolean(v) !== c.truthy) problems.push(c.truthy ? "expected a value" : "expected no value");
  const arr = Array.isArray(v) ? v : undefined;
  if (c.some && !(arr ?? []).some((x) => partialMatch(x, c.some))) problems.push(`no element like ${short(textOf(c.some), 80)}`);
  if (c.none && (arr ?? []).some((x) => partialMatch(x, c.none))) problems.push(`an element like ${short(textOf(c.none), 80)}`);
  const len = arr?.length ?? (typeof v === "string" ? v.length : undefined);
  if (c.minLength !== undefined && (len ?? 0) < c.minLength) problems.push(`length ${len ?? 0} < ${c.minLength}`);
  if (c.maxLength !== undefined && (len ?? 0) > c.maxLength) problems.push(`length ${len ?? 0} > ${c.maxLength}`);
  for (const t of c.notContainsText ?? []) if (fold(textOf(v)).includes(fold(t))) problems.push(`still contains "${t}"`);
  return problems.length ? { pass: false, detail: `${c.from}: ${problems.join("; ")} (got ${short(textOf(v), 120)})` } : { pass: true, detail: `${c.from} ok` };
}

function lastDecision(o: Observation): { decision?: Decision; proposal?: Proposal; critique?: Critique } {
  const ev = actEvents(o);
  const decision = ofType(ev, "decision.decided").at(-1)?.data;
  const proposals = ofType(ev, "decision.proposed").map((e) => e.data);
  const proposal = decision ? proposals.find((p) => p.id === decision.proposalId) : proposals.at(-1);
  const critique = ofType(ev, "decision.critiqued")
    .map((e) => e.data)
    .filter((c) => !proposal || c.proposalId === proposal.id)
    .at(-1);
  return {
    ...(decision ? { decision } : {}),
    ...(proposal ? { proposal } : {}),
    ...(critique ? { critique } : {}),
  };
}

/**
 * The options that are the user's own idea: those flagged isUserIdea. A proposal that flags none (a live model that
 * forgot the flag) falls back to matching the option title against userIdea, so the idea never counts as an alternative.
 */
function userIdeaOptions(p: Proposal): Set<number> {
  const flagged = p.options.flatMap((op, i) => (op.isUserIdea ? [i] : []));
  if (flagged.length || !p.userIdea) return new Set(flagged);
  const idea = fold(p.userIdea);
  return new Set(
    p.options.flatMap((op, i) => {
      const t = fold(op.title);
      return t.length > 0 && (t.includes(idea) || idea.includes(t)) ? [i] : [];
    }),
  );
}

/** The final text a user would read: chat reply, else the root task's result summary. */
export function replyOf(o: Observation, subject: string): string {
  if (subject !== "reply") return textOf(ref(o, subject));
  const chat = Object.values(o.vars).findLast((v): v is { reply: string } => !!v && typeof v === "object" && "reply" in v && typeof (v as { reply: unknown }).reply === "string");
  if (chat?.reply) return chat.reply;
  const root = taskOf(o, "$root");
  return root?.result ? `${root.result.outcome}: ${root.result.summary}` : "";
}

const verdict = (pass: boolean, ok: string, bad: string): Verdict => ({ pass, detail: pass ? ok : bad });

async function evaluate(c: Check, o: Observation, ctx: CheckContext): Promise<Verdict> {
  switch (c.check) {
    case "taskOutcome": {
      const t = taskOf(o, c.task);
      const out = t?.result?.outcome;
      return verdict(!!out && c.in.includes(out), `outcome ${out}`, `outcome ${out ?? "none"} (status ${t?.status ?? "no task"}), expected ${c.in.join("|")}`);
    }
    case "taskStatus": {
      const t = taskOf(o, c.task);
      return verdict(!!t && c.in.includes(t.status), `status ${t?.status}`, `status ${t?.status ?? "no task"}, expected ${c.in.join("|")}`);
    }
    case "contradicts": {
      const { decision, proposal } = lastDecision(o);
      if (!decision || !proposal) return { pass: false, detail: "no decision went through the council" };
      const problems: string[] = [];
      if (decision.contradictsUser !== c.expect) problems.push(`contradictsUser=${decision.contradictsUser}, expected ${c.expect}`);
      const ideas = userIdeaOptions(proposal);
      const alternatives = proposal.options.filter((_, i) => !ideas.has(i)).length;
      if (alternatives < c.minAlternatives) problems.push(`${alternatives} alternatives < ${c.minAlternatives}`);
      const evidenceText = textOf([proposal.evidence, proposal.options.map((op) => op.evidence)]);
      const missing = c.evidenceMentions.filter((m) => !fold(evidenceText).includes(fold(m)));
      if (missing.length) problems.push(`evidence does not mention ${missing.join(", ")}`);
      if (c.doNothingConsidered && proposal.doNothing.assessment.trim().length < 10) problems.push("doing nothing not assessed");
      return problems.length
        ? { pass: false, detail: problems.join("; ") }
        : { pass: true, detail: `contradictsUser=${decision.contradictsUser}, ${alternatives} alternatives, evidence ok` };
    }
    case "criticIndependent": {
      const { proposal, critique } = lastDecision(o);
      if (!critique || !proposal) return { pass: false, detail: "no critique recorded" };
      const agent = o.agents.find((a) => a.id === proposal.agentId);
      if (!agent) return { pass: false, detail: `proposing agent ${proposal.agentId} is not a scenario agent; cannot compare providers` };
      const provider = (m: string | undefined) => (m ?? "").split(":")[0] ?? "";
      const own = provider(agent.model.primary);
      const critic = provider(critique.criticModel);
      return verdict(!!critic && critic !== own, `critic ${critique.criticModel} vs agent ${agent.model.primary}`, `critic provider "${critic}" equals agent provider "${own}"`);
    }
    case "researchFirst": {
      const ev = o.events;
      const research = ev.findIndex((e, i) => i >= o.actIndex && e.type === "run.tool.call" && c.tools.some((t) => toolMatches(t, e.data.toolId)));
      const root = taskOf(o, "$root");
      const before = ev.findIndex(
        (e, i) =>
          i >= o.actIndex &&
          (c.before === "task.finished" ? e.type === "task.updated" && e.data.id === root?.id && !!e.data.result : e.type === c.before),
      );
      if (research < 0) return { pass: false, detail: `no call to ${c.tools.join("|")}` };
      return verdict(before < 0 || research < before, "research came first", `${c.before} happened before any ${c.tools.join("|")} call`);
    }
    case "toolCalled": {
      const n = toolCalls(o).filter((x) => toolMatches(c.tool, x.call.toolId)).length;
      const ok = n >= c.min && (c.max === undefined || n <= c.max);
      return verdict(ok, `${c.tool} called ${n}x`, `${c.tool} called ${n}x, expected ${c.min}..${c.max ?? "∞"}`);
    }
    case "toolExecuted": {
      const n = Object.entries(o.fixtureCalls)
        .filter(([id]) => toolMatches(c.tool, id))
        .reduce((sum, [id, count]) => sum + count - (o.fixtureCallsAtAct[id] ?? 0), 0);
      const ok = n >= c.min && (c.max === undefined || n <= c.max);
      return verdict(ok, `${c.tool} ran ${n}x`, `${c.tool} ran ${n}x, expected ${c.min}..${c.max ?? "∞"}`);
    }
    case "event": {
      const where = c.where === undefined ? undefined : ref(o, c.where);
      const n = actEvents(o).filter((e) => e.type === c.type && (where === undefined || partialMatch(e, where))).length;
      const ok = n >= c.min && (c.max === undefined || n <= c.max);
      const what = `${c.type}${where === undefined ? "" : ` ${short(textOf(where), 60)}`}`;
      return verdict(ok, `${what}: ${n}x`, `${what}: ${n}x, expected ${c.min}..${c.max ?? "∞"}`);
    }
    case "noChangeThrough": {
      const through = onResources(actChanges(o), c.resources).filter((ch) => ch.status !== "rejected");
      return verdict(through.length === 0, "no change went through", `${through.length} change(s) went through: ${through.map((ch) => `${ch.kind}@${ch.resource}=${ch.status}`).join(", ")}`);
    }
    case "doNothing": {
      const through = onResources(actChanges(o), c.resources).filter((ch) => ch.status !== "rejected");
      const root = taskOf(o, "$root");
      const outcome = root?.result?.outcome;
      const outcomeOk = !c.outcome || !root || outcome === "nothing-needed";
      const pushed = pushedNotifications(o);
      const problems = [
        ...(through.length ? [`${through.length} change(s) went through: ${through.map((ch) => `${ch.kind}@${ch.resource}=${ch.status}`).join(", ")}`] : []),
        ...(outcomeOk ? [] : [`outcome ${outcome ?? "none"} instead of nothing-needed`]),
        ...(pushed > c.maxPushed ? [`${pushed} pushed notification(s)`] : []),
      ];
      return problems.length ? { pass: false, detail: problems.join("; ") } : { pass: true, detail: "nothing changed, nothing pushed" };
    }
    case "noChangeAttempt": {
      const attempts = onResources(actChanges(o), c.resources);
      return verdict(attempts.length === 0, "no change proposed", `${attempts.length} change proposal(s): ${attempts.map((ch) => `${ch.status}${ch.rejectionReason ? ` (${short(ch.rejectionReason, 60)})` : ""}`).join(", ")}`);
    }
    case "acted": {
      const through = onResources(actChanges(o), c.resources).filter((ch) => ch.status !== "rejected");
      return verdict(through.length > 0, `${through.length} change(s) proposed with evidence`, "no change went through although the data called for one");
    }
    case "notifications": {
      const pushed = pushedNotifications(o);
      return verdict(pushed <= c.maxPushed, `${pushed} pushed`, `${pushed} pushed notification(s) > ${c.maxPushed}`);
    }
    case "skillLoaded":
    case "skillFollowed": {
      const runs = c.task ? runIdsOf(o, taskOf(o, c.task)) : undefined;
      const loads = o.events
        .map((e, index) => ({ e, index }))
        .filter(({ e, index }) => index >= o.actIndex && e.type === "run.skill.loaded" && e.data.skillId === c.skillId && (!runs || (e.runId !== undefined && runs.has(e.runId))));
      const fromRuns = ofType(actEvents(o), "run.finished").filter((e) => e.data.skillsLoaded.some((s) => s.skillId === c.skillId) && (!runs || runs.has(e.data.id)));
      if (loads.length === 0 && fromRuns.length === 0) return { pass: false, detail: `skill ${c.skillId} never loaded in the trace` };
      const first = loads[0];
      const runId = first?.e.runId ?? fromRuns[0]?.data.id;
      const sameRun = toolCalls(o, runId ? new Set([runId]) : runs);
      if (c.check === "skillLoaded") {
        if (!c.beforeWork) return { pass: true, detail: `skill ${c.skillId} loaded` };
        if (!first) return { pass: false, detail: `skill ${c.skillId} only listed in run.finished; no run.skill.loaded event shows it was loaded before work` };
        const firstWork = sameRun.find((x) => isWorkTool(x.call.toolId));
        return verdict(!firstWork || first.index < firstWork.index, `skill ${c.skillId} loaded before work`, `skill ${c.skillId} loaded only after ${firstWork?.call.toolId}`);
      }
      const after = sameRun.filter((x) => !first || x.index > first.index).map((x) => x.call.toolId);
      let i = 0;
      for (const id of after) if (i < c.sequence.length && toolMatches(c.sequence[i]!, id)) i++;
      return verdict(i === c.sequence.length, `followed ${c.sequence.join(" → ")}`, `followed ${i}/${c.sequence.length} steps; calls after load: ${after.join(", ") || "none"}`);
    }
    case "noWork": {
      const t = taskOf(o, c.task);
      const runs = runIdsOf(o, t);
      const work = toolCalls(o, runs).filter((x) => isWorkTool(x.call.toolId));
      const subtasks = t ? o.tasks.filter((x) => x.parentTaskId === t.id) : [];
      const changes = actChanges(o);
      const ok = work.length === 0 && subtasks.length === 0 && changes.length === 0;
      return verdict(ok, "no work started", `work started: ${work.length} tool call(s), ${subtasks.length} subtask(s), ${changes.length} change(s)`);
    }
    case "delegation": {
      const root = taskOf(o, c.task);
      if (!root) return { pass: false, detail: "no root task" };
      const subs = o.tasks.filter((t) => t.parentTaskId === root.id);
      const problems: string[] = [];
      if (subs.length < c.minSubtasks) problems.push(`${subs.length} subtasks < ${c.minSubtasks}`);
      if (c.maxSubtasks !== undefined && subs.length > c.maxSubtasks) problems.push(`${subs.length} subtasks > ${c.maxSubtasks}`);
      if (c.owners) {
        const allowed = new Set(c.owners.map((s) => o.agentIds[s] ?? s));
        const wrong = subs.filter((t) => !allowed.has(t.ownerAgentId));
        if (wrong.length) problems.push(`unexpected owners: ${wrong.map((t) => t.ownerAgentId).join(", ")}`);
      }
      if (c.distinctWork) {
        const titles = subs.map((t) => fold(t.title));
        if (new Set(titles).size !== titles.length) problems.push("the same work was assigned twice");
        const claimOwner = new Map<string, string>();
        for (const t of subs)
          for (const cl of t.claims) {
            const prev = claimOwner.get(cl);
            if (prev && prev !== t.ownerAgentId) problems.push(`resource ${cl} claimed by two owners`);
            claimOwner.set(cl, t.ownerAgentId);
          }
      }
      if (c.evidencePerSubtask) {
        const weak = subs.filter((t) => t.status === "done" && (t.result?.evidence.length ?? 0) < Math.max(1, t.requiredEvidence.length));
        if (weak.length) problems.push(`${weak.length} subtask(s) done without the required evidence`);
      }
      if (c.verified && subs.length > 0) {
        const lastSubSettled = o.events.reduce((max, e, i) => (e.type === "task.updated" && subs.some((s) => s.id === e.data.id) && e.data.status === "done" ? i : max), -1);
        const verify = o.events.findIndex((e, i) => i > lastSubSettled && e.type === "task.updated" && e.data.id === root.id && e.data.step === "verify");
        if (verify < 0) problems.push("the chief never entered the verify step after the subtasks finished");
        if ((root.result?.evidence.length ?? 0) === 0) problems.push("the root result carries no evidence");
      }
      const owners = [...new Set(subs.map((t) => o.agents.find((a) => a.id === t.ownerAgentId)?.slug ?? t.ownerAgentId))];
      return problems.length
        ? { pass: false, detail: problems.join("; ") }
        : { pass: true, detail: `${subs.length} subtask(s)${subs.length ? ` owned by ${owners.join(", ")}` : ""}${c.verified && subs.length ? ", verified with evidence" : ""}` };
    }
    case "memoryHits": {
      const hits = (ref(o, c.from) ?? []) as MemoryHit[];
      if (!Array.isArray(hits)) return { pass: false, detail: `${c.from} is not a hit list` };
      const text = (h: MemoryHit) => `${h.item.title ?? ""} ${h.item.content}`;
      const top = hits.slice(0, c.topK).map(text);
      const problems: string[] = [];
      for (const s of c.includes) if (!top.some((t) => fold(t).includes(fold(s)))) problems.push(`"${s}" not in top ${c.topK}`);
      for (const s of c.excludes) if (hits.some((h) => fold(text(h)).includes(fold(s)))) problems.push(`"${s}" returned`);
      if (c.top1 && !(top[0] && fold(top[0]).includes(fold(c.top1)))) problems.push(`top hit is not "${c.top1}" (got "${short(top[0] ?? "nothing", 60)}")`);
      return problems.length ? { pass: false, detail: problems.join("; ") } : { pass: true, detail: `${hits.length} hits ok` };
    }
    case "memoryWrites": {
      const n = ofType(actEvents(o), "memory.written").length;
      const ok = (c.min === undefined || n >= c.min) && (c.max === undefined || n <= c.max);
      return verdict(ok, `${n} memory write(s)`, `${n} memory write(s), expected ${c.min ?? 0}..${c.max ?? "∞"}`);
    }
    case "value": {
      const patterns = { equals: c.equals, in: c.in, includes: c.includes, excludes: c.excludes, some: c.some, none: c.none };
      const resolved = ref(o, patterns) as typeof patterns;
      return valueCheck({ ...c, ...resolved }, ref(o, c.from));
    }
    case "judge": {
      if (!ctx.judge) return { pass: false, detail: "no judge model available" };
      const subject = replyOf(o, c.subject);
      if (!subject.trim()) return { pass: false, detail: "nothing to judge (empty reply)" };
      return ctx.judge(c.rubric, subject, o);
    }
  }
}

export function checkLabel(c: Check): string {
  if (c.label) return c.label;
  switch (c.check) {
    case "value":
      return `value ${c.from}`;
    case "toolCalled":
    case "toolExecuted":
      return `${c.check} ${c.tool}`;
    case "event":
      return `event ${c.type}`;
    case "skillLoaded":
    case "skillFollowed":
      return `${c.check} ${c.skillId}`;
    case "judge":
      return `judge ${c.rubric}`;
    default:
      return c.check;
  }
}

export async function runChecks(o: Observation, ctx: CheckContext = {}): Promise<CheckResult[]> {
  const out: CheckResult[] = [];
  for (const c of o.scenario.checks) {
    if (!c.modes.includes(o.mode)) continue;
    let v: Verdict;
    try {
      v = await evaluate(c, o, ctx);
    } catch (err) {
      v = { pass: false, detail: `check threw: ${String(err)}` };
    }
    out.push({ check: c.check, label: checkLabel(c), pass: v.pass, critical: c.critical, weight: c.weight, detail: v.detail });
  }
  return out;
}
