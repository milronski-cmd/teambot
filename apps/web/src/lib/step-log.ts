/**
 * Turns a task step record (TaskStepRecord.output, free JSON per step) into lines a person can read: sentences,
 * labelled lists and fields instead of `key: value` dumps. Known shapes come from the orchestrator's recordStep calls
 * (understand, research, plan, delegate, verify, rework, report, follow-up, ladder:*); anything else falls back to
 * readable labels, skipping empty values.
 */

export type StepNote =
  | "understood"
  | "workAlone"
  | "blocked"
  | "interrupted"
  | "stopped"
  | "unstructured"
  | "goalReview"
  | "delegated"
  | "subtasksDone"
  | "verifyPass"
  | "verifyFail"
  | "cancelled"
  | "followUp"
  | "retry"
  | "otherApproach"
  | "askColleague"
  | "askUser";

export type StepLabel = "doneWhen" | "requiredEvidence" | "resources" | "findings" | "evidence" | "plan" | "subtasks" | "refused" | "missing" | "issues" | "milestones";

export type StepLine =
  | { kind: "text"; text: string }
  | { kind: "note"; note: StepNote; vars?: Record<string, string | number> }
  | { kind: "list"; label: StepLabel; items: string[] }
  | { kind: "field"; label: string; value: string }
  | { kind: "taskType"; type: string }
  | { kind: "outcome"; outcome: string };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map(itemText).filter((s): s is string => !!s) : []);

function itemText(v: unknown): string | undefined {
  if (typeof v === "string") return v.trim() || undefined;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (isObj(v)) {
    const title = str(v.title) ?? str(v.name) ?? str(v.claim) ?? str(v.text);
    if (title) return str(v.value) ? `${title}: ${str(v.value)}` : title;
    return compact(v);
  }
  return undefined;
}

/** `{ a: 1, b: "x" }` as "a 1 · b x", for leftovers nobody gave a shape to. */
function compact(o: Obj): string {
  return Object.entries(o)
    .filter(([, v]) => v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && !v.length))
    .map(([k, v]) => `${humanize(k)} ${typeof v === "string" || typeof v === "number" ? v : JSON.stringify(v)}`)
    .join(" · ");
}

