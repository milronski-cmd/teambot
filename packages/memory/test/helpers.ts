import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentDefinition, ToolFailure, type EmbedKind, type GenerateRequest, type ModelGateway, type ModelRole, type ToolContext } from "@teambot/contracts";
import { Db, EventLog } from "@teambot/store";
import { createMemoryService, type MemoryDeps, type TeamBotMemory } from "../src/index.ts";
import { keywords } from "../src/text.ts";

/** Bilingual concept map: a deterministic stand-in for a multilingual embedding model. */
const CONCEPTS: Record<string, string> = {
  warmtepomp: "heatpump", warmtepompen: "heatpump", heatpump: "heatpump", heatpumps: "heatpump",
  kopen: "buy", koop: "buy", buy: "buy", buying: "buy",
  prijs: "price", prijzen: "price", kost: "price", price: "price", prices: "price", kosten: "price", cost: "price", costs: "price",
  zoekvolume: "searchvolume", searchvolume: "searchvolume",
  klant: "customer", klanten: "customer", customer: "customer", customers: "customer", client: "customer", clients: "customer",
  antwoord: "answer", antwoorden: "answer", answer: "answer", answers: "answer", reply: "answer", replies: "answer",
  kort: "short", korte: "short", short: "short", brief: "short", beknopt: "short",
  voorkeur: "prefer", prefers: "prefer", prefer: "prefer", wil: "prefer", wants: "prefer", want: "prefer",
  website: "site", websites: "site", site: "site", sites: "site",
  hosting: "hosting", host: "hosting", gehost: "hosting", hosted: "hosting", hoster: "hosting",
  eigenaar: "owner", owner: "owner", owns: "owner",
  titel: "title", titels: "title", title: "title", titles: "title",
  domein: "domain", domeinen: "domain", domain: "domain", domains: "domain",
  gebruiker: "user", user: "user",
  taal: "language", language: "language", nederlands: "dutch", dutch: "dutch", engels: "english", english: "english",
  hond: "dog", dog: "dog", kat: "cat", cat: "cat",
  woont: "live", lives: "live", live: "live", woonplaats: "live",
  zoekwoord: "keyword", zoekwoorden: "keyword", keyword: "keyword", keywords: "keyword",
  concurrent: "competitor", concurrenten: "competitor", competitor: "competitor", competitors: "competitor",
  doel: "goal", doelen: "goal", goal: "goal", goals: "goal",
  maandelijks: "month", maand: "month", month: "month", monthly: "month", mnd: "month",
  verjaardag: "birthday", birthday: "birthday", jarig: "birthday",
  backlink: "backlink", backlinks: "backlink",
  forum: "forum", forums: "forum", fora: "forum",
  kwartaal: "quarter", quarter: "quarter",
  offerte: "quote", offertes: "quote", quote: "quote", quotes: "quote",
  ontvangen: "receive", receive: "receive",
  kiezen: "choose", gekozen: "choose", choose: "choose", chosen: "choose",
  vakantie: "holiday", holiday: "holiday", vacation: "holiday",
  factuur: "invoice", facturen: "invoice", invoice: "invoice", invoices: "invoice",
  betaling: "payment", betalen: "payment", payment: "payment", pay: "payment",
  rapport: "report", rapportage: "report", rapportages: "report", report: "report", reports: "report",
  wekelijks: "weekly", weekly: "weekly", week: "weekly",
  vrijdag: "friday", friday: "friday", maandag: "monday", monday: "monday",
};

