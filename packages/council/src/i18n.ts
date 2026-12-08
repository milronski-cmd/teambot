import type { Locale } from "@teambot/contracts";

const nl = {
  "prompt.language": "Nederlands (Dutch)",
  "gate.noData":
    "Geen verifieerbare data. Een voorstel heeft bewijs uit een databron nodig (tool, API, web, document of de gebruiker); eigen beweringen van de agent tellen niet.",
  "gate.missingEvidence": "Bewijs uit een databron voor de belangrijkste aannames",
  "critic.unavailable": "De criticus kon niet draaien, dus dit voorstel is niet onafhankelijk getoetst.",
  "final.recommend": "Advies: {recommendation}",
  "final.doNothing": "Advies: niets doen. {assessment}",
  "final.needsData": "Nog geen besluit: eerst meer data nodig. Ontbreekt: {missing}",
  "final.contradictsUser": "Dit wijkt af van jouw idee ({userIdea}).",
  "final.evidence": "Onderbouwing: {items}",
  "final.alternatives": "Andere opties: {list}",
  "warn.sameProvider":
    "Let op: de criticus ({critic}) komt van dezelfde aanbieder als het voorstel ({proposer}), dus de toets is minder onafhankelijk.",
  "warn.proposerUnknown":
    "Let op: het model achter het voorstel is onbekend, dus niet te controleren of de criticus van een andere aanbieder komt.",
  "warn.criticFailed": "Let op: de criticus kon niet draaien ({error}); dit besluit is niet onafhankelijk getoetst.",
  "warn.noCritic": "Let op: er is geen criticusmodel ingesteld; dit besluit is niet onafhankelijk getoetst.",
  "approval.title": "Besluit nodig: {question}",
  "approval.titleContradicts": "Besluit nodig (wijkt af van jouw idee): {question}",
  "approval.dissent": "Tegenargument van de criticus: {dissent}",
  "change.invalid": "Wijzigingsvoorstel onvolledig: {issues}",
  "change.noEvidence":
    "Afgewezen: geen bewijs. Elke wijziging heeft data uit een bron nodig (tool, API, web, document of de gebruiker); een eigen bewering telt niet.",
  "change.cooldown":
    "Afgewezen: rusttijd. {resource} is op {appliedAt} al gewijzigd ({kind}); niet opnieuw voor {until} zonder nieuwe data.",
  "change.notNeeded": "Afgewezen: niet nodig. {reason}",
  "change.necessityFailed": "Nutscontrole voor wijziging aan {resource} kon niet draaien ({error}); wijziging toegelaten op bewijs en rusttijd.",
  "change.rollbackTask": "Draai wijziging {id} aan {resource} terug. Uitslag: {verdict} op {metric} ({baseline} -> {result}). Terugdraaiplan: {rollbackPlan}",
  "change.rollbackDone": "{resource} is terug in de toestand van voor wijziging {id}",
  "change.measureTask": "Meet {metric} voor wijziging {id} aan {resource} (basiswaarde {baseline}) en rapporteer het getal, zodat de wijziging beoordeeld kan worden.",
  "change.measureDone": "De gemeten waarde van {metric} is gerapporteerd met bron",
  "lesson.title": "Les: {kind} op {resource}",
  "lesson.improved": "Wijziging aan {resource} ({kind}) werkte: {metric} ging van {baseline} naar {result}. Probleem was: {problem}. Behouden.",
  "lesson.noEffect":
    "Wijziging aan {resource} ({kind}) had geen meetbaar effect op {metric} ({baseline} -> {result}). Teruggedraaid; niet herhalen zonder nieuwe data. Probleem was: {problem}",
  "lesson.worse": "Wijziging aan {resource} ({kind}) maakte {metric} slechter ({baseline} -> {result}). Teruggedraaid. Probleem was: {problem}",
  "lesson.inconclusive":
    "Wijziging aan {resource} ({kind}) kon niet beoordeeld worden: geen meting van {metric}. Behouden zonder bewijs van effect; kies voortaan een meetbare metric.",
  "value.unknown": "onbekend",
};

type Key = keyof typeof nl;

const en: Record<Key, string> = {
  "prompt.language": "English",
  "gate.noData":
    "No verifiable data. A proposal needs evidence from a data source (tool, API, web, document or the user); the agent's own claims do not count.",
  "gate.missingEvidence": "Evidence from a data source for the key assumptions",
  "critic.unavailable": "The critic could not run, so this proposal was not reviewed independently.",
  "final.recommend": "Advice: {recommendation}",
  "final.doNothing": "Advice: do nothing. {assessment}",
  "final.needsData": "No decision yet: more data needed first. Missing: {missing}",
  "final.contradictsUser": "This differs from your idea ({userIdea}).",
  "final.evidence": "Evidence: {items}",
  "final.alternatives": "Other options: {list}",
  "warn.sameProvider":
    "Warning: the critic ({critic}) is from the same provider as the proposal ({proposer}), so the review is less independent.",
  "warn.proposerUnknown":
    "Warning: the model behind the proposal is unknown, so it cannot be verified that the critic is from a different provider.",
  "warn.criticFailed": "Warning: the critic could not run ({error}); this decision was not reviewed independently.",
  "warn.noCritic": "Warning: no critic model is configured; this decision was not reviewed independently.",
  "approval.title": "Decision needed: {question}",
  "approval.titleContradicts": "Decision needed (differs from your idea): {question}",
  "approval.dissent": "Critic's counter-argument: {dissent}",
  "change.invalid": "Change proposal incomplete: {issues}",
  "change.noEvidence":
    "Rejected: no evidence. Every change needs data from a source (tool, API, web, document or the user); the agent's own claim does not count.",
  "change.cooldown":
    "Rejected: cooldown. {resource} was already changed on {appliedAt} ({kind}); not again before {until} without new data.",
  "change.notNeeded": "Rejected: not needed. {reason}",
  "change.necessityFailed": "Necessity check for the change to {resource} could not run ({error}); change admitted on evidence and cooldown.",
  "change.rollbackTask": "Revert change {id} to {resource}. Result: {verdict} on {metric} ({baseline} -> {result}). Rollback plan: {rollbackPlan}",
  "change.rollbackDone": "{resource} is back in its state from before change {id}",
  "change.measureTask": "Measure {metric} for change {id} to {resource} (baseline {baseline}) and report the number so the change can be judged.",
  "change.measureDone": "The measured value of {metric} is reported with its source",
  "lesson.title": "Lesson: {kind} on {resource}",
  "lesson.improved": "Change to {resource} ({kind}) worked: {metric} went from {baseline} to {result}. The problem was: {problem}. Kept.",
  "lesson.noEffect":
    "Change to {resource} ({kind}) had no measurable effect on {metric} ({baseline} -> {result}). Reverted; do not repeat without new data. The problem was: {problem}",
  "lesson.worse": "Change to {resource} ({kind}) made {metric} worse ({baseline} -> {result}). Reverted. The problem was: {problem}",
  "lesson.inconclusive":
    "Change to {resource} ({kind}) could not be judged: {metric} was not measured. Kept without evidence of effect; pick a measurable metric next time.",
  "value.unknown": "unknown",
};

const messages: Record<Locale, Record<Key, string>> = { nl, en };

export type MessageKey = Key;

export function t(locale: Locale, key: Key, vars: Record<string, string | number | undefined> = {}): string {
  return messages[locale][key].replace(/\{(\w+)\}/g, (whole, name: string) => {
    const v = vars[name];
    return v === undefined ? whole : String(v);
  });
}
