# TeamBot 5 — Plan voor een volledig nieuwe architectuur

Datum: 8 december 2026 · Status: **concept, wacht op goedkeuring**

## 0. In één alinea

TeamBot 5 is een nieuw platform, geen verbouwing. Een **hoofdagent (chef-staf)** ontvangt opdrachten en doelen, maakt
een plan, verdeelt werk over **specialisten** (SEO, leads, agenda, wat je maar definieert), controleert het resultaat met
bewijs, en leert van elke taak. Agents gebruiken **skills** (open standaard SKILL.md) die aantoonbaar gebruikt én beoordeeld
worden, halen zelf **nieuwe kennis** binnen (ook Reddit, GitHub, fora), en **spreken je tegen** als data een beter
antwoord geven. Alles draait **lokaal op je eigen pc** (als achtergronddienst, zonder extra clouddienst), elke agent met een
eigen afgeschermde computer en één gedeelde login-kluis, met één nieuw dashboard, telefoon-app en
kanalen (Telegram, WhatsApp, …). Het platform zelf is generiek: wat het doet bepaal je door agents en teams in te richten,
zodat een familielid het net zo goed voor alleen zijn agenda kan gebruiken.

## 0.1 Kernprincipe: slim, niet druk
Agents worden beoordeeld op **resultaat**, nooit op hoeveel ze doen of zeggen. Niets doen is een geldig en vaak het
beste antwoord.
- **Geen actie zonder reden.** Elke wijziging heeft een onderbouwing: wat is het probleem, welk bewijs (data, bron),
  wat is het verwachte effect, hoe meten we het. Zonder dat mag de wijziging niet door de toolpoort.
- **Wijzigingen zijn experimenten.** Na de afgesproken tijd wordt gemeten of het iets opleverde. Geen effect of
  slechter → terugdraaien en dat als les opslaan. Zo leert de agent wat écht werkt.
- **Geen onrust.** Hetzelfde niet steeds opnieuw veranderen: per soort ding een minimale rusttijd (bijv. een pagina niet
  binnen 4–6 weken opnieuw herschrijven zonder nieuwe data), omdat voortdurend wijzigen zelf schade doet.
- **Stil tenzij nuttig.** Meldingen alleen als je iets moet beslissen of als er iets belangrijks veranderd is. Een routine
  die niets vindt, zegt niets (of één regel in de dagsamenvatting: "niets te doen").
- **Eerlijk over onzekerheid.** "Ik weet het niet" of "te weinig data om iets te zeggen" is een goed antwoord; vulling
  om iets te zeggen is fout.
- **De criticus toetst ook nut:** niet alleen "klopt het?", maar ook "is dit nodig, en is niets doen beter?".
- **Meten:** de tests bevatten situaties waarin niets doen het juiste antwoord is. We meten hoe vaak een agent toch
  onnodig iets verandert; dat getal moet omlaag. In de zelfverbeterlus telt alleen resultaat, nooit het aantal acties,
  zodat agents niet leren om druk te doen.

## 1. Wat we geleerd hebben

### 1.1 Waarom de oude TeamBot niet deed wat je wilde (audit van 280.000 regels)
| Klacht | Oorzaak in de code |
|---|---|
| Skills worden niet gebruikt | Alleen een zin in de prompt ("skills zijn verplicht"). Keuze op losse woorden (Nederlandse vraag ↔ Engelse skill mist). Niets controleert het gebruik. |
| Agents melden geen slechte skill | Er bestaat geen tool voor agents om een skill te beoordelen; geen meting van skill → resultaat. |
| Agents praten mee | Geen enkele tegenspraak-, onderzoeks- of criticusstap. Prompt zegt letterlijk "denk mee". |
| Kennis van buiten de officiële kanalen | Reddit, fora, YouTube worden bewust **lager** gewaardeerd. Geen GitHub- of Reddit-bron. |
| Breekbaar | Eigen agent-loop, eigen provider-koppelingen, ~600 regex-regels voor veiligheid, ~370 hardgecodeerde Nederlandse prompts, ~30 releases in één week aan losse reparaties. |

Wat er goed aan was en als **idee** (niet als code) terugkomt: elk geheugen-feit met bron en ongedaan maken;
"belangrijk werk pauzeert in plaats van terug te vallen op een zwak model"; één poort waar elke actie langs moet;
opdrachten met "klaar als" + bewijs.

### 1.2 De andere platforms — wie doet wat het best
| Onderdeel | Beste | Wat we overnemen (als mechanisme, eigen code) |
|---|---|---|
| Geheugen | **OpenClaw** (+ Hermes, Bloks) | Markdown als bron van waarheid (`MEMORY.md`, `USER.md`, dagnotities), SQLite hybride zoeken, geheugen opslaan vóór samenvatten, nachtelijk "dromen" dat belangrijke dingen promoveert. Hermes: vaste momentopname per sessie. Bloks: journaal met undo. |
| Computergebruik | **OpenMausBot** | Per agent een eigen computer: cloud-VM, lokale VM of jouw pc (opt-in), met live meekijken en overnemen. |
| Skills | **Hermes Agent** | Progressieve onthulling (index → skill → referenties), skills als /commando's, verborgen als de benodigde tool ontbreekt, agents maken en verbeteren zelf skills, scan bij installatie. |
| Samenwerken | **OpenBot** (+ Grok Bot) | Eén eigenaar per taak, expliciet delegeren/overdragen, stop/hervat, chef-staf die routeert, wachten tot alle teamleden klaar zijn. |
| Zelf leren | **Hermes Agent** | Achtergrond-review na taken (goedkoop model) die geheugen en skills bijwerkt; `/leer` uit docs of URL. |
| Routines | **OpenMausBot** (+ OpenBot) | Tijd, webhook en app-events, met kalenderweergave; wachtrijen die een crash overleven; gemiste taken inhalen. |
| Kanalen | **OpenClaw** | Gateway met adapters voor 20+ apps; onbekende afzenders moeten eerst gekoppeld worden. |
| Providers | **OpenBot** | CLI-agents via ACP (Claude Code, Codex, Gemini, Grok), plus elke API en lokaal. |
| Veiligheid | **Bloks** | Weigerregels winnen van toestaanregels, bestanden terugzetten, een logboek dat niet te vervalsen is, goedkeuren op de telefoon. |
| Spraak | **OpenMausBot** | Live gesprek waarin de agent vertelt wat hij doet en mondeling toestemming vraagt. |

