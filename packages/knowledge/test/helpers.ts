import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type {
  AgentDefinition,
  AgentRegistry,
  EventBus,
  GenerateRequest,
  JobHandler,
  Login,
  ModelGateway,
  NewEvent,
  Routine,
  Scheduler,
  TeamBotEvent,
  Vault,
  Watcher,
} from "@teambot/contracts";
import { Db } from "@teambot/store";
import { createKnowledgeService, type KnowledgeDeps } from "../src/index.ts";

export const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), "utf8");

export interface Route {
  status?: number;
  body: string;
  contentType?: string;
}

/** Fake fetch: only the listed URLs answer; anything else fails, so tests can never reach the network. */
export function fakeFetch(routes: Record<string, Route | (() => Route)>) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fn = async (input: string, init?: RequestInit): Promise<Response> => {
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    calls.push({ url: input, headers });
    const r = routes[input];
    if (!r) throw new TypeError(`fetch failed: no fixture for ${input}`);
    const route = typeof r === "function" ? r() : r;
    return new Response(route.body, { status: route.status ?? 200, headers: { "content-type": route.contentType ?? "text/plain" } });
  };
  return { fn, calls };
}

export type ModelHandler = (name: string, input: any, req: GenerateRequest) => unknown;

/** Deterministic bag-of-words embedding: texts sharing words get a high cosine. */
export function bowEmbed(text: string, dims = 96): number[] {
  const v = new Array<number>(dims).fill(0);
  for (const w of text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((x) => x.length > 2)) {
    let h = 0;
    for (const c of w) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    v[h % dims]! += 1;
  }
  return v;
}

export function fakeModels(handler: ModelHandler, opts: { embed?: boolean } = {}) {
  const calls: { name: string; input: any; req: GenerateRequest }[] = [];
  const models: ModelGateway = {
    async *stream() {
      throw new Error("not used");
    },
    async generate(req) {
      const name = String((req.responseSchema as { title?: string } | undefined)?.title ?? "");
      const first = req.messages[0]?.parts[0];
      const input = first && first.type === "text" ? JSON.parse(first.text) : undefined;
      calls.push({ name, input, req });
      const json = await handler(name, input, req);
      return { text: JSON.stringify(json), json, usage: { inputTokens: 10, outputTokens: 10, cachedInputTokens: 0, costUsd: 0 }, model: "fake:cheap" };
    },
    async embed(texts) {
      if (!opts.embed) throw new Error("no embedding model");
      return texts.map((t) => bowEmbed(t));
    },
    async resolve() {
      return "fake:cheap";
    },
    async status() {
      return [];
    },
  };
  return { models, calls, named: (n: string) => calls.filter((c) => c.name === n) };
}

export function agent(id: string, role: string, description = "", extra: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id,
    slug: id.replace(/[^a-z0-9-]/g, "-"),
    name: id,
    role,
    description,
    instructions: "",
    isChiefOfStaff: false,
    model: { primary: "fake:cheap", fallback: [], pauseInsteadOfWeakerFallback: false },
    skills: [],
    access: {
      tools: [],
      logins: [],
      folders: [],
      sitesAllowed: [],
      sitesBlocked: [],
      pc: "none",
      mayContact: { agents: ["*"], user: true, external: false },
      policy: { read: "always", write: "ask", publish: "ask", "spend-money": "ask", "message-people": "ask", "system-change": "ask" },
    },
    autonomy: 1,
    budget: {},
    language: "en",
    enabled: true,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...extra,
  };
}

export function fakeAgents(list: AgentDefinition[]): AgentRegistry {
  return {
    list: () => list,
    get: (id) => list.find((a) => a.id === id || a.slug === id),
    upsert: (a) => a,
    remove: () => undefined,
    chiefOfStaff: () => undefined,
    teams: () => [],
    upsertTeam: (t) => t,
    status: (id) => ({ agentId: id, state: "idle", spentTodayUsd: 0 }),
  };
}

export function fakeEvents() {
  const published: NewEvent[] = [];
  const bus: EventBus = {
    publish(e) {
      published.push(e as NewEvent);
      return { ...(e as object), id: "evt_x", seq: published.length, at: new Date().toISOString() } as TeamBotEvent;
    },
    subscribe: () => () => undefined,
    since: () => [],
    lastSeq: () => published.length,
  };
  return { bus, published };
}

export function fakeScheduler() {
  const handlers = new Map<string, JobHandler>();
  const routines = new Map<string, Routine>();
  const scheduler: Scheduler = {
    registerHandler: (kind, h) => void handlers.set(kind, h),
    enqueue: () => {
      throw new Error("not used");
    },
    signal: () => 0,
    routines: () => [...routines.values()],
    upsertRoutine: (r) => (routines.set(r.id, r), r),
    removeRoutine: (id) => void routines.delete(id),
    calendar: () => [],
    start: () => undefined,
    stop: async () => undefined,
  };
  return { scheduler, handlers, routines };
}

export function fakeVault(secrets: Record<string, Record<string, string>>, logins: Login[]): Vault {
  return {
    logins: () => logins,
    upsertLogin: (l) => l,
    setSecret: async () => undefined,
    getSecret: async (id) => secrets[id],
    removeLogin: async () => undefined,
  };
}

export function watcher(w: Partial<Watcher> & Pick<Watcher, "id" | "kind" | "target">): Watcher {
  return { agentIds: [], cron: "0 */6 * * *", enabled: true, ...w };
}

export function clock(startIso = "2026-12-08T18:00:00.000Z") {
  let t = new Date(startIso).getTime();
  return { now: () => new Date(t), advance: (ms: number) => void (t += ms) };
}

/** What a model that finds nothing worth saying answers. */
export const emptyAnswers: ModelHandler = (name) =>
  ({
    knowledge_relevance: { results: [] },
    knowledge_summaries: { items: [] },
    knowledge_confirmations: { pairs: [] },
    knowledge_reflection: { proposals: [] },
    knowledge_forwarded: { verdict: "unsure", reasoning: "Too little to judge.", proposals: [] },
  })[name];

export function setup(over: Partial<KnowledgeDeps> & { handler?: ModelHandler; embed?: boolean; routes?: Record<string, Route | (() => Route)> } = {}) {
  const db = Db.memory();
  const fm = fakeModels(over.handler ?? emptyAnswers, { embed: over.embed ?? false });
  const ff = fakeFetch(over.routes ?? {});
  const c = clock();
  const { handler: _h, embed: _e, routes: _r, ...rest } = over;
  const svc = createKnowledgeService({ db, models: fm.models, fetch: ff.fn, now: c.now, ...rest });
  return { svc, db, model: fm, http: ff, clock: c };
}
