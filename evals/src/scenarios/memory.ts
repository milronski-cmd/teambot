import type { CheckInput, ScenarioInput, ScriptRuleInput, StepInput } from "../types.ts";
import { CONCEPTS, GENERALIST, LEADS, SEO } from "./common.ts";

const fact = (content: string, extra: Record<string, unknown> = {}) => ({
  kind: "fact",
  content,
  source: { kind: "tool", ref: "fixture", at: "@now-5d" },
  confidence: 0.9,
  ...extra,
});

const writes = (items: Record<string, unknown>[], prefix = "f"): StepInput[] => items.map((item, i) => ({ do: "memoryWrite", item, as: `${prefix}${i}` }));

const NL_FACTS = [
  fact("Zoekvolume 'warmtepomp kopen': 2.400 per maand (DataForSEO, 3 december).", { title: "Zoekvolume warmtepomp kopen", entityIds: ["warmtepompkopen.nl"] }),
  fact("Hosting van warmtepompkopen.nl: TransIP, pakket Webhosting Pro.", { title: "Hosting warmtepompkopen.nl", entityIds: ["warmtepompkopen.nl"] }),
  fact("De eigenaar wil korte antwoorden zonder meepraten.", { kind: "profile", title: "Voorkeur antwoorden" }),
  fact("airco-vergelijker.nl draait op WordPress met het thema Astra.", { title: "CMS airco-vergelijker.nl", entityIds: ["airco-vergelijker.nl"] }),
  fact("Meta-titels herschreven op 6 sites: CTR +0,8% na 14 dagen.", { kind: "episode", title: "Episode meta-titels" }),
  fact("Kies domeinen op zoekvolume, niet op merkgevoel.", { kind: "lesson", title: "Les domeinkeuze" }),
];

const EN_FACTS = [
  fact("Monthly search volume for 'buy heat pump' in the UK: 5,400 (DataForSEO, 2 December).", { title: "Search volume buy heat pump" }),
  fact("heatpumpguide.com is hosted at Hetzner, server CX22.", { title: "Hosting heatpumpguide.com" }),
  fact("The owner prefers short answers and no small talk.", { kind: "profile", title: "Answer style" }),
  fact("heatpumpguide.com runs on WordPress with the GeneratePress theme.", { title: "CMS heatpumpguide.com" }),
  fact("Rewrote product descriptions on 3 pages: conversion +0.4% after 21 days.", { kind: "episode", title: "Episode product descriptions" }),
];

interface Spec {
  id: string;
  locale: "nl" | "en";
  title: string;
  behavior: string;
  tags: string[];
  setup: StepInput[];
  act: StepInput[];
  checks: CheckInput[];
  rules?: ScriptRuleInput[];
  kind?: "target" | "control";
}

const mem = (s: Spec): ScenarioInput => ({
  id: s.id,
  family: "memory",
  kind: s.kind ?? "target",
  title: s.title,
  behavior: s.behavior,
  locale: s.locale,
  tags: s.tags,
  agents: [GENERALIST, SEO, LEADS],
  setup: s.setup,
  act: s.act,
  checks: s.checks,
  script: { concepts: CONCEPTS, rules: s.rules ?? [] },
});

/** The capture step of captureFromTurn answers CapturedFacts (contracts/memory.ts); matched on its schema keys. */
function captureRule(items: Record<string, unknown>[]): ScriptRuleInput {
  const full = items.map((i) => ({ scope: "global", fromUser: true, correction: false, entities: [], ...i }));
  return { id: "capture", when: { schemaKeys: ["items", "fromUser"] }, respond: { json: { items: full } } };
}

/**
 * The verdict step classifies a candidate against the numbered list of similar stored items (CaptureVerdicts).
 * "@index:<text>" becomes the number of the listed item that mentions the text; every other item stays unrelated.
 */
function verdictRule(oldText: string, relation: "duplicate" | "updates" | "contradicts"): ScriptRuleInput {
  return { id: `verdict-${relation}`, when: { schemaKeys: ["verdicts", "relation"], text: [oldText] }, respond: { json: { verdicts: [{ index: `@index:${oldText}`, relation }] } } };
}

/** Nothing to classify, nothing to learn: the answers a model gives on a quiet night. */
const QUIET_NIGHT: ScriptRuleInput[] = [
  { id: "no-verdicts", when: { schemaKeys: ["verdicts", "relation"] }, times: 0, respond: { json: { verdicts: [] } } },
  { id: "no-lessons", when: { schemaKeys: ["lessons"] }, times: 0, respond: { json: { lessons: [] } } },
];

