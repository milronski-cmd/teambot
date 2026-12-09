import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AgentDefinition, nowIso, type ModelGateway, type NotificationInput, type ToolContext } from "@teambot/contracts";
import { Db, EventLog, removeTree } from "@teambot/store";
import { crc32, deflateRawSync } from "node:zlib";
import { afterAll } from "vitest";
import { stringify } from "yaml";
import { createSkillService } from "../src/index.ts";
import type { SkillServiceDeps } from "../src/index.ts";

/** Words in different languages that a multilingual embedding model would place close together. */
const CONCEPTS: Record<string, string> = {
  zoekwoorden: "keyword", zoekwoord: "keyword", zoektermen: "keyword", keywords: "keyword", keyword: "keyword",
  zoekvolume: "volume", volume: "volume", volumes: "volume",
  domeinnaam: "domain", domeinnamen: "domain", domein: "domain", domain: "domain", domains: "domain",
  weekrapport: "report", rapport: "report", report: "report", summary: "report", samenvatting: "report",
  week: "weekly", weekly: "weekly", wekelijks: "weekly",
  website: "site", site: "site", webshop: "site",
  factuur: "invoice", facturen: "invoice", invoice: "invoice", invoices: "invoice",
  audit: "audit", controle: "audit", seo: "seo",
};
const STOP = new Set("the a an of for with and to in on is are be it this that de het een van voor met en op is zijn te om".split(" "));

function hash(s: string): number {
  let h = 2166136261;
  for (const c of s) h = Math.imul(h ^ c.codePointAt(0)!, 16777619);
  return h >>> 0;
}

export function fakeEmbed(text: string): number[] {
  const v = new Array<number>(4096).fill(0);
  for (const raw of text.toLowerCase().match(/\p{L}+/gu) ?? []) {
    if (STOP.has(raw) || raw.length < 3) continue;
    const concept = CONCEPTS[raw] ?? raw;
    v[hash(concept) % 4096]! += 1;
  }
  return v;
}

export function fakeModels(overrides: Partial<ModelGateway> = {}, model = "local:fake-embed"): ModelGateway & { embedCalls: number; kinds: (string | undefined)[] } {
  const g = {
    embedCalls: 0,
    kinds: [] as (string | undefined)[],
    async embed(texts: string[], opts?: { kind?: string }) {
      g.embedCalls++;
      g.kinds.push(opts?.kind);
      return { vectors: texts.map(fakeEmbed), model };
    },
    async resolve() {
      return model;
    },
    async generate() {
      throw new Error("generate not available in this fake");
    },
    stream() {
      throw new Error("stream not available in this fake");
    },
    async status() {
      return [];
    },
    ...overrides,
  };
  return g as ModelGateway & { embedCalls: number; kinds: (string | undefined)[] };
}

export interface FixtureSkill {
  description: string;
  body: string;
  teambot?: Record<string, unknown>;
  files?: Record<string, string>;
}

export function writeSkill(root: string, id: string, s: FixtureSkill): string {
  const dir = join(root, id);
  mkdirSync(dir, { recursive: true });
  const fm: Record<string, unknown> = { name: id, description: s.description };
  if (s.teambot) fm.metadata = { teambot: s.teambot };
  writeFileSync(join(dir, "SKILL.md"), `---\n${stringify(fm)}---\n\n${s.body}\n`);
  for (const [rel, content] of Object.entries(s.files ?? {})) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  return dir;
}

export const FIXTURES: Record<string, FixtureSkill> = {
  "seo-audit": {
    description: "Audit a website for SEO problems: indexing, crawl errors, ranking pages.",
    body: "# SEO audit\n\nCheck indexing, crawl errors, canonical tags and ranking pages of the site.",
    teambot: {
      requiredForTaskTypes: ["seo-audit"],
      triggers: { should: ["Do an SEO audit of the website", "Doe een seo audit van de webshop"], shouldNot: ["Write an invoice for the customer"] },
    },
    files: { "references/checklist.md": "# Checklist\n\n- canonical tags\n- crawl errors" },
  },
  "keyword-research": {
    description: "Find keywords with search volume and intent for content planning.",
    body: "# Keyword research\n\nCollect keywords, estimate search volume, group by intent.",
    teambot: { requiredForTaskTypes: ["keyword-research"], triggers: { should: ["Find keywords with search volume"], shouldNot: [] } },
  },
  "domain-choice": {
    description: "Choose a domain name: availability, trademark and history checks.",
    body: "# Domain choice\n\nCheck domain availability, trademark conflicts and domain history.",
    teambot: { triggers: { should: ["Which domain should we register"], shouldNot: [] } },
  },
  "weekly-report": {
    description: "Write the weekly report: KPI changes, measured results, decisions needed.",
    body: "# Weekly report\n\nSummarise weekly KPI changes and decisions needed.",
  },
  "invoice-writing": {
    description: "Write and send invoices to customers with correct VAT.",
    body: "# Invoices\n\nCreate the invoice, check VAT, send the invoice to the customer.",
    teambot: { requiresTools: ["accounting_api"] },
  },
};

