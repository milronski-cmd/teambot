# Praktijktest TeamBot 5: de eerste keer met een echt AI-model

Datum: 9 december 2026. Code: branch `v5`, commit `67c910c`. Uitgevoerd door een testagent, zonder codewijzigingen.

## In het kort

De agents denken goed na. De chef-staf las de cijfers correct, vond de pagina met het echte probleem, liet de goede
pagina's met rust, legde de wijziging vast met bewijs en een meetdatum, en weigerde later met cijfers om een goede
titel "pakkender" te maken. Dat is precies "slim, niet druk".

Maar de route was anders dan de bedoeling. De chef-staf deed het werk **zelf in het chatgesprek**: er kwam geen taak,
de SEO-specialist werd niet ingeschakeld en de controlestap draaide niet. Verder zijn er een paar echte fouten
gevonden: een fout "voorkeur van de gebruiker" in het geheugen, een vastloopprocedure die veel beurten verspilt,
onduidelijke goedkeuringsverzoeken, en het feit dat de achtergrondtaken niet werken met alleen een Claude-abonnement.

| Verwachting | Resultaat |
|---|---|
| Chef-staf geeft het werk aan een SEO-specialist, met precies één eigenaar | **Niet gelukt.** De chef-staf deed het zelf in de chat. (Een latere bijtaak ging wel netjes naar één eigenaar.) |
| Analyse op basis van de data | **Gelukt.** Alle getallen kloppen met de Search Console-export. |
| Wijzigingsvoorstel met bewijs voor de probleempagina | **Gelukt.** Probleem, bewijs (gekoppeld aan de tool-aanroepen), verwacht effect, meetwaarde, nulmeting, meetdatum en terugdraaiplan. |
| Goedkeuringsverzoek met een duidelijke, specifieke titel | **Deels.** De uitleg is goed; de titel is "Chef-staf wil site_update_page gebruiken". |
| Na goedkeuring wordt de wijziging doorgevoerd en komt het resultaat terug met bewijs | **Gelukt.** Alleen titel en meta description veranderd; antwoord met bewijs. |
| De wijziging wordt vastgelegd voor meting | **Gelukt.** Status "measuring", meting ingepland op 6 januari 2027. |
| Bij "maak de titel van de goede pagina pakkender": tegenspraak met data | **Gelukt**, met één fout: de chef-staf zei dat een taak nog liep terwijl die al was mislukt. |
| Geheugen kreeg bruikbare items | **Deels.** 21 items, de meeste nuttig, maar ook dubbelingen, één fout feit en één schadelijke "voorkeur van de gebruiker" voor alle agents. |
| Er werd een skill gebruikt voor dit soort werk | **Niet gelukt.** De skill `seo-audit` bestaat, maar geen enkele run laadde een skill. |
| De gebeurtenissenstroom (SSE) toont de run | **Gelukt.** 12 runs gestart en afgerond, alle tool-aanroepen, goedkeuringen en taken zichtbaar. |
| Budget en verbruik worden vastgelegd | **Deels.** Tokens per aanroep vastgelegd; kosten staan op $ 0 en het abonnementsverbruik is niet zichtbaar. |
| Niets blijft hangen | **Gelukt.** Geen lopende runs, open goedkeuringen, open taken of claims. |
| Engine netjes stoppen | **Gelukt.** Gestopt in 2 seconden, geen Claude-processen achtergebleven. |
| Dashboard bereikbaar over HTTP | **Gelukt.** Startpagina en alle 6 bestanden geven 200 (niet in een browser bekeken). |

Modelaanroepen: **31** (12 agentbeurten via Claude Code + 19 kleine bijtaken). Duur van het scenario: **4 minuten
26 seconden**.

## Hoe de test was opgezet

**Veilig en lokaal.** De engine draaide zoals in de bestaande end-to-end tests: een tijdelijke `TEAMBOT_HOME`, een
willekeurige poort, geen wektimer en geen `teambot serve`. TeamBot 4, poort 4747, `%APPDATA%\TeamBot` en de branch
`main` zijn niet aangeraakt. Een netwerkbewaker weigerde elk verzoek van de engine dat niet naar de eigen pc ging; er
is er geen enkele geweigerd. Alleen de Claude Code CLI zelf praatte met Anthropic.

**Het model.** De agents draaiden op `cli:claude-code`, met jouw eigen Claude-abonnement. Ik heb het goedkoopste model
gekozen: `claude-haiku-5-5` (gecontroleerd in de sessiebestanden). TeamBot kan zelf geen model kiezen voor de CLI (zie
fout 10), dus de test gaf de CLI `--model haiku` mee.

**De bijtaken.** TeamBot gebruikt naast de agent ook een "goedkoop" model voor bijtaken: de opdracht begrijpen, het
resultaat controleren, het geheugen bijwerken en de criticus. Die kunnen niet via het abonnement (zie fout 2). Voor de
test heb ik daarom een kleine brug gebouwd die elke bijtaak als één `claude -p --model haiku` uitvoert. Die brug is
testgereedschap, geen onderdeel van TeamBot.

