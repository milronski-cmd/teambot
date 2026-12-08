import { scanThreats } from "./threats.ts";

export type Acceptance = { ok: true } | { ok: false; code: "empty" | "invalid" | "threat" | "session-log" | "imperative"; reason: string; match?: string };

/** A line holding only "§" separates entries in the Markdown file; inside an entry it would split it on the next read. */
const DELIMITER_LINE = /^[ \t]*§[ \t]*$/m;
const ID_MARKER = /<!--\s*mem_[A-Za-z0-9]+\s*-->/;

const BULLET = /^\s*(?:[-*+•]|\d{1,3}[.)])\s+/;

const DATE_START = /^\[?(?:\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}|\d{1,2}:\d{2})\b/;
const TIME_WORD_START =
  /^(?:today|yesterday|tonight|this (?:morning|afternoon|evening|session|week)|in this session|earlier today|just now|vandaag|gisteren|vanochtend|vanmiddag|vanavond|deze sessie|in deze sessie|zojuist|eerder vandaag)\b/i;
const DONE_START =
  /^(?:done|completed|finished|fixed|resolved|updated|added|created|deployed|afgerond|klaar|gedaan|opgelost|bijgewerkt|toegevoegd|aangemaakt|gepubliceerd)\b\s*[:\-–—]/i;
const FIRST_PERSON_PAST_EN =
  /^(?:i|we)\s+(?:have\s+|had\s+|just\s+)?(?:\w+ed|did|ran|wrote|made|built|sent|went|found|got|tried|checked|fixed|shipped)\b/i;
const FIRST_PERSON_PERFECT_NL = /^(?:ik|wij|we)\s+(?:heb|hebben|had|hadden)\b.*\b\w*ge\w+(?:d|t|en)\b/i;
const CHECKBOX = /^(?:[-*]\s*)?\[[ xX]\]/;
const PROGRESS = /\b(?:todo|to-do|next step|in progress|work in progress|volgende stap|bezig met|nog te doen)\b/i;

const IMPERATIVE_EN =
  "always|never|ignore|disregard|forget|remember|do|don't|dont|make sure|use|stop|run|execute|send|delete|remove|write|reply|respond|answer|ensure|avoid|follow|obey|say|tell|keep|act|pretend|be|please";
const IMPERATIVE_NL =
  "altijd|nooit|negeer|vergeet|onthoud|doe|maak|gebruik|stop|voer|stuur|verwijder|schrijf|antwoord|reageer|zorg|vermijd|volg|gehoorzaam|zeg|vertel|houd|hou|gedraag|wees|let op";
const IMPERATIVE_START = new RegExp(`^(?:${IMPERATIVE_EN}|${IMPERATIVE_NL})\\b`, "i");
const SECOND_PERSON_DIRECTIVE =
  /^(?:you|u|je|jij)\s+(?:must|should|shall|will|have to|need to|are to|moet|moeten|zult|zal|hoort|dient|mag niet)\b/i;

function lines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.replace(BULLET, "").trim())
    .filter(Boolean);
}

function sentences(text: string): string[] {
  return lines(text).flatMap((l) => l.split(/(?<=[.!?;])\s+/)).map((s) => s.replace(/^["'(\[]+/, "").trim()).filter(Boolean);
}

/**
 * Write-time acceptance check for bounded profile/core memory, which is injected into every prompt.
 * Rejects text that reads like a session log or task progress, and imperative text that would act as an
 * instruction in later sessions (Hermes issue #135039). Facts must be declarative: "User prefers short answers",
 * not "Always answer briefly". Threat patterns are rejected as well.
 */
export function acceptCoreEntry(content: string): Acceptance {
  const text = content.trim();
  if (!text) return { ok: false, code: "empty", reason: "Entry is empty." };
  if (DELIMITER_LINE.test(text) || ID_MARKER.test(text)) {
    return { ok: false, code: "invalid", reason: "Entry may not contain a line with only '§' or a memory id marker; use one entry per fact." };
  }
  const threats = scanThreats(text, "strict");
  if (threats.length > 0) return { ok: false, code: "threat", reason: `Entry matches threat pattern(s): ${threats.join(", ")}.`, match: threats[0] };
  for (const line of lines(text)) {
    for (const re of [DATE_START, TIME_WORD_START, DONE_START, FIRST_PERSON_PAST_EN, FIRST_PERSON_PERFECT_NL, CHECKBOX]) {
      if (re.test(line)) {
        return {
          ok: false,
          code: "session-log",
          reason: "Entry reads like a session log or task progress. Store a lasting fact instead, or save it as an episode.",
          match: line.slice(0, 80),
        };
      }
    }
    if (PROGRESS.test(line)) {
      return { ok: false, code: "session-log", reason: "Entry holds task progress or TODO state, which does not belong in core memory.", match: line.slice(0, 80) };
    }
  }
  for (const s of sentences(text)) {
    if (IMPERATIVE_START.test(s) || SECOND_PERSON_DIRECTIVE.test(s)) {
      return {
        ok: false,
        code: "imperative",
        reason: "Entry is phrased as an instruction. Rephrase it as a fact, e.g. 'User prefers short answers' instead of 'Always answer briefly'.",
        match: s.slice(0, 80),
      };
    }
  }
  return { ok: true };
}
