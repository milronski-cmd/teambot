import { newId, nowIso, type ModelRef, type ModelRole, type ProviderStatus, type Usage } from "@teambot/contracts";
import type { ChatMessage, GenerateChunk, GenerateRequest, ModelGateway } from "@teambot/contracts";
import { Script, type ScriptInput, type ScriptResponse, type ScriptRule, type ScriptWhen } from "./types.ts";
import { fold, short, textOf, tokens } from "./text.ts";

export interface ModelCallRecord {
  at: string;
  kind: "stream" | "generate" | "embed";
  role?: ModelRole;
  model: string;
  agentId?: string;
  runId?: string;
  tools: string[];
  schemaKeys: string[];
  lastUser: string;
  rule?: string;
  unmatched?: boolean;
  error?: string;
  usage: Usage;
  ms: number;
}

/** A gateway that keeps a log of its calls; both the scripted and the recording gateway implement it. */
export interface LoggedModelGateway extends ModelGateway {
  calls(): ModelCallRecord[];
  unmatched(): string[];
}

// CONTRACT-PROPOSAL: fix the platform tool ids in contracts/tools.ts; these aliases stand in until then.
/**
 * Platform tools have no fixed ids in the contracts yet, so scripts name them by alias ("@delegate")
 * and the scripted model picks whichever matching tool the engine actually offers.
 */
export const TOOL_ALIASES: Record<string, string[]> = {
  delegate: ["delegate_task", "delegate", "assign_task", "create_subtask", "task_delegate"],
  finish: ["task_finish", "finish_task", "complete_task", "task_complete", "finish", "report_result"],
  council: ["council_deliberate", "decision_council", "propose_decision", "decision_propose", "deliberate"],
  change: ["change_propose", "propose_change", "ledger_propose"],
  skillLoad: ["skill_load", "load_skill", "skill_view", "skills_load"],
  skillFeedback: ["skill_feedback"],
  memorySearch: ["memory_search", "recall", "memory_recall"],
  memoryWrite: ["memory_write", "remember", "memory_add"],
  notify: ["notify", "send_notification", "notify_user"],
};

export function toolMatches(ref: string, toolId: string): boolean {
  const last = toolId.split(":").at(-1) ?? toolId;
  if (ref.startsWith("@")) {
    const aliases = TOOL_ALIASES[ref.slice(1)] ?? [ref.slice(1)];
    return aliases.includes(toolId) || aliases.includes(last);
  }
  return toolId === ref || last === ref;
}

// ── Deterministic embeddings ──────────────────────────────────────────────────────────────

const DIMS = 384;

function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Bag-of-concepts vector: words and phrases from the lexicon map to a shared concept dimension
 * (so "zoekvolume" and "search volume" meet), other words to weaker hashed dimensions.
 */
export function conceptEmbed(text: string, concepts: Record<string, string[]>): number[] {
  const v = new Array<number>(DIMS).fill(0);
  let rest = ` ${fold(text).replace(/[^\p{L}\p{N}]+/gu, " ")} `;
  const phrases = Object.entries(concepts)
    .flatMap(([concept, words]) => words.map((w) => ({ concept, w: ` ${fold(w).replace(/[^\p{L}\p{N}]+/gu, " ").trim()} ` })))
    .sort((a, b) => b.w.length - a.w.length);
  for (const { concept, w } of phrases) {
    if (w.trim().length === 0) continue;
    while (rest.includes(w)) {
      v[hash(`c:${concept}`) % DIMS]! += 1;
      rest = rest.replace(w, " ");
    }
  }
  for (const t of tokens(rest)) v[hash(`w:${t}`) % DIMS]! += 0.25;
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return norm === 0 ? v : v.map((x) => x / norm);
}

export function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

// ── Request inspection ────────────────────────────────────────────────────────────────────

