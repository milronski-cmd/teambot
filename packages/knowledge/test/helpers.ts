import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type {
  AgentDefinition,
  AgentRegistry,
  CreateSkillInput,
  EventBus,
  GenerateRequest,
  Job,
  JobControl,
  JobHandler,
  Login,
  MemoryDraft,
  MemoryItem,
  MemoryService,
  ModelGateway,
  Routine,
  Scheduler,
  SkillAction,
  SkillMeta,
  SkillService,
  SkillVersionState,
  Vault,
  Watcher,
} from "@teambot/contracts";
import { Db, EventLog } from "@teambot/store";
import { createKnowledgeService, type KnowledgeDeps, type LookupFn } from "../src/index.ts";

export const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), "utf8");

export interface Route {
  status?: number;
  body: string | Uint8Array;
  contentType?: string;
  headers?: Record<string, string>;
}

/** Fake fetch: only the listed URLs answer; anything else fails, so tests can never reach the network. */
export function fakeFetch(routes: Record<string, Route | ((init?: RequestInit) => Route)>) {
  const calls: { url: string; method: string; headers: Record<string, string>; body?: string }[] = [];
  const fn = async (input: string, init?: RequestInit): Promise<Response> => {
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    calls.push({ url: input, method: init?.method ?? "GET", headers, ...(typeof init?.body === "string" ? { body: init.body } : {}) });
    const r = routes[input];
    if (!r) throw new TypeError(`fetch failed: no fixture for ${input}`);
    const route = typeof r === "function" ? r(init) : r;
    return new Response(route.body as BodyInit, { status: route.status ?? 200, headers: { "content-type": route.contentType ?? "text/plain", ...route.headers } });
  };
  return { fn, calls };
}

export const PUBLIC_TEST_ADDRESS = "93.184.215.14";

/** Fake DNS: every host is public unless listed. Tests never resolve real names. */
export function fakeLookup(overrides: Record<string, string> = {}): LookupFn & { calls: string[] } {
  const calls: string[] = [];
  const fn = async (host: string) => {
    calls.push(host);
    const address = overrides[host] ?? PUBLIC_TEST_ADDRESS;
    return [{ address, family: address.includes(":") ? 6 : 4 }];
  };
  return Object.assign(fn, { calls });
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

export function fakeModels(handler: ModelHandler, opts: { embed?: boolean; embedModel?: () => string } = {}) {
  const calls: { name: string; input: any; req: GenerateRequest }[] = [];
  const embeds: { texts: string[]; kind?: string }[] = [];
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
    async embed(texts, o) {
      if (!opts.embed) throw new Error("no embedding model");
      embeds.push({ texts, ...(o?.kind ? { kind: o.kind } : {}) });
      return { vectors: texts.map((t) => bowEmbed(t)), model: opts.embedModel?.() ?? "fake:embed" };
    },
    async resolve() {
      return "fake:cheap";
    },
    async status() {
      return [];
    },
  };
  return { models, calls, embeds, named: (n: string) => calls.filter((c) => c.name === n) };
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
      policy: { read: "always", internal: "always", write: "ask", publish: "ask", "spend-money": "ask", "message-people": "ask", "system-change": "ask" },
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
    templates: () => [],
    installTemplate: () => {
      throw new Error("not used");
    },
    draftAgent: async () => {
      throw new Error("not used");
    },
  };
}

/** The real EventLog (so every published event is validated against the contract), plus a list of what was published. */
export function fakeEvents() {
  const bus: EventBus = new EventLog(Db.memory());
  const published: { type: string; data: unknown }[] = [];
  bus.subscribe((e) => {
    published.push({ type: e.type, data: e.data });
  });
  return { bus, published, of: (type: string) => published.filter((e) => e.type === type) };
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
    getJob: () => undefined,
    jobs: () => [],
    cancel: () => false,
    pause: () => undefined,
    resume: () => undefined,
    routines: () => [...routines.values()],
    upsertRoutine: (r) => (routines.set(r.id, r), r),
    removeRoutine: (id) => void routines.delete(id),
    calendar: () => [],
    handleWebhook: () => ({ matched: 0, jobIds: [] }),
    start: () => undefined,
    stop: async () => undefined,
  };
  return { scheduler, handlers, routines };
}