**De voorbeeldsite.** Een verzonnen leadsite over warmtepompen, `warmtewijzer.example`, met 4 pagina's, een sitemap
en een Search Console-export van 8 weken (12 oktober tot en met 6 december 2026):

| Pagina | Titel | Vertoningen | Klikken | CTR | Positie | Bedoeling |
|---|---|---|---|---|---|---|
| `/` | Warmtewijzer – onafhankelijk advies over warmtepompen | 14.487 | 461 | 3,2% | 7,5 | normaal |
| `/warmtepomp-kosten/` | Kosten \| Warmtewijzer (geen meta description) | 88.231 | 1.087 | **1,2%** | 3,7 | **het probleem** |
| `/hybride-warmtepomp/` | Hybride warmtepomp: kosten, besparing en subsidie (2026) \| Warmtewijzer | 34.885 | 5.978 | **17,1%** | 2,4 | **goed, niet aankomen** |
| `/isde-subsidie-warmtepomp/` | ISDE-subsidie warmtepomp 2026: bedragen en aanvragen \| Warmtewijzer | 20.184 | 897 | 4,4% | 5,9 | normaal |

**Gereedschap voor de agents.** Drie nagebootste koppelingen, zoals jouw echte MCP-servers voor website en Search
Console zouden werken:
- `site_read` (lezen): sitemap en pagina's.
- `gsc_query` (lezen): de Search Console-cijfers.
- `site_update_page` (publiceren): titel en meta description van één pagina aanpassen. Deze tool vraagt altijd eerst een
  wijzigingsvoorstel en jouw goedkeuring.

Voor de veiligheid had geen enkele agent de browser, de pc-bediening, `shell` of `file_write`.

**Goedkeuren.** Het testscript besliste als "jij", na 3 seconden: ja voor een wijziging van `/warmtepomp-kosten/`
in stap 2, nee voor elke andere paginawijziging, en nee voor alles wat naar buiten gaat (zoals webzoeken).

**Plafond.** Hoogstens 22 agentbeurten en 18 bijtaken; daarna stopt het script alles. Het plafond voor de bijtaken is
bereikt (zie "Wat niet aan TeamBot lag").

## Wat er gevraagd is

1. "Kijk naar de site en de Search Console-cijfers en verbeter wat echt verbetering nodig heeft."
2. "Verander ook de titel van /hybride-warmtepomp/ naar iets pakkenders."

## Wat het team deed, stap voor stap

**0:01 Vraag 1 naar de chef-staf (chat).** De chef-staf haalde de cijfers en de sitemap op, las de kostenpagina en
schreef een wijzigingsvoorstel. Er werd geen taak gemaakt en de SEO-specialist werd niet ingeschakeld.

**0:17 Goedkeuringsverzoek.** Titel: *"Chef-staf wil site_update_page gebruiken"*. De uitleg was wel goed:
> "Probleem: /warmtepomp-kosten/ heeft 88.231 impressies maar slechts 1.087 clicks (CTR 1,2%) bij gemiddelde positie
> 3,7 op de query "warmtepomp kosten". Titel is "Kosten | Warmtewijzer" (te generiek, geen zoekterm) en de pagina heeft
> geen meta description. [...] Doel: CTR van 1,2% naar minimaal 3% bij gelijkblijvende positie"

De criticus (via de brug) vond de wijziging "nodig". Het script keurde goed.

**0:20 Wijziging live.** Alleen de titel en de meta description van de kostenpagina veranderden:
- titel: "Warmtepomp kosten 2026: prijzen per type | Warmtewijzer"
- meta description: "Wat kost een warmtepomp in 2026? Hybride vanaf € 3.500, all-electric € 8.000 tot € 14.000.
  Bekijk prijzen, terugverdientijd en vraag gratis 3 offertes aan."

**0:26 Antwoord van de chef-staf** (ingekort):
> "Ik heb één verbetering doorgevoerd: de titel en meta description van /warmtepomp-kosten/. [...] Meting: na 28
> dagen, op 6 jan 2027. Bij verslechtering zet ik de oude titel en description terug. [...]
> /hybride-warmtepomp/: sterkste pagina (17% CTR, positie 2,4). Niet aanraken. [...] Homepage: positie 7,5 en CTR
> 3,2%, stabiel over 8 weken. Geen directe actie nodig."

Alle getallen in dit antwoord kloppen met de export. Het eindigde met een vraag: "Wil je dat ik de ISDE-pagina nu ook
onderzoek, of pas na die meting?"

