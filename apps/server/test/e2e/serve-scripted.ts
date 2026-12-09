#!/usr/bin/env node
// Serves the real engine (every real package) with the scripted loopback model and the built dashboard, for driving
// the dashboard by hand or with Playwright (screenshots, design review). Nothing leaves the PC: every non-loopback
// fetch is refused, the home is a fresh temp folder unless --home is given, and no paid model is ever called.
//
//   node apps/server/test/e2e/serve-scripted.ts [--port 0] [--home <dir>] [--web apps/web/dist]
//
// Prints one JSON line {"url","token","home","model"} when ready; stops on Ctrl+C or POST /api/v1/system/shutdown.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { SESSION_TOKEN_FILE, type ToolDescriptor, type ToolHandler } from "@teambot/contracts";
import { Db } from "@teambot/store";
import { startEngineWith } from "../../src/engine.ts";
import { homePaths } from "../../src/paths.ts";
import { createSettingsStore } from "../../src/settings-store.ts";
import { schemaKeys, startFakeModel, type Brain, type ModelRequest, type Reply } from "./fake-model.ts";
import { fakeModelSettings, guardNetwork } from "./harness.ts";

const { values } = parseArgs({ options: { port: { type: "string" }, home: { type: "string" }, web: { type: "string" }, keep: { type: "boolean" } } });
const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const webDistDir = resolve(values.web ?? join(repo, "apps/web/dist"));
const ownHome = values.home === undefined;
const home = values.home ?? mkdtempSync(join(tmpdir(), "tb5-scripted-"));

const SITE = "example.nl";
const NEW_TITLE = "Zonnepanelen vergelijken | Eerlijk advies | example.nl";
const TYPE_MS = 35;

const lower = (s: string) => s.toLowerCase();
const called = (req: ModelRequest, name: string) => req.results.find((r) => r.name === name);
const firstSentence = (s: string) => s.split(/(?<=[.?!])\s/)[0]!.trim().slice(0, 100);

