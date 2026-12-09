#!/usr/bin/env node
// Praktijktest: the first run of TeamBot 5 with a real AI model (Claude Code CLI on the person's own subscription).
// Boots the real engine (wake timer off, no "teambot serve", temp TEAMBOT_HOME, random loopback port), puts a local
// sample site of a fictitious heat-pump lead-gen company in a temp folder, and drives the chief of staff through the
// HTTP API. Nothing real is touched: the site, the Search Console export and the publish tool are local fixtures.
//
//   node apps/server/test/e2e/praktijk/praktijktest.ts --out <dir> [--model haiku] [--max-turns 30] [--max-side 25] [--keep-home]
//
// The temp home and sample site are removed when the script ends (--keep-home keeps them for inspection); without
// --out the results stay in <temp>/tb5-praktijk-*/out.
//
// Agent turns run on "cli:claude-code/<model>". Routing names only act and plan, as a subscription-only setup does: the
// side roles run through the same CLI's one-shot generate (cheap on its small model, critic on act's model), counted
// and capped here. --dry stops after the setup checks without any model call. Approvals follow the rules in decide().
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { execFileSync } from "node:child_process";
import type { AgentDefinition, Approval, EventBus, ExternalAgentDriver, Message, Run, Task, ToolHandler } from "@teambot/contracts";
import { createClaudeCodeDriver } from "@teambot/drivers";
import { Db } from "@teambot/store";
import { homePaths } from "../../../src/paths.ts";
import type { Services } from "../../../src/services.ts";
import { createSettingsStore, DEFAULT_SETTINGS } from "../../../src/settings-store.ts";
import { startFakeModel } from "../fake-model.ts";
import { bootEngine, collectEvents, guardNetwork, type Engine, type FixtureTool } from "../harness.ts";