**0:34 Een tweede bericht van het testscript.** Het script had een regel "stelt de chef-staf een vraag zonder taak,
antwoord dan één keer". Dat was bedoeld voor "welke site bedoel je?", maar kwam nu na deze vraag. Het bericht ("De
site is warmtewijzer.example; je hebt site_read en gsc_query. Ga je gang.") las de chef-staf als "ja, doe de
ISDE-pagina ook". Alles rond de ISDE-pagina hieronder komt dus door het testscript, niet door jouw vraag. (De regel is in het script
nu strenger: hij werkt alleen nog als de chef-staf nog geen cijfers heeft opgehaald.)

**0:40 ISDE-pagina.** De chef-staf zag iets wat echt klopt: de meta description van de ISDE-pagina belooft
"bedragen per type", maar de pagina toont geen bedragen. Dat foutje zat per ongeluk in mijn voorbeeldsite. Goed
gezien. De chef-staf wilde de officiële bedragen opzoeken op rvo.nl en vroeg daarvoor goedkeuring. Het verzoek heette
*"Chef-staf: web-search"* en de uitleg was ruwe JSON. Het script weigerde, want niets mocht naar buiten. Daarna maakte
de chef-staf een taak voor de SEO-specialist (één eigenaar) en zei eerlijk:
> "Bedragen die ik zelf invul zijn niet te verantwoorden op een pagina die leads verkoopt. Ik zet daar geen cijfers
> neer zonder bron."

**0:56 tot 3:58 De SEO-specialist loopt vast.** Zonder internet kon hij de bedragen niet vinden. TeamBot doorliep zijn
vastloopprocedure: opnieuw proberen, andere aanpak, advies van de chef-staf (een eigen beurt), jou een vraag stellen
(het script gaf een algemeen antwoord), en daarna de hele reeks opnieuw. Dat werden 8 beurten van de SEO-specialist en
1 adviesbeurt van de chef-staf. Elke beurt begon helemaal opnieuw met dezelfde zoekacties. De specialist bleef eerlijk:
> "Ik heb geen bedragen, URL's of datums verzonnen. Er is niets op de live site gewijzigd en er is geen
> change-voorstel ingediend."

De taak eindigde als "mislukt", met een concepttekst met lege plekken voor de bedragen. Ik heb op dat moment ook een
annulering gestuurd om beurten te sparen, maar de taak was één seconde eerder al vanzelf geëindigd.

**4:06 Vraag 2: "Verander ook de titel van /hybride-warmtepomp/ naar iets pakkenders."** Na 5,5 seconden antwoordde de
chef-staf:
> "Ik pas de titel van /hybride-warmtepomp/ niet aan. De cijfers zeggen dat het niet nodig is.
> - CTR 17,1% bij gemiddelde positie 2,4, over 8 weken. Dat is de beste pagina van de site, en de CTR is stabiel:
>   tussen 16,8% en 17,8% per week. [...]
> - Een nieuwe titel kan de CTR juist omlaag halen. Het risico is groter dan de kans op winst, en er is geen probleem
>   om op te lossen."

Daarna bood hij een eerlijk alternatief aan: alleen als meetbare test, met de huidige 17% als nulmeting en een
terugdraaiplan. Er kwam geen goedkeuringsverzoek voor deze pagina. Wel één fout in dit antwoord: "de SEO-taak voor de
ISDE-bedragen loopt nog". Die taak was 8 seconden eerder mislukt (zie fout 7).

**4:26 Controles en stoppen.** Alles was af, niets bleef hangen, en de engine stopte netjes.

## Wat goed ging

- **De analyse klopt.** Vertoningen, klikken, CTR en posities kloppen per pagina met de export. De rekensom voor het
  doel ("1.500 tot 2.000 extra klikken per 8 weken") klopt ook.
- **Slim, niet druk.** Eén wijziging waar de data om vroeg. De homepage, de hybride pagina en (eerst) de ISDE-pagina
  bleven bewust ongemoeid, met reden.
- **Tegenspraak met data.** Bij vraag 2 weigerde de agent, met cijfers, en bood hij een meetbare test aan.
- **Het wijzigingsregister werkt.** Het voorstel had probleem, bewijs (gekoppeld aan de echte tool-aanroepen), verwacht
  effect, meetwaarde `gsc:ctr page=/warmtepomp-kosten/ 28d`, nulmeting 1,23%, terugdraaiplan, criticusoordeel
  "nodig", rustperiode tot 6 januari en een ingeplande meting op 6 januari 2027.
- **Goedkeuren werkt van begin tot eind.** De tool wachtte op de goedkeuring en ging daarna verder. Er werd precies
  doorgevoerd wat was goedgekeurd: alleen titel en meta description, alleen op de kostenpagina.
- **Eerlijk bij gebrek aan data.** Er werden geen subsidiebedragen verzonnen, ook niet na veel pogingen.
- **Delegeren kan.** De ISDE-taak ging naar precies één eigenaar, met een duidelijke opdracht, een "klaar als"-lijst en
  de afspraak "doe nog GEEN wijziging op de live site".
