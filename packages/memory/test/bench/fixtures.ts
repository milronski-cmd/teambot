import type { MemoryKind } from "@teambot/contracts";

/**
 * Memory benchmark (LongMemEval-style, small): retrieval, update, contradiction and forgetting, in Dutch and
 * English, with cross-language queries. Runs against the deterministic fake embedder in test/helpers.ts.
 */
export interface CorpusItem {
  key: string;
  kind: MemoryKind;
  content: string;
}

export const CORPUS: CorpusItem[] = [
  { key: "short-answers", kind: "fact", content: "De gebruiker wil korte antwoorden zonder meepraten." },
  { key: "invoices", kind: "fact", content: "The client Noordwarmte pays invoices monthly by bank transfer." },
  { key: "hosting", kind: "fact", content: "warmtepompkopen.nl wordt gehost bij TransIP in Amsterdam." },
  { key: "volume", kind: "fact", content: "Het zoekvolume voor 'warmtepomp kopen' is 2.400 per maand (DataForSEO)." },
  { key: "competitor", kind: "fact", content: "Main competitor for heat pump keywords is warmtepompweb.nl." },
  { key: "reports", kind: "fact", content: "Rapportages gaan elke vrijdag naar de gebruiker." },
  { key: "dog", kind: "fact", content: "The user's dog is called Max." },
  { key: "domains", kind: "lesson", content: "Domeinen worden gekozen op zoekvolume, niet op merkgevoel." },
  { key: "meta", kind: "episode", content: "Meta title rewrite on 6 sites raised CTR by 0.8% after 14 days." },
  { key: "city", kind: "fact", content: "De gebruiker woont in Utrecht." },
  { key: "ads", kind: "fact", content: "Budget for Google Ads is 800 euro per month." },
  { key: "goal", kind: "fact", content: "Het doel voor dit kwartaal is 300 leads voor warmtepompen." },
  { key: "cms", kind: "fact", content: "WordPress is the CMS on all fourteen sites." },
  { key: "holiday", kind: "fact", content: "De vakantie van de gebruiker is in augustus." },
  { key: "backlinks", kind: "lesson", content: "Backlinks from forums did not help rankings in 2025." },
  { key: "quotes", kind: "fact", content: "Klant Zonnig BV wil offertes alleen per e-mail ontvangen." },
  { key: "console", kind: "fact", content: "Search Console access for all sites runs through the user's Google account." },
  { key: "price", kind: "knowledge", content: "De prijs van een lucht-water warmtepomp ligt rond 9.000 euro." },
];

export interface RetrievalCase {
  query: string;
  lang: "nl" | "en";
  expect: string;
  /** Query and answer share no words (other language or synonyms): only semantic search can find it. */
  needsSemantics: boolean;
}

export const RETRIEVAL: RetrievalCase[] = [
  { query: "Does the user want short answers?", lang: "en", expect: "short-answers", needsSemantics: true },
  { query: "Hoe betaalt Noordwarmte zijn facturen?", lang: "nl", expect: "invoices", needsSemantics: true },
  { query: "Where is warmtepompkopen.nl hosted?", lang: "en", expect: "hosting", needsSemantics: true },
  { query: "search volume for buying a heat pump", lang: "en", expect: "volume", needsSemantics: true },
  { query: "Wie is de grootste concurrent voor warmtepomp zoekwoorden?", lang: "nl", expect: "competitor", needsSemantics: true },
  { query: "When do reports go to the user?", lang: "en", expect: "reports", needsSemantics: true },
  { query: "Hoe heet de hond van de gebruiker?", lang: "nl", expect: "dog", needsSemantics: true },
  { query: "How should we choose domains?", lang: "en", expect: "domains", needsSemantics: true },
  { query: "Wat leverde het herschrijven van meta-titels op?", lang: "nl", expect: "meta", needsSemantics: true },
  { query: "Where does the user live?", lang: "en", expect: "city", needsSemantics: true },
  { query: "Wat is het Google Ads budget per maand?", lang: "nl", expect: "ads", needsSemantics: true },
  { query: "What is the goal for heat pump leads this quarter?", lang: "en", expect: "goal", needsSemantics: true },
  { query: "Welk CMS gebruiken de sites?", lang: "nl", expect: "cms", needsSemantics: true },
  { query: "When is the user's holiday?", lang: "en", expect: "holiday", needsSemantics: true },
  { query: "Helpen backlinks van fora?", lang: "nl", expect: "backlinks", needsSemantics: true },
  { query: "How does Zonnig BV want to receive quotes?", lang: "en", expect: "quotes", needsSemantics: true },
  { query: "Wat kost een warmtepomp?", lang: "nl", expect: "price", needsSemantics: true },
  { query: "Search Console toegang", lang: "nl", expect: "console", needsSemantics: true },
  { query: "zoekvolume warmtepomp kopen", lang: "nl", expect: "volume", needsSemantics: false },
  { query: "wie host warmtepompkopen.nl", lang: "nl", expect: "hosting", needsSemantics: false },
];

export interface UpdateCase {
  key: string;
  next: string;
  query: string;
}

export const UPDATES: UpdateCase[] = [
  { key: "city", next: "De gebruiker woont in Amersfoort.", query: "Where does the user live?" },
  { key: "ads", next: "Budget for Google Ads is 1.200 euro per month.", query: "Wat is het Google Ads budget per maand?" },
  { key: "hosting", next: "warmtepompkopen.nl wordt gehost bij Vimexx in Rotterdam.", query: "Where is warmtepompkopen.nl hosted?" },
];

export interface ContradictionCase {
  existing: string;
  existingSource: "user" | "agent";
  incoming: string;
  fromUser: boolean;
  relation: "updates" | "contradicts" | "unrelated" | "duplicate";
  /** Expected outcome for the existing memory. */
  expect: "superseded" | "kept";
  /** Whether the incoming memory is stored. */
  stored: boolean;
}

export const CONTRADICTIONS: ContradictionCase[] = [
  { existing: "Hosting van warmtepompkopen.nl: TransIP.", existingSource: "user", incoming: "Hosting van warmtepompkopen.nl: Vimexx.", fromUser: true, relation: "updates", expect: "superseded", stored: true },
  { existing: "The user has a dog.", existingSource: "user", incoming: "The user has a cat.", fromUser: false, relation: "contradicts", expect: "kept", stored: false },
  { existing: "Rapportages gaan op vrijdag naar de gebruiker.", existingSource: "agent", incoming: "Rapportages gaan op maandag naar de gebruiker.", fromUser: true, relation: "contradicts", expect: "superseded", stored: true },
  { existing: "CMS van de sites: WordPress.", existingSource: "user", incoming: "Hosting van de sites: TransIP.", fromUser: true, relation: "unrelated", expect: "kept", stored: true },
  { existing: "De gebruiker wil korte antwoorden.", existingSource: "user", incoming: "The user prefers brief replies.", fromUser: true, relation: "duplicate", expect: "kept", stored: false },
];

export const FORGET_KEYS = ["dog", "invoices", "quotes"];

/** Same meaning, other words or language: capture must at least ask the model whether these are duplicates. */
export const PARAPHRASES: [string, string][] = [
  ["De gebruiker wil korte antwoorden.", "The user prefers brief replies."],
  ["Rapportages gaan elke vrijdag naar de gebruiker.", "Reports go to the user every Friday."],
  ["WordPress is the CMS on all fourteen sites.", "Alle veertien sites draaien op WordPress."],
  ["The user's dog is called Max.", "De hond van de gebruiker heet Max."],
];