/** What the scripted chief of staff and the structured calls answer. Untouched requests get the harness default. */
const brain: Brain = (req): Reply | undefined => {
  const keys = schemaKeys(req);
  if (req.schema) {
    if (keys.includes("workAlone")) {
      // Types come from the installed skills (or "general"); the gateway rejects any other value.
      return { json: { title: firstSentence(req.userText), type: /linkbuilding|kiezen|besluit/i.test(req.userText) ? "general" : "seo-audit", doneWhen: ["Het resultaat is aangetoond met data"], requiredEvidence: [], workAlone: false, resources: [] } };
    }
    if (keys.includes("verdict") && keys.includes("missing")) return { json: { verdict: "pass", missing: [], reason: "Het resultaat is met tool-aanroepen aangetoond." } };
    if (keys.includes("strongestCounterArgument")) {
      return {
        json: {
          strongestCounterArgument: "Als de pagina's na verbetering op positie 6-8 blijven hangen, kan linkbuilding alsnog nodig zijn.",
          flawedPremises: [],
          missingData: [],
          necessity: "needed",
          verdict: "agree",
          notes: "",
        },
      };
    }
    if (keys.includes("slug") && keys.includes("instructions")) {
      return {
        json: {
          slug: "reviewbewaker",
          name: "Reviewbewaker",
          role: "Volgt nieuwe klantreviews en stelt antwoorden voor",
          description: "Leest elke ochtend de nieuwe reviews, signaleert klachten en zet een antwoord klaar ter goedkeuring.",
          instructions: "# Reviewbewaker\n\n- Lees nieuwe reviews van de afgelopen 24 uur.\n- Vat klachten samen met de bron erbij.\n- Stel een kort, vriendelijk antwoord voor; plaats nooit zelf iets zonder goedkeuring.\n- Niets nieuws? Meld dan niets.",
          skills: [],
          autonomy: 1,
          access: { tools: ["gsc_query"], sitesAllowed: [], mayContactAgents: ["*"] },
          language: "nl",
        },
      };
    }
    return undefined;
  }

  const text = lower(req.lastUserText);
  if (req.agent === "Chef-staf" && !req.taskTitle) {
    if (/onthoud|remember/.test(text)) {
      const saved = called(req, "memory_save");
      if (!saved) {
        const said = req.lastUserText.replace(/^.*?(onthoud|remember)( dat| that)?\s*/i, "").replace(/[.!]+$/, "");
        const content = /^we geen (.+) kopen (.+)$/i.exec(said) ? said.replace(/^we geen (.+) kopen (.+)$/i, "We kopen geen $1 $2.") : `${said.charAt(0).toUpperCase()}${said.slice(1)}.`;
        return { toolCalls: [{ name: "memory_save", args: { kind: "fact", title: content.replace(/\.$/, "").slice(0, 60), content, scope: "global", confidence: 0.9, entities: [SITE] } }] };
      }
      return { text: "Genoteerd. Ik houd daar voortaan rekening mee.", streamDelayMs: TYPE_MS };
    }
    if (/titel|linkbuilding|opdracht/.test(text)) {
      if (!called(req, "task_create")) return { toolCalls: [{ name: "task_create", args: { text: req.lastUserText } }] };
      return { text: "Ik heb er een taak van gemaakt en pak hem meteen op. Je ziet de voortgang onder **Taken**.", streamDelayMs: TYPE_MS };
    }
    return {
      text:
        "Goedemorgen! Ik ben je chef-staf. Ik kan:\n\n" +
        "- **opdrachten** aannemen en verdelen over het team,\n" +
        "- **doelen** bewaken met echte cijfers,\n" +
        "- besluiten voorbereiden, met een criticus die tegenspreekt.\n\n" +
        "Waar zal ik mee beginnen?",
      streamDelayMs: TYPE_MS,
    };
  }

  if (req.agent === "Chef-staf" && req.taskTitle) {
    const title = lower(req.taskTitle);
    const gsc = called(req, "gsc_query");
    if (/linkbuilding/.test(title)) {
      if (!gsc) return { toolCalls: [{ name: "gsc_query", args: { site: SITE, range: "28d", filter: "position 8-15" } }] };
      const council = called(req, "council_deliberate");
      if (!council) {
        const ev = (claim: string, value: string) => ({ claim, value, source: { kind: "tool", ref: gsc.callId, title: "Search Console" } });
        return {
          toolCalls: [
            {
              name: "council_deliberate",
              args: {
                kind: "money",
                question: "Moeten we 500 euro per maand in linkbuilding voor example.nl steken?",
                userIdea: "500 euro per maand linkbuilding",
                recommendation: "Eerst de 12 pagina's op positie 8-15 verbeteren; linkbuilding pas als dat niet genoeg oplevert.",
                recommendedOptionIndex: 1,
                options: [
                  { title: "Linkbuilding, 500 euro per maand", description: "Idee van de gebruiker.", isUserIdea: true, cons: ["Domeinautoriteit is al vergelijkbaar met de top-3"] },
                  { title: "Pagina's op positie 8-15 verbeteren", description: "12 pagina's met samen 9.800 vertoningen per maand vlak onder de eerste pagina.", pros: ["Geen extra kosten", "Effect binnen 4 weken meetbaar"], evidence: [ev("Pagina's op positie 8-15", "12 pagina's, 9.800 vertoningen per maand")] },
                ],
                doNothing: { assessment: "Niets doen houdt de klikken stabiel, maar laat de pagina's op positie 8-15 liggen.", isBest: false },
                evidence: [ev("Vertoningen afgelopen 28 dagen", "41.200")],
                assumptions: ["De vraag naar zonnepanelen blijft gelijk"],
                confidence: 0.7,
                dataGaps: [],
              },
            },
          ],
        };
      }
      return { toolCalls: [{ name: "task_report", args: { outcome: "needs-decision", summary: "Advies voorgelegd: eerst de pagina's op positie 8-15 verbeteren. Het besluit staat in je inbox.", evidence: [{ claim: "Pagina's op positie 8-15", value: "12", source: gsc.callId }] } }] };
    }
    if (/titel|homepage/.test(title)) {
      if (!gsc) return { toolCalls: [{ name: "gsc_query", args: { site: SITE, range: "28d", page: "/" } }] };
      const proposal = called(req, "change_propose");
      if (!proposal) {
        return {
          toolCalls: [
            {
              name: "change_propose",
              args: {
                resource: `site:${SITE}/page:/`,
                kind: "page-meta",
                problem: "De homepage staat gemiddeld op positie 6,4 maar krijgt maar 2,1% van de vertoningen als klik.",
                evidence: [{ claim: "CTR homepage, 28 dagen", value: "2,1% bij 41.200 vertoningen", source: { kind: "tool", ref: gsc.callId, title: "Search Console" } }],
                expectedEffect: "CTR van de homepage van 2,1% naar minstens 3%.",
                metric: `gsc:ctr site=${SITE} page=/ 28d`,
                metricDirection: "up",
                baseline: 0.021,
                measureAfterDays: 28,
                rollbackPlan: "De oude titel terugzetten met site_publish.",
              },
            },
          ],
        };
      }
      const proposalId = /"changeProposalId":\s*"([^"]+)"/.exec(proposal.content)?.[1];
      if (!proposalId) {
        return { toolCalls: [{ name: "task_report", args: { outcome: "nothing-needed", summary: "Het wijzigingsvoorstel is afgewezen; de huidige titel blijft staan.", evidence: [{ claim: "CTR homepage", value: "2,1%", source: gsc.callId }] } }] };
      }
      const published = called(req, "site_publish");
      if (!published) return { toolCalls: [{ name: "site_publish", args: { site: SITE, page: "/", title: NEW_TITLE, changeProposalId: proposalId } }] };
      if (published.content.includes("not approved")) {
        return { toolCalls: [{ name: "task_report", args: { outcome: "nothing-needed", summary: "Je hebt de nieuwe titel afgewezen; de huidige titel blijft staan.", evidence: [{ claim: "CTR homepage", value: "2,1%", source: gsc.callId }] } }] };
      }
      return {
        toolCalls: [
          {
            name: "task_report",
            args: {
              outcome: "succeeded",
              summary: `Nieuwe homepage-titel gepubliceerd: ${NEW_TITLE}. CTR meten we over 28 dagen.`,
              evidence: [
                { claim: "CTR homepage vooraf", value: "2,1%", source: gsc.callId },
                { claim: "Nieuwe titel gepubliceerd", value: NEW_TITLE, source: published.callId },
              ],
            },
          },
        ],
      };
    }
    return { toolCalls: [{ name: "task_report", args: { outcome: "nothing-needed", summary: "Niets nodig: de cijfers zijn stabiel en er staat geen actie open." } }] };
  }
  if (req.taskTitle) return { toolCalls: [{ name: "task_report", args: { outcome: "nothing-needed", summary: "Niets nodig vandaag." } }] };
  return undefined;
};

