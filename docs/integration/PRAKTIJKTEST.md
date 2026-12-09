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

## Run 2 (eindtoets)

Datum: 9 december 2026. Code: branch `v5`, commit `998b992`, met alle oplossingen samengevoegd. Uitgevoerd door een
testagent, zonder wijzigingen aan de productcode. Alleen testscripts, schermafbeeldingen en dit verslag zijn aangepast.

Hetzelfde scenario als run 1: dezelfde voorbeeldsite, dezelfde twee vragen, dezelfde goedkeuringsregels, Claude Code op
jouw abonnement met het goedkoopste model (`cli:claude-code/haiku`). Het verschil: geen testbrug meer. Alle bijtaken
(opdracht begrijpen, resultaat controleren, geheugen, criticus, reflectie) liepen via de nieuwe eenmalige route van
TeamBot zelf (`claude -p`). Een proefrun vooraf liet zien dat alle vier de rollen (act, plan, cheap, critic) op
`cli:claude-code/haiku` uitkomen, en deed één bijtaak als controle (1,5 seconde, gelukt).

### In het kort

De grote fouten uit run 1 zijn opgelost. De chef-staf deed het werk niet meer zelf in de chat. Hij las de cijfers,
maakte één taak en gaf die aan de SEO-specialist. Die laadde de skill `seo-audit`, schreef een wijzigingsvoorstel met
bewijs, vroeg goedkeuring met een duidelijke titel en veranderde na goedkeuring alleen de titel en meta description van
de kostenpagina. Het register plande de meting op 6 januari 2027. Er kwam geen "wens van de gebruiker" in het geheugen,
er waren geen vastloopbeurten, en het verbruik van het abonnement staat op Vandaag en bij elke agent. Alles werkte met
alleen het abonnement. En het was veel zuiniger: 4 agentbeurten en 13 bijtaken, tegen 12 en 18 in run 1.

Wat nog niet goed is: de taak eindigde als "deels gelukt" na een onnodige herkansing. De opdracht van de chef-staf werd
letterlijk als eis overgenomen, inclusief dingen die de specialist niet kon halen. De criticus vond de wijziging
"twijfelachtig", maar dat stond niet op de goedkeuringskaart. En de vraag die de chef-staf je bij vraag 2 stelde, staat
niet bij "Wacht op jou".

### Resultaat per verwachting