**Wat niemand goed doet** (hier maken we het verschil):
1. **Aantoonbaar skill-gebruik.** Hermes raakt de weg kwijt bij ~200 skills. Onderzoek uit 2026: de kans dat de juiste skill
   geladen wordt zakt van 76% naar 49% als je 4 → 32 skills aanbiedt.
2. **Tegenspraak.** Geen enkel platform heeft een criticus. Onderzoek: agents die onderling "debatteren" met hetzelfde model
   worden juist méér meepraterig. Wat wél werkt: een criticus van een **ander** model, plus harde data.
3. **Veiligheid bij zelfuitbreiding.** OpenClaw had 341+ kwaadaardige skills in zijn marktplaats.
4. **Een echt dashboard voor bedrijfsdoelen** (doelen, KPI's, kosten, resultaat per agent), niet alleen chat.

### 1.2b Herkomst per onderdeel (wat we van wie nemen)
| Onderdeel | Van | Wat |
|---|---|---|
| Geheugen | OpenClaw + Hermes + Bloks + oud TeamBot | Markdown-bestanden, hybride zoeken, dromen · momentopname per sessie · undo-journaal · bron+datum per feit, tegenspraak vervangen |
| Skills | Hermes + Bloks | Index → skill → referenties, zelf maken/verbeteren, scan · versies met diff/terugzetten |
| Skill-gebruik afdwingen | **eigen** | Engine dwingt af en controleert; agents beoordelen skills |
| Samenwerken | OpenBot + Grok Bot + Bloks + oud TeamBot | Eén eigenaar, overdragen, stop/hervat · chef-staf · leider controleert · klaar-als + bewijs |
| Zelf leren | Hermes + oud TeamBot | Review na taken, skills bijwerken · bronnen-pijplijn met citaten (zonder Reddit-blokkade) |
| Tegenspraak | **eigen** | Data verplicht + criticus op ander model |
| Computer per agent | OpenMausBot | Eigen afgeschermde desktop, live meekijken/overnemen |
| Eén keer inloggen | OpenMausBot + Browserbase + **eigen** | "Eén keer OAuth, alle bots" (OpenMausBot) · één sessie per site met één schrijver (Browserbase) · eigen: inlogstation + toestemming per agent + afgeschermde computers (Grok Bot deelt alles op één computer en waarschuwt zelf dat dat onveilig is) |
| Routines | OpenMausBot + OpenBot + Hermes | Tijd/webhook/app-events + kalender · crash-vaste wachtrijen · routines in gewone taal |
| Kanalen | OpenClaw | Gateway met 20+ adapters, koppelen van onbekende afzenders |
| Providers | OpenBot + oud TeamBot | CLI's via ACP · reserveketen, belangrijk pauzeert |
| Veiligheid | Bloks + Hermes + oud TeamBot | Weigeren wint, hashketen-logboek, telefoon-goedkeuring · sandboxes · één toolpoort |
| Spraak | OpenMausBot | Live gesprek met vertellen en mondeling goedkeuren |
| Dashboard | nieuw ontwerp | Ideeën van OpenMausBot/Bloks (kosten per agent, antwoorden als kaarten) |

We nemen **mechanismen** over, geen code: Hermes is Python, OpenBot heeft een niet-commerciële licentie.

### 1.3 Waarom niet het voorstel van Antigravity (Vercel-dashboard + pc-worker + Supabase)
| Punt | Oordeel |
|---|---|
| Dashboard op Vercel | **Nee.** Vercel is serverless: geen live-verbinding met lange runs, en al je data en goedkeuringen gaan dan via een derde partij. Het dashboard wordt geserveerd door de Engine zelf (pc of server); Vercel blijft alleen voor de publieke website. |
| Worker 24/7 op je pc | **Half.** Dan stopt alles als de pc uit, slaapt of herstart; precies het probleem van nu. Beter: server = brein, pc = node die zijn scherm, browser, bestanden en GPU aanbiedt. |
| Apart Chrome-werkprofiel | **Ja**, overgenomen: per agent een eigen profiel, optioneel één gedeeld "werkprofiel" van jou, nooit je privé- of bankprofiel. |
| Lokale modellen op je RX 7900 XTX voor monitoring/triage | **Ja**, overgenomen: lokaal voor triage, samenvatten, embeddings en privé; sterke cloudmodellen voor plannen, kritiek en beslissingen. De pc-node biedt zijn GPU aan de server aan. |
| Supabase als centraal geheugen | **Nee.** Extra clouddienst en account nodig. SQLite (pc) / Postgres (server) achter één interface doet hetzelfde, lokaal en zonder abonnement. |
| Vaste bots (Klantenservice, SEO, Kansen-jager) | **Nee als basis.** Dat zijn templates; het platform moet generiek blijven. |
| Wat het mist | Afgedwongen skill-gebruik, tegenspraak/beslis-raad, evals, beveiligingsmodel, open standaarden (MCP/ACP/Agent Skills), durable uitvoering. Dat is juist waar de oude TeamBot faalde. |

### 1.4 Eigen controle in de code (bevestigd)
- Skill-keuze telt overlappende woorden (`skills/menu.ts:74-78`) en eindigt met een Nederlandse prompt-zin;
  gebruik is zelfgerapporteerd.
- Reddit, YouTube, StackOverflow, Medium en ~20 andere sites krijgen score 0 als bron (`specialists/defaults.ts:232`).
- Geen criticus of tegenspraak-stap in de hele code.
- 891 regex-regels; reparaties staan als datum-commentaar in de code ("live, 20 Nov: 594 stappen eigen werk laadden
  geen skill"): het probleem was bekend en is met extra prompttekst geplakt in plaats van structureel opgelost.

## 2. Architectuur

### 2.1 Het grote plaatje

```
        Telefoon (iOS)      Dashboard (web/desktop)      Telegram · WhatsApp · e-mail · …
              \                     |                          /
               \__________ één API + live eventstroom ________/
                                    |
                     ┌──────── TeamBot Engine ────────┐
                     │ Orchestrator (chef-staf, taken) │
                     │ Agent runtime · Beslis-raad     │
                     │ Geheugen · Skills · Kennis      │
                     │ Automatisering (durable jobs)   │
                     │ Toolpoort (beleid, audit, kluis)│
                     └────────────────┬────────────────┘
                                      |
          ┌──────────────┬────────────┼──────────────┬──────────────┐
      Modellen       MCP-servers   Browsers     Computers / nodes   Sandboxes
   (API, CLI, lokaal)  (apps)    (per agent)   (jouw pc, VM, cloud) (Docker/E2B)
```

**Alles lokaal (besluit 8 december).** De Engine draait op je eigen pc, zonder extra clouddienst en zonder eigen server.
- De Engine is een **achtergronddienst** die met Windows opstart, ook zonder geopend venster. De desktop-app is
  alleen het scherm erop; venster dicht = agents werken door.
- Routines kunnen de pc **uit slaapstand wekken** (Windows-wektimers). Gemiste runs worden na het opstarten ingehaald.
- De telefoon verbindt rechtstreeks met de pc (thuis via wifi, onderweg via een peer-to-peer-tunnel zoals iroh/Tailscale;
  geen account bij een clouddienst van ons nodig).
- AI-providers zijn de enige externe diensten, en alleen die jij kiest. Volledig lokaal kan ook, met Ollama op je GPU.
- Later optioneel: dezelfde Engine als Docker-image op een server, voor wie dat wil. Niet nodig, geen onderdeel van v1.

### 2.2 Technologiekeuzes (elke keuze tegen het beste alternatief gezet)
| Laag | Keuze | Waarom | Afgewezen |
|---|---|---|---|
| Taal / repo | TypeScript, Node 24, pnpm + Turborepo monorepo | Eén taal voor engine, server, desktop en dashboard | Python (Hermes): splitst de codebase |
| Modellaag | **Vercel AI SDK 7** | Eén interface voor Anthropic, OpenAI, Google, xAI, OpenRouter en Ollama, met tool-goedkeuring en sturen tijdens een run. Onderhouden door duizenden, niet door ons. | Eigen adapters (oud), Claude Agent SDK (alleen Claude), Mastra (lock-in) |
| CLI-abonnementen | **ACP** (Claude Code, Codex, Gemini CLI, Grok CLI) met jouw eigen login | Standaard, één koppeling voor alle CLI's; onze tools gaan er via MCP in | Tokens doorsluizen: mag niet volgens Anthropic |
| Orchestratie | Eigen dunne orchestrator met **getypeerde taken** | Hier zit onze meerwaarde. Taken zijn data (doel, context, klaar-als, bewijs, budget, eigenaar), geen proza in een prompt. | LangGraph (zwaar), proza-prompts (oud) |
| Durable uitvoering | Eventlog + jobqueue in **SQLite** (pc) / **Postgres** (server) achter één interface | Elke stap wordt opgeslagen, dus de run gaat verder na een crash of herstart. Goedkeuring is een opgeslagen "wacht"-stap. | Temporal (zwaar), Inngest/Restate (licentie) |
| Opslag | SQLite + **sqlite-vec** + FTS5 / Postgres + **pgvector** | Lokaal één bestand, op de server schaalbaar; echt vectorzoeken (oud deed cosine in JS) | Losse vector-DB, graph-DB |
| Embeddings | Lokaal meertalig model (ONNX) + optioneel via API | Nederlands ↔ Engels matcht wel | Woord-overlap (oud) |
| Tools / apps | **MCP** (spec 2026-07-28, stdio + remote + OAuth) + **MCP Apps** voor interactieve kaarten | Standaard; duizenden kant-en-klare koppelingen (Google, Microsoft, Notion, …) | Eigen Google/MS-koppelingen (oud) |
| Skills | **Agent Skills** (agentskills.io, Linux Foundation) | Open standaard, 70+ platforms | Eigen formaat |
| Browser | Playwright + **Stagehand v3** | Vaste stappen waar het kan, AI-acties waar het moet | Pixel-only |
| Desktop besturen | Provider-native computer use + **UI Automation-boom** (Windows) / Cua-driver (Mac/Linux) als MCP-server | Betrouwbaarder dan alleen schermafbeeldingen | PowerShell/C# SendInput (oud) |
| Code uitvoeren | Docker (lokaal, via WSL2), **E2B/Daytona** (cloud) | Echte isolatie | Op de host (OpenClaw, OpenBot) |
| Kanalen | Gateway-proces met adapters (grammY, Baileys/WhatsApp Cloud API, discord.js, Slack Bolt, IMAP/SMTP, Signal) | Bewezen open-source bibliotheken | |
| Dashboard | React 19 + Vite + TanStack Router/Query + **shadcn/ui** + Tailwind 4 + **React Flow** (organogram/workflows) + AI SDK UI | Modern, snel, componenten die we zelf bezitten | |
| Desktop | **Electron** (engine in een `utilityProcess`) | Engine is Node: geen extra proces nodig. Tauri wint op grootte, maar heeft dan een Node-sidecar nodig. | Tauri 2 |
| iPhone | Bestaande SwiftUI-app als basis, met **native** schermen voor inbox/goedkeuren/opdracht en spraak; rest via webview | Snel resultaat, native waar het telt | Volledig native (te veel werk nu) |
| Prompts | Bestanden (`prompts/*.md`) met versies en **evals**, nooit strings in code | Te testen, te vertalen, te verbeteren | Hardgecodeerd (oud) |

## 3. De kernonderdelen in detail

### 3.1 Orchestrator — chef-staf en specialisten
- **Agent = definitiebestand** (`agents/seo.agent.md`): rol, doelen, tools, skills, model en reserve, budget,
  toegang, routines. Aan te maken door te beschrijven wat hij moet doen. Templates in een galerij
  (SEO, leads, content, agenda, inbox, onderzoek, financiën, developer); **niets hardgecodeerd voor één gebruiker**.
- **Teams** met eigen geheugen, map, budget en kanalen. Toegang tussen teams: geen / meekijken / aansturen.
- **Taak-object**: doel, context, *klaar als*, vereist bewijs, budget, deadline, eigenaar (altijd één), subtaken.
  De chef-staf werkt in vaste stappen: **begrijpen → onderzoeken → plannen → delegeren → controleren → rapporteren**.
- **Doelen (nieuw):** een doorlopend doel met meetbare KPI's ("10 sites in top-10 voor hun hoofdzoekwoord",
  "50 leads/maand"). De agent maakt er zelf routines en taken bij en rapporteert voortgang op het dashboard.
- Specialisten kunnen **zelf** een nieuwe collega of nieuwe tool voorstellen. Jij keurt goed.

### 3.2 Beslis-raad — tegen meepraten
Voor elke **beslissing** (niet voor elke kleine stap) die geld, naam, strategie of iets publieks raakt:
1. **Onderzoek eerst:** verplichte data-tools. Voorbeeld: SEO mag geen domein of onderwerp voorstellen zonder
   zoekvolume en concurrentie op te halen (DataForSEO, Google Search Console, Ahrefs/Semrush, welke je hebt).
2. **Voorstel met bewijsvelden:** bronnen, cijfers, alternatieven, aannames, zekerheid.
3. **Criticus op een ander model/provider:** zoekt het sterkste tegenargument en de premisse die niet klopt.
4. **Besluit:** de agent zegt het eerlijk als jouw idee slechter is ("warmtepompenradar heeft 0 zoekvolume,
   warmtepompkopen 2.400/mnd; advies: …") en komt met **meer opties** (offertevergelijker, e-mailfunnel, leads doorverkopen).
- **Evals:** een vaste set slechte voorstellen (zoals de domeinnaam) waarop we meten of de agent tegenspreekt.
  Dat cijfer staat op het dashboard en moet omhoog voordat we uitbrengen.

### 3.3 Skills — gebruikt, gemeten, beoordeeld
- **Bronnen:** GitHub, skills.sh, ClawHub, LobeHub, een URL of bestand dat jij doorstuurt, of door een agent zelf gemaakt.
- **Installeren veilig:** vastgepind op commit, gescand (exfiltratie, prompt-injectie, destructieve commando's),
  vertrouwensniveau, diff zien, quarantaine.
- **Gebruik afdwingen (het verschil met de rest):**
  1. Per agent een **kleine set** (5–15) vaste skills + een **router** die met meertalige embeddings over de hele tekst
     van alle skills zoekt en de top-3 aanbiedt.
  2. **Verplichte skillstap per taaktype:** een taak van type "SEO-audit" kan niet starten zonder dat de bijbehorende skill
     geladen is. De engine controleert dit, niet de prompt.
  3. **Spoorcontrole:** in elke run is te zien welke skills geladen en gevolgd zijn (niet zelfgerapporteerd, maar uit de trace).
- **Beoordelen:** agent-tool `skill_feedback` (werkte / werkte niet / verouderd / slecht + reden). Per skill meten we
  gebruik → resultaat. Slechte skills komen in je inbox met het voorstel "verbeteren / vervangen / uitzetten".
- **Curator-routine:** voegt dubbele skills samen, archiveert ongebruikte, stelt verbeteringen voor. Versies met diff en
  terugzetten; zelfgemaakte of door jou vastgezette skills worden nooit stil overschreven.
- **Trigger-evals per skill:** de skill moet afgaan op voorbeeldvragen waar hij bij hoort, en niet op vragen waar hij niet bij hoort.

### 3.4 Geheugen
- **Lagen:** werkgeheugen (sessie) · profiel (`USER.md`) · kerngeheugen per agent/team (`MEMORY.md`) ·
  feiten met geldigheid (geldig-vanaf / vervallen-op, bron, vertrouwen) · episodes (wat is er gebeurd, met resultaat) ·
  kennisbank (ingelezen documenten en bronnen).
- **Zoeken:** hybride (FTS5 + vector) met herrangschikking, vóór elke beurt automatisch relevante herinneringen.
- **Onderhoud:** opslaan vóór samenvatten; nachtelijk "dromen": samenvoegen, tegenstrijdigheden vervangen, promoveren;
  alles met undo en echt verwijderen.
- **Delen:** eigen ↔ team ↔ iedereen, met rechten. Klanten/dossiers als vaste structuur.
- **Benchmark:** eigen geheugentest (LongMemEval-achtig + echte scenario's) die elke build draait.

### 3.5 Kennis en zelf leren
- **Watchers** (routines): RSS, Reddit (subreddits/zoektermen), GitHub (releases, trending, issues, nieuwe skills/tools),
  Hacker News, fora, YouTube-transcripten, nieuwsbrieven, Google-updates (bv. SEO-algoritme).
- **Pijplijn:** ophalen → ontdubbelen → relevantie per agent (goedkoop model) → samenvatting met bron
  → **vertrouwensniveau**: officieel / gemeenschap / onbevestigd. Gemeenschapskennis wordt **niet** genegeerd.
  Wordt ze door meerdere bronnen of eigen resultaten bevestigd, dan stijgt ze.
- **Leerlus na elke taak:** reflectie (wat werkte, wat niet) → voorstellen voor geheugen, skill-patch of nieuwe skill
  → automatische test → afhankelijk van vertrouwensinstelling automatisch of na jouw OK actief.
- **Jij stuurt iets door** (link, repo, tool, skill): de agent bekijkt het, test het, zegt eerlijk of het iets toevoegt,
  en bouwt het in als het goed is.

### 3.6 Automatisering
- Eén concept: **routine = trigger + opdracht + agent + budget**. Triggers: tijd, interval, webhook, feed, pagina-wijziging,
  map, e-mail, app-event (via MCP), doel-check.
- Durable: overleeft herstart, gemiste runs worden ingehaald (instelbaar), wachtrij per agent met pauze/hervat/stop.
- Kalender- en tijdlijnweergave; per run de volledige trace en kosten.

### 3.7 Computer en browser — elke agent een eigen computer, één keer inloggen
- **Elke agent een eigen computer, lokaal:** een lichte, afgeschermde Linux-desktop in een container op je pc
  (Docker/WSL2) met eigen browser, bestanden en terminal. Start als er werk is, slaapt als er niets te doen is.
  Live meekijken en overnemen in het dashboard.
- **Jouw eigen Windows-scherm** alleen als een agent echt een Windows-programma nodig heeft: opt-in, met blokkeerlijst,
  zichtbaar lampje en een knop om direct te stoppen.
- **Eén keer inloggen, overal gebruiken: de Login-kluis.**
  1. **Koppelingen via API/OAuth waar het kan** (Search Console, Analytics, Gmail, WordPress, hosting, enz.): jij logt
     één keer in, het token staat versleuteld in de kluis, en elke agent met toestemming gebruikt het via de toolpoort.
     Geen browser nodig, geen sessies die verlopen.
  2. **Browsersessies voor sites zonder API:** jij logt één keer in via een inlogvenster; de sessie (cookies/opslag)
     wordt versleuteld bewaard en automatisch in de browser gezet van elke agent die die site mag gebruiken. Ververst
     een agent de sessie, dan wordt de kluis bijgewerkt voor de rest.
  3. **Per login stel je in welke agents hem mogen gebruiken** (bijv. Search Console: SEO-agent en content-agent, niet de
     agenda-agent). Agents zien nooit het wachtwoord.
  4. Verloopt een login of vraagt een site om 2FA, dan krijg je één melding op dashboard of telefoon. Jij logt opnieuw in,
     daarna werkt het weer voor alle agents.
- Geen apart Chrome-werkprofiel van jou nodig: de agents hebben hun eigen browsers en de kluis regelt de logins.
- **Details uit onderzoek (8 dec):**
  - Basis-image: Linux-desktop met Chromium + noVNC (bijv. `trycua/cua-xfce` of eigen image op dezelfde basis),
    `--shm-size=1gb`. Schatting ±0,7–2 GB RAM per actieve agent, dus ±8–12 tegelijk bij 32 GB; slapende agents kosten niets.
  - **Inlogstation:** jij logt in in een container met exact dezelfde browser, tijdzone en taal als de agents, zodat sites
    de sessie niet afwijzen. Daarna wordt alleen de sessie van de sites waarvoor een agent toestemming heeft in diens browser gezet.
  - **Eén schrijver per login:** maar één plek werkt de bewaarde sessie bij, zodat agents elkaar niet uitloggen.
    Een sessie-check ziet "uitgelogd" en stuurt jou één kaart om opnieuw in te loggen (overnemen in het dashboard).
  - **Google (Search Console, Analytics, Gmail) altijd via OAuth/API, nooit via browser-cookies:** Chrome op Windows
    koppelt Google-sessies aan je pc-chip (DBSC), en Google blokkeert vaak inloggen in automatische browsers.
  - Reserve: wachtwoord + 2FA-code uit de kluis invullen zonder dat de agent ze ziet; passkeys en CAPTCHA's altijd via jou.
  - Sites die geen gelijktijdige sessies toestaan: per agent een eigen account, of agents nemen de login om de beurt.
  - Windows-programma's in een VM kost 4–8 GB per stuk: alleen als het echt nodig is.
- Code en scripts draaien altijd in de computer van de agent, nooit direct op je Windows.

### 3.8 Veiligheid
- Elke tool heeft een **capaciteitslabel**: leest onbetrouwbare inhoud / raakt gevoelige data / verandert iets buiten /
  kost geld / stuurt naar mensen. Het **beleid** (Rule of Two) wordt in de Engine afgedwongen, niet in de prompt.
- Goedkeuren in dashboard, telefoon of chatkanaal; "eenmalig / deze sessie / altijd voor deze agent".
- Geheimen in de OS-kluis; de agent ziet ze nooit, de toolpoort vult ze in. Per agent eigen sleutels.
- Logboek als hashketen (niet te vervalsen), bestanden terugzetten, budgetlimieten per agent/team/maand.
- Server: standaard alleen bereikbaar via de eenmalige koppellink; HTTPS via Tailscale/Cloudflare Tunnel.

### 3.9 Providers
- Alles kan: abonnementen (Claude Code, Codex, Gemini, Grok via ACP), API-sleutels (20+ via AI SDK + OpenRouter),
  lokaal (Ollama, LM Studio) en gratis tiers.
- **Routering per taak:** sterk model voor plannen en kritiek, goedkoop model voor samenvatten en triage, lokaal voor privé.
  Lokale GPU's (bijv. een RX 7900 XTX via Ollama/LM Studio) worden door de pc-node aan de server aangeboden en
  standaard gebruikt voor monitoring, triage, embeddings en geheugenonderhoud.
- **Reserveketen:** bij een limiet door naar het volgende model. Werk dat als *belangrijk* gemarkeerd is pauzeert in plaats van
  terug te vallen op een zwak model. Gebruiksbalk per provider.

## 4. Design — helemaal nieuw
Uitgangspunt: **minder tekst, meer overzicht**. Een "mission control" in plaats van een chat-app met menu's.
- **Vandaag:** wat wacht op jou (goedkeuringen, vragen), voortgang van doelen, wat de agents nu doen, kosten van vandaag.
- **Chat met de chef-staf:** altijd één toets weg (Ctrl+K / spraak). Antwoorden als kaarten (tabellen, grafieken, MCP Apps).
- **Team:** organogram (React Flow) met live status per agent; klik voor profiel, skills, geheugen, routines en resultaten.
- **Doelen:** KPI-kaarten per doel (bijv. per website: posities, verkeer, leads).
- **Runs:** tijdlijn met afspelen stap voor stap, inclusief de skills die gebruikt zijn en het bewijs.
- **Skills & kennis:** winkel, beoordelingen, wat er deze week geleerd is.
- **Instellingen:** providers, nodes (pc/server/telefoon), kanalen, veiligheid.
- Licht en donker, toegankelijk (WCAG AA), Nederlands en Engels als eerste talen (vertalingen via bestanden).
- **Werkwijze:** eerst een klikbaar prototype van 5–6 hoofdschermen ter goedkeuring, daarna pas bouwen.

## 5. Repo-indeling
Nieuwe repo `teambot` (oude code naar branch `legacy-4.x` en een archief-tag). Monorepo:
```
apps/      desktop (Electron) · server (Docker) · web (dashboard) · ios (SwiftUI)
packages/  contracts      — gedeelde types, events, API-schema (zod), DB-schema
           engine         — runtime, orchestrator, beslis-raad
           providers      — AI SDK + ACP + routering/reserve
           memory         — geheugen, zoeken, dromen
           skills         — registry, scan, router, feedback, curator
           knowledge      — watchers, pijplijn, vertrouwen
           automation     — triggers, durable jobs
           computer       — browser, desktop, sandboxes
           gateway        — kanalen
           security       — beleid, goedkeuring, kluis, audit
           mcp            — client, server, MCP Apps
           ui             — design system (shadcn-basis)
evals/     scenario's (tegenspraak, skill-gebruik, delegeren, geheugen) + echte-model runs
templates/ agent- en teamtemplates
```

## 6. Bouwplan — parallel

**Fase 0 — Fundament (eerst, niet parallel; ±1 sessie)**
Repo, tooling, CI, en vooral de **contracten**: types, eventschema, DB-schema, API, toolcapaciteiten, agent- en
taakformaat. Zonder vaste contracten kunnen parallelle bouwers niet op elkaar aansluiten. Tegelijk het
**design-prototype** ter goedkeuring.

**Fase 1 — Parallel bouwen (8–10 werkstromen, elk in een eigen git-worktree, elk met eigen tests)**
| # | Werkstroom | Hangt af van |
|---|---|---|
| A | Engine-runtime + providers + ACP | contracten |
| B | Orchestrator + taken + doelen + beslis-raad | contracten (A via interface) |
| C | Geheugen + zoeken + dromen + benchmark | contracten |
| D | Skills: registry, scan, router, feedback, curator, evals | contracten |
| E | Kennis-watchers + leerlus | C, D via interface |
| F | Automatisering (durable jobs, triggers) | contracten |
| G | Computer: browser, desktop-MCP, sandboxes | contracten |
| H | Security-poort + MCP-client/server | contracten |
| I | Gateway-kanalen + nodes (pc/telefoon) | contracten |
| J | Dashboard (op het goedgekeurde prototype) | API-contract (mock server) |

**Fase 2 — Samenvoegen en bewijzen**
Integratie, desktop-installer en Docker-image, iOS-app op de nieuwe API, en de volledige eval-suite op echte modellen.
"Klaar" betekent: alle evals halen de drempel, en een praktijktest met jouw echte scenario's (SEO voor sites,
een domein kiezen, leads) is geslaagd.

**Fase 3 — Overstap en uitbreiden**
Import van je oude TeamBot-gegevens (geheugen, agents, skills), templates voor anderen, onboarding voor familie.

**Eerlijk over tijd:** parallel bouwen maakt het veel sneller, maar dit is een groot platform. Reken op een paar
bouwsessies voor een werkende kern (fase 0–2), niet op één uur. Elke fase levert iets werkends op dat je kunt proberen.

## 7. Besluiten (8 december)
- Naam blijft **TeamBot** (versie 5). Zelfde GitHub-repo; oude code naar branch `legacy-4.x` + tag.
- Alles lokaal op de pc, geen extra clouddienst.
- iPhone-app werkt (TestFlight); wordt aangepast aan de nieuwe API.
- Betaalde databronnen: ondersteund, **altijd optioneel**. Zonder sleutel valt een agent terug op gratis bronnen
  (Search Console, Google Trends, autocomplete, eigen metingen) en zegt hij hoe zeker hij is.
- Agents mogen verbeteringen **zelf activeren**, mits getest, met versie en automatisch terugdraaien (zie 8.3).
- Agents mogen **volledige controle over de pc** krijgen (zie 8.6).

## 8. Detailontwerp

### 8.1 Geheugen
**Soorten geheugen**
| Soort | Wat | Voorbeeld |
|---|---|---|
| Profiel | Wie jij bent, voorkeuren, manier van werken | "Wil kort antwoord, geen meepraten" |
| Kerngeheugen per agent/team | Klein, altijd geladen, door de agent zelf bij te werken (Letta-stijl blokken) | "Sites: 14, hoofddoel: leads warmtepompen" |
| Entiteiten | Mensen, bedrijven, websites, domeinen, producten, met relaties | warmtepompkopen.nl → eigenaar, CMS, hosting, zoekwoorden |
| Feiten | Losse feiten met bron, datum, vertrouwen, geldig-vanaf/vervallen-op | "Zoekvolume 'warmtepomp kopen' 2.400/mnd (DataForSEO, 3 dec)" |
| Episodes | Wat er gebeurd is, per taak, met resultaat | "Meta-titels herschreven op 6 sites → CTR +0,8% na 14 dagen" |
| Lessen | Uit correcties en resultaten, hoge prioriteit | "Kies domeinen op zoekvolume, niet op merkgevoel" |
| Kennisbank | Ingelezen documenten, bronnen, Reddit/GitHub-samenvattingen | Google-updates, SEO-draadjes |
| Werkgeheugen | Kladblok per taak, verdwijnt na afloop (episode blijft) | tussenresultaten |

**Schrijven**
- Agent schrijft bewust via de geheugentool (toevoegen / aanpassen / verwijderen).
- Na elke beurt haalt een goedkoop lokaal model kandidaat-feiten eruit → ontdubbelen → tegenspraak-check → opslaan met
  bron en vertrouwen. Correcties van jou worden direct **lessen**.
- Vóór het samenvatten van een lang gesprek wordt eerst alles wat belangrijk is opgeslagen (geen stil verlies).

**Lezen**
- Bij de start van een sessie: profiel + kerngeheugen als vaste momentopname (goedkoop door prompt-cache).
- Elke beurt automatisch: hybride zoeken (woorden + betekenis, meertalig) + uitbreiden via entiteiten
  (vraag over een site → ook zijn zoekwoorden en eerdere acties) + recentheid + herrangschikking, binnen een vast budget.
- De agent kan ook zelf gericht zoeken, en vragen "waarom weet ik dit?" (bron tonen).

**Onderhoud ('s nachts)**
- Samenvoegen, promoveren naar kerngeheugen, verouderde feiten opnieuw controleren, tegenspraak oplossen
  (oud krijgt "vervallen-op", wordt niet gewist), episodes samenvatten tot lessen, ongebruikt laten vervagen.

**Delen en rechten:** privé (agent) → team → iedereen, plus per klant/project. Agents zien alleen wat ze mogen.

**Jij:** geheugenbrowser met bron bij elk feit, bewerken, ongedaan maken, echt verwijderen.

**Meten:** eigen geheugentest (terugvinden, bijwerken, tegenspraak, vergeten) draait bij elke build.

### 8.2 Autonoom werken
**Autonomieniveau per agent**
| Niveau | Mag |
|---|---|
| 0 Adviseren | Alleen voorstellen |
| 1 Voorbereiden | Concepten maken, jij drukt op uitvoeren |
| 2 Uitvoeren binnen grenzen | Zelf doen binnen budget, toegestane tools en sites; vraagt bij nieuwe of riskante dingen |
| 3 Volledig autonoom | Zelf doelen opsplitsen, werk starten, collega's inschakelen; rapporteert achteraf |

**De motor**
- Elke agent heeft een **agenda**: routines, doel-checks, inbox en eigen vervolgafspraken
  ("over 14 dagen kijken of de posities gestegen zijn").
- **Doelen** met KPI's → de chef-staf maakt een plan met mijlpalen → taken → specialisten.
- **Initiatief:** agents zetten kansen die ze zien in een ideeënlijst ("domein warmtepompofferte.nl is vrij, 1.900/mnd").
  Op niveau 3 voeren ze die zelf uit binnen budget.
- **Vastlopen:** opnieuw proberen → andere aanpak → collega vragen → jou vragen. Detectie van rondjes draaien.
- **Budget:** per agent/team per dag en maand (geld én tokens); bij de grens pauzeren, niet stil doorgaan.
- **Rapportage:** dagelijkse samenvatting (wat gedaan, resultaat, wat wacht op jou), wekelijks per doel.

### 8.3 Skills en tools — zelf uitbreiden
- **Skills** volgens 3.3. Aanvullingen nu agents zelf mogen activeren:
  - Elke wijziging is een **nieuwe versie** en draait eerst als **schaduwversie** naast de oude op echte taken.
  - Is hij beter of gelijk op de tests en resultaten → automatisch actief. Daalt het slagingspercentage daarna →
    **automatisch terugdraaien** + melding.
  - Skills die jij vastzet worden nooit automatisch gewijzigd.
  - **Skill-verkenner** (routine per vakgebied): zoekt op GitHub, skills.sh, Reddit naar betere skills/tools, test ze
    tegen de huidige en stelt vervanging voor of voert die uit.
- **Tools:** alles via MCP. Kerntools (bestanden, terminal, browser, computer, http, geheugen, taken, delegeren, skills,
  kennis, melden) plus elke MCP-server. Bij veel tools: zoeken-en-laden in plaats van alles tegelijk aanbieden.
- **Agents bouwen eigen tools:** schrijven een MCP-server in hun computer → testen → registreren voor zichzelf of het team.
- **Gezondheid:** per tool/skill fouten, snelheid en kosten bijhouden; kapotte tools worden gemeld en vervangen.

### 8.4 Toegangen
Per agent (overerfbaar van het team) stel je in:
- **Tools en MCP-servers** · **Logins uit de kluis** · **Mappen** · **Websites/domeinen** (toegestaan/geblokkeerd)
- **Budget** · **Autonomieniveau** · **Wie hij mag benaderen** (collega's, jij, klanten, onbekenden)
- **Pc-toegang**: geen / meekijken / bedienen met goedkeuring / volledig (zie 8.6)

**Beleidsregels** per soort actie (lezen, schrijven, publiceren, geld uitgeven, berichten naar mensen, systeem wijzigen):
*altijd / vragen / nooit*. "Nooit" wint altijd. Goedkeuren kan in dashboard, telefoon of chat:
eenmalig / deze taak / altijd voor deze agent. Alles in het logboek.

### 8.5 Sandbox
- **Standaard** draait alles in de eigen computer (container) van de agent: code, scripts, installaties, browser.
  Kapot? Weggooien en opnieuw. Een agent kan nooit bij de computer van een andere agent.
- Bestanden uitwisselen via gedeelde teammappen die jij kiest.
- Netwerk: standaard open internet, optioneel alleen toegestane domeinen per agent.

### 8.6 Volledige controle over je pc
Als je een agent dit niveau geeft, kan hij: PowerShell en programma's draaien, bestanden overal lezen en schrijven,
software installeren, instellingen wijzigen en elk programma bedienen.
- **Hoe hij bedient:** eerst via Windows UI Automation (knoppen direct aansturen, zonder jouw muis te stelen),
  pas als dat niet kan met muis/toetsenbord via computer use. Muis en toetsenbord neemt hij alleen als jij een paar
  minuten niets doet, of na een seintje "ik neem even over".
- **Eén agent tegelijk** aan muis en toetsenbord (de rest wacht in de rij); terminal- en bestandswerk kan wel parallel.
- **Vangnetten die blijven, ook bij volledige controle** (instelbaar, maar standaard aan):
  - Sneltoets die elke agent direct stopt, en een zichtbaar lampje zolang een agent je pc bedient.
  - Vóór systeemwijzigingen automatisch een herstelpunt / bestandsmomentopname, zodat het terug te draaien is.
  - Alles opgenomen: elke actie en schermbeelden, terug te kijken.
  - Een korte "nooit"-lijst die jij beheert (standaard: bankieren, back-ups wissen, beveiliging uitzetten).

### 8.7 Vijf agents tegelijk in je SEO
Dat lossen we in vier lagen op:
1. **Koppelingen (Search Console, Analytics):** de kluis geeft alle vijf hetzelfde token. Een **verkeersregelaar per
   dienst** bewaakt de limieten van Google, en een **gedeelde cache** zorgt dat data die één agent ophaalt direct voor de
   rest klaarstaat: niet vijf keer hetzelfde opvragen.
2. **Browsersessies:** per site een instelling: *parallel mag* (meeste sites; elke agent een eigen kopie van de sessie),
   *maximaal N tegelijk*, of *exclusief* (agents lenen de login om de beurt via een wachtrij). Eén schrijver werkt de
   bewaarde sessie bij.
3. **Werk verdelen:** de chef-staf verdeelt per site of per soort werk, zodat agents niet hetzelfde doen. Een
   **takenbord** toont wie waaraan werkt.
4. **Botsingen voorkomen:** wie iets wijzigt (een pagina, een instelling) **claimt** dat eerst; een ander die hetzelfde
   wil, wacht of overlegt. Wijzigingen aan websites gaan als wijzigingsset met controle, en zijn terug te draaien.

## 9. Nog te beslissen
1. Goedkeuring van dit plan, daarna fase 0.

## 10. Jouw pc (gemeten 8 december)
- 64 GB RAM (60 GB bruikbaar), AMD Ryzen 7 7700X (8 kernen), AMD Radeon RX 7900 XTX (24 GB).
- Ruimte voor ±10–15 actieve agent-computers tegelijk (de processor is eerder de grens dan het geheugen); slapende
  agents kosten niets. De Engine bewaakt dit zelf en zet werk in de rij als de pc vol zit.
- De RX 7900 XTX draait lokale modellen (via Ollama/LM Studio) voor triage, samenvatten, embeddings en geheugenonderhoud.
- Docker en WSL2 staan er nog niet op. De installer van TeamBot regelt zelf een eigen WSL2-omgeving met een
  container-runtime (Podman), zodat je geen Docker Desktop hoeft te installeren.