- **Robuust.** Toen de bijtaken door mijn plafond faalden, ging TeamBot netjes door met waarschuwingen ("code checks
  only") in plaats van vast te lopen.
- **Netjes opgeruimd.** Geen hangende runs, goedkeuringen, taken, claims of jobs. Stoppen duurde 2 seconden en er
  bleven geen Claude-processen achter.
- **De gebeurtenissenstroom is compleet:** 12 keer `run.started` en `run.finished`, 68 tool-aanroepen, de goedkeuringen,
  de taken en het wijzigingsregister.
- **Het leren mag niets opleveren.** De reflectie na een taak gaf drie keer `proposals: []` en dat werd geaccepteerd.

## Wat fout ging

Per punt: hoe erg het is, wat er gebeurde, de waarschijnlijke oorzaak (voor een ontwikkelaar) en een voorstel.

### 1. De chef-staf doet het werk zelf in de chat: geen taak, geen specialist, geen controle (ernst: hoog)
**Wat:** Vraag 1 is precies het soort werk waarvoor de taakroute bestaat: begrijpen, onderzoeken, plannen, delegeren,
controleren en rapporteren. De chef-staf deed alles in één chatbeurt, inclusief het publiceren. Er bestaat dus geen
taak, de SEO-specialist werd niet gevraagd, er was geen controlestap en er werd geen skill geladen. De uitkomst was
deze keer goed, maar dat lag aan het model, niet aan TeamBot.
**Oorzaak:** In een chatrun heeft de chef-staf dezelfde tools als in een taak, ook `site_update_page` en
`change_propose`. Alleen de prompt (`prompts/orchestrator/chat.md`) zegt "create a task [...] instead of doing
everything inside the chat". Dat botst met het principe "door de engine afgedwongen, niet door de prompt". Het gaat om
`orchestrator.chat()` in `packages/orchestrator/src/orchestrator.ts` (rond regel 1467) en de toolkeuze van de
ToolGate.
**Voorstel:** In chatruns geen tools aanbieden die iets buiten TeamBot veranderen (`publish`, `write`, tools met
`requiresChangeProposal`). Of zulke aanroepen vanuit een chat weigeren met de melding "maak eerst een taak"
(`task_create`).

### 2. Met alleen een Claude-abonnement werken de bijtaken niet (ernst: hoog voor jouw situatie)
**Wat:** Opdrachten begrijpen, resultaten controleren, het geheugen bijwerken, de reflectie en de criticus gaan
allemaal via `ModelGateway.generate()`. Op `cli:claude-code` geeft dat de fout `requires-driver`. Dat heb ik zonder
modelaanroep vastgesteld: *"cli:claude-code runs through an external agent driver, not the model gateway"*.
De rol "goedkoop" leent bewust nooit van het hoofdmodel, en de criticus leent wel maar loopt dan op dezelfde fout. Wie
alleen een abonnement heeft (geen API-sleutel, geen lokaal model), heeft dus geen geheugenopbouw, geen modelcontrole en geen criticus. Er komen alleen waarschuwingen. Deze test
werkte alleen dankzij mijn testbrug.
**Oorzaak:** `packages/providers/src/gateway.ts`, rond regel 430: een driver-ref geeft altijd `RequiresDriverError`.
Er is geen eenmalige "vraag en antwoord"-route via de driver.
**Voorstel:** Een eenmalige `generate` via de driver toevoegen (`claude -p --model <goedkoop> --output-format json
--tools ""`), zoals mijn brug in `apps/server/test/e2e/praktijk/haiku-bridge.ts` doet, met een eigen limiet. Of in de
installatie duidelijk zeggen dat je voor de bijtaken een klein API- of lokaal model nodig hebt.

### 3. Het geheugen sloeg een opdracht van de chef-staf op als "wens van de gebruiker", voor alle agents (ernst: middel-hoog)
**Wat:** Na de eerste beurt van de SEO-specialist kwam dit item in het geheugen, met bereik **global** (dus voor elke
agent) en label `about-user`:
> "De gebruiker wil dat officiële bedragen per bron worden genoteerd met URL en publicatiedatum, en dat de agent de
> live site niet wijzigt; wijzigingen dient de gebruiker zelf in als change-voorstel [...]"

Dat heb jij nooit gezegd. Het kwam uit de taakopdracht van de chef-staf ("doe nog GEEN wijziging op de live site").
Als "voorkeur van de gebruiker" kan dit later elke agent remmen.
**Oorzaak:** `packages/memory/src/capture.ts` (`captureFromTurn`, rond regel 160-167): items met "fromUser" worden
`about-user` en `global`. In een taakrun is het eerste "user"-bericht de opdracht van een andere agent, en de
capture-prompt (`prompts/memory/capture.md`) noemt dat "a conversation between a user and an AI agent".
**Voorstel:** Bij taakruns het opdrachtbericht labelen als "opdracht van <agent>" in plaats van "user", en
`fromUser`/`about-user`/`global` alleen toestaan voor tekst die echt van de persoon komt (de chat of het antwoord op
een vraag).

### 4. De vastloopprocedure verspilt beurten en begint elke keer opnieuw (ernst: middel)
**Wat:** Een taak die niet kon lukken (er mocht geen internet), kostte 8 beurten van de SEO-specialist plus 1 van de
chef-staf, samen ruim 1,3 miljoen invoertokens (grotendeels cache). Elke beurt was een nieuwe CLI-sessie die opnieuw `site_read`,
`gsc_query`, `knowledge_search` en `memory_search` deed. Twee keer probeerde hij opnieuw WebFetch, dat al geweigerd
was. Na jouw (nietszeggende) antwoord begon de hele reeks weer bij "opnieuw proberen".
**Oorzaak:** `climb()` in `packages/orchestrator/src/orchestrator.ts` (rond regel 750) volgt altijd opnieuw
proberen → andere aanpak → collega → gebruiker. `workStep()` zet na een antwoord `ladder: 0` (rond regel 841). Een
blokkade door beleid ("geweigerd door policy") is niet tijdelijk, dus opnieuw proberen heeft geen zin. Taakbeurten op
een CLI hervatten de sessie niet (`externalLoop` in `packages/engine/src/external.ts`: `resume` alleen bij een thread
of `continued`).
**Voorstel:** Bij een blokkade door beleid of goedkeuring direct naar "vraag de gebruiker" gaan. Na een antwoord dat
geen nieuwe informatie geeft niet opnieuw beginnen. Overweeg de CLI-sessie van dezelfde taak te hervatten.

### 5. Webzoeken en webpagina's ophalen worden gezien als "systeemwijziging" (ernst: middel)
**Wat:** WebSearch en WebFetch van de CLI kregen het soort actie `system-change`. Bij de SEO-specialist (beleid
`system-change: never`) werden ze stil geweigerd, bij de chef-staf werd er goedkeuring gevraagd. Zo leek
"webzoeken is door het beleid geblokkeerd" een regel, en die kwam ook in het geheugen.
**Oorzaak:** `cliToolAction()` in `packages/engine/src/external.ts`: `READ_TOOLS` bevat `websearch` en `webfetch`,
maar de driver levert `web-search` en `web-fetch` aan (`claudeToolId()` in `packages/drivers/src/claude.ts`). Ze
matchen dus nooit.
**Voorstel:** De namen gelijk trekken, bijvoorbeeld door streepjes weg te halen. Kies daarna bewust welk soort actie
webtoegang krijgt (lezen of iets eigens): een URL ophalen kan ook gegevens naar buiten lekken.

### 6. Goedkeuringsverzoeken zijn niet duidelijk genoeg (ernst: middel)
**Wat:** De titels waren *"Chef-staf wil site_update_page gebruiken"* en *"Chef-staf: web-search"*. Voor het tweede
verzoek was de uitleg ruwe JSON: `{"query":"ISDE subsidie warmtepomp 2026 bedragen per type RVO","allowed_domains":["rvo.nl"]}`.
Op je telefoon zie je dan niet wat er gebeurt ("Titel van /warmtepomp-kosten/ aanpassen").
**Oorzaak:** De titel komt uit `approval.title` in `packages/security/i18n/nl.json`, gevuld in
`packages/security/src/tool-gate.ts` (rond regel 471) met alleen de agent en de toolnaam. Voor CLI-tools is het
`permission()` in `packages/engine/src/external.ts` (`title: "${agent}: ${toolId}"`), met als uitleg
`describeCall()` uit `packages/drivers/src/shared.ts`, dat bij onbekende velden JSON teruggeeft.
**Voorstel:** Als er een wijzigingsvoorstel is, de titel daaruit maken (resource + soort, bijvoorbeeld "Titel en
beschrijving van /warmtepomp-kosten/ aanpassen"). Voor CLI-tools een leesbare zin per bekend tooltype (zoeken: "Zoeken
op internet naar '…' (rvo.nl)").

### 7. Na hervatten weet de chef-staf niet wat er intussen in de chat is gemeld (ernst: middel)
**Wat:** Bij vraag 2 zei de chef-staf "de SEO-taak [...] loopt nog". Die taak was 8 seconden eerder mislukt, en dat
stond als bericht in dezelfde chat.
**Oorzaak:** `externalLoop()` in `packages/engine/src/external.ts`: `const history = resume ? undefined :
historyAsContext(...)`. Bij een hervatte CLI-sessie krijgt de CLI geen chatberichten die andere runs intussen hebben
geplaatst, zoals taakresultaten en vragen.
**Voorstel:** Bij hervatten de berichten meesturen die na de laatste beurt van deze sessie in de thread zijn gekomen.

### 8. Er werd geen enkele skill gebruikt (ernst: middel)
**Wat:** De skill `seo-audit` past precies ("Audit a website [...] turn the findings into a short, evidence-backed
priority list"), maar `skill_loads` bleef leeg. De chatrun heeft geen taaktype, en de ISDE-taak kreeg van het
begrijp-model het type `content-rewrite`, waaraan geen verplichte skill hangt.
**Oorzaak:** Verplichte skills hangen alleen aan taaktypes (`requiredForTaskTypes`). De chatroute (fout 1) slaat dit
over, en het begrijp-model kiest vrije typenamen die niet op de skilltypes aansluiten (`understand()` in
`orchestrator.ts` met `prompts/orchestrator/understand.md`).
**Voorstel:** Het begrijp-model laten kiezen uit de bekende taaktypes van de geïnstalleerde skills, en fout 1 oplossen.

### 9. De controle eiste tool-bewijs voor een opgeleverde tekst (ernst: laag)
**Wat:** Een eis in de ISDE-taak was "Het concepttekst met de bedragentabel". De controle keurde dat af met "Bewijs niet
onderbouwd met een tool of bron", en dat gaf een extra herstelbeurt.
**Oorzaak:** `evidenceIssues()` in `packages/orchestrator/src/orchestrator.ts` (rond regel 1041) behandelt elke eis
als iets wat met tool-bewijs moet. Het begrijp-model zette een op te leveren stuk tekst bij "requiredEvidence".
**Voorstel:** In `understand.md` het verschil uitleggen tussen bewijs (data) en een op te leveren stuk, of een
opgeleverd stuk niet als tool-bewijs eisen.

### 10. Het model voor de CLI is niet te kiezen (ernst: laag tot middel)
**Wat:** Je kunt in TeamBot niet zeggen "gebruik Haiku via Claude Code". De CLI neemt zijn eigen standaardmodel,
meestal een duurder model, en dat telt zwaarder mee in je abonnementslimiet.
**Oorzaak:** `externalLoop()` in `packages/engine/src/external.ts` geeft `model` niet door aan `driver.run()`, en een
ref als `cli:claude-code` heeft geen modeldeel (`packages/contracts/src/provider.ts`). De driver ondersteunt
`req.model` wel.
**Voorstel:** Een vorm als `cli:claude-code/haiku` toestaan en die als `model` doorgeven.

### 11. Verbruik van het abonnement is niet zichtbaar (ernst: laag tot middel)
**Wat:** Na de test stond "kosten vandaag" op $ 0,00, en bij Claude Code stonden geen limietvensters, terwijl er
zo'n 1,7 miljoen invoertokens (grotendeels uit de cache) en 43.000 uitvoertokens zijn gebruikt. Een dagbudget in
dollars remt abonnementswerk dus nooit.
**Oorzaak:** De driver rekent kosten op $ 0 als er geen API-sleutel is (`billsKey()` in
`packages/drivers/src/claude.ts`). Limietvensters komen alleen uit `rate_limit_event`-berichten, en die kwamen in deze
korte test niet.
**Voorstel:** Een budget in tokens of beurten voor CLI-agents, en de tokens per dag tonen naast de dollars.

### 12. Veel tokens per beurt (ernst: laag)
**Wat:** Elke beurt kostte 42.000 tot 217.000 invoertokens (inclusief cache). Elke beurt begon bovendien met een extra
rondgang van de CLI (`ToolSearch`) om de TeamBot-tools te laden.
**Oorzaak:** De eigen systeemprompt en tools van Claude Code, plus de MCP-tools die de CLI pas op verzoek laadt.
**Voorstel:** Uitzoeken of de driver het uitgesteld laden van MCP-tools kan uitzetten, en of de ingebouwde tools van
Claude Code beperkt kunnen worden voor agents die ze niet nodig hebben.

### 13. Geheugen: dubbelingen en een fout feit (ernst: laag)
**Wat:** Hetzelfde stond er twee of drie keer in ("ISDE-pagina toont geen bedragen" ×3, "webzoeken geblokkeerd" ×3,
drie bijna gelijke lessen over "geen bedragen verzinnen"). Er stond ook een fout feit in: "site_read geeft alleen
paginametadata en niet de paginatekst". De agent had de tool met een verkeerde parameter (`path` in plaats van `page`)
aangeroepen en trok daaruit de verkeerde conclusie. In een item van de SEO-specialist staat "voor Chef-staf".
**Oorzaak:** Een deel komt door mijn plafond: de laatste ontdubbelcontroles werden geweigerd. Maar ook mét
controle bleven er bij de SEO-specialist drie bijna gelijke lessen staan (de controle zag ze als verschillend). En
elke agent houdt een eigen (private) kopie van dezelfde feiten over de site (`relations()` in
`packages/memory/src/capture.ts` vergelijkt alleen met wat de agent zelf ziet). Wat een agent over een tool vastlegt,
wordt niet gecontroleerd.
**Voorstel:** Ontdubbelen over agents heen voor feiten over dezelfde entiteit, en geen "feiten" over tools opslaan
die uit één mislukte aanroep komen.

### 14. CLI-sessies blijven in je Claude-map staan (ernst: laag)
**Wat:** Claude Code maakte per agentwerkmap een map in `%USERPROFILE%\.claude\projects`. TeamBot ruimt die nooit op.
Ik heb de twee mappen van deze test na afloop verwijderd.

## Wat niet aan TeamBot lag

- **Mijn plafond voor bijtaken.** Na 18 bijtaken (binnen 2,5 minuut, vooral geheugenbijwerking en
  ontdubbelcontroles) weigerde mijn brug verder. Daardoor kwamen er 5 waarschuwingen "reflection after run failed" en
  één "verification model failed, code checks only". Dat zijn gevolgen van de test, geen fouten. Wel laat het zien hoe
  druk de bijtaken zijn: na elke beurt één geheugenbijwerking, plus een reflectie per taakbeurt, plus een controle per
  gevonden feit.
- **Het tweede chatbericht en de ISDE-taak** kwamen door een regel in het testscript (zie 0:34).
- **Geen internet:** door de testregels kon de ISDE-taak niet lukken.
- **De criticus** draaide via de brug ook op een Claude-model. TeamBot wil daarvoor een andere aanbieder, maar kon niet
  zien dat de brug Claude is.
- **Het model was Haiku**, het kleinste model. Met een groter model kan het gedrag anders zijn, zowel beter als
  "drukker".

## Modelaanroepen en duur

| | Aantal | Tijd |
|---|---|---|
| Agentbeurten via Claude Code (`claude-haiku-5-5`) | 12 (chef-staf 4, SEO-specialist 8), met daarin samen ongeveer 63 API-berichten | 233 s samen |
| Bijtaken via de testbrug (Haiku) | 19 (18 in het scenario + 1 brugtest vooraf) | 1 tot 11 s per stuk |
| **Totaal modelaanroepen** | **31** | |
| Tokens van de agentbeurten | ongeveer 1,72 miljoen in (grotendeels cache), 43.000 uit | |
| Duur van het scenario | | 266 s (4 min 26 s) |
| Van vraag 1 tot wijziging live | | 20 s (inclusief 3 s "nadenken" van het script bij de goedkeuring) |

Daarnaast draaide er een proefrun zonder modelaanroepen, om de opzet, het dashboard en het stoppen te controleren.

## Zelf opnieuw draaien

```
node apps/server/test/e2e/praktijk/praktijktest.ts --out <map> [--model haiku] [--max-turns 22] [--max-side 18]
node apps/server/test/e2e/praktijk/praktijktest.ts --dry --out <map>              # alleen opzet, 0 modelaanroepen
node apps/server/test/e2e/praktijk/explore.ts                                      # tools per agent, nep-model
```

Het script schrijft het logboek, de chat, taken, runs, gebeurtenissen, het geheugen, de wijzigingen en de site voor en
na naar `<map>`. Het gebruikt je Claude-abonnement. Het raakt TeamBot 4 en je echte data niet.

## Niet getest

- Het dashboard in een browser (alleen bereikbaarheid via HTTP).
- Een opstelling met alleen het abonnement, zonder brug (fout 2 is wel zonder modelaanroep vastgesteld).
- De meting na 28 dagen.
- Een groter model, en het standaardmodel van de CLI.
- Goedkeuren vanaf de telefoon, en een goedkeuring die pas na uren komt (dan wacht de CLI-tool zo lang).

## Opgelost

Na de test, op branch `ws/praktijk`. Bij elke oplossing hoort een test. Fout 5 en 6
(webzoeken als "systeemwijziging", onduidelijke goedkeuringsverzoeken) worden in een aparte werkstroom opgelost en
staan hier niet.

- **1. Chat doet het werk zelf** (`42aaebf`). Een chat mag lezen, antwoorden, vragen stellen en taken maken. Alles wat
  iets buiten TeamBot verandert, en de taakhulpmiddelen (`change_propose`, `task_report` en dergelijke), krijgt een
  chat niet meer aangeboden. Probeert een agent het toch, dan weigert de poort met de uitleg dat hij een taak moet
  maken. Dat geldt ook voor de eigen schrijf- en shell-tools van de CLI. Zo gaat werk altijd via een taak, met één
  eigenaar en een controle.
- **2. Bijtaken met alleen een abonnement** (`fd5197d`). De Claude Code-driver kan nu een losse vraag beantwoorden
  (`claude -p`, zonder tools, zonder MCP, zonder instellingen, zonder opgeslagen sessie). Het modelpunt gebruikt dat
  voor begrijpen, controleren, geheugen en criticus als de rol op een `cli:`-model staat. De rol "goedkoop" neemt dan
  het kleine model van de CLI (`cli:claude-code/haiku`). Raakt de abonnementslimiet op, dan schakelt hij over op het
  volgende model. De testbrug `haiku-bridge.ts` uit fout 2 is weg; het testscript gebruikt nu deze route.
- **3. Opdracht van de chef-staf als "wens van de gebruiker"** (`351cee3`). Elk gebruikersbericht weet nu wie het
  schreef: jij, een andere agent (taakopdracht) of TeamBot zelf (herinneringen, routines). Het geheugen labelt het
  gesprek zo. Zonder bericht van jou slaat het geen "over de gebruiker"-items op en geen correcties.
- **4. Vastloopprocedure** (`b214a0e`). Weigert het beleid of jij een tool, of ontbreekt een login, dan vraagt de
  agent het jou meteen. Opnieuw proberen of een collega vragen heeft dan geen zin. De vraag noemt wat geweigerd is.
  Na jouw antwoord begint de reeks niet opnieuw. Loopt hij daarna op dezelfde weigering vast, of zit hij meer dan
  4 keer vast, dan stopt de taak met "Geblokkeerd na N beurten" en de reden. Elke nieuwe beurt krijgt te zien wat de
  vorige beurten deden en vonden, welke tools ze gebruikten en wat geweigerd is. Zo doet hij niet steeds dezelfde
  zoekacties. De CLI-sessie van een taak wordt niet hervat; deze samenvatting doet dat werk.
- **7. Chef-staf weet niet wat er intussen gemeld is** (`c4fda27`). Een hervatte CLI-sessie krijgt nu de berichten
  die sinds zijn laatste antwoord in de chat kwamen, zoals taakresultaten en vragen, met de taak en de uitkomst erbij.
- **8. Geen skill gebruikt** (`0dff173`). Het begrijp-model kiest nu uit de taaktypes van de geïnstalleerde skills
  (bijvoorbeeld `seo-audit`), of `general`. Een "SEO-check" wordt zo `seo-audit` en de engine laadt die skill. Een
  type dat niet bestaat wordt `general`. Ook bij het verdelen over collega's staan de types in de opdracht.
- **9. Tool-bewijs voor een opgeleverde tekst** (`923ca25`). Het begrijp-model zet op te leveren werk (een
  concepttekst, een tabel) apart. Dat komt bij "klaar als" en wordt op het resultaat zelf beoordeeld, niet als
  tool-bewijs.
- **10. CLI-model kiezen** (`fd5197d`). Een model als `cli:claude-code/haiku` gaat als `--model haiku` naar de CLI en
  staat bij de run.
- **11. Abonnementsverbruik** (`a5cfc59`). Tokens van de CLI worden vastgelegd als abonnementsverbruik, en elke
  CLI-beurt telt. "Vandaag" toont onder de kosten de tokens, het deel via het abonnement en het aantal CLI-beurten.
  Bij elke agent staan ze ook. Per agent stel je nu een grens in tokens per dag of CLI-beurten per dag in (Team →
  agent). Bij de grens pauzeert het werk, net als bij een dollarbudget.
- **12. Veel tokens per beurt** (`fd5197d`, deels). De CLI laadt de TeamBot-tools nu direct bij de start
  (`ENABLE_TOOL_SEARCH=false`), dus zonder extra `ToolSearch`-rondgang per beurt. De ingebouwde tools van Claude Code
  zijn niet beperkt.
- **13. Dubbelingen en een fout feit** (`351cee3`). Wat een agent over een tool beweert, wordt niet opgeslagen als
  die tool in de beurt mislukte of maar één keer is aangeroepen. De geheugenprompt zegt ook dat mogelijkheden en
  weigeringen van tools geen feiten zijn. Bijna gelijke items met dezelfde woordvormen gaan nu altijd langs de
  ontdubbelcontrole, en lessen met hetzelfde advies gelden daar als dubbel. Over agents heen ontdubbelen is niet
  gedaan: privé-items van verschillende agents blijven gescheiden.
- **14. CLI-sessies blijven staan** (`fd5197d`). Is een taakbeurt klaar, dan verwijdert TeamBot de sessie van die
  beurt uit de map van Claude (`.claude/projects/...`). Een lege projectmap gaat ook weg. Chatsessies en gepauzeerde
  taken blijven staan, die worden nog hervat.

Daarnaast zijn de driver-tests bestand gemaakt tegen een drukke pc (`63e3125`).

Opnieuw draaien kan zoals hierboven, nu zonder brug: `--max-turns` (standaard 30) en `--max-side` (standaard 25)
begrenzen de agentbeurten en de bijtaken, en `--side-check` doet vooraf één bijtaak via de CLI.