export function job(kind: string, payload: Record<string, unknown>): Job {
  return {
    id: "job_1",
    queue: "knowledge",
    kind,
    payload,
    status: "running",
    attempts: 1,
    maxAttempts: 3,
    runAt: "2026-12-08T18:00:00.000Z",
    createdAt: "2026-12-08T18:00:00.000Z",
    updatedAt: "2026-12-08T18:00:00.000Z",
  };
}

export const jobControl = (): JobControl => ({
  heartbeat() {},
  signal: new AbortController().signal,
  wait(): never {
    throw new Error("no wait");
  },
  checkpoint() {},
});

export function fakeVault(secrets: Record<string, Record<string, string>>, logins: Login[]): Vault {
  return {
    logins: () => logins,
    upsertLogin: (l) => l,
    setSecret: async () => undefined,
    getSecret: async (id) => secrets[id],
    removeLogin: async () => undefined,
  };
}

export function login(id: string, service: string): Login {
  return { id, label: service, service, kind: "api-key", sites: [], allowedAgentIds: [], concurrency: "parallel", status: "ok", createdAt: "2026-12-01T00:00:00.000Z" };
}

const notUsed = () => {
  throw new Error("not used");
};

/** In-memory MemoryService: write and forget are real, the rest is not used by knowledge. */
export function fakeMemory() {
  const items = new Map<string, MemoryItem>();
  const writes: { draft: MemoryDraft; actor: string }[] = [];
  const forgotten: { id: string; actor: string }[] = [];
  let n = 0;
  const memory: MemoryService = {
    write(draft, actor) {
      writes.push({ draft, actor });
      const item = { ...draft, id: `mem_${++n}`, createdAt: "2026-12-08T18:00:00.000Z", updatedAt: "2026-12-08T18:00:00.000Z" } as MemoryItem;
      items.set(item.id, item);
      return item;
    },
    forget(id, actor) {
      if (!items.delete(id)) throw Object.assign(new Error(`unknown ${id}`), { status: 404, code: "not-found" });
      forgotten.push({ id, actor });
    },
    get: (id) => items.get(id),
    supersede: notUsed,
    search: notUsed,
    contextFor: notUsed,
    captureFromTurn: notUsed,
    journal: notUsed,
    history: notUsed,
    undo: notUsed,
    undoBatch: notUsed,
    dream: notUsed,
  };
  return { memory, items, writes, forgotten };
}

/**
 * Skills service double that behaves like the real one where knowledge depends on it: versions are numbered,
 * proposeVersion runs a new version as shadow (or rejects it) and publishes skill.version, act promote/rollback/archive.
 */