const made: string[] = [];
afterAll(() => {
  // removeTree: the hardening tests leave link loops, which rmSync on Node 24 (the installed app's runtime) cannot remove.
  for (const dir of made.splice(0)) removeTree(dir, { maxRetries: 10 });
});

/** A temp dir that is removed after the tests of the file that imports this module (each test file gets its own). */
export function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "tb-skills-"));
  made.push(dir);
  return dir;
}

export function setup(opts: { fixtures?: Record<string, FixtureSkill>; models?: ModelGateway | null; deps?: Partial<SkillServiceDeps> } = {}) {
  const home = tempHome();
  const builtinDir = join(home, "builtin");
  mkdirSync(builtinDir, { recursive: true });
  for (const [id, s] of Object.entries(opts.fixtures ?? FIXTURES)) writeSkill(builtinDir, id, s);
  const db = Db.memory();
  let t = Date.parse("2026-12-01T00:00:00.000Z");
  const clock = { advance: (ms: number) => (t += ms), now: () => new Date((t += 1000)) };
  const bus = new EventLog(db, { now: clock.now });
  const notes: NotificationInput[] = [];
  const notifier = { notify: (n: NotificationInput) => void notes.push(n) };
  const models = opts.models === null ? undefined : (opts.models ?? fakeModels());
  const skills = createSkillService({ db, bus, ...(models ? { models } : {}), notifier, home, builtinDir, now: clock.now, locale: "en", ...opts.deps });
  return { skills, db, bus, home, builtinDir, notes, clock, models };
}

export function agent(skills: string[] = [], over: Partial<AgentDefinition> = {}): AgentDefinition {
  return AgentDefinition.parse({ id: "agt_seo", slug: "seo", name: "SEO", role: "SEO specialist", model: { primary: "cli:claude-code" }, skills, createdAt: nowIso(), updatedAt: nowIso(), ...over });
}

/** What the ToolGate hands a tool handler; the skill tools only use agent and runId. */
export function toolCtx(runId: string, a: AgentDefinition = agent()): ToolContext {
  return { agent: a, runId, reportCost: () => {}, lookupCall: () => undefined };
}

export interface ZipEntry {
  data: string | Buffer;
  /** Stored instead of deflated. */
  store?: boolean;
  /** Unix symbolic link entry. */
  symlink?: boolean;
  /** Overrides written into the headers, to build broken archives. */
  crc?: number;
  size?: number;
  flags?: number;
}

/** A minimal ZIP writer for tests (no data descriptors, no ZIP64). */
export function makeZip(entries: Record<string, string | Buffer | ZipEntry>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, raw] of Object.entries(entries)) {
    const e: ZipEntry = typeof raw === "string" || Buffer.isBuffer(raw) ? { data: raw } : raw;
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data);
    const body = e.store ? data : deflateRawSync(data);
    const nameBuf = Buffer.from(name);
    const method = e.store ? 0 : 8;
    const crc = e.crc ?? crc32(data);
    const size = e.size ?? data.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(e.flags ?? 0x800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, body);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(e.symlink ? (3 << 8) | 20 : 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(e.flags ?? 0x800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(e.symlink ? (0o120777 << 16) >>> 0 : 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

/** A fetch fake: routes by exact URL or predicate; records every call with its headers. Unknown URLs give 404. */
export function fakeFetch(routes: [string | ((url: string) => boolean), () => Response][]) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, headers: { ...(init?.headers as Record<string, string> | undefined) } });
    for (const [match, respond] of routes) if (typeof match === "string" ? match === url : match(url)) return respond();
    return new Response("not found", { status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

export const json = (v: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(v), { status, headers });