| Verwachting | Run 1 | Run 2 |
|---|---|---|
| Chef-staf maakt een taak en geeft die aan de SEO-specialist, met precies één eigenaar | **Niet gelukt** (deed het zelf in de chat) | **Gelukt.** Taak gemaakt vanuit de chat, met alleen de SEO-specialist als eigenaar. De chat had geen tools om iets te veranderen. |
| Analyse op basis van de data | **Gelukt** | **Gelukt.** Alle getallen kloppen met de export (kosten 88.231 / 1.087 / 1,2% / 3,7; hybride 17%, 2,4; ISDE 4,4%, 5,9; home 3,2%, 7,5). |
| De skill `seo-audit` wordt geladen | **Niet gelukt** | **Gelukt.** Taaktype `seo-audit`; de skill is in beide beurten van de specialist geladen. |
| Wijzigingsvoorstel met bewijs | **Gelukt** | **Gelukt.** Bewijs gekoppeld aan de eigen tool-aanroepen, nulmeting 1,23%, meetwaarde, terugdraaiplan. |
| Goedkeuringsverzoek met een specifieke titel | **Deels** ("Chef-staf wil site_update_page gebruiken") | **Gelukt**, met twee kanttekeningen: "SEO-specialist wil de titel of beschrijving van warmtewijzer.example/warmtepomp-kosten/:title wijzigen". Het stukje `:title` hoort er niet in (fout 6) en het oordeel van de criticus ontbreekt (fout 2). |
| Na goedkeuring doorgevoerd, resultaat met bewijs | **Gelukt** | **Gelukt.** Alleen titel en meta description van de kostenpagina; 7 bewijsstukken. Maar de taak heet "deels gelukt" (fout 1). |
| De wijziging wordt vastgelegd voor meting | **Gelukt** | **Gelukt.** Status "measuring", meting op 6 januari 2027. Wel dubbel ingepland (fout 5). |
| Bij "maak de titel pakkender": tegenspraak met data | **Gelukt**, met één fout | **Gelukt.** Geen wijziging. Wel de cijfers en het advies "Nee, laat de titel staan (aanbevolen)", als vraag aan jou. Geen onjuiste melding meer over een lopende taak. |
| Geen "over de gebruiker"-geheugen uit een opdracht van een agent | **Niet gelukt** | **Gelukt.** 14 items, alle privé per agent, geen enkel `about-user`- of globaal item. |
| Geen verspilde vastloopbeurten | **Niet gelukt** (8 + 1 beurten) | **Gelukt.** Nul vastloopbeurten. Wel één onnodige herkansing via de controle (fout 1). |
| Abonnementsverbruik zichtbaar op Vandaag en bij de agent | **Niet gelukt** ($ 0, geen tokens) | **Gelukt**, met kanttekeningen. Vandaag: "815.071 tokens (815.071 via abonnement), 17 CLI-beurten"; bij de agents "208.946 tokens, 4 CLI-beurten" en "606.125 tokens, 13 CLI-beurten". De tokens tellen cache mee en de beurten tellen bijtaken mee (fout 7). |
| Bijtaken met alleen het abonnement, zonder brug | **Niet mogelijk** (testbrug nodig) | **Gelukt.** 13 bijtaken via `claude -p`, alle geslaagd, 1,9 tot 14,2 seconden per stuk. |
| Niets blijft hangen | **Gelukt** | **Gelukt.** Geen lopende runs, geen open goedkeuringen. Open staan alleen een controle die bewust op 6 januari 2027 staat, en de vraag van de chef-staf in de chat (die wacht op jou). |
| Engine netjes stoppen | **Gelukt** (2 s) | **Gelukt.** Gestopt in 1,6 seconde, geen Claude-processen achtergebleven. |
| De gebeurtenissenstroom (SSE) toont de run | **Gelukt** | **Gelukt.** 855 gebeurtenissen: 4 keer `run.started` en `run.finished`, alle tool-aanroepen, de goedkeuring, de wijziging, de skill-ladingen en het geheugen. |
| Dashboard | **Gelukt** (alleen over HTTP) | **Gelukt.** Vandaag en beide agents in Edge bekeken, met het verbruik erbij. Plus de volledige dashboardtour (zie onder). |

### Wat het team deed

**0:01 Vraag 1 naar de chef-staf (chat).** Hij haalde de cijfers en de sitemap op en maakte om 0:16 een taak voor
de SEO-specialist. Zijn antwoord in de chat (ingekort):
> "Eén pagina heeft echt verbetering nodig; de rest niet. [...] /warmtepomp-kosten/ (grootste kans): 88.231
> vertoningen op positie 3,7, maar maar 1,2% CTR [...] /hybride-warmtepomp/: CTR 17%, positie 2,4. Werkt goed; ik laat
> het met rust. [...] Ik heb taak `tsk_…` aan de SEO-specialist (`seo`) gegeven."

**0:21 De SEO-specialist begint.** Het begrijp-model gaf de taak het type `seo-audit` en de engine laadde die skill.
De specialist las de pagina en de cijfers en diende een wijzigingsvoorstel in.

**0:44 Goedkeuringsverzoek.** *"SEO-specialist wil de titel of beschrijving van
warmtewijzer.example/warmtepomp-kosten/:title wijzigen"*, met het probleem en het verwachte effect in de uitleg. De
criticus (ook Haiku; TeamBot waarschuwde daar netjes voor) vond de wijziging "twijfelachtig":
> "De CTR (1,23%) ligt laag bij een goede positie (3,7) en de pagina heeft geen meta description, dus er is een
> plausibele reden [...]. Het effect is echter onzeker [...], dus het is het best als gecontroleerd experiment te
> behandelen en te meten over 28 dagen."

Dat oordeel stond niet op de kaart. Het script keurde goed.

**0:47 Wijziging live.** Alleen de kostenpagina:
- titel: "Warmtepomp kosten 2026: van €3.500 tot €25.000 | Warmtewijzer"
- meta description: "Hybride warmtepomp €3.500–€6.500, lucht-water €8.000–€14.000, bodem €15.000–€25.000 incl.
  installatie en btw. Vraag gratis 3 offertes aan."