function fnv(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export const DIM = 384;

export function fakeEmbed(text: string): number[] {
  const v = new Array<number>(DIM).fill(0);
  const joined = text.toLowerCase().replace(/heat pumps?/g, "heatpump").replace(/search volume/g, "searchvolume");
  for (const w of keywords(joined)) {
    const concept = CONCEPTS[w];
    const token = concept ? `c:${concept}` : `w:${w.length > 4 && w.endsWith("s") ? w.slice(0, -1) : w}`;
    const h = fnv(token);
    v[h % DIM]! += (h & 0x80000000 ? -1 : 1) * (concept ? 1.5 : 1);
  }
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
}

export type PromptKind = "capture" | "contradiction" | "lessons" | "consolidate" | "other";
export type GenerateHandler = (req: GenerateRequest, kind: PromptKind, input: string) => unknown;

export function promptKind(req: GenerateRequest): PromptKind {
  const s = req.system ?? "";
  if (s.includes("extract durable memories")) return "capture";
  if (s.includes("compare one NEW memory")) return "contradiction";
  if (s.includes("You review episodes")) return "lessons";
  if (s.includes("You tidy up one bounded memory file")) return "consolidate";
  return "other";
}

export interface FakeModels extends ModelGateway {
  calls: GenerateRequest[];
  embedCalls: number;
  /** kind passed to every embed() call, in order. */
  embedKinds: (EmbedKind | undefined)[];
  /** Model the fake reports; change it to simulate switching embedding models. */
  embedModel: string;
}

export function fakeModels(opts: { generate?: GenerateHandler; embed?: "ok" | "fail" | "none" } = {}): FakeModels {
  const m: FakeModels = {
    calls: [],
    embedCalls: 0,
    embedKinds: [],
    embedModel: "fake:embed-a",
    async *stream() {},
    async generate(req) {
      m.calls.push(req);
      const input = req.messages.flatMap((x) => x.parts).map((p) => (p.type === "text" ? p.text : "")).join("\n");
      const json = opts.generate ? opts.generate(req, promptKind(req), input) : {};
      if (json instanceof Error) throw json;
      return { text: JSON.stringify(json), json, usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 }, model: "fake:cheap" };
    },
    async embed(texts, o) {
      m.embedCalls++;
      m.embedKinds.push(o?.kind);
      if (opts.embed === "fail") throw new Error("embedding offline");
      return { vectors: texts.map(fakeEmbed), model: m.embedModel };
    },
    async resolve(role: ModelRole) {
      return `fake:${role}`;
    },
    async status() {
      return [];
    },
  };
  return m;
}

export interface Env {
  db: Db;
  dir: string;
  events: EventLog;
  memory: TeamBotMemory;
  clock: { now: Date };
  cleanup(): void;
}

export function makeEnv(deps: Partial<MemoryDeps> = {}): Env {
  const dir = mkdtempSync(join(tmpdir(), "tb-memory-"));
  process.env.TEAMBOT_HOME = dir;
  const db = deps.db ?? Db.memory();
  const events = new EventLog(db);
  const clock = { now: new Date("2026-12-08T10:00:00.000Z") };
  const memory = createMemoryService({ db, events, memoryDir: join(dir, "memory"), now: () => clock.now, log: () => {}, ...deps });
  let closed = false;
  return {
    db,
    dir,
    events,
    memory,
    clock,
    cleanup() {
      if (closed) return;
      closed = true;
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function agent(over: Partial<AgentDefinition> = {}): AgentDefinition {
  return AgentDefinition.parse({
    id: "agt_seo",
    slug: "seo",
    name: "SEO",
    role: "SEO specialist",
    model: { primary: "ollama:test" },
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...over,
  });
}

export const userSource = (at = "2026-12-08T10:00:00.000Z") => ({ kind: "user" as const, at });
export const agentSource = (at = "2026-12-08T10:00:00.000Z") => ({ kind: "agent" as const, ref: "run:test", at });

export function fact(content: string, over: Record<string, unknown> = {}) {
  return { kind: "fact" as const, scope: { level: "global" as const }, content, source: userSource(), ...over };
}

/** What the ToolGate hands a tool handler (no approvals, no spend, no recorded calls in these tests). */
export function toolCtx(a: AgentDefinition, runId = "run_1"): ToolContext {
  return { agent: a, runId, reportCost: () => {}, lookupCall: () => undefined };
}

export const advance = (env: Env, ms: number) => {
  env.clock.now = new Date(env.clock.now.getTime() + ms);
};

/** A tool call's result as the model gets it: the output, or for a ToolFailure its detail (what the gate passes on). */
export function failureAsData(p: Promise<unknown>): Promise<Record<string, unknown>> {
  return p.then(
    (out) => out as Record<string, unknown>,
    (err: unknown) => {
      if (err instanceof ToolFailure) return err.output as Record<string, unknown>;
      throw err;
    },
  );
}