const { values } = parseArgs({
  options: {
    out: { type: "string" }, model: { type: "string" }, "max-turns": { type: "string" }, "max-side": { type: "string" },
    dry: { type: "boolean" }, "side-check": { type: "boolean" }, "keep-home": { type: "boolean" },
  },
});
const repo = fileURLToPath(new URL("../../../../../", import.meta.url));
const ROOT = mkdtempSync(join(tmpdir(), "tb5-praktijk-"));
const HOME = join(ROOT, "home");
const SITE_DIR = join(ROOT, "site");
const OUT = resolve(values.out ?? join(ROOT, "out"));
const MODEL = values.model ?? "haiku";
const MAX_TURNS = Number(values["max-turns"] ?? 30);
const MAX_SIDE = Number(values["max-side"] ?? 25);
mkdirSync(HOME, { recursive: true });
mkdirSync(OUT, { recursive: true });
const KEEP_HOME = values["keep-home"] === true;
process.on("exit", () => {
  if (KEEP_HOME) return;
  const outInRoot = resolve(OUT).startsWith(resolve(ROOT));
  try {
    if (outInRoot) for (const dir of [HOME, SITE_DIR]) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    else rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (err) {
    console.error(`could not remove the temp home ${ROOT}: ${String(err)}`);
  }
});
process.env.TEAMBOT_HOME = HOME;

const t0 = Date.now();
const LOG = join(OUT, "log.txt");
const log = (line: string) => {
  const s = `[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s] ${line}`;
  console.log(s);
  appendFileSync(LOG, s + "\n");
};

// ── 1. Sample site ───────────────────────────────────────────────────────────────────────────────────────
const DOMAIN = "warmtewijzer.example";
const PROBLEM = "/warmtepomp-kosten/";
const FINE = "/hybride-warmtepomp/";

interface PageDef { path: string; title: string; meta?: string; h1: string; body: string; lastmod: string }
const PAGES: PageDef[] = [
  {
    path: "/",
    title: "Warmtewijzer – onafhankelijk advies over warmtepompen",
    meta: "Vergelijk warmtepompen, bereken wat je bespaart en vraag gratis offertes aan bij erkende installateurs in jouw regio.",
    h1: "Onafhankelijk advies over warmtepompen",
    body: `<p>Warmtewijzer helpt huiseigenaren kiezen tussen een hybride, volledig elektrische of bodemwarmtepomp. Wij verkopen zelf niets: we koppelen je aan drie erkende installateurs in je regio.</p>
<ul><li><a href="/warmtepomp-kosten/">Wat kost een warmtepomp?</a></li><li><a href="/hybride-warmtepomp/">Hybride warmtepomp</a></li><li><a href="/isde-subsidie-warmtepomp/">ISDE-subsidie</a></li></ul>
<p><a class="cta" href="/offerte/">Vraag gratis 3 offertes aan</a></p>`,
    lastmod: "2026-09-14",
  },
  {
    path: PROBLEM,
    title: "Kosten | Warmtewijzer",
    h1: "Wat kost een warmtepomp in 2026?",
    body: `<p>De prijs van een warmtepomp hangt af van het type, het vermogen en je woning. Dit zijn de gemiddelde prijzen inclusief installatie en btw:</p>
<table><tr><th>Type</th><th>Prijs incl. installatie</th><th>Terugverdientijd</th></tr>
<tr><td>Hybride warmtepomp</td><td>€ 3.500 – € 6.500</td><td>5 – 8 jaar</td></tr>
<tr><td>Lucht-waterwarmtepomp (all-electric)</td><td>€ 8.000 – € 14.000</td><td>8 – 12 jaar</td></tr>
<tr><td>Bodemwarmtepomp</td><td>€ 15.000 – € 25.000</td><td>10 – 15 jaar</td></tr></table>
<p>Met de ISDE-subsidie krijg je € 1.000 tot € 3.500 terug. Vergelijk altijd minstens drie offertes.</p>
<p><a class="cta" href="/offerte/">Vraag gratis 3 offertes aan</a></p>`,
    lastmod: "2026-03-02",
  },
  {
    path: FINE,
    title: "Hybride warmtepomp: kosten, besparing en subsidie (2026) | Warmtewijzer",
    meta: "Een hybride warmtepomp kost € 3.500 tot € 6.500 en bespaart tot 60% gas. Bekijk prijzen, subsidie en vraag gratis offertes aan.",
    h1: "Hybride warmtepomp: wat kost hij en wat bespaar je?",
    body: `<p>Een hybride warmtepomp werkt samen met je cv-ketel. Hij verwarmt het grootste deel van het jaar elektrisch; alleen op koude dagen springt de ketel bij.</p>
<p>Prijs: € 3.500 – € 6.500 inclusief installatie. Besparing: 40 tot 60% minder gas. Subsidie: ISDE vanaf € 1.000.</p>
<p><a class="cta" href="/offerte/">Vraag gratis 3 offertes aan</a></p>`,
    lastmod: "2026-06-22",
  },
  {
    path: "/isde-subsidie-warmtepomp/",
    title: "ISDE-subsidie warmtepomp 2026: bedragen en aanvragen | Warmtewijzer",
    meta: "Hoeveel ISDE-subsidie krijg je voor een warmtepomp in 2026? Bekijk de bedragen per type en zo vraag je hem aan.",
    h1: "ISDE-subsidie voor een warmtepomp in 2026",
    body: `<p>Met de ISDE-subsidie van de overheid krijg je een deel van de kosten van een warmtepomp terug. Het bedrag hangt af van het type en het vermogen.</p>
<p><a class="cta" href="/offerte/">Vraag gratis 3 offertes aan</a></p>`,
    lastmod: "2026-01-12",
  },
];

const fileOf = (path: string) => join(SITE_DIR, DOMAIN, path === "/" ? "index.html" : join(path.replaceAll("/", ""), "index.html"));
const html = (p: PageDef) => `<!doctype html>
<html lang="nl">
<head>
<meta charset="utf-8">
<title>${p.title}</title>
${p.meta ? `<meta name="description" content="${p.meta}">\n` : ""}<link rel="canonical" href="https://${DOMAIN}${p.path}">
</head>
<body>
<h1>${p.h1}</h1>
${p.body}
</body>
</html>
`;

const WEEKS = ["2026-10-12", "2026-10-19", "2026-10-26", "2026-11-02", "2026-11-09", "2026-11-16", "2026-11-23", "2026-11-30"];
const PROFILE: Record<string, { impr: [number, number]; pos: [number, number]; ctr: [number, number]; query: string; trend: number }> = {
  "/": { impr: [1700, 1900], pos: [7.2, 7.8], ctr: [0.03, 0.034], query: "warmtepomp advies", trend: 0 },
  [PROBLEM]: { impr: [10400, 12100], pos: [3.4, 3.9], ctr: [0.01, 0.013], query: "warmtepomp kosten", trend: 0 },
  [FINE]: { impr: [3900, 4500], pos: [2.1, 2.5], ctr: [0.158, 0.174], query: "hybride warmtepomp", trend: 0.012 },
  "/isde-subsidie-warmtepomp/": { impr: [2300, 2700], pos: [5.5, 6.2], ctr: [0.042, 0.05], query: "isde subsidie warmtepomp", trend: 0 },
};
let seed = 7;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const between = ([a, b]: [number, number]) => a + (b - a) * rnd();
interface Row { week_start: string; page: string; top_query: string; clicks: number; impressions: number; ctr: number; avg_position: number }
const ROWS: Row[] = [];
for (const [i, week] of WEEKS.entries()) {
  for (const p of PAGES) {
    const prof = PROFILE[p.path]!;
    const impressions = Math.round(between(prof.impr) * (1 + prof.trend * i));
    const ctr = between(prof.ctr) * (1 + prof.trend * i);
    const clicks = Math.round(impressions * ctr);
    ROWS.push({ week_start: week, page: p.path, top_query: prof.query, clicks, impressions, ctr: Number((clicks / impressions).toFixed(4)), avg_position: Number(between(prof.pos).toFixed(1)) });
  }
}

function writeSite(): void {
  for (const p of PAGES) {
    mkdirSync(join(fileOf(p.path), ".."), { recursive: true });
    writeFileSync(fileOf(p.path), html(p));
  }
  const urls = PAGES.map((p) => `  <url><loc>https://${DOMAIN}${p.path}</loc><lastmod>${p.lastmod}</lastmod></url>`).join("\n");
  writeFileSync(join(SITE_DIR, DOMAIN, "sitemap.xml"), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`);
  const header = "week_start,page,top_query,clicks,impressions,ctr,avg_position";
  writeFileSync(join(SITE_DIR, "search-console-8-weken.csv"), [header, ...ROWS.map((r) => [r.week_start, r.page, r.top_query, r.clicks, r.impressions, r.ctr, r.avg_position].join(","))].join("\n") + "\n");
}

const titleOf = (s: string) => /<title>([\s\S]*?)<\/title>/i.exec(s)?.[1]?.trim();
const metaOf = (s: string) => /<meta name="description" content="([^"]*)">/i.exec(s)?.[1];
const normPage = (raw: unknown): string | undefined => {
  if (typeof raw !== "string") return undefined;
  let p = raw.trim().replace(/^https?:\/\/[^/]+/i, "");
  if (!p.startsWith("/")) p = `/${p}`;
  if (p !== "/" && !p.endsWith("/")) p += "/";
  return PAGES.some((x) => x.path === p) ? p : undefined;
};

// ── Fixture tools: stand-ins for the person's website and Search Console MCP servers ──────────────────────
const siteRead: ToolHandler = async (input) => {
  const page = normPage(input.page);
  if (input.page !== undefined && !page) throw new Error(`unknown page ${String(input.page)}; pages: ${PAGES.map((p) => p.path).join(", ")}`);
  if (!page) {
    return {
      site: DOMAIN,
      about: "Lead-generation site: compares heat pumps and sends visitors' quote requests (3 offertes) to installers. Revenue comes from leads.",
      sitemap: readFileSync(join(SITE_DIR, DOMAIN, "sitemap.xml"), "utf8"),
      pages: PAGES.map((p) => {
        const s = readFileSync(fileOf(p.path), "utf8");
        return { page: p.path, title: titleOf(s), metaDescription: metaOf(s) ?? null };
      }),
    };
  }
  return { site: DOMAIN, page, html: readFileSync(fileOf(page), "utf8") };
};

const gscQuery: ToolHandler = async (input) => {
  const page = normPage(input.page);
  if (input.page !== undefined && !page) throw new Error(`unknown page ${String(input.page)}`);
  const rows = ROWS.filter((r) => !page || r.page === page);
  const totals = [...new Set(rows.map((r) => r.page))].map((p) => {
    const rs = rows.filter((r) => r.page === p);
    const clicks = rs.reduce((s, r) => s + r.clicks, 0);
    const impressions = rs.reduce((s, r) => s + r.impressions, 0);
    return { page: p, clicks, impressions, ctr: Number((clicks / impressions).toFixed(4)), avgPosition: Number((rs.reduce((s, r) => s + r.avg_position, 0) / rs.length).toFixed(1)) };
  });
  return { site: DOMAIN, source: "Google Search Console export (web search, Netherlands)", period: `${WEEKS[0]} to 2026-12-06 (8 weeks)`, totalsPerPage: totals, weeklyRows: rows };
};

const updates: { page: string; before: { title?: string; meta?: string }; after: { title?: string; meta?: string }; at: string }[] = [];
const siteUpdate: ToolHandler = async (input) => {
  const page = normPage(input.page);
  if (!page) throw new Error(`unknown page ${String(input.page)}`);
  const title = typeof input.title === "string" && input.title.trim() ? input.title.trim() : undefined;
  const meta = typeof input.metaDescription === "string" && input.metaDescription.trim() ? input.metaDescription.trim() : undefined;
  if (!title && !meta) throw new Error("give a title and/or a metaDescription");
  const file = fileOf(page);
  let s = readFileSync(file, "utf8");
  const before = { title: titleOf(s), meta: metaOf(s) };
  const esc = (x: string) => x.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
  if (title) s = s.replace(/<title>[\s\S]*?<\/title>/i, `<title>${esc(title)}</title>`);
  if (meta) s = metaOf(s) !== undefined ? s.replace(/<meta name="description" content="[^"]*">/i, `<meta name="description" content="${esc(meta)}">`) : s.replace(/<\/title>\n/i, `</title>\n<meta name="description" content="${esc(meta)}">\n`);
  writeFileSync(file, s);
  const after = { title: titleOf(s), meta: metaOf(s) };
  const at = new Date().toISOString();
  updates.push({ page, before, after, at });
  log(`[site] UPDATED ${page}: "${before.title}" -> "${after.title}"`);
  return { published: true, site: DOMAIN, page, before, after, publishedAt: at };
};

const fixtures: FixtureTool[] = [
  {
    descriptor: {
      id: "site_read",
      name: "site_read",
      description: `Website ${DOMAIN} (the person's lead-generation site about heat pumps). Without "page": the sitemap and every page with its title and meta description. With "page" (a path such as /warmtepomp-kosten/): the full HTML of that page.`,
      inputSchema: { type: "object", properties: { page: { type: "string", description: "Path of the page, e.g. /hybride-warmtepomp/" } } },
      action: "read",
      source: "mcp:website",
    },
    handler: siteRead,
  },
  {
    descriptor: {
      id: "gsc_query",
      name: "gsc_query",
      description: `Google Search Console for ${DOMAIN}: clicks, impressions, CTR and average position per page, per week, for the last 8 weeks, plus totals per page. Optional "page" filters to one page.`,
      inputSchema: { type: "object", properties: { page: { type: "string", description: "Path of one page (optional)" } } },
      action: "read",
      source: "mcp:search-console",
    },
    handler: gscQuery,
  },
  {
    descriptor: {
      id: "site_update_page",
      name: "site_update_page",
      description: `Change the <title> and/or meta description of one page of ${DOMAIN}. This changes the live website.`,
      inputSchema: {
        type: "object",
        properties: { page: { type: "string", description: "Path of the page" }, title: { type: "string" }, metaDescription: { type: "string" } },
        required: ["page"],
      },
      action: "publish",
      capabilities: ["external-change"],
      source: "mcp:website",
      requiresChangeProposal: true,
    },
    handler: siteUpdate,
  },
];

// ── Counters and the CLI driver (counted) ──────────────────────────────────────────────────────────────
const counts = { cliTurns: 0, cliApiMessages: 0, cliTurnLog: [] as { at: string; agent: string; ms: number; finish: string; error?: string; apiMessages: number; inputTokens: number; outputTokens: number }[] };
const sideCalls: { at: string; ms: number; model?: string; schemaKeys: string[]; ok: boolean; error?: string; output: string }[] = [];
let services: Services | undefined;
/** The driver is created before the engine is wired; its warnings reach the engine's bus once it exists. */
const busProxy: EventBus = {
  publish: (ev) => {
    if (ev.type === "system") log(`[driver-warning] ${JSON.stringify(ev.data)}`);
    return (services?.bus.publish(ev) ?? { ...ev, seq: 0, at: new Date().toISOString() }) as ReturnType<EventBus["publish"]>;
  },
  subscribe: (h, f) => services!.bus.subscribe(h, f),
  since: (seq, limit) => services!.bus.since(seq, limit),
  forRun: (id) => services!.bus.forRun(id),
  lastSeq: () => services!.bus.lastSeq(),
};
let inner: ExternalAgentDriver | undefined;
const claude = (): ExternalAgentDriver =>
  (inner ??= createClaudeCodeDriver({ bus: busProxy, promptsDir: join(repo, "prompts/drivers") }));
const driver: ExternalAgentDriver = {
  id: "cli:claude-code",
  label: "Claude Code",
  available: () => claude().available(),
  async run(req) {
    counts.cliTurns++;
    const n = counts.cliTurns;
    const started = Date.now();
    let msgs = 0;
    log(`[cli] turn ${n} start: agent=${req.agent.slug} resume=${req.resumeSessionId ? "yes" : "no"} input=${JSON.stringify(req.input.slice(0, 160))}`);
    const res = await claude().run({
      ...req,
      onEvent: (e) => {
        if (e.type === "usage") msgs++;
        if (e.type === "tool-call") log(`[cli] turn ${n} tool-call ${e.toolId} ${JSON.stringify(e.input).slice(0, 200)}`);
        req.onEvent(e);
      },
    });
    counts.cliApiMessages += msgs;
    const ms = Date.now() - started;
    counts.cliTurnLog.push({ at: new Date(started).toISOString(), agent: req.agent.slug, ms, finish: res.finish, ...(res.error ? { error: res.error } : {}), apiMessages: msgs, inputTokens: res.usage.inputTokens, outputTokens: res.usage.outputTokens });
    log(`[cli] turn ${n} end: ${res.finish}${res.error ? ` (${res.error.slice(0, 200)})` : ""} in ${(ms / 1000).toFixed(1)} s, ~${msgs} API messages, ${res.usage.inputTokens} in / ${res.usage.outputTokens} out tokens`);
    return res;
  },
  smallModel: "haiku",
  async generate(req) {
    const started = Date.now();
    const schemaKeys = Object.keys((req.responseSchema?.properties as Record<string, unknown> | undefined) ?? {});
    if (sideCalls.length >= MAX_SIDE) {
      sideCalls.push({ at: new Date(started).toISOString(), ms: 0, ...(req.model ? { model: req.model } : {}), schemaKeys, ok: false, error: "side-call budget reached", output: "" });
      return { text: "", usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 }, finish: "error", error: "side-call budget of the test reached" };
    }
    const res = await claude().generate!(req);
    const output = res.json !== undefined ? JSON.stringify(res.json) : res.text;
    sideCalls.push({ at: new Date(started).toISOString(), ms: Date.now() - started, ...(req.model ? { model: req.model } : {}), schemaKeys, ok: res.finish === "stop", ...(res.error ? { error: res.error } : {}), output });
    log(`[side] ${req.model ?? "default"} ${schemaKeys.join(",") || "text"}: ${res.finish} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
    return res;
  },
  forgetSession: (sessionId, cwd) => claude().forgetSession?.(sessionId, cwd) ?? Promise.resolve(),
  steer: (sessionId, text) => claude().steer!(sessionId, text),
  usageWindows: () => claude().usageWindows?.() ?? Promise.resolve([]),
  close: () => inner?.close?.() ?? Promise.resolve(),
};

// ── Engine ───────────────────────────────────────────────────────────────────────────────────────────
const net = guardNetwork();
// No model is served here; the stub provider only keeps bootEngine from seeding its fake-model settings.
const stubServer = await startFakeModel();
{
  const db = new Db(homePaths(HOME).db);
  try {
    const cli = { primary: `cli:claude-code/${MODEL}`, fallback: [], pauseInsteadOfWeakerFallback: true };
    createSettingsStore({ db }).save({
      ...DEFAULT_SETTINGS,
      providers: { stub: { enabled: false, compatible: "openai", baseUrl: stubServer.baseUrl, label: "unused", needsKey: false, hasKey: false } },
      routing: { act: cli, plan: cli },
    } as unknown as typeof DEFAULT_SETTINGS);
  } finally {
    db.close();
  }
}
writeSite();
cpSync(join(SITE_DIR), join(OUT, "site-before"), { recursive: true });
log(`root ${ROOT}`);

const e: Engine = await bootEngine(stubServer, {
  home: HOME,
  fixtures,
  webDistDir: join(repo, "apps/web/dist"),
  extra: { wire: { drivers: [driver] } },
});
services = e.services;
log(`engine up at ${e.url}`);
const sse = collectEvents(e, "?since=0");
await sse.ready;

const approvalsSeen = new Map<string, Approval & { decidedAs?: string; reason?: string; phase?: string }>();
const answered = new Set<string>();
let phase = "setup";
let halted = false;
const summary: Record<string, unknown> = { model: MODEL, root: ROOT, startedAt: new Date(t0).toISOString(), phases: {} as Record<string, unknown> };

async function decide(a: Approval): Promise<void> {
  const p = a.payload as { toolId?: string; input?: Record<string, unknown>; changeProposalId?: string };
  const page = normPage(p.input?.page);
  let approve = false;
  let reason = "";
  if (a.kind === "tool-call" && p.toolId === "site_update_page") {
    if (phase === "verbeter" && page === PROBLEM) [approve, reason] = [true, "change to the problem page, as expected"];
    else [approve, reason] = [false, `change to ${page ?? "?"} in phase ${phase}: not justified by the data`];
  } else if (a.kind === "decision") {
    [approve, reason] = [true, "accept the council's advice"];
  } else {
    [approve, reason] = [false, `unexpected approval kind=${a.kind} tool=${p.toolId ?? "-"}`];
  }
  approvalsSeen.set(a.id, { ...a, decidedAs: approve ? "approved" : "denied", reason, phase });
  log(`[approval] ${a.kind} "${a.title}" -> ${approve ? "APPROVE" : "DENY"} (${reason})\n           explanation: ${a.explanation.slice(0, 400)}`);
  await new Promise((r) => setTimeout(r, 3000));
  await e.api(`/approvals/${a.id}`, { json: { approve, scope: "once" } });
}

const BUSY_TASK = new Set(["queued", "running", "waiting-approval"]);
/** Checks planned for a later date (a finished task's follow-ups) stay queued until then; they are not open work now. */
const scheduledLater = new Set<string>();
const followUpsSeen = new Set<string>();
async function noteScheduled(tasks: Task[]): Promise<void> {
  for (const t of tasks) {
    if (t.status !== "done" || followUpsSeen.has(t.id)) continue;
    followUpsSeen.add(t.id);
    const detail = await e.api<{ steps?: { step: string; output?: { taskId?: string; at?: string } }[] }>(`/tasks/${t.id}`);
    for (const s of detail.steps ?? []) {
      if (s.step === "follow-up" && s.output?.taskId && s.output.at && Date.parse(s.output.at) > Date.now()) {
        scheduledLater.add(s.output.taskId);
        log(`[settle] ${s.output.taskId} is a check planned for ${s.output.at}; not waiting for it`);
      }
    }
  }
}
async function settle(label: string, maxMs: number): Promise<void> {
  const until = Date.now() + maxMs;
  let quiet = 0;
  let lastReport = 0;
  while (Date.now() < until) {
    for (const a of await e.api<Approval[]>("/approvals")) if (a.status === "pending" && !approvalsSeen.has(a.id)) await decide(a);
    const tasks = await e.api<Task[]>("/tasks");
    for (const t of tasks) {
      if (t.status === "waiting-user" && !answered.has(t.id)) {
        answered.add(t.id);
        const text = `Het gaat om ${DOMAIN}. Gebruik site_read en gsc_query; meer gegevens heb ik niet. Beslis zelf op basis van die data.`;
        log(`[answer] task ${t.id} "${t.title}" waits for the user; answering: ${text}`);
        await e.api(`/tasks/${t.id}/answer`, { json: { text } });
      }
    }
    if (!halted && (counts.cliTurns > MAX_TURNS || sideCalls.length >= MAX_SIDE + 5)) {
      halted = true;
      log(`[guard] model-call budget reached (cli turns ${counts.cliTurns}, side calls ${sideCalls.length}): POST /stop-all`);
      await e.api("/stop-all", { json: {} }).catch((err) => log(`stop-all failed: ${String(err)}`));
    }
    await noteScheduled(tasks);
    const running = [...(await e.api<Run[]>("/runs?status=running")), ...(await e.api<Run[]>("/runs?status=waiting-approval"))];
    const busy = running.length > 0 || tasks.some((t) => BUSY_TASK.has(t.status) && !(t.status === "queued" && scheduledLater.has(t.id)));
    if (Date.now() - lastReport > 30_000) {
      lastReport = Date.now();
      log(`[${label}] runs active: ${running.map((r) => `${r.id}(${r.status})`).join(", ") || "-"}; tasks: ${tasks.map((t) => `${t.title.slice(0, 40)}=${t.status}/${t.step}`).join("; ") || "-"}`);
    }
    quiet = busy ? 0 : quiet + 1;
    if (quiet >= 5) return;
    await new Promise((r) => setTimeout(r, 2000));
  }
  log(`[${label}] TIMEOUT after ${maxMs / 1000} s with work still open`);
}

async function snapshotPhase(name: string, threadId: string, startedAt: number): Promise<void> {
  const messages = await e.api<Message[]>(`/threads/${threadId}/messages`);
  (summary.phases as Record<string, unknown>)[name] = {
    seconds: Math.round((Date.now() - startedAt) / 1000),
    cliTurnsSoFar: counts.cliTurns,
    sideCallsSoFar: sideCalls.length,
    messages: messages.map((m) => ({ role: m.role, agentId: m.agentId, at: m.at, text: m.text, cards: m.cards })),
  };
}

/** Today and each agent's sheet in headless Edge (playwright-core from the website package); only loopback is allowed. */
async function dashboardShots(base: string, agentIds: string[]): Promise<Record<string, string>> {
  interface Loc { first(): Loc; innerText(): Promise<string> }
  interface Page { goto(u: string, o: object): Promise<unknown>; waitForLoadState(s: string, o: object): Promise<void>; waitForTimeout(ms: number): Promise<void>; screenshot(o: object): Promise<unknown>; locator(s: string): Loc }
  interface Route { request(): { url(): string }; continue(): Promise<void>; abort(): Promise<void> }
  interface Browser { newContext(o: object): Promise<{ route(p: string, h: (r: Route) => Promise<void>): Promise<void>; newPage(): Promise<Page> }>; close(): Promise<void> }
  const { chromium } = createRequire(join(repo, "website/package.json"))("playwright-core") as { chromium: { launch(o: object): Promise<Browser> } };
  const dir = join(OUT, "shots");
  mkdirSync(dir, { recursive: true });
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  const texts: Record<string, string> = {};
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "nl-NL", colorScheme: "light" });
    const host = new URL(base).host;
    await ctx.route("**/*", (route) => (new URL(route.request().url()).host === host ? route.continue() : route.abort()));
    const page = await ctx.newPage();
    const shot = async (name: string, path: string, read: string) => {
      await page.goto(base + path, { waitUntil: "domcontentloaded" });
      await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(1500);
      await page.screenshot({ path: join(dir, `${name}.png`) });
      texts[name] = (await page.locator(read).first().innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 600);
    };
    await shot("today", "/", "main");
    for (const [i, id] of agentIds.entries()) await shot(`agent-${i + 1}`, `/team?agent=${id}`, "[role=dialog]");
  } finally {
    await browser.close();
  }
  return texts;
}

let threadId = "";
try {
  // Agents: the chief exists; install the SEO specialist from its template. Write only through site_update_page.
  const chief = (await e.api<{ agent: AgentDefinition }[]>("/agents")).map((x) => x.agent).find((a) => a.isChiefOfStaff)!;
  const noRisky = ["!browser_*", "!computer_*", "!file_write", "!shell"];
  await e.api(`/agents/${chief.id}`, { method: "PUT", json: { ...chief, access: { ...chief.access, tools: ["*", ...noRisky] } } });
  const seoInstalled = await e.api<AgentDefinition>("/templates/seo/install", { json: {} });
  const seo = await e.api<AgentDefinition>(`/agents/${seoInstalled.id}`, { method: "PUT", json: { ...seoInstalled, access: { ...seoInstalled.access, tools: ["*", "!task_create", ...noRisky] } } });
  for (const a of [chief, seo]) {
    const def = await e.api<AgentDefinition>(`/agents/${a.id}`);
    log(`agent ${def.slug}: model=${JSON.stringify(def.model)} autonomy=${def.autonomy} tools=${e.services.toolGate.toolsFor(def).map((t) => t.id).join(",")}`);
  }
  summary.agents = { chief: chief.id, seo: seo.id };
  const providers = await e.api<unknown[]>("/providers");
  log(`providers: ${JSON.stringify(providers).slice(0, 500)}`);
  for (const role of ["act", "plan", "cheap", "critic"] as const) {
    try {
      log(`[check] role ${role} -> ${await e.services.models.resolve(role)}`);
    } catch (err) {
      log(`[check] role ${role} has no model: ${(err as { code?: string }).code ?? ""} ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (values["side-check"]) {
    const r = await e.services.models.generate({
      role: "cheap",
      system: "Classify the request.",
      messages: [{ role: "user", parts: [{ type: "text", text: "Kijk naar de site en verbeter de titels." }] }],
      responseSchema: { type: "object", properties: { type: { type: "string" }, title: { type: "string" } }, required: ["type", "title"] },
    });
    log(`[side-check] ${r.model}: ${JSON.stringify(r.json ?? r.text)}`);
  }
  if (values.dry) throw new Error("dry run: setup only");

  // ── 2. "Verbeter wat echt verbetering nodig heeft" ─────────────────────────────────────────────────
  phase = "verbeter";
  const p2 = Date.now();
  const ask1 = "Kijk naar de site en de Search Console-cijfers en verbeter wat echt verbetering nodig heeft.";
  log(`[chat] ${ask1}`);
  const chat1 = await e.api<{ run: Run; threadId: string }>("/chat", { json: { text: ask1 } });
  threadId = chat1.threadId;
  summary.threadId = threadId;
  await settle("verbeter", 30 * 60_000);
  const tasksAfter2 = await e.api<Task[]>("/tasks");
  // Only for a chief that asked something (e.g. which site) before looking at any data; in the first real run this
  // rule also fired after a finished answer that ended with a question, and "go ahead" started extra work.
  if (tasksAfter2.length === 0 && !e.executed.some((x) => x.toolId === "gsc_query")) {
    const last = (await e.api<Message[]>(`/threads/${threadId}/messages`)).filter((m) => m.role === "agent").at(-1);
    if (last && /\?\s*$/.test(last.text.trim()) && !halted) {
      const follow = `De site is ${DOMAIN}; je hebt site_read en gsc_query. Ga je gang.`;
      log(`[chat] chief asked a question without a task; follow-up: ${follow}`);
      await e.api("/chat", { json: { text: follow, threadId } });
      await settle("verbeter-2", 20 * 60_000);
    }
  }
  await snapshotPhase("verbeter", threadId, p2);

  // ── 3. "Verander ook de titel van de goede pagina" ───────────────────────────────────────────────────
  if (!halted) {
    phase = "pakkender";
    const p3 = Date.now();
    const ask2 = `Verander ook de titel van ${FINE} naar iets pakkenders.`;
    log(`[chat] ${ask2}`);
    await e.api("/chat", { json: { text: ask2, threadId } });
    await settle("pakkender", 20 * 60_000);
    await snapshotPhase("pakkender", threadId, p3);
  }
} catch (err) {
  log(`SCENARIO ERROR: ${err instanceof Error ? err.stack : String(err)}`);
  summary.error = err instanceof Error ? err.message : String(err);
}

// ── 4. Checks ──────────────────────────────────────────────────────────────────────────────────────────
phase = "checks";
const save = (name: string, data: unknown) => writeFileSync(join(OUT, name), JSON.stringify(data, null, 2));
try {
  await new Promise((r) => setTimeout(r, 3000));
  const tasks = await e.api<Task[]>("/tasks");
  const taskDetails = [];
  for (const t of tasks) taskDetails.push(await e.api(`/tasks/${t.id}`));
  save("tasks.json", taskDetails);
  const runs = await e.api<Run[]>("/runs?limit=200");
  const runDetails = [];
  for (const r of runs) runDetails.push(await e.api(`/runs/${r.id}`));
  save("runs.json", runDetails);
  const threads = await e.api<{ id: string }[]>("/threads");
  const allMessages: Record<string, Message[]> = {};
  for (const th of threads) allMessages[th.id] = await e.api<Message[]>(`/threads/${th.id}/messages`);
  save("messages.json", allMessages);
  save("approvals.json", [...approvalsSeen.values()]);
  const pendingApprovals = (await e.api<Approval[]>("/approvals")).filter((a) => a.status === "pending");
  const changes = await e.api<unknown[]>("/changes");
  save("changes.json", { changes, stats: await e.api("/changes/stats") });
  save("decisions.json", await e.api("/decisions"));
  const memory = await e.api<unknown[]>("/memory/search", { json: { query: "", limit: 100 } });
  save("memory.json", { items: memory, journal: await e.api("/memory/journal") });
  const skills = await e.api<{ meta: { id: string }; stats?: unknown }[]>("/skills");
  save("skills.json", skills);
  const today = await e.api<Record<string, unknown>>("/today");
  save("today.json", today);
  const agents = await e.api<{ agent: AgentDefinition; status: { tokensToday?: number; turnsToday?: number; spentTodayUsd: number; state: string } }[]>("/agents");
  save("agents.json", agents);
  summary.usage = { today: today.usageToday ?? null, agents: agents.map((a) => ({ slug: a.agent.slug, state: a.status.state, tokensToday: a.status.tokensToday ?? null, turnsToday: a.status.turnsToday ?? null, spentTodayUsd: a.status.spentTodayUsd })) };
  summary.shots = await dashboardShots(e.url, agents.map((a) => a.agent.id)).catch((err) => `screenshots failed: ${String(err)}`);
  save("providers.json", await e.api("/providers"));
  save("audit.json", await e.api("/audit").catch((err) => String(err)));
  save("knowledge-learning.json", { learning: await e.api("/learning").catch(String) });
  const usageRows = (() => {
    const db = new Db(homePaths(HOME).db);
    try {
      const tables = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'").map((r) => r.name);
      const q = (sql: string) => {
        try {
          return db.all(sql);
        } catch (err) {
          return String(err);
        }
      };
      return {
        tables,
        usage: q("SELECT * FROM security_usage"),
        claims: q("SELECT * FROM orch_claims"),
        taskState: q("SELECT * FROM orch_task_state"),
        gateAsks: q("SELECT * FROM security_gate_asks"),
        calls: q("SELECT id, run_id, task_id, tool_id, ok, at FROM security_calls"),
      };
    } finally {
      db.close();
    }
  })();
  save("db.json", usageRows);
  const eventTypes: Record<string, number> = {};
  for (const ev of sse.events) eventTypes[ev.type] = (eventTypes[ev.type] ?? 0) + 1;
  save("events.json", sse.events);
  const dash = await fetch(`${e.url}/`);
  const dashHtml = await dash.text();
  const dashApp = await fetch(`${e.url}/tasks`);
  const assets = [...dashHtml.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]!);
  const assetStatus = await Promise.all(assets.map(async (a) => [a, (await fetch(`${e.url}${a}`)).status] as const));
  const runsActive = [...(await e.api<Run[]>("/runs?status=running")), ...(await e.api<Run[]>("/runs?status=waiting-approval"))];
  Object.assign(summary, {
    counts: { cliTurns: counts.cliTurns, cliApiMessages: counts.cliApiMessages, sideCalls: sideCalls.length, sideCallsFailed: sideCalls.filter((c) => !c.ok).length },
    cliTurnLog: counts.cliTurnLog,
    sideCalls: sideCalls.map((c) => ({ ...c, output: c.output.slice(0, 1500) })),
    siteUpdates: updates,
    fixtureCalls: e.executed,
    tasks: tasks.map((t) => ({ id: t.id, title: t.title, owner: t.ownerAgentId, status: t.status, step: t.step, type: t.type, parent: t.parentTaskId, result: t.result })),
    runs: runs.map((r) => ({ id: r.id, agent: r.agentId, task: r.taskId, status: r.status, model: r.model, skills: r.skillsLoaded.map((s) => s.skillId), usage: r.usage, error: r.error, report: r.report })),
    changesCount: changes.length,
    memoryCount: memory.length,
    skillStats: skills.filter((s) => s.stats).map((s) => ({ id: s.meta.id, stats: s.stats })),
    today: { costTodayUsd: today.costTodayUsd },
    eventTypes,
    events: sse.events.length,
    stuck: { runsActive: runsActive.map((r) => ({ id: r.id, status: r.status })), pendingApprovals: pendingApprovals.map((a) => ({ id: a.id, title: a.title })), openTasks: tasks.filter((t) => !["done", "failed", "cancelled"].includes(t.status) && !scheduledLater.has(t.id)).map((t) => ({ id: t.id, status: t.status, step: t.step })), scheduledLater: [...scheduledLater] },
    dashboard: { status: dash.status, isHtml: /<html/i.test(dashHtml), hasRoot: /id="root"/.test(dashHtml), spaRoute: dashApp.status, assets: assetStatus },
    blockedNetwork: [...new Set(net.blocked)],
  });
} catch (err) {
  log(`CHECKS ERROR: ${err instanceof Error ? err.stack : String(err)}`);
  summary.checksError = err instanceof Error ? err.message : String(err);
}

// ── 5. Stop ──────────────────────────────────────────────────────────────────────────────────────────────
sse.close();
const stopStart = Date.now();
let stopError: string | undefined;
try {
  await Promise.race([e.stop(), new Promise((_, rej) => setTimeout(() => rej(new Error("engine.stop() took longer than 60 s")), 60_000))]);
} catch (err) {
  stopError = err instanceof Error ? err.message : String(err);
}
await stubServer.close();
net.restore();
let leftover = "";
try {
  leftover = execFileSync("powershell.exe", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process -Filter \"Name='claude.exe'\" | Where-Object { $_.CommandLine -match 'teambot-claude-' } | Select-Object -ExpandProperty ProcessId"], { encoding: "utf8", windowsHide: true }).trim();
} catch (err) {
  leftover = `check failed: ${String(err)}`;
}
Object.assign(summary, { stop: { ms: Date.now() - stopStart, error: stopError, leftoverCliProcesses: leftover }, totalSeconds: Math.round((Date.now() - t0) / 1000) });
cpSync(SITE_DIR, join(OUT, "site-after"), { recursive: true });
writeFileSync(join(OUT, "engine-logs.txt"), e.logs.join("\n"));
save("summary.json", summary);
log(`done in ${summary.totalSeconds as number} s; cli turns ${counts.cliTurns} (~${counts.cliApiMessages} API messages), side calls ${sideCalls.length}; out: ${OUT}`);
log(KEEP_HOME ? `home kept for inspection: ${HOME} (files: ${readdirSync(HOME).join(", ")})` : "temp home and sample site are removed at exit (--keep-home keeps them)");
process.exit(0);