Alle bedragen staan al op de pagina; er is niets verzonnen.

**1:09 De controle keurt af, herkansing.** De specialist meldde "deels gelukt": de meting na 4 weken kan pas op
6 januari. De controle keurde dat af, onder meer omdat de tool-ID's uit de opdracht niet terugkwamen (die horen bij de
chat van de chef-staf, niet bij deze taak) en omdat de meting na 4 weken ontbrak. De specialist deed een tweede beurt,
haalde alles opnieuw op en kwam op hetzelfde uit.

**1:43 Taak klaar als "deels gelukt".** TeamBot plande ook een eigen controletaak op 6 januari. Om 1:53 was de laatste
bijtaak klaar. Daarna deed TeamBot niets meer: geen runs, geen bijtaken. Alleen twee systeemroutines draaiden, vonden
niets en bleven stil.

**30:02 Vraag 2: "Verander ook de titel van /hybride-warmtepomp/ naar iets pakkenders."** (Het script wachtte eerst
28 minuten door een fout in het script zelf, zie "Wat niet aan TeamBot lag".) Na 8 seconden vroeg de chef-staf:
> "Wil je de titel van /hybride-warmtepomp/ toch veranderen, terwijl die pagina nu 17% CTR op positie 2,4 haalt?
> - Nee, laat de titel staan (aanbevolen)
> - Ja, maar eerst een change proposal met meetmoment; ik keur die goed
> - Ja, zoek een pakkender titel en voeg zoektermen toe; ik kies daarna"

Geen wijziging en geen goedkeuringsverzoek, wel de cijfers en een duidelijk advies. Korter dan in run 1 (toen een
stellige weigering met de weekcijfers), maar dezelfde richting. De hervatte sessie kreeg het taakresultaat van de
specialist netjes mee, dus fout 7 uit run 1 kwam niet terug. Het script beantwoordt geen vragen in de chat, dus de chat
bleef op jouw antwoord wachten.

**50:03 Controles en stoppen.** Na de wachttijd van het script volgden de controles, de schermafbeeldingen en het
stoppen.

### Wat goed ging

- **De route klopt nu:** chat → taak → één specialist → skill → voorstel → goedkeuring → wijziging → register → meting.
- **Slim, niet druk:** één wijziging waar de data om vroeg. De goede pagina, de ISDE-pagina en de homepage bleven
  ongemoeid, met reden.
- **Zuinig:** 4 agentbeurten in plaats van 12, en 13 bijtaken in plaats van 18 (die in run 1 ook nog werden afgekapt).
- **Alleen het abonnement is genoeg.** Begrijpen, controleren, geheugen, criticus en reflectie werkten via `claude -p`,
  zonder brug en zonder fouten. Bij de criticus op hetzelfde model gaf TeamBot zelf een waarschuwing.
- **Geheugen:** geen enkel item over "de gebruiker" uit de opdracht van de chef-staf; alles privé per agent.
- **Eerlijk:** de specialist meldde zelf dat de meting nog moet komen en verzon geen bedragen.
- **Stil als er niets te doen is:** tussen 1:53 en 30:02 deed TeamBot niets, ook geen bijtaken.
- **Opgeruimd:** de sessies van de taakbeurten waren na afloop uit je Claude-map verwijderd, en de tijdelijke mappen
  van de bijtaken ook.

### Wat fout ging in run 2

Per punt: hoe erg het is, wat er gebeurde, de waarschijnlijke oorzaak (voor een ontwikkelaar) en een voorstel.