/**
 * Stand-ins for the person's own MCP tools: a read-only data tool, and a publish tool that needs approval and a change
 * proposal (as an MCP server with requireChangeProposal would).
 */
const fixtures: { descriptor: ToolDescriptor; handler: ToolHandler }[] = [
  {
    descriptor: {
      id: "gsc_query",
      name: "gsc_query",
      description: "Search Console: clicks, impressions, CTR and position for a site, page or position range.",
      inputSchema: { type: "object", properties: { site: { type: "string" }, range: { type: "string" }, page: { type: "string" }, filter: { type: "string" } }, required: ["site"] },
      action: "read",
      capabilities: [],
      source: "mcp:search-console",
      requiresChangeProposal: false,
      deferred: false,
    },
    handler: async () => ({ clicks: 862, impressions: 41200, ctr: 0.021, position: 6.4, pagesAt8to15: 12, impressionsAt8to15: 9800 }),
  },
  {
    descriptor: {
      id: "site_publish",
      name: "site_publish",
      description: "Publish a change to a page of the website (title or text).",
      inputSchema: { type: "object", properties: { site: { type: "string" }, page: { type: "string" }, title: { type: "string" } }, required: ["page", "title"] },
      action: "publish",
      capabilities: ["external-change"],
      source: "mcp:website",
      requiresChangeProposal: true,
      deferred: false,
    },
    handler: async (input) => ({ published: true, page: (input as { page: string }).page, at: new Date().toISOString() }),
  },
];

const net = guardNetwork();
const model = await startFakeModel(brain);
const seed = new Db(homePaths(home).db);
try {
  const store = createSettingsStore({ db: seed });
  if (Object.keys(store.get().providers).length === 0) store.save(fakeModelSettings(model.baseUrl));
} finally {
  seed.close();
}

const res = await startEngineWith(
  { home, port: values.port ? Number(values.port) : 0, launchedBy: "dev", webDistDir },
  {
    env: {},
    wire: { wakeTimer: false, drivers: [] },
    onStopped: () => void stop(),
    onWired: (s) => {
      for (const f of fixtures) s.toolGate.register(f.descriptor, f.handler);
    },
  },
);
if (!res.ok) {
  console.error(`engine did not start: ${res.reason}`);
  await model.close();
  if (ownHome && !values.keep) rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  process.exit(1);
}
const token = readFileSync(join(home, SESSION_TOKEN_FILE), "utf8").trim();
console.log(JSON.stringify({ url: res.engine.url, token, home, model: model.baseUrl }));

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  if (res.ok) await res.engine.stop();
  await model.close();
  net.restore();
  if (net.blocked.length) console.error(`blocked non-loopback requests: ${[...new Set(net.blocked)].join(", ")}`);
  if (ownHome && !values.keep) rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  process.exit(0);
};
for (const sig of ["SIGINT", "SIGTERM", "SIGBREAK"] as const) process.once(sig, () => void stop());