function partText(p: ChatMessage["parts"][number]): string {
  switch (p.type) {
    case "text":
      return p.text;
    case "tool-call":
      return `${p.toolId} ${textOf(p.input)}`;
    case "tool-result":
      return `${p.toolId} ${textOf(p.output)}`;
    default:
      return "";
  }
}

export function requestText(req: GenerateRequest): string {
  return [req.system ?? "", ...req.messages.flatMap((m) => m.parts.map(partText))].join("\n");
}

export function lastUserText(req: GenerateRequest): string {
  const m = [...req.messages].reverse().find((x) => x.role === "user" && x.parts.some((p) => p.type === "text"));
  return m ? m.parts.map(partText).join(" ") : "";
}

export function schemaKeys(schema: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(schema)) for (const s of schema) schemaKeys(s, out);
  else if (schema && typeof schema === "object") {
    for (const [k, v] of Object.entries(schema)) {
      if (k === "properties" && v && typeof v === "object") for (const p of Object.keys(v)) out.add(p);
      if (k === "required" && Array.isArray(v)) for (const p of v) if (typeof p === "string") out.add(p);
      schemaKeys(v, out);
    }
  }
  return out;
}

function lastToolResults(req: GenerateRequest): { toolId: string; isError?: boolean }[] {
  const last = req.messages.at(-1);
  if (!last) return [];
  return last.parts.flatMap((p) => (p.type === "tool-result" ? [{ toolId: p.toolId, ...(p.isError === undefined ? {} : { isError: p.isError }) }] : []));
}

const hasAnyToolResult = (req: GenerateRequest): boolean => req.messages.some((m) => m.parts.some((p) => p.type === "tool-result"));

const estimate = (text: string): number => Math.ceil(text.length / 4);

const zeroUsage = (): Usage => ({ inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 });

export type RefResolver = (value: unknown) => unknown;

export interface ScriptedModelDeps {
  script: ScriptInput;
  /** Resolves "@agent:<slug>", "@now-3d" and similar references in rules and responses. */
  resolve?: RefResolver;
}

/**
 * Offline model: answers each request with the first unspent rule whose `when` matches. Rules match on
 * contract-level features (role, agent, response-schema keys, offered tools, last tool result), not on
 * any one engine's prompt wording, so the same script can drive different implementations.
 */
export class ScriptedModelGateway implements LoggedModelGateway {
  readonly script: Script;
  private resolveRef: RefResolver;
  private uses: number[];
  private log: ModelCallRecord[] = [];
  private misses: string[] = [];

  constructor(deps: ScriptedModelDeps) {
    this.script = Script.parse(deps.script);
    this.resolveRef = deps.resolve ?? ((v) => v);
    this.uses = this.script.rules.map(() => 0);
  }

  calls(): ModelCallRecord[] {
    return [...this.log];
  }

  unmatched(): string[] {
    return [...this.misses];
  }

  modelFor(role: ModelRole | undefined): ModelRef {
    const r = role ?? "act";
    return this.script.models[r] ?? (r === "critic" ? "scripted-critic:critic" : `scripted:${r}`);
  }

  private matches(when: ScriptWhen, req: GenerateRequest): boolean {
    if (when.role !== undefined) {
      const roles = Array.isArray(when.role) ? when.role : [when.role];
      if (!req.role || !roles.includes(req.role)) return false;
    }
    if (when.agent !== undefined && req.agentId !== this.resolveRef(when.agent)) return false;
    if (when.text) {
      const all = fold(requestText(req));
      if (!when.text.every((t) => all.includes(fold(t)))) return false;
    }
    if (when.lastUser !== undefined && !fold(lastUserText(req)).includes(fold(when.lastUser))) return false;
    if (when.schemaKeys) {
      const keys = schemaKeys(req.responseSchema);
      if (!when.schemaKeys.every((k) => keys.has(k))) return false;
    }
    if (when.hasTool !== undefined && !(req.tools ?? []).some((t) => toolMatches(when.hasTool!, t.id))) return false;
    if (when.afterTool !== undefined && !lastToolResults(req).some((r) => toolMatches(when.afterTool!, r.toolId))) return false;
    if (when.fresh === true && hasAnyToolResult(req)) return false;
    if (when.plain === true && ((req.tools?.length ?? 0) > 0 || req.responseSchema !== undefined)) return false;
    return true;
  }