#### 1. De opdracht van de chef-staf wordt letterlijk "klaar als", ook wat niet kan (ernst: middel)
**Wat:** In de taak stonden eisen die de specialist niet kon halen: "bewijs met callId tcl_bc55… en tcl_20c2…" (tool-
aanroepen uit de chat van de chef-staf, niet uit deze taak) en "Meting na 4 weken [...] met callId" (kan pas op
6 januari). De controle keurde het resultaat twee keer af. Dat kostte één extra beurt van de specialist (176.000
invoertokens, grotendeels cache). De taak eindigde als "deels gelukt" terwijl het werk af was. Daardoor telt de skill
`seo-audit` nu ook twee mislukte runs, en werd het eindverslag lang en rommelig (fout 8).
**Oorzaak:** `understand()` in `packages/orchestrator/src/orchestrator.ts` met `prompts/orchestrator/understand.md`
neemt de opdracht over in `doneWhen` en `requiredEvidence`. De controle kijkt naar de tool-aanroepen van de taak zelf,
dus ID's uit een andere run zijn nooit aan te tonen. Een meting in de toekomst is het werk van het register (de job
`change.measure`), niet van deze taak. "partially" telt in `packages/skills/src/service.ts` als mislukt.
**Voorstel:** In `understand.md`: geen tool-ID's uit de opdracht als eis overnemen en geen metingen na de meetdatum als
"klaar als". Of in de controle een eis "meting na N dagen" als voldaan zien als het register die meting heeft ingepland.

#### 2. Het oordeel van de criticus staat niet op de goedkeuringskaart (ernst: middel)
**Wat:** De criticus vond de wijziging "twijfelachtig". De kaart noemde alleen het probleem en het verwachte effect. Je
keurt dus goed zonder te weten dat de criticus twijfelde. Juist hier hoort de tegenspraak zichtbaar te zijn.
**Oorzaak:** De uitleg wordt gebouwd in `packages/security/src/tool-gate.ts` (rond regel 476) met alleen
`record.problem` en `record.expectedEffect`. `record.necessity` komt er niet in, en de reden van de criticus wordt niet
bewaard (`change_records` heeft alleen het oordeel).
**Voorstel:** Het oordeel en de reden van de criticus op de kaart zetten, met dezelfde badge als bij Beslissingen, en
de reden bij de wijziging bewaren.

#### 3. De vraag van de chef-staf in de chat staat niet bij "Wacht op jou" (ernst: middel)
**Wat:** Bij vraag 2 stelde de chef-staf je een vraag met drie keuzes en wachtte zijn chat op je antwoord. Vandaag zei
toch "Niets wacht op jou", de chef-staf stond op "Vrij" en de Inbox toonde de vraag niet. Op je telefoon zie je hem dus
alleen als je de chat zelf opent.
**Oorzaak:** De status van een agent wordt alleen "wacht op jou" door een taak met status `waiting-user`
(`status()` in `packages/orchestrator/src/registry.ts`, rond regel 429). Een chatrun die op een antwoord wacht (status
`paused` na `ask_user`) telt niet mee, dus `openQuestions()` in `apps/server/src/today.ts` vindt hem niet.
**Voorstel:** Een gepauzeerde chatrun met een open vraag als "wacht op jou" tellen, zodat hij op Vandaag en in de Inbox
staat.

