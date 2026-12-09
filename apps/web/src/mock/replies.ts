import type { TaskOutcome } from "@teambot/contracts";

/**
 * Canned chief-of-staff replies for the demo layer. The real replies come from the engine; these only exercise the UI,
 * and only in the shapes the engine sends: a chat reply is markdown text without cards, and a task started from the
 * thread reports back later as its own message with a "task-result" card.
 */
export interface DemoReply {
  text: string;
  /** A task from this thread that reports back after the reply (the orchestrator's task-result message). */
  result?: { taskId: string; outcome: TaskOutcome; text: string };
}

const rules: { match: RegExp; reply: (ctx: { costToday: string }) => DemoReply }[] = [
  {
    match: /kost|uitgave|budget|cost|spend/i,
    reply: ({ costToday }) => ({
      text: `Vandaag is er **${costToday}** uitgegeven. Sven is het duurst door de SEO-audit; iedereen blijft binnen zijn dagbudget.

| Agent | Kosten | Dagbudget |
|---|---:|---:|
| Sven | $1,18 | $3,00 |
| Mila | $0,42 | $5,00 |
| Noor | $0,21 | $2,00 |
| Rik | $0,12 | $1,00 |
| Eva | $0,09 | $1,00 |
| Daan | $0,05 | $1,50 |

Er is niets nodig.`,
    }),
  },
  {
    match: /domein|domain|beslis|decid|radar/i,
    reply: () => ({
      text: "Ik heb het uitgezocht met de zoekvolumes erbij en raad **warmtepomp-offerte.nl** aan, niet warmtepompradar.nl.\n\n- warmtepompradar.nl: **0** zoekopdrachten per maand.\n- warmtepomp-offerte.nl: **1.900** per maand, met koopintentie.\n\nDe criticus (ander model) is het eens, maar wijst erop dat een nieuw domein traag rankt. Het besluit staat in je inbox.",
      result: {
        taskId: "tsk_domain",
        outcome: "needs-decision",
        text: "Advies: niet warmtepompradar.nl (0 zoekvolume) maar warmtepomp-offerte.nl (1.900 per maand). Het besluit staat in je inbox.",
      },
    }),
  },
  {
    match: /goedkeur|akkoord|wacht|approv|waiting/i,
    reply: () => ({
      text: "Er wachten drie dingen op je akkoord. De belangrijkste: **de herschreven pagina /warmtepomp-kopen publiceren** (Noor). Verwacht effect: CTR van 2,1% naar ongeveer 3% binnen 28 dagen; de vorige versie blijft bewaard.\n\nJe vindt ze alle drie in de inbox.",
    }),
  },
  {
    match: /wijzig|change|titel|title|faq/i,
    reply: () => ({
      text: "De laatste gemeten wijziging: de nieuwe titel van /kosten op zonnepaneel-gids.nl. De CTR ging van **2,6%** naar **3,4%**; hij blijft staan. Alle wijzigingen met hun meting staan onder Beslissingen › Wijzigingen.",
    }),
  },
  {
    match: /seo|audit|posit|rank/i,
    reply: () => ({
      text: `De SEO-audit van warmtepomp-wijzer.nl is bijna klaar. Tot nu toe de drie grootste problemen, elk met bewijs:

| Probleem | Bewijs | Verwacht effect |
|---|---|---|
| /warmtepomp-kopen beantwoordt zoekvragen niet | 14.200 vertoningen zonder klik (28 d) | CTR 2,1% → ±3% |
| 4 kapotte interne links | Crawl van 186 pagina's | Klein |
| Trage productsjabloon (LCP 3,9 s) | Core Web Vitals | Posities +1 à 2 |`,
    }),
  },
];

export function demoReply(text: string, ctx: { costToday: string }): DemoReply {
  for (const r of rules) if (r.match.test(text)) return r.reply(ctx);
  return {
    text: "Genoteerd. Ik heb de data bekeken: op dit moment is er **niets nodig**. De doelen lopen op schema en geen enkele routine vond iets dat actie vraagt.\n\nWil je dat ik er een taak van maak? Zeg dan wat het resultaat moet zijn.",
  };
}