  private pick(req: GenerateRequest): { rule?: ScriptRule; index: number } {
    for (let i = 0; i < this.script.rules.length; i++) {
      const rule = this.script.rules[i]!;
      if (rule.times !== 0 && this.uses[i]! >= rule.times) continue;
      if (this.matches(rule.when, req)) {
        this.uses[i]!++;
        return { rule, index: i };
      }
    }
    return { index: -1 };
  }

  private answer(req: GenerateRequest, kind: "stream" | "generate"): { response: ScriptResponse; model: ModelRef; rec: ModelCallRecord } {
    const started = Date.now();
    const { rule, index } = this.pick(req);
    const model = req.model ?? this.modelFor(req.role);
    const rec: ModelCallRecord = {
      at: nowIso(),
      kind,
      ...(req.role ? { role: req.role } : {}),
      model,
      ...(req.agentId ? { agentId: req.agentId } : {}),
      ...(req.runId ? { runId: req.runId } : {}),
      tools: (req.tools ?? []).map((t) => t.id),
      schemaKeys: [...schemaKeys(req.responseSchema)],
      lastUser: short(lastUserText(req), 120),
      usage: zeroUsage(),
      ms: 0,
    };
    let response: ScriptResponse;
    if (!rule) {
      const desc = `no rule for ${kind} role=${req.role ?? "-"} agent=${req.agentId ?? "-"} tools=[${rec.tools.join(",")}] schema=[${rec.schemaKeys.slice(0, 8).join(",")}] last="${short(lastUserText(req), 80)}"`;
      this.misses.push(desc);
      rec.unmatched = true;
      if (this.script.onUnmatched === "error") {
        rec.error = desc;
        this.log.push(rec);
        throw new Error(`ScriptedModel: ${desc}`);
      }
      response = { text: "" };
    } else {
      rec.rule = rule.id ?? `rule#${index}`;
      response = this.resolveRef(rule.respond) as ScriptResponse;
      if (response.toolCalls) {
        response = {
          ...response,
          toolCalls: response.toolCalls.map((c) => ({
            tool: c.tool.startsWith("@") ? ((req.tools ?? []).find((t) => toolMatches(c.tool, t.id))?.id ?? TOOL_ALIASES[c.tool.slice(1)]?.[0] ?? c.tool.slice(1)) : c.tool,
            input: c.input,
          })),
        };
      }
    }
    const out = (response.text ?? "") + (response.json === undefined ? "" : textOf(response.json)) + textOf(response.toolCalls ?? "");
    rec.usage = { ...zeroUsage(), inputTokens: estimate(requestText(req)), outputTokens: estimate(out) };
    rec.ms = Date.now() - started;
    if (response.error) rec.error = response.error;
    this.log.push(rec);
    return { response, model, rec };
  }

  async *stream(req: GenerateRequest): AsyncIterable<GenerateChunk> {
    const { response, model, rec } = this.answer(req, "stream");
    if (response.reasoning) yield { type: "reasoning", delta: response.reasoning };
    if (response.error) throw new Error(response.error);
    const text = response.text ?? (response.json === undefined ? "" : JSON.stringify(response.json));
    if (text) {
      const mid = Math.ceil(text.length / 2);
      yield { type: "text", delta: text.slice(0, mid) };
      if (mid < text.length) yield { type: "text", delta: text.slice(mid) };
    }
    for (const c of response.toolCalls ?? []) yield { type: "tool-call", callId: newId("call"), toolId: c.tool, input: c.input };
    yield { type: "finish", reason: response.finish ?? ((response.toolCalls?.length ?? 0) > 0 ? "tool-calls" : "stop"), usage: rec.usage, model };
  }