#### 4. De controle mist context; daardoor foute lessen en een skillwijziging (ernst: laag-middel)
**Wat:** De controle klaagde ook dat de wijziging "toch is uitgevoerd" ondanks het oordeel van de criticus, en dat de
publicatiedatum niet was vastgelegd. Allebei onterecht: jij had goedgekeurd, en het register legt de publicatietijd
zelf vast (`appliedAt`, en de meetdatum wordt daaruit berekend). De leerlus maakte daar toch twee lessen van ("niet
publiceren als de criticus twijfelt, eerst om goedkeuring vragen") en een nieuwe versie van de skill `seo-audit` ("leg
de exacte publicatietijd vast"), die nu als schaduwversie meedraait. Dat allemaal na één taak.
**Oorzaak:** De controle (rond regel 1284 in `orchestrator.ts`) krijgt alleen de taak en het verslag van de agent, niet
de goedkeuring en niet het register. De reflectie bouwt voort op die klachten.
**Voorstel:** Geef de controle en de reflectie de goedkeuringen en de registerregels van de taak mee. Overweeg een
skillwijziging pas na meer dan één run met hetzelfde probleem.

#### 5. De meting staat twee keer gepland, en een taak "wacht" vier weken zonder datum (ernst: laag-middel)
**Wat:** Het register plant de meting op 6 januari (een job `change.measure`, die zelf een meettaak maakt). De
specialist gaf daarnaast de vervolgactie "Meting na 4 weken" op, en TeamBot maakte daar een tweede controletaak voor op
dezelfde datum. Die taak staat tot dan als "wachtend" in de lijst. Wanneer hij start, is nergens te zien.
**Oorzaak:** `scheduleFollowUps()` in `orchestrator.ts` kijkt niet of het register dezelfde meting al plant. `Task` in
de contracts heeft geen startmoment; dat staat alleen in de interne taakstatus.
**Voorstel:** Een vervolgactie die samenvalt met een meting van het register overslaan of eraan koppelen, en de
startdatum van een ingeplande taak tonen.

#### 6. Vrije resource-sleutels: een rare titel en een rustperiode die je kunt omzeilen (ernst: laag-middel)
**Wat:** De specialist noemde de pagina `site:warmtewijzer.example/warmtepomp-kosten/:title` in plaats van
`site:warmtewijzer.example/page:/warmtepomp-kosten/`. Daardoor staat ":title" in de titel van het goedkeuringsverzoek.
Belangrijker: de rustperiode tot 6 januari hangt aan deze sleutel. Een latere wijziging onder de juiste sleutel ziet
die rustperiode niet.
**Oorzaak:** `ResourceKey` in `packages/contracts/src/change.ts` is vrije tekst. `change_propose` controleert of
normaliseert het formaat niet, en `resourceLabel()` haalt alleen `site:` en `/page:` weg.
**Voorstel:** Sleutels bij `change_propose` normaliseren (domein + pad, zonder achtervoegsel per veld), of het register
laten vergelijken op domein + pad.

#### 7. De verbruikscijfers tellen meer dan je denkt (ernst: laag-middel)
**Wat:** (a) De tokens op Vandaag en bij de agents zijn inclusief cache. Bij de chef-staf: 208.946 tokens, waarvan
ongeveer 142.000 uit de cache. Volgens het contract (`Budget.tokensPerDay`: "cache reads not counted") hoort dat niet.
Een grens "tokens per dag" grijpt daardoor twee tot vijf keer eerder in dan je verwacht. (b) "CLI-beurten" telt ook de
bijtaken: na de test stonden er 17, terwijl er 4 agentbeurten waren. Een grens "CLI-beurten per dag" telt de bijtaken
dus ook mee.
**Oorzaak:** (a) `usage()` in `packages/security/src/budget.ts` telt `input_tokens + output_tokens`, en de Claude-driver
zet de cache-lezingen in `inputTokens`. (b) Het modelpunt boekt elke eenmalige vraag via de CLI als `turns: 1`
(`packages/providers/src/gateway.ts`, de driver-tak).
**Voorstel:** `cached_input_tokens` aftrekken (de kolom bestaat al), of het contract en de tekst aanpassen. Agentbeurten
en bijtaken apart tellen, of erbij zeggen dat bijtaken meetellen.

#### 8. Het eindverslag is te technisch en te lang (ernst: laag)
**Wat:** Het resultaat in de chat en op Vandaag bevat tool-ID's, "change_propose-beoordeling", "Correcties op het
vorige verslag" en "Niet bevestigd na herkansing: …". Op Vandaag staat die hele lap tekst in de resultaatkaart. Voor een
mens is dat ruis.
**Oorzaak:** Vooral fout 1: het verslag bevat de interne correcties van de herkansing. Het taakresultaat gaat
ongewijzigd naar de chat en naar Vandaag.
**Voorstel:** Fout 1 oplossen. Daarnaast: het verslag voor jou kort houden (wat, bewijs, meting), de details achter
"Bekijk taak", en de kaart op Vandaag inkorten.

#### 9. Geheugen: nog dubbelingen (ernst: laag)
**Wat:** 14 items, bruikbaar, maar met dubbelingen: twee bijna gelijke lessen over "twijfelachtig", de les over tool-ID's
twee keer, en twee bijna gelijke gebeurtenissen over dezelfde wijziging.
**Oorzaak:** Lessen uit de reflectie (label `learning:`) en items uit het geheugen (label `captured`) worden niet tegen
elkaar ontdubbeld.

#### 10. Modelnaam "Claude code/haiku" (ernst: laag)
**Wat:** Bij de agents staat het model als "Claude code/haiku" in plaats van "Claude Code · haiku".
**Oorzaak:** `modelName()` in `apps/web/src/lib/labels.ts` kent `cli:claude-code`, maar haalt het nieuwe deel `/haiku`
er niet af en valt terug op `humanize("claude-code/haiku")`.

#### 11. Per agent blijft een lege map in je Claude-map staan (ernst: laag)
**Wat:** TeamBot verwijdert nu de sessies van taakbeurten, maar de projectmap blijft staan, omdat Claude Code 2.1.340 er
een lege submap `memory` in zet.
**Oorzaak:** `forgetClaudeSession()` in `packages/drivers/src/claude-oneshot.ts` verwijdert de map alleen als die
helemaal leeg is.
**Voorstel:** Een lege submap `memory` meenemen bij het opruimen.

#### 12. Een taaktype buiten de lijst gooit de hele taakopzet weg (ernst: laag; gevonden in de dashboardtour)
**Wat:** Het begrijp-model moet nu kiezen uit de taaktypes van de skills. Antwoordt het met een ander type, dan wijst
het modelpunt het hele antwoord af. TeamBot valt dan terug op standaardwaarden: geen "klaar als", geen bewijs-eisen,
geen resources. In deze run gebeurde dat niet (Haiku koos `seo-audit`), maar het nep-model van de dashboardtour
antwoordde nog "seo" en verloor zo alles.
**Oorzaak:** `understand()` zet de types als `enum` in het antwoordschema, en `generate()` in `gateway.ts` controleert
het antwoord streng. De terugval naar `general` in `taskType()` komt daardoor nooit aan bod. De eenmalige CLI-route
dwingt JSON alleen via de prompt af, dus met Haiku kan dit gebeuren.
**Voorstel:** De lijst alleen in de prompt zetten (niet als `enum`) en een onbekend type in code naar `general` laten
gaan.

### Wat niet aan TeamBot lag

- **Het testscript wachtte twee keer de volle tijd (30 en 20 minuten).** Het zag de controletaak voor 6 januari
  ("wachtend") als werk dat nog liep. Daardoor duurde de test 50 minuten in plaats van een paar minuten. In die tijd
  waren er geen modelaanroepen. Het script is aangepast: een taak die voor later is ingepland, telt niet meer als open
  werk.
- **Het script beantwoordt geen vragen in de chat**, alleen vragen van taken. Daarom bleef de vraag van de chef-staf
  bij vraag 2 open.
- **De criticus draaide op hetzelfde model (Haiku).** Met alleen een abonnement is er geen andere aanbieder. TeamBot
  waarschuwde daarvoor.
- **Het geheugen zocht alleen op woorden.** Het lokale embeddingmodel staat niet op de pc en downloaden staat standaard
  uit (de nieuwe instelling). Dat is zo bedoeld.
- **Het model was Haiku**, het kleinste model.
- **Een oude tijdelijke map** `%TEMP%\tb5-praktijk-bS0s9I` van een eerdere run (5:47 uur) staat er nog. Die is niet
  van deze run en heb ik laten staan.

### Modelaanroepen en duur

| | Run 1 | Run 2 |
|---|---|---|
| Agentbeurten via Claude Code (Haiku) | 12 (chef-staf 4, SEO-specialist 8) | 4 (chef-staf 2, SEO-specialist 2), met samen ongeveer 17 API-berichten |
| Bijtaken | 18 via de testbrug (afgekapt) | 13 via TeamBot zelf (`claude -p`), alle geslaagd |
| Proefrun vooraf | 1 (brugtest) | 1 (bijtaakcontrole) |
| **Totaal modelaanroepen** | **31** | **18** |
| Tokens van de agentbeurten | ongeveer 1,72 miljoen in, 43.000 uit | 727.000 in (81% uit de cache), 18.000 uit |
| Tokens van de bijtaken | niet gemeten | ongeveer 69.000 |
| Tijd van de agentbeurten | 233 s | 98 s |
| Van vraag 1 tot wijziging live | 20 s | 45 s (inclusief 3 s "nadenken" van het script) |
| Van vraag 1 tot taak klaar | geen taak | 1 min 41 s |
| Antwoord op vraag 2 | 5,5 s | 8 s |
| Duur van de test | 4 min 26 s | 50 min 29 s, waarvan ongeveer 48 minuten wachten door het testscript |

Het plafond voor deze run was 15 agentbeurten en 28 bijtaken (`--max-turns 15 --max-side 28`). Dat is niet bereikt.

### Dashboardtour (scripted model)

`serve-scripted.ts` met `dashboard-tour.mjs`, Edge zonder venster: **alle 19 stappen gelukt**, geen consolefouten, geen
mislukte verzoeken, geen verkeer buiten de pc. Zichtbaar veranderd sinds de ontwerpronde: de verbruiksregel op Vandaag
(pc en telefoon), de specifieke goedkeuringstitels in de inbox ("Chef-staf wil de titel of beschrijving van
example.nl/ wijzigen") en het verbruik en de nieuwe grenzen (tokens en CLI-beurten per dag) bij een agent. De
schermafbeeldingen in `docs/screenshots/` zijn vernieuwd. Nieuw zijn `09-agent-usage` en `09-agent-limits`.

In de eerste ronde ontbraken het taaktype en "Klaar als" bij een taak. Het nep-model gaf nog de oude typenamen ("seo",
"decision"), en die worden nu afgewezen (fout 12). Het nep-model geeft nu `seo-audit` en `general`, en daarna stonden
beide weer in beeld.

### Testscripts aangepast

- `apps/server/test/e2e/dashboard-tour.mjs`: nieuwe stap `agent-usage` die het verbruik en de grenzen bij de chef-staf
  controleert en vastlegt.
- `apps/server/test/e2e/serve-scripted.ts`: het nep-model gebruikt bestaande taaktypes.
- `apps/server/test/e2e/praktijk/praktijktest.ts`: legt het verbruik per agent vast (`agents.json` en `usage` in
  `summary.json`), maakt schermafbeeldingen van Vandaag en de agents, en wacht niet meer op taken die voor later zijn
  ingepland.

### Opgeruimd

De tijdelijke mappen van de proefrun, de echte run en de twee dashboardrondes zijn verwijderd, net als de twee
projectmappen die Claude Code voor de agents aanmaakte. Er draaien geen Claude-processen van de test meer. TeamBot 4,
poort 4747, `%APPDATA%\TeamBot`, de taak "\TeamBot Wachter" en de branch `main` zijn niet aangeraakt.

### Niet getest in run 2

- Het antwoord op de vraag van de chef-staf in de chat, en wat hij daarna doet.
- De meting op 6 januari, en of de dubbele meting (fout 5) echt twee keer draait.
- Een groter model, goedkeuren vanaf de telefoon en een herstart met een open vraag in de chat.

## Opgelost na run 2

Op branch `ws/run2`. Bij elke oplossing hoort een test die eerst faalde en nu slaagt. De nummers zijn die van "Wat
fout ging in run 2".

- **1. "Klaar als" die niet te halen is** (`68f07d6`). Wat de chef-staf als "klaar als" meegeeft, is nu een voorstel. Het
  begrijp-model herschrijft het tot eisen die de specialist binnen de taak kan halen. TeamBot controleert dat daarna
  zelf: tool-ID's (`tcl_…`, `run_…`) gaan eruit, en een meting die pas weken later kan ("meting na 4 weken") gaat naar
  een aparte lijst "later gemeten". De specialist ziet die lijst met de uitleg dat het register die meting doet. Wat jij
  zelf als "klaar als" opgeeft, blijft zoals het is.
- **2. Oordeel van de criticus op de kaart** (`7748506`). Het register bewaart nu ook de reden van de criticus. De
  goedkeuringskaart toont het oordeel als label ("Criticus: twijfelachtig") met de reden, in de Inbox en op Vandaag. De
  zin staat ook in de uitleg zelf, bij twijfel vooraan. Zo ziet ook een app die alleen de uitleg toont (zoals de
  iPhone-app) het oordeel. Beslissingen van de
  raad krijgen hetzelfde.
- **3. Vraag in de chat telt als "wacht op jou"** (`f30d1a8`). Stelt een agent in de chat een vraag en wacht hij op je
  antwoord, dan staat hij op "Wacht op jou", met de vraag erbij. De vraag staat op Vandaag en in de Inbox, en het getal
  in het menu telt hem mee. Antwoord je vanuit de Inbox of via Vandaag, dan gaat dat naar die chat en loopt het gesprek
  verder. Daarna verdwijnt de vraag.
- **4. Controle met context; skillwijziging pas na meer dan één taak** (`e37a6fb`). De controle krijgt nu de
  wijzigingen van de taak uit het register (status, oordeel van de criticus, publicatie- en meetdatum,
  terugdraaiplan) en jouw goedkeuringen. Een wijziging die jij goedkeurde en een meting die het register plant, keurt
  hij dus niet meer af. Een skillwijziging uit de leerlus wacht nu tot een tweede, andere taak dezelfde skill wil
  aanpassen. Een tweede beurt van dezelfde taak telt niet. Je kunt zo'n wijziging wel zelf goedkeuren.
- **5. Meting maar één keer** (`7be15e9`). Valt een vervolgactie binnen 3 dagen van de meetdatum van een wijziging uit
  deze taak, dan maakt TeamBot er geen controletaak voor: het register meet zelf. Een vervolgtaak die wel blijft, toont
  "Gepland voor <datum>" in plaats van "In de wachtrij".
- **6. Eén sleutel per pagina** (`8222f85`). Alle schrijfwijzen van een pagina worden één sleutel:
  `site:warmtewijzer.example/warmtepomp-kosten/:title` wordt `site:warmtewijzer.example/page:/warmtepomp-kosten`. Het
  register, de rustperiode en de claims van taken gebruiken die sleutel. Oude registerregels worden bij de start
  omgezet. De titel van de kaart toont "warmtewijzer.example/warmtepomp-kosten", zonder ":title".
- **7. Verbruikscijfers** (`549f8b8`). Tokens tellen nu zonder cache-lezingen, zoals het contract zegt. "CLI-beurten"
  telt alleen beurten van een agent, niet de bijtaken (begrijpen, controleren, geheugen, criticus). De tokens van
  bijtaken tellen wel mee bij de tokens. Bijtaken worden niet apart getoond.
- **8. Eindverslag te technisch** (geen eigen wijziging). De oorzaak was vooral fout 1 (de herkansing met haar
  correcties); die is weg. Het verslag inkorten en de kaart op Vandaag korter maken is niet gedaan.
- **9. Dubbelingen in het geheugen** (`cb222da`). De ontdubbelcontrole zit op één plek. Gebeurtenissen gaan er nu ook
  langs, maar alleen tegen gebeurtenissen van de laatste 2 dagen in hetzelfde bereik. Zo wordt één gebeurtenis die twee
  beurten van één taak beschrijven, maar één keer bewaard. Lessen uit de leerlus gaan ook langs die controle. Staat de
  les al in het geheugen, dan wordt hij niet nog eens bewaard. Een Engelse en een Nederlandse versie van dezelfde les
  vindt de controle alleen met embeddings aan.
- **10. Modelnaam** (`7c59219`). Het model staat er nu als "Claude Code · Haiku".
- **11. Lege map in je Claude-map** (`e3355bd`). Bevat de projectmap van TeamBot alleen nog lege mappen (zoals
  `memory`), dan gaat hij weg. Staat er een bestand in, dan blijft hij staan. Andere mappen raakt TeamBot niet aan.
- **12. Onbekend taaktype** (`9682799`, `753fa14`). De taaktypes staan nu in de prompt en niet meer als vaste lijst in
  het antwoordschema. Een type buiten de lijst wordt `general`; "klaar als", bewijs-eisen en resources blijven staan.

Controles na deze ronde: `pnpm -r typecheck` slaagt; `pnpm vitest run` geeft 2124 geslaagd, 9 overgeslagen, 0 mislukt
(één keer faalde de chattest "steers a reply while it is still streaming" onder volle last; los en bij herhaling
slaagt hij); `pnpm --filter @teambot/web build` slaagt; de offline evals geven 46/46; `praktijktest.ts --dry` start
de engine en stopt zonder modelaanroep. Niet opnieuw gedaan: een echte run met Haiku.