/** "requiredEvidence" → "Required evidence", "work_alone" → "Work alone". */
export function humanize(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** `site:example.nl/page:/prijzen` → `example.nl /prijzen`. */
export function resourceLabel(key: string): string {
  const parts = key.split(/\/(?=[a-z-]+:)/i).map((p) => p.replace(/^[a-z-]+:/i, ""));
  return parts.filter(Boolean).join(" ") || key;
}

function list(label: StepLabel, v: unknown): StepLine[] {
  const items = strings(v);
  return items.length ? [{ kind: "list", label, items }] : [];
}

function evidenceItems(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((e) => {
    if (!isObj(e)) return itemText(e) ? [itemText(e)!] : [];
    const claim = str(e.claim);
    if (!claim) return [];
    const src = isObj(e.source) ? (str(e.source.title) ?? str(e.source.ref)) : undefined;
    return [`${claim}${str(e.value) ? `: ${str(e.value)}` : ""}${src ? ` (${src})` : ""}`];
  });
}

function generic(output: unknown): StepLine[] {
  if (output === undefined || output === null) return [];
  if (typeof output === "string") return output.trim() ? [{ kind: "text", text: output.trim() }] : [];
  if (Array.isArray(output)) {
    const items = strings(output);
    return items.length ? [{ kind: "text", text: items.join(" · ") }] : [];
  }
  if (!isObj(output)) return [{ kind: "text", text: String(output) }];
  const lines: StepLine[] = [];
  for (const [k, v] of Object.entries(output)) {
    if (v === undefined || v === null || v === false || v === "") continue;
    if (Array.isArray(v)) {
      const items = strings(v);
      if (items.length) lines.push({ kind: "field", label: humanize(k), value: items.join(" · ") });
    } else if (isObj(v)) {
      const text = compact(v);
      if (text) lines.push({ kind: "field", label: humanize(k), value: text });
    } else lines.push({ kind: "field", label: humanize(k), value: v === true ? "✓" : String(v) });
  }
  return lines;
}

const LADDER: Record<string, StepNote> = { retry: "retry", "other-approach": "otherApproach", "ask-colleague": "askColleague", "ask-user": "askUser" };

/** What the task header already shows; the understand step leaves those out instead of repeating them. */
export interface StepContext {
  title?: string;
  type?: string;
  doneWhen?: string[];
  requiredEvidence?: string[];
}

const same = (a: string[], b: string[] | undefined) => !!b && a.length === b.length && a.every((x, i) => x === b[i]);

export function describeStep(step: string, output: unknown, task: StepContext = {}): StepLine[] {
  const o = isObj(output) ? output : undefined;
  if (!o) return generic(output);

  if (step.startsWith("ladder:")) {
    const note = LADDER[step.slice("ladder:".length)];
    const lines: StepLine[] = note ? [{ kind: "note", note, ...(str(o.colleague) ? { vars: { colleague: str(o.colleague)! } } : {}) }] : [];
    if (str(o.reason)) lines.push({ kind: "text", text: str(o.reason)! });
    return lines.length ? lines : generic(output);
  }

  switch (step) {
    case "understand": {
      if (!str(o.title) && !str(o.type)) break;
      const lines: StepLine[] = [];
      if (str(o.title) && o.title !== task.title) lines.push({ kind: "note", note: "understood", vars: { title: str(o.title)! } });
      if (str(o.type) && o.type !== "general" && o.type !== task.type) lines.push({ kind: "taskType", type: str(o.type)! });
      if (!same(strings(o.doneWhen), task.doneWhen)) lines.push(...list("doneWhen", o.doneWhen));
      if (!same(strings(o.requiredEvidence), task.requiredEvidence)) lines.push(...list("requiredEvidence", o.requiredEvidence));
      if (o.workAlone === true) lines.push({ kind: "note", note: "workAlone" });
      const res = strings(o.resources).map(resourceLabel);
      if (res.length) lines.push({ kind: "list", label: "resources", items: res });
      return lines;
    }
    case "research": {
      if (str(o.blockedOn)) return [{ kind: "note", note: "blocked", vars: { resource: resourceLabel(str(o.blockedOn)!) } }];
      if (o.interrupted === true) return [{ kind: "note", note: "interrupted" }];
      if (o.stopped === true) return [{ kind: "note", note: "stopped" }];
      if (o.unstructured === true) return [{ kind: "note", note: "unstructured" }, ...(str(o.summary) ? [{ kind: "text" as const, text: str(o.summary)! }] : [])];
      if (str(o.goalId) && str(o.status)) {
        const lines: StepLine[] = [{ kind: "note", note: "goalReview", vars: { status: str(o.status)! } }];
        const kpis = Array.isArray(o.kpis) ? o.kpis.filter(isObj).map((k) => `${str(k.name) ?? ""}: ${k.current ?? "—"} / ${k.target ?? "—"}`) : [];
        if (kpis.length) lines.push({ kind: "list", label: "findings", items: kpis });
        return [...lines, ...list("milestones", o.overdueMilestones)];
      }
      if ("findings" in o || "evidence" in o) {
        const ev = evidenceItems(o.evidence);
        return [...list("findings", o.findings), ...(ev.length ? [{ kind: "list" as const, label: "evidence" as const, items: ev }] : [])];
      }
      break;
    }
    case "plan": {
      if (!("plan" in o) && !("summary" in o)) break;
      const lines: StepLine[] = [];
      if (str(o.outcome)) lines.push({ kind: "outcome", outcome: str(o.outcome)! });
      if (str(o.summary)) lines.push({ kind: "text", text: str(o.summary)! });
      lines.push(...list("plan", o.plan));
      const subs = Array.isArray(o.subtasks) ? o.subtasks.filter(isObj).map((s) => str(s.title) ?? str(s.goal) ?? "").filter(Boolean) : [];
      if (subs.length) lines.push({ kind: "list", label: "subtasks", items: subs });
      return lines;
    }
    case "delegate": {
      if (Array.isArray(o.refused)) return list("refused", o.refused);
      if (Array.isArray(o.finished)) {
        const done = o.finished.filter(isObj);
        const ok = done.filter((c) => c.outcome === "succeeded" || c.outcome === "nothing-needed").length;
        return [{ kind: "note", note: "subtasksDone", vars: { count: done.length, ok } }];
      }
      if (Array.isArray(o.subtasks)) return [{ kind: "note", note: "delegated", vars: { count: o.subtasks.length } }];
      break;
    }
    case "verify": {
      if (typeof o.pass !== "boolean") break;
      return o.pass ? [{ kind: "note", note: "verifyPass" }] : [{ kind: "note", note: "verifyFail" }, ...list("missing", o.issues)];
    }
    case "rework":
      return list("issues", o.issues);
    case "report": {
      if (o.cancelled === true) return [{ kind: "note", note: "cancelled" }];
      if (!str(o.outcome) && !str(o.summary)) break;
      const lines: StepLine[] = [];
      if (str(o.outcome)) lines.push({ kind: "outcome", outcome: str(o.outcome)! });
      if (str(o.summary)) lines.push({ kind: "text", text: str(o.summary)! });
      const ev = evidenceItems(o.evidence);
      if (ev.length) lines.push({ kind: "list", label: "evidence", items: ev });
      return lines;
    }
    case "follow-up":
      if (str(o.at)) return [{ kind: "note", note: "followUp", vars: { at: str(o.at)! } }];
      break;
  }
  return generic(output);
}