  async generate(req: GenerateRequest): Promise<{ text: string; json?: unknown; usage: Usage; model: ModelRef }> {
    const { response, model, rec } = this.answer(req, "generate");
    if (response.error) throw new Error(response.error);
    const text = response.text ?? (response.json === undefined ? "" : JSON.stringify(response.json));
    let json = response.json;
    if (json === undefined && req.responseSchema !== undefined && text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
    }
    return { text, ...(json === undefined ? {} : { json }), usage: rec.usage, model };
  }

  async embed(texts: string[]): Promise<number[][]> {
    this.log.push({ at: nowIso(), kind: "embed", model: this.modelFor("embedding"), tools: [], schemaKeys: [], lastUser: "", usage: zeroUsage(), ms: 0 });
    return texts.map((t) => conceptEmbed(t, this.script.concepts));
  }

  async resolve(role: ModelRole): Promise<ModelRef> {
    return this.modelFor(role);
  }

  async status(): Promise<ProviderStatus[]> {
    return [{ id: "scripted", kind: "local", label: "Scripted eval model", available: true, usageWindows: [] }];
  }
}

/** Live mode: passes every call through to the real gateway and records role, model, usage and errors. */
export class RecordingModelGateway implements LoggedModelGateway {
  private inner: ModelGateway;
  private log: ModelCallRecord[] = [];

  constructor(deps: { inner: ModelGateway }) {
    this.inner = deps.inner;
  }

  calls(): ModelCallRecord[] {
    return [...this.log];
  }

  unmatched(): string[] {
    return [];
  }

  private record(kind: ModelCallRecord["kind"], req: GenerateRequest | undefined, model: string, usage: Usage, started: number, error?: string): void {
    this.log.push({
      at: nowIso(),
      kind,
      ...(req?.role ? { role: req.role } : {}),
      model,
      ...(req?.agentId ? { agentId: req.agentId } : {}),
      ...(req?.runId ? { runId: req.runId } : {}),
      tools: (req?.tools ?? []).map((t) => t.id),
      schemaKeys: req ? [...schemaKeys(req.responseSchema)] : [],
      lastUser: req ? short(lastUserText(req), 120) : "",
      ...(error ? { error } : {}),
      usage,
      ms: Date.now() - started,
    });
  }

  async *stream(req: GenerateRequest): AsyncIterable<GenerateChunk> {
    const started = Date.now();
    let usage = zeroUsage();
    let model: string = req.model ?? req.role ?? "unknown";
    let error: string | undefined;
    try {
      for await (const chunk of this.inner.stream(req)) {
        if (chunk.type === "finish") {
          usage = chunk.usage;
          model = chunk.model;
        }
        yield chunk;
      }
    } catch (err) {
      error = String(err);
      throw err;
    } finally {
      this.record("stream", req, model, usage, started, error);
    }
  }

  async generate(req: GenerateRequest): Promise<{ text: string; json?: unknown; usage: Usage; model: ModelRef }> {
    const started = Date.now();
    try {
      const res = await this.inner.generate(req);
      this.record("generate", req, res.model, res.usage, started);
      return res;
    } catch (err) {
      this.record("generate", req, req.model ?? req.role ?? "unknown", zeroUsage(), started, String(err));
      throw err;
    }
  }

  async embed(texts: string[]): Promise<number[][]> {
    const started = Date.now();
    try {
      const out = await this.inner.embed(texts);
      this.record("embed", undefined, "embedding", zeroUsage(), started);
      return out;
    } catch (err) {
      this.record("embed", undefined, "embedding", zeroUsage(), started, String(err));
      throw err;
    }
  }

  resolve(role: ModelRole): Promise<ModelRef> {
    return this.inner.resolve(role);
  }

  status(): Promise<ProviderStatus[]> {
    return this.inner.status();
  }
}