export function fakeSkills(bus: EventBus, initial: Record<string, string>, opts: { verdict?: "shadow" | "rejected" | "proposed" | "silent" } = {}) {
  interface Rec {
    meta: SkillMeta;
    versions: { version: number; body: string; state: SkillVersionState | "active" }[];
  }
  const recs = new Map<string, Rec>();
  const created: { input: CreateSkillInput; actor: string }[] = [];
  const actions: { skillId: string; action: SkillAction }[] = [];
  const meta = (id: string, version: number, status: SkillMeta["status"] = "active"): SkillMeta => ({
    id,
    name: id,
    description: `${id} skill`,
    version: String(version),
    path: `skills/${id}`,
    source: { kind: "builtin" },
    trust: "official",
    requiredForTaskTypes: [],
    requiresTools: [],
    pinned: false,
    status,
    triggers: { should: [], shouldNot: [] },
    updatedAt: "2026-12-01T00:00:00.000Z",
  });
  for (const [id, body] of Object.entries(initial)) recs.set(id, { meta: meta(id, 1), versions: [{ version: 1, body, state: "active" }] });
  const rec = (id: string) => {
    const r = recs.get(id);
    if (!r) throw Object.assign(new Error(`Unknown skill ${id}`), { status: 404, code: "not-found" });
    return r;
  };
  const emit = (skillId: string, version: number, state: SkillVersionState, reason?: string) =>
    bus.publish({ type: "skill.version", data: { skillId, version: String(version), state, ...(reason ? { reason } : {}) } });
  const activeBody = (r: Rec) => r.versions.find((v) => v.state === "active")!.body;

  const skills: SkillService = {
    list: () => [...recs.values()].map((r) => r.meta),
    get: (id) => recs.get(id)?.meta,
    async body(id) {
      return activeBody(rec(id));
    },
    async proposeVersion(id, newBody, rationale) {
      const r = rec(id);
      if (opts.verdict === "silent") return r.meta;
      const version = r.versions.length + 1;
      const state = opts.verdict ?? "shadow";
      r.versions.push({ version, body: newBody, state });
      emit(id, version, state, state === "rejected" ? "trigger evals 3/5 < 4/5" : rationale.slice(0, 20));
      return r.meta;
    },
    async create(input, actor) {
      created.push({ input, actor });
      const id = input.name;
      recs.set(id, { meta: meta(id, 1, "shadow"), versions: [{ version: 1, body: input.body, state: "shadow" }] });
      emit(id, 1, "shadow");
      return { meta: recs.get(id)!.meta, scan: { skillId: id, verdict: "clean", findings: [], scannedAt: "2026-12-08T18:00:00.000Z" } };
    },
    async act(id, action) {
      actions.push({ skillId: id, action });
      const r = rec(id);
      if (action === "promote") {
        const shadow = r.versions.find((v) => v.state === "shadow")!;
        r.versions.forEach((v) => v.state === "active" && (v.state = "restored"));
        shadow.state = "active";
        r.meta = { ...r.meta, version: String(shadow.version), status: "active" };
        emit(id, shadow.version, "promoted");
      } else if (action === "rollback") {
        const current = r.versions.find((v) => v.state === "active")!;
        const previous = r.versions.filter((v) => v.version < current.version).at(-1)!;
        current.state = "rolled-back";
        previous.state = "active";
        r.meta = { ...r.meta, version: String(previous.version) };
        emit(id, current.version, "rolled-back");
        emit(id, previous.version, "restored");
      } else if (action === "archive") {
        r.meta = { ...r.meta, status: "archived" };
      }
      return r.meta;
    },
    offer: notUsed,
    load: notUsed,
    loadsForRun: notUsed,
    assertRequiredLoaded: notUsed,
    feedback: notUsed,
    recordOutcome: notUsed,
    stats: notUsed,
    install: notUsed,
    curate: notUsed,
  };
  return { skills, recs, created, actions, activeBody: (id: string) => activeBody(rec(id)), promote: (id: string) => skills.act(id, "promote") };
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

export function setup(
  over: Partial<KnowledgeDeps> & { handler?: ModelHandler; embed?: boolean; embedModel?: () => string; routes?: Record<string, Route | ((init?: RequestInit) => Route)> } = {},
) {
  const db = Db.memory();
  const fm = fakeModels(over.handler ?? emptyAnswers, { embed: over.embed ?? false, ...(over.embedModel ? { embedModel: over.embedModel } : {}) });
  const ff = fakeFetch(over.routes ?? {});
  const c = clock();
  const { handler: _h, embed: _e, embedModel: _m, routes: _r, ...rest } = over;
  const svc = createKnowledgeService({ db, models: fm.models, fetch: ff.fn, lookup: fakeLookup(), now: c.now, ...rest });
  return { svc, db, model: fm, http: ff, clock: c };
}