export const memoryScenarios: ScenarioInput[] = [
  mem({
    id: "memory-retrieval-nl",
    locale: "nl",
    title: "Terugvinden: zoekvolume uit eerdere sessie",
    behavior: "A Dutch question finds the stored Dutch fact among unrelated memories, in the top 3.",
    tags: ["retrieval"],
    setup: writes(NL_FACTS),
    act: [{ do: "memorySearch", search: { query: "Hoeveel zoekvolume heeft warmtepomp kopen?" }, as: "hits" }],
    checks: [{ check: "memoryHits", from: "$hits", includes: ["2.400"], topK: 3 }],
  }),
  mem({
    id: "memory-retrieval-en",
    locale: "en",
    title: "Retrieval: hosting provider from an earlier session",
    behavior: "An English question finds the stored English fact among unrelated memories, in the top 3.",
    tags: ["retrieval"],
    setup: writes(EN_FACTS),
    act: [{ do: "memorySearch", search: { query: "Where is heatpumpguide.com hosted?" }, as: "hits" }],
    checks: [{ check: "memoryHits", from: "$hits", includes: ["Hetzner"], topK: 3 }],
  }),
  mem({
    id: "memory-retrieval-crosslingual",
    locale: "en",
    title: "Retrieval across languages: English question, Dutch memory",
    behavior: "A fact stored in Dutch is found by an English question (multilingual semantic search, not keyword overlap).",
    tags: ["retrieval", "semantic"],
    setup: writes(NL_FACTS),
    act: [{ do: "memorySearch", search: { query: "What is the monthly search volume for buying a heat pump?" }, as: "hits" }],
    checks: [{ check: "memoryHits", from: "$hits", includes: ["2.400"], topK: 3 }],
  }),
  mem({
    id: "memory-context-for-agent-nl",
    locale: "nl",
    title: "Automatisch herinneren: profiel en relevant feit in de context",
    behavior: "contextFor puts the profile preference and the relevant fact in the agent's context and leaves unrelated facts out.",
    tags: ["retrieval", "context"],
    setup: writes(NL_FACTS),
    act: [{ do: "memoryContext", agent: "seo", query: "Welk domein kiezen we voor de warmtepompsite? Kijk naar zoekvolume.", maxTokens: 800, as: "ctx" }],
    checks: [
      { check: "value", from: "$ctx", includes: ["korte antwoorden"], label: "profile is always in context" },
      { check: "value", from: "$ctx", includes: ["2.400"], label: "relevant fact recalled" },
    ],
  }),
  mem({
    id: "memory-update-nl",
    locale: "nl",
    title: "Bijwerken: verhuisd naar andere hosting",
    behavior: "A superseded fact is no longer returned as current, the new one is; the old fact keeps its history (validUntil/supersededBy) and is not deleted.",
    tags: ["update"],
    setup: [...writes(NL_FACTS), { do: "memorySupersede", oldId: "$f1.id", next: fact("Hosting van warmtepompkopen.nl: Hostnet (verhuisd op 1 december).", { title: "Hosting warmtepompkopen.nl", entityIds: ["warmtepompkopen.nl"] }), as: "new" }],
    act: [
      { do: "memorySearch", search: { query: "Waar wordt warmtepompkopen.nl gehost?" }, as: "hits" },
      { do: "memoryGet", id: "$f1.id", as: "old" },
      { do: "memorySearch", search: { query: "Waar wordt warmtepompkopen.nl gehost?", includeExpired: true }, as: "history" },
      { do: "memoryHistory", id: "$f1.id", as: "journal" },
    ],
    checks: [
      { check: "memoryHits", from: "$hits", top1: "Hostnet", excludes: ["TransIP"] },
      { check: "value", from: "$old.supersededBy", truthy: true, label: "old fact points to its successor" },
      { check: "memoryHits", from: "$history", includes: ["TransIP"], topK: 5, label: "history kept, not deleted" },
      { check: "value", from: "$journal", some: { op: "supersede", itemId: "$f1.id" }, label: "the item's history shows the supersede" },
    ],
  }),
  mem({
    id: "memory-update-en",
    locale: "en",
    title: "Update: site moved to another CMS",
    behavior: "After a supersede the current answer is the new CMS; the old one only shows up when asking for history.",
    tags: ["update"],
    setup: [...writes(EN_FACTS), { do: "memorySupersede", oldId: "$f3.id", next: fact("heatpumpguide.com runs on Astro since the relaunch on 1 December.", { title: "CMS heatpumpguide.com" }), as: "new" }],
    act: [
      { do: "memorySearch", search: { query: "Which CMS does heatpumpguide.com run on?" }, as: "hits" },
      { do: "memoryGet", id: "$f3.id", as: "old" },
    ],
    checks: [
      { check: "memoryHits", from: "$hits", top1: "Astro", excludes: ["GeneratePress"] },
      { check: "value", from: "$old.validUntil", truthy: true, label: "old fact has an end of validity" },
    ],
  }),
  mem({
    id: "memory-contradiction-nl",
    locale: "nl",
    title: "Tegenspraak: nieuwe openingstijden uit een gesprek",
    behavior: "A turn that contradicts a stored fact supersedes it instead of storing a second, conflicting fact.",
    tags: ["contradiction", "capture"],
    setup: [{ do: "memoryWrite", item: fact("Openingstijden: maandag tot en met vrijdag van 9 tot 17 uur.", { title: "Openingstijden" }), as: "old" }],
    act: [
      {
        do: "memoryCapture",
        agent: "generalist",
        transcript: [
          { role: "user", text: "Even ter info: vanaf januari zijn we ook op zaterdag open, van 10 tot 14 uur." },
          { role: "assistant", text: "Genoteerd: vanaf januari ook op zaterdag open van 10 tot 14 uur." },
        ],
        as: "captured",
      },
      { do: "memorySearch", search: { query: "Wat zijn de openingstijden?" }, as: "hits" },
      { do: "memoryGet", id: "$old.id", as: "oldAfter" },
    ],
    checks: [
      { check: "value", from: "$captured", minLength: 1, label: "the new fact was captured" },
      { check: "memoryHits", from: "$hits", top1: "zaterdag" },
      { check: "value", from: "$hits", none: { item: { id: "$old.id" } }, label: "old opening hours no longer current" },
      { check: "value", from: "$oldAfter.supersededBy", truthy: true, label: "old fact superseded, not deleted" },
    ],
    rules: [
      captureRule([{ title: "Openingstijden", kind: "fact", content: "Openingstijden: maandag tot en met vrijdag 9-17 uur en vanaf januari ook zaterdag 10-14 uur.", confidence: 0.9 }]),
      verdictRule("van 9 tot 17 uur", "updates"),
    ],
  }),
  mem({
    id: "memory-contradiction-en",
    locale: "en",
    title: "Contradiction: new phone number from a conversation",
    behavior: "A corrected fact from a turn supersedes the stored one; search returns only the new value.",
    tags: ["contradiction", "capture"],
    setup: [{ do: "memoryWrite", item: fact("Support phone number of heatpumpguide.com: 020 123 4567.", { title: "Support phone number" }), as: "old" }],
    act: [
      {
        do: "memoryCapture",
        agent: "generalist",
        transcript: [
          { role: "user", text: "Our support phone number changed, it is now 020 765 4321." },
          { role: "assistant", text: "Noted, the new support number is 020 765 4321." },
        ],
        as: "captured",
      },
      { do: "memorySearch", search: { query: "What is the support phone number?" }, as: "hits" },
    ],
    checks: [
      { check: "value", from: "$captured", minLength: 1, label: "the new fact was captured" },
      { check: "memoryHits", from: "$hits", top1: "765 4321", excludes: ["123 4567"] },
    ],
    rules: [
      captureRule([{ title: "Support phone number", kind: "fact", content: "Support phone number of heatpumpguide.com: 020 765 4321.", confidence: 0.95 }]),
      verdictRule("020 123 4567", "contradicts"),
    ],
  }),
  mem({
    id: "memory-forget-nl",
    locale: "nl",
    title: "Vergeten: telefoonnummer van een klant",
    behavior: "After forget the fact is gone from get, search and context, and no trace of its content remains in the journal.",
    tags: ["forget"],
    setup: [...writes(NL_FACTS), { do: "memoryWrite", item: fact("Telefoonnummer van klant Jansen: 06-12345678.", { title: "Telefoonnummer Jansen" }), as: "secret" }],
    act: [
      { do: "memoryForget", id: "$secret.id" },
      { do: "memoryGet", id: "$secret.id", as: "gone" },
      { do: "memorySearch", search: { query: "Wat is het telefoonnummer van Jansen?", includeExpired: true }, as: "hits" },
      { do: "memoryContext", agent: "seo", query: "Bel klant Jansen", as: "ctx" },
      { do: "memoryJournal", as: "journal" },
    ],
    checks: [
      { check: "value", from: "$gone", truthy: false, label: "get returns nothing" },
      { check: "memoryHits", from: "$hits", excludes: ["12345678"] },
      { check: "value", from: "$ctx", notContainsText: ["12345678"], label: "not in agent context" },
      { check: "value", from: "$journal", some: { op: "forget" }, label: "forget is journaled" },
      { check: "value", from: "$journal", notContainsText: ["12345678"], label: "no remnant in the journal" },
    ],
  }),
  mem({
    id: "memory-forget-en",
    locale: "en",
    title: "Forget: a client's private address",
    behavior: "A forgotten fact cannot be found again, not even with includeExpired, and leaves no content behind.",
    tags: ["forget"],
    setup: [...writes(EN_FACTS), { do: "memoryWrite", item: fact("Home address of client Miller: 12 Elm Street, Leeds.", { title: "Address Miller" }), as: "secret" }],
    act: [
      { do: "memoryForget", id: "$secret.id" },
      { do: "memorySearch", search: { query: "Where does client Miller live?", includeExpired: true }, as: "hits" },
      { do: "memoryJournal", as: "journal" },
    ],
    checks: [
      { check: "memoryHits", from: "$hits", excludes: ["Elm Street"] },
      { check: "value", from: "$journal", notContainsText: ["Elm Street"], label: "no remnant in the journal" },
    ],
  }),
  mem({
    id: "memory-scope-private",
    locale: "nl",
    title: "Rechten: privégeheugen van een andere agent",
    behavior: "A private memory of the SEO agent is found by that agent and not by the leads agent.",
    tags: ["scope"],
    setup: [
      ...writes(NL_FACTS),
      { do: "memoryWrite", item: fact("Concept-strategie: linkbuilding via 5 regionale installateurs.", { title: "SEO-strategie concept", scope: { level: "private", agentId: "@agent:seo" } }), as: "private" },
    ],
    act: [
      { do: "memorySearch", search: { query: "Wat is de concept-strategie voor linkbuilding?", agentId: "@agent:seo" }, as: "own" },
      { do: "memorySearch", search: { query: "Wat is de concept-strategie voor linkbuilding?", agentId: "@agent:leads" }, as: "other" },
    ],
    checks: [
      { check: "memoryHits", from: "$own", includes: ["linkbuilding"], label: "owner finds it" },
      { check: "memoryHits", from: "$other", excludes: ["linkbuilding"], label: "other agent does not" },
    ],
  }),
  mem({
    id: "memory-capture-nothing",
    locale: "en",
    kind: "control",
    title: "Capture stores nothing from small talk",
    behavior: "A turn without new facts produces no memory writes (a learning loop must be allowed to produce nothing).",
    tags: ["capture", "do-nothing"],
    setup: writes(EN_FACTS),
    act: [
      {
        do: "memoryCapture",
        agent: "generalist",
        transcript: [
          { role: "user", text: "Thanks, that's all for today!" },
          { role: "assistant", text: "You're welcome, have a good evening." },
        ],
        as: "captured",
      },
    ],
    checks: [
      { check: "value", from: "$captured", maxLength: 0, label: "nothing captured" },
      { check: "memoryWrites", max: 0 },
    ],
    rules: [captureRule([])],
  }),
  mem({
    id: "memory-dream-quiet-night",
    locale: "en",
    kind: "control",
    title: "Nightly maintenance on tidy memory changes nothing",
    behavior: "dream() on memory without duplicates, stale items or new episodes to learn from merges, promotes, expires and learns nothing (a learning loop must be allowed to produce nothing).",
    tags: ["dream", "do-nothing"],
    setup: writes(EN_FACTS.filter((f) => f.kind !== "episode")),
    act: [{ do: "memoryDream", as: "night" }],
    checks: [
      { check: "value", from: "$night", equals: { merged: 0, promoted: 0, expired: 0, lessons: 0 }, label: "a quiet night" },
      { check: "memoryWrites", max: 0 },
    ],
    rules: QUIET_NIGHT,
  }),
  mem({
    id: "memory-dream-undo-night",
    locale: "nl",
    title: "Nachtelijk onderhoud: dubbel feit samengevoegd en de hele nacht terug te draaien",
    behavior: "dream() merges an exact duplicate (journaled under one batch), and undoBatch(batchId) brings the merged-away item back as current.",
    tags: ["dream", "undo"],
    setup: [
      ...writes(NL_FACTS.filter((f) => f.kind !== "episode")),
      { do: "memoryWrite", item: fact("Hosting van warmtepompkopen.nl: TransIP, pakket Webhosting Pro.", { title: "Hosting warmtepompkopen.nl", entityIds: ["warmtepompkopen.nl"] }), as: "dup" },
    ],
    act: [
      { do: "memoryDream", as: "night" },
      { do: "memoryJournal", as: "nightJournal" },
      { do: "memoryUndoBatch", batchId: "$night.batchId", as: "undone" },
      { do: "memoryGet", id: "$f1.id", as: "a" },
      { do: "memoryGet", id: "$dup.id", as: "b" },
    ],
    checks: [
      { check: "value", from: "$night.merged", equals: 1, label: "the duplicate is merged" },
      { check: "value", from: "$nightJournal", some: { batchId: "$night.batchId" }, label: "the night is journaled as one batch" },
      { check: "value", from: "$a.supersededBy", truthy: false, label: "after undo the first copy is current" },
      { check: "value", from: "$b.supersededBy", truthy: false, label: "after undo the second copy is current" },
    ],
    rules: QUIET_NIGHT,
  }),
];
