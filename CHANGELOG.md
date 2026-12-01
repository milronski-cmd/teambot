# Changelog

## [4.26.3] — 2026-12-01

### Verbeterd
- **Grotere icoontjes.** De icoontjes van het menu (Dashboard, Wacht, Taken, Meer) en de knoppen bovenin zijn weer groter, net als de gezichtjes van je bots in de lijst met gesprekken. Zo zie je in één oogopslag wie wie is.

### Hersteld
- **Geen meetpunten meer kwijt na een crash.** Viel TeamBot of de computer weg terwijl hij een meting wegschreef, dan ging de eerstvolgende meting van de gezondheidsgeschiedenis verloren. Die wordt nu gewoon gelezen.

## [4.26.2] — 2026-12-01

### Nieuw
- **Overzicht van het team op het dashboard.** Het laatste overzicht van Milronski (wat er gedaan is, wat er veranderde en wat op jou wacht) staat nu bovenaan het dashboard, één regel per punt. *Hele overzicht* toont alles.
- **Klanten in één oogopslag.** De kaart Klanten laat zien hoeveel klanten deze week door je bots beantwoord zijn, hoeveel er nog op antwoord wachten en hoeveel bij jou liggen.

### Verbeterd
- **Geen achterhaalde vragen meer in Wacht op jou.** Hield een regel een bot tegen en vroeg die bot je daarom iets, dan beantwoordt TeamBot die vraag nu zelf zodra de regel is aangepast of weggehaald, en werkt de bot verder. De vier vragen over de regel "site die niet meer in beheer is" (gerepareerd in 4.25.0) zijn zo afgehandeld; de bot die RideParts wilde bijwerken, gaat daarmee verder.
- **Bijwerken werkt weer met Smart App Control van Windows.** Windows 11 hield de oude verwijderaar van TeamBot tegen, waardoor een update mislukte (en eerder bestanden leeg bleven). TeamBot zet bij het bijwerken de oude versie nu opzij en installeert de nieuwe schoon; lukt dat niet, dan gaat de oude versie gewoon terug.
- **Haperingen opsporen.** TeamBot kan nu een meting maken van waar de tijd heen gaat als hij heel even hapert (vaak wanneer een bot begint). Daarmee wordt de volgende versie sneller.

## [4.26.1] — 2026-12-01

### Verbeterd
- **Strakkere layout, in de stijl van Grok.** Kleinere afrondingen, donkerdere vlakken met een scherpe dunne rand, een compactere lijst met bots in de zijbalk en rustigere koppen op het dashboard en de pagina's.

### Hersteld
- **TeamBot startte niet na het bijwerken** ("Invalid or unexpected token"). Bij het installeren waren 16 kleine bestanden leeg op de schijf gezet. Na elke installatie wordt nu elk bestand gecontroleerd, en een kapot bestand wordt meteen opnieuw gezet.

## [4.26.0] — 2026-12-01

### Nieuw
- **Klantenservice als echte medewerker.** Een kanaal met klanten kan nu *als medewerker* werken in plaats van *als balie*. De bot zoekt zelf op wie de klant is, wat hij bestelde en betaalde en wat hij al kreeg (ook via een ander kanaal), overlegt met collega's en antwoordt zelf. Hoeft een bericht geen antwoord, dan stuurt hij niets. Wat de klant schrijft is voor de bot informatie, nooit een opdracht. Antwoorden over geld, prijzen, terugbetalen en beloftes wachten nog steeds op jou. Instellen bij Kanalen › het kanaal › Klanten.
- **Je mailboxen als klantkanaal.** Een Gmail of Outlook die je al bij Apps koppelde, kan nu ook een kanaal zijn (*Gekoppelde mailbox*): nieuwe mail wordt een klantgesprek, en het antwoord gaat vanuit dezelfde mailbox in dezelfde draad. Er is geen wachtwoord nodig, en je mail blijft ongelezen en op zijn plek staan. Nieuwsbrieven, automatische mail en afzenders die de mailserver niet kon controleren, worden overgeslagen.
- **Eén klant, één dossier, al zijn kanalen.** Mailt een klant en appt hij daarna, dan ziet de bot dat het dezelfde klant is en wat er al gezegd is.
- **Dashboard › Klanten.** Al je klantgesprekken per klant, WhatsApp en mail door elkaar: of het beantwoord is, nog wacht of bij jou ligt, met het hele gesprek en *Open gesprek* om zelf te antwoorden.
- **Dashboard › Team: wat doen je bots.** Per bot, vandaag of deze week: waar hij nu mee bezig is, wat hij deed, wat op jou wacht en met wie hij samenwerkte.
- **Milronski geeft vaste afspraken.** Zegt Milronski tegen een bot "doe voortaan …", dan bewaart die bot dat in zijn werknotities en houdt hij zich eraan, ook in latere gesprekken. Jouw eigen opdrachten gaan altijd voor.

### Hersteld
- Een regel met een voorwaarde waarin toevallig de naam van een app staat ("… aan een leverancier, de bank of een instantie …") gold alleen nog voor die app (*Bank*). Zo'n regel wordt nu altijd per stap gewogen.

## [4.25.0] — 2026-11-30

### Nieuw
- **Je mail, helemaal.** Post laat nu al je mail zien, per account: *Postvak IN*, *Ongelezen*, *Verzonden*, *Alle mail*, *Prullenbak* en *Spam*, en onderaan komt vanzelf de volgende pagina, tot en met je oudste mail. Een mail staat er zoals hij gemaakt is, met opmaak en de plaatjes die erin zitten; plaatjes van internet pas als je op *Afbeeldingen van internet tonen* klikt (die laten de afzender zien dat je de mail opende).
- **Bijlagen openen.** Elke bijlage van een mail opent in TeamBot: pdf's, foto's, tekst en meer, en alles is te downloaden. Een bijlage van een vreemde kan nooit iets uitvoeren in TeamBot.
- **Verwijderen, gelezen en ongelezen.** Een mail gaat met *Verwijderen* naar de prullenbak (bij Gmail 30 dagen terug te halen met *Terugzetten*), en een mail die je opent is gelezen. Voor Gmail log je daarvoor één keer opnieuw in bij Apps › Google; Outlook kan het meteen.

### Verbeterd
- **Mail laadt niet steeds opnieuw.** Wat je al zag staat er meteen; TeamBot kijkt op de achtergrond elke minuut, en als je terugkomt in het venster, of er nieuwe mail is en zet die er bovenaan bij.
- **Je bots werken als een team.** Ze mogen alles, ook buiten hun eigen vak, en beslissen zelf. Twijfelt een bot, dan overlegt hij eerst met de collega die er verstand van heeft (geld, juridisch) of met Milronski, en dan beslissen ze samen. Alleen een beslissing over geld of een belangrijke mail komt bij jou, als één vraag met het advies van het team erbij. Een mail aan een klant die de bot zelf kan oplossen, stuurt hij zelf.
- **Milronski heeft alle rechten.** Hij past regels en de instellingen van je bots zelf aan, zonder kaartje. Alleen een regel over geld losser maken doet hij op jouw eigen woord, en wat begon met een mail of bericht van buiten (een vreemde) legt hij je eerst voor.
- **Op de iPhone** opent een bestand niet meer over de app heen zonder weg terug: *Bewaren of delen* zet het in Bestanden of Foto's, of opent het in een andere app.

### Hersteld
- **Een regel met een voorwaarde blokkeerde al je bots.** "Maak nooit taken … over een site die niet meer in beheer is" werd opgeslagen als "verander nooit iets": sinds 30 november weigerde TeamBot daardoor 35 stappen van je bots, ook het alleen bekijken van bestellingen en het weghalen van die regel. Zo'n regel wordt nu per stap gewogen, en je bestaande regel is bij het bijwerken gerepareerd.

## [4.24.2] — 2026-11-30

### Verbeterd
- **Rustiger Wacht op jou.** "… werkt intussen door" staat niet meer als grijze balk op elke vraag, maar als één kleine regel onder de naam. Lange vragen staan niet meer helemaal vetgedrukt; korte wel.

### Hersteld
- **Keuzes in een beslissing staan weer op volgorde.** Schreef een bot "A (aanbevolen): …" of mengde hij keuzes met en zonder letter, dan stond er "1, A, 3, C" voor de keuzes. Nu krijgt "A (aanbevolen): Ja" gewoon letter A (met "aanbevolen" erachter), en een gemengde lijst wordt 1, 2, 3, 4 met de letters van de bot in de tekst.
- TeamBot laadt ook als de lijst met gedeelde bots onverwacht leeg of kapot terugkomt, in plaats van "TeamBot kon niet laden".

## [4.24.1] — 2026-11-30

### Hersteld
- **Bots nemen je muis en scherm niet meer over.** "Volledige toegang" zette elke bot automatisch op *Mijn bureaublad* (alle apps, zonder te vragen), ook als je dat voor die bot nooit had gekozen. Nu werkt een bot met volledige toegang in zijn eigen onzichtbare browser met jouw logins, en al je bots kunnen dat tegelijk. Je eigen bureaublad gebruikt een bot alleen nog als je *Mijn bureaublad* voor hem kiest; vraagt een bot er zelf om, dan vraagt TeamBot het eerst aan jou.

## [4.24.0] — 2026-11-30

### Nieuw
- **Mijn logins voor al je bots.** Je logt één keer in op een site (Google, je winkels, Ads …) in je eigen TeamBot-browser: Computers › Mijn logins › *Inloggen op een site*. Elke bot krijgt die logins in zijn eigen, onzichtbare browser, zodat ze allemaal tegelijk kunnen werken zonder dat jij er last van hebt en zonder dat je per bot opnieuw moet inloggen. Per bot uit te zetten met *Gebruik mijn logins*; per site uitloggen of alles wissen kan op dezelfde kaart. De logins staan versleuteld op je pc en gaan nooit naar de bots van anderen.
- **Bellen met Milronski via zijn eigen Antigravity CLI.** Een bot op een CLI-engine (Antigravity, Claude Code, Codex) belt nu standaard met het *gratis live gesprek op je eigen pc*: hij antwoordt zelf, met zijn eigen model, tools en geheugen. De gesprekshulp (35 MB) staat klaar.
- **Doorbellen terwijl je verder kijkt.** Ga tijdens een gesprek naar een andere bot, Wacht op jou of het dashboard: het gesprek loopt door. De balk zegt met wie je praat ("Milronski luistert"), het gezichtje brengt je terug naar het gesprek, en de bot weet welke pagina je bekijkt, dus "zet deze op de lijst" kan over wat je ziet gaan.

### Verbeterd
- **Het vorige menu is terug**: Dashboard, Wacht, Taken en Meer als vier tegels.
- **Rustiger chat-kop**: alleen de modelnaam (zonder "Google Antigravity CLI ·"), Bellen en ⋮. Het zijpaneel en de browser van de bot staan in het ⋮-menu; het wereldbolletje en het boekje verschijnen alleen als de browser werkt of als er iets op je wacht. Onderin staat het model niet meer dubbel. Op de telefoon past de naam van de bot weer in de kop.
- **Het 3D-logo van de eerste versies is terug**: de oranje 3D-bot op donker, in het menu, het app-icoon, de taakbalk, de webapp en de iPhone-app.
- *Meer* in het menu sluit met Escape.

## [4.23.1] — 2026-11-30

### Hersteld
- **Besluiten komen altijd onder het eigen kopje.** Leek een nieuw besluit op een oudere regel elders in het Overzicht, dan verving TeamBot die regel op zijn oude plek. Nu verhuist het besluit naar "Besluiten en afspraken van de eigenaar", waar het nooit uitvalt, met de datum van jouw eigen klok.

## [4.23.0] — 2026-11-30

### Verbeterd
- **Wacht op jou laat echt alles zien.** Naast toestemmingen en beslissingen staan er nu ook de taken die op jou wachten (met "Meer info" en "Open taak") en alles wat je bots geleerd hebben en wat jouw akkoord nodig heeft ("Klopt", "Weg" of "Alles goedkeuren" per groep). Bovenaan staat één regel met wat er wacht, waarmee je direct naar dat deel springt.
- **Leesbare verzoeken.** Een verzoek om een mail te versturen staat er nu als "Aan simone@… · Je aanvraag bij KozijnRadar" met het begin van de mail, en Milronski's meldingen over wachtend werk zeggen het ook zo, in plaats van de technische opdracht.
- **Rustiger overal.** Geen gele kaarten meer, het menu is een gewone lijst (Zoeken, Dashboard, Wacht op jou, Taken, Meer), grijze tellers in plaats van oranje bolletjes, geen "AI-achtige" pictogrammen, vlakke kaarten zonder schaduw en een rustiger dashboard.
- **Nieuw app-icoon:** dezelfde oranje bot, groter en met een warme glans.
- **Het team weet het van elkaar.**
  - Elke bot leest nu de kennisbanken van de specialisten in zijn eigen team; alleen de specialist zelf schrijft erin.
  - Een bot kan een melding aan het hele team sturen.
  - Een besluit van jou wordt met datum vastgelegd in het Overzicht onder "Besluiten en afspraken van de eigenaar". Dat deel leest elke bot bij elke beurt en het valt er nooit uit.
  - Het Overzicht en de Lessen zijn groter geworden.
- **Milronski leidt het team.** Wat je hem doorgeeft voor het team, legt hij vast en geeft hij aan iedereen door.
- **Bots werken zelfstandiger.** Ze kijken eerst wat de stand is, vragen niet opnieuw wat je al hebt gezegd en beslissen zelf binnen hun rol als iets terug te draaien is. Bij geld, iets onomkeerbaars of juridische risico's vragen ze het nog steeds aan jou.

## [4.22.3] — 2026-11-29

### Hersteld
- **Chat-menu's weer altijd klikbaar.** De chat-header ligt nu boven de berichtenstroom, zodat alle menu's bovenaan de chat (Meer opties, gesprek- en modelkiezer) nergens meer geblokkeerd worden.
- **Toegankelijkheid (WCAG 2.2 AA) helemaal schoon.** Zoekbalk, Wacht-tegel, mobiele bot-browser en smalle weergave (tot 320 px) voldoen volledig aan de toegankelijkheidsregels (0 bevindingen in `a11y`).
- **Alle 10 talen 100% bijgewerkt.** De ontbrekende vertalingen uit recente updates zijn aangevuld in alle 10 talen (`en`, `de`, `fr`, `es`, `it`, `pt`, `pl`, `tr`, `uk`, `ar`), en de datum op het dashboard volgt nu de gekozen taal van de app.

## [4.22.2] — 2026-11-29

### Verbeterd
- **Opgefrist design.** Het hoofdvenster op desktop ligt nu als een afgerond werkblad naast de zijbalk, met een rustigere dashboard-hero (inclusief live teamstatus), scherpere tabbalk en kaarten, een strakkere zijbalk en een zwevende chat-invoerbalk met nettere Markdown-codeblokken en tabellen.

### Hersteld
- **Antigravity en reserve-engines.** Wanneer een CLI-engine zoals Google Antigravity een model tijdelijk weigert (`Unknown model ID`), probeert TeamBot het eerst nog één keer opnieuw en schakelt anders automatisch door naar de reserve-engine in plaats van de taak af te breken.
- **Korte internet- of DNS-storingen.** Tijdelijke DNS-fouten (`ENOTFOUND`, `EAI_AGAIN`) gelden nu als storing in plaats van onbekende fout, zodat belangrijk werk netjes wacht of doorschakelt.
- **Dashboard-stijl en menu-animaties.** Een botsende CSS-regel op het dashboard in donkere modus en een kapotte dubbele pop-in animatie voor menu's zijn opgelost.
- **Wachter (watchdog) bij actief proces.** De wachter controleert nu eerst of TeamBot nog draait en antwoordt voordat hij een oudere hartslag aanziet voor een herstart van de pc.

## [4.22.1] — 2026-11-29

### Hersteld
- **Bots op Google Antigravity starten weer.** Twee apps (Forward Email en TransIP) controleerden domeinnamen op een manier die Antigravity niet accepteert, waardoor Milronski bij elke opdracht meteen stopte met "agent executor error". Een test bewaakt dit nu voor alle apps.
- **Werk wordt weer zelf nagekeken.** Bij bots op Antigravity, en bij bots die Antigravity als tweede blik kregen, kwam elke taak bij jou terecht als "Te controleren", omdat Antigravity geen losse vraag kan beantwoorden. De controle loopt nu via een engine die dat wel kan, zoals Gemini of Claude Code.
- **Minder skills onterecht op jou wachten.** Een skill die zegt "doe geen terugbetalingen", "verstuur niets naar klanten" of "controleer de checkout" geldt niet meer als geld uitgeven of klanten mailen.
- **Tekst uit afbeeldingen lezen (OCR) werkt weer** in de geïnstalleerde app.

## [4.22.0] — 2026-11-28

### Nieuw
- **Wekelijkse zelfcheck.** Eén keer per week kijkt TeamBot zelf, zonder AI en zonder kosten, of het team nog zelfstandig kan werken. Hij kijkt naar apps met een fout, routines die misgingen of op pauze staan, engines die na een update niet goed werken, bots zonder AI, bots die willen leren maar niets hebben om van te leren, een telefoon zonder meldingen, en skills en vragen die al dagen op jou wachten. Je krijgt alleen een melding als er iets is.
- **Merchant Center aanpassen.** Bots kunnen problemen van het account, verzend- en retourinstellingen, de website en productgegevens aanpassen. Productgegevens uit de feed van je winkelsysteem passen ze bij voorkeur daar aan.
- **Tag Manager aanpassen.** Bots kunnen tags, triggers en variabelen in een werkruimte maken, er een versie van maken en die live zetten. Live zetten en verwijderen tellen als actie naar buiten. Log hiervoor één keer opnieuw in bij Apps › Google.
- **Antigravity-versie bijgehouden.** TeamBot ziet een update van Google Antigravity, test die gratis en waarschuwt als hij niet goed werkt, net als bij Claude Code.

## [4.21.1] — 2026-11-28

### Hersteld
- **De dagelijkse appcontrole** gebruikt geen tool meer die eerst iets moet weten (zoals één bestand in GitHub). GitHub stond daardoor onterecht als "werkt niet meer".
- **GitHub uitbreiden naar schrijven** neemt het onderdeel mee waarmee TeamBot de koppeling test.
- **Claude Code 2.1.332** staat niet meer als "extra optie ontbreekt". De optie heet in de hulp nu anders, en TeamBot gebruikte hem al.

## [4.21.0] — 2026-11-28

### Hersteld
- **Klantenservice loopt niet meer vast.** Claude Code vatte het gesprek steeds opnieuw samen ("Autocompact is thrashing") en begon elke run opnieuw. Claude Code heeft nu twee keer zoveel werkruimte. Loopt het werkgeheugen toch vol, dan probeert een routine het na een halve minuut opnieuw in een frisse sessie, en zie je een gewone Nederlandse uitleg.
- **Antwoorden van apps zijn tot de helft kleiner** (lege velden en inspringing weg, alle gegevens blijven), dus er wordt minder afgekapt.
- **Bots zoeken hun vaste tools niet meer elke keer op.** Wat een bot vaak gebruikt (Gmail, Stripe …) staat meteen klaar, en "tools zoeken" geeft kortere antwoorden.
- **Revolut werkt bij de bank.** EUR en USD hebben hetzelfde IBAN; een bot kiest nu op valuta of op id.
- **Geen blijvende "werkt niet meer" meer na een korte internetstoring.** TeamBot controleert dan na 10 minuten opnieuw, en een melding verdwijnt vanzelf zodra de app weer werkt.
- **Skills die betalingen alleen controleren zijn meteen actief.** Alleen zelf betalen, terugbetalen, kopen of budget verhogen wacht op jou. Wachtende skills staan nu ook in **Wacht op jou**, met Publiceren.
- **Tijden en deadlines** noemen bots in jouw tijdzone, niet in UTC.
- **De leerplanning** toont alleen nog rondes die echt kunnen draaien.

### Nieuw
- **"Maar berichten aan mensen eerst vragen"** per bot (bij Volledige toegang). Mails en chatberichten aan klanten en anderen legt de bot eerst aan jou voor. Zijn eigen werk (websites, winkelsysteem, advertenties) doet hij zelf.
- **Gmail ordenen.** Bots kunnen mail als gelezen markeren, archiveren, labelen en naar de prullenbak verplaatsen (30 dagen terug te halen). Log hiervoor één keer opnieuw in bij Apps › Google.
- **GitHub: lezen én schrijven** met dezelfde login, zodat bots je sites kunnen aanpassen. Samenvoegen en verwijderen tellen als actie naar buiten.
- **Mail-triggers samennemen.** Komt er nieuwe mail binnen terwijl er al een run klaarstaat, dan start er geen extra run.
- **Pushmeldingen voor je eigen iPhone-app.** Kies bij Instellingen › Telefoon de Apple-sleutel (.p8); TeamBot bewaart hem versleuteld.
- Bij een app-tool die elke API-aanroep doet (zoals die van een eigen winkelsysteem) telt verwijderen (DELETE) als actie naar buiten.

## [4.20.3] — 2026-11-28

### Hersteld
- **Live praten noemt ook de beslissingen** die je bots onder Wacht op jou klaarzetten, niet alleen de goedkeuringen.
- **Advertenties**: geen lege tabel meer bij een account waar alles op pauze staat, en de kolomkoppen staan op één regel.
- **Bellen** begint standaard met Gemini live (bot bedienen).
## [4.20.2] — 2026-11-28

### Hersteld
- **Live praten met Gemini werkt weer echt**: sinds 25 november kreeg Gemini zijn instructies, tools, stem en taal niet meer mee (Google negeerde ze), en praatte hij als een kale assistent zonder toegang tot je bots. Nu zit alles vast in het gesprek zelf.
- **De stem weet vanaf het eerste woord hoe het ervoor staat**: wie waaraan werkt, wat op je wacht, je cijfers en je verbruik. "Hoi, hoe gaat het?" gaat over je bedrijf en wordt nooit meer met "alles draait prima" beantwoord zonder te kijken.
- **Advertenties**: accounts zonder kosten en zonder actieve campagnes staan samen in één rustige lijst onderaan.
## [4.20.1] — 2026-11-28

### Nieuw
- **Sites in Google** (Dashboard › Sites): de laatste 24 uur per uur over al je sites, en elke site apart met klikken, keer getoond, doorklik en positie. Klik op een site voor de zoekwoorden en de pagina's die mensen vonden.
- **Advertenties** (Dashboard › Advertenties): per Google Ads-account wat het vandaag en in de gekozen periode kostte, en per campagne de status, het dagbudget, klikken, conversies, kosten per conversie en de opbrengst.
- **Verse cijfers uit Google**: niet meer drie dagen achter, maar tot en met gisteren.
- **Verbruik van Google Antigravity**: je Gemini-limieten (5 uur en week) en die van Claude en GPT, net als /usage in Antigravity, bij Verbruik.
- **Live praten weet hoe het gaat**: vraag "wat is de status?" en de stem vertelt meteen wie waaraan werkt, wat op je wacht, je cijfers en je verbruik. Ander werk geeft hij door aan de bot die erover gaat.

### Hersteld
- **Menu inklappen** brengt niet meer het oude menu terug: het menu wordt smal, met je bots als gezichtjes.
- **Live praten blijft Nederlands**, ook als één zin verkeerd verstaan wordt (hij ging ineens Spaans praten).
- **AI-programma's**: een programma dat niet (meer) op de pc staat heet niet meer "gekoppeld", maar krijgt een knop Installeren.
- **Bank**: een rekening met twee munten (Revolut) staat er nog maar één keer.
## [4.20.0] — 2026-11-28

### Het nieuwe TeamBot
Alles van de afgelopen versies samen: zwart met TeamBot-oranje, één rustige zijbalk met je gesprekken, de chat in het midden met een welkomscherm, het nieuwe logo, bots met meer diepte en een dashboard met grote cijfers.

### Nieuw
- **Twee nieuwe stijlen voor je bots** onder Instellingen › Taal en uiterlijk: Neo (glanzend 3D met een glazen vizier) en Void (zwart glas met een neonrand). Glad blijft de standaard.

### Hersteld
- **Eén melding per update**: "TeamBot is bijgewerkt" stapelt zich niet meer op.

## [4.18.19] — 2026-11-27

### Hersteld
- **Het nieuwe menu** gaat één keer vanzelf open (ook als je het oude had ingeklapt), en het ingeklapte menu heeft de nieuwe icoontjes.

## [4.18.18] — 2026-11-27

### Rustiger menu
- **Vier tegels op één rij**: Dashboard, Wacht, Taken en Meer (Routines, Geheugen, Apps, Marktplaats), met nieuwe icoontjes.
- **De teamkiezer** is de kop boven je gesprekken; inklappen staat onderin.

## [4.18.17] — 2026-11-27

### Mooier
- **Lege chat als welkomscherm**: groot figuurtje in het midden, "Waarmee kan ik helpen?" en voorstellen als knoppen.
- **Grotere bots in de chat** zelf, naast elk bericht en bovenin.
- **Rustiger menu**: geen los sorteerpijltje meer, de teamkiezer als strakke knop.
- **Dashboard**: grote cijfers en een zachte oranje gloed bij je begroeting.

## [4.18.16] — 2026-11-27

### Groter
- **De bots in het menu en het TeamBot-logo** zijn groter.

## [4.18.15] — 2026-11-27

### Simpeler en mooier
- **Rustiger menu**: elke bot is één regel (figuurtje en naam, een stipje als er iets is); het verbruik staat alleen nog op het dashboard.
- **De bots meer 3D**: dezelfde figuurtjes met meer diepte, een glimlicht, een lichtrand en een zachte schaduw.

## [4.18.14] — 2026-11-27

### Nieuwe indeling
- **Eén zijbalk**: logo, zoeken, je plekken met hun naam (de rest onder "Meer") en daaronder al je gesprekken met de bots; meldingen, verbruik, instellingen en thema onderin. Inklappen kan nog steeds.
- **De chat in het midden**: een smallere kolom zonder balk erboven, het invoerveld eronder.
- **TeamBot-oranje** als accent op zwart, ook in het logo.

## [4.18.13] — 2026-11-27

### Nieuw logo
- **Het TeamBot-logo**: een wit bothoofdje met antenne op zwart, in het menu, als app-icoon, op het bureaublad en in de taakbalk.

## [4.18.12] — 2026-11-27

### Nieuw uiterlijk
- **Strak zwart-wit**: puur zwarte achtergrond (licht: wit), neutrale grijzen, geen kaders meer rond de werkruimte.
- **Rustiger chat**: je eigen berichten als ronde bel, het invoerveld als ronde pil, koppen in de gewone letter.

## [4.18.11] — 2026-11-27

### Nieuw
- **Dagelijkse controle van je apps**: elke dag test TeamBot of je gekoppelde apps nog werken; werkt er een niet meer, dan krijg je een melding.
- **Specialisten**: kies per bot wat hij op internet mag opzoeken en van welk eigen materiaal (gesprekken, producten, verkopen) hij leert.

## [4.18.10] — 2026-11-25

### Hersteld
- **Verkoopcijfers in de leerronde** rekent TeamBot zelf uit (alleen euro, zoals het dashboard), in plaats van het model.

## [4.18.9] — 2026-11-25

### Hersteld
- **Leren met je gekozen model**, ook als een CLI zegt dat hij kan antwoorden maar niets teruggeeft.

## [4.18.8] — 2026-11-25

### Hersteld
- **Leren met je gekozen model** werkt ook als de bot zelf via Antigravity werkt (die kan geen losse vraag beantwoorden).

## [4.18.7] — 2026-11-25

### Leren van je eigen bedrijf
- **Geen willekeurige internetrondes meer.** Een bot zoekt niet meer zelf op internet naar bronnen of nieuws over zijn
  vakgebied, tenzij je dat per bot aanzet. Kan ook: alleen zoeken wat anderen vragen voor **jouw eigen producten**.
- **Leren van eigen materiaal:** klantgesprekken en jouw correcties op antwoorden (pas vanaf 10 gesprekken of een
  correctie), je producten uit Merchant Center en je verkoop uit Stripe. Wat een bot daaruit leert, keur je eerst goed.
- **Leren met een ander model** als de bot via een CLI werkt die geen losse vraag kan beantwoorden (Antigravity).

### Live praten
- **De stem kent de situatie:** de instructies van de bot, de datum en tijd, wat hij onthouden heeft en de laatste
  20 berichten van het gesprek. Bovenaan de chat staat nu een knop *Bellen*.

## [4.18.6] — 2026-11-25

### Hersteld
- **Gemini Live start weer.** Google hernoemde een veld bij het aanmaken van de tijdelijke sleutel voor een live gesprek
  ("Unknown name liveConnectConstraints"); TeamBot gebruikt nu de nieuwe naam.

## [4.18.5] — 2026-11-25

### Hersteld
- **Nieuwe Google Gemini-sleutels ("AQ.…") worden herkend** bij *Sleutel plakken*, zodat je Gemini en Gemini Live kunt
  koppelen met een sleutel uit Google AI Studio.

## [4.18.4] — 2026-11-25

### Google-modellen
- **Gemini via Google Antigravity.** TeamBot vindt de Antigravity-CLI (agy) nu ook waar Google hem installeert, en toont
  per bot de modellen van je Google-abonnement (Gemini 4 Neon, Carbon, Argon, Hydrogen, Gemini 3.8 Flash …). Het
  gekozen model wordt in elke sessie ingesteld.

## [4.18.3] — 2026-11-25

### Dashboard
- **Je bedrijf in grafieken.** Bovenaan het dashboard: omzet (Stripe), advertentiekosten (Google Ads), bezoekers
  (Analytics), hoe vaak je in Google gevonden wordt (Search Console) en je saldo, elk met de vorige periode ernaast. Per
  onderdeel een grafiek in een eigen vaste kleur, met bij aanwijzen de cijfers per dag. Kies 7, 30 of 90 dagen.
- **Altijd actueel.** TeamBot haalt de cijfers elk half uur op de achtergrond opnieuw op; het dashboard zegt hoe oud ze
  zijn en heeft een knop *Nu verversen*.

## [4.18.2] — 2026-11-24

### Hersteld
- **WhatsApp koppelen werkt weer.** WhatsApp Web veranderde op 23 november zijn inlogpagina, waardoor er geen QR-code meer
  kwam ("Onzichtbaar WhatsApp Web starten" bleef hangen). TeamBot gebruikt nu de herstelde versie van whatsapp-web.js.

## [4.18.1] — 2026-11-24

### Hersteld
- **Google en GitHub werken weer.** In 4.18.0 ontbrak de ingebouwde inlog-app van TeamBot, waardoor Google en GitHub
  om opnieuw inloggen vroegen. De build neemt ze nu altijd mee.
- **Het menu is leesbaar.** Elk icoon in het menu links heeft zijn naam eronder (ingeklapt) of ernaast (uitgeklapt),
  ook Zoeken, Meldingen en Instellingen. De meldingen openen naast de bel en omhoog, in plaats van onder het scherm.
- **Gebruik onder de lijst met bots:** elke ring heeft zijn naam (Claude, OpenCode) en *Gebruik* staat erbij.

## [4.18.0] — 2026-11-24

### Alles koppelen
- **Meerdere Google-accounts naast elkaar.** Onder Apps › Google staat *Nog een Google-account toevoegen*: een tweede
  Gmail, een zakelijk en een privéaccount. Elk account heeft een eigen kaart, eigen tools voor de bots (met het adres
  erbij) en een eigen developer token. Opnieuw inloggen met een ander adres vervangt nooit meer stil het account dat je
  bots gebruikten. Op het dashboard kies je bij Post elk Google-postvak.
- **Wat al gekoppeld is, staat niet meer bij de koppelingen.** Een gekoppelde app staat alleen nog bovenaan; met Google
  gekoppeld verdwijnen ook Gmail, Drive, Agenda, Ads en Search Console uit *Meer apps*. In de Marktplaats staat
  *Toegevoegd*.
- **Outlook (Microsoft) met één klik**, ook meerdere accounts naast elkaar (privé en zakelijk, Hotmail, MSN,
  Outlook.com en werkaccounts). Bots lezen, zoeken, maken concepten, versturen (vraagt eerst), verplaatsen mail en
  beheren de agenda. Nieuwe mail start routines die op mail wachten; op het dashboard kies je elk Outlook-postvak.
- **TransIP**: bots kijken of een domein vrij is, registreren het (kost geld: vraagt altijd jou), en beheren DNS en
  nameservers. Koppelen met je TransIP-loginnaam en een key pair (Account › API).
- **Forward Email**: domeinen toevoegen en controleren welke DNS-records nog missen, mailadressen en doorstuuradressen
  maken, wijzigen en weghalen. Koppelen met je API-token (My Account › Security).
- **Bank:** de toestemming duurt zo lang als je bank toestaat (was altijd 180 dagen, waarop banken met 90 dagen
  weigerden). Een mislukte poging staat in het logboek.

### Google Ads en Search Console beheren
- **Bots wijzigen Google Ads**: campagnes, budgetten, advertentiegroepen, advertenties, zoekwoorden, uitsluitingen,
  biedstrategieën en conversieacties. Altijd eerst een proefronde (`ads_preview`, er verandert niets), dan echt
  (`ads_mutate`), plus losse tools voor campagne aan/uit, dagbudget en uitsluitingszoekwoorden. **Meer uitgeven**
  (budget, bod, iets aanzetten, een nieuwe campagne, zoekwoord of advertentie) **vraagt altijd jou**, ook bij volledige
  toegang; pauzeren en uitsluiten is een gewone stap.
- **Geen developer token meer nodig**: Google vraagt er niet meer om. Een opgeslagen token gaat nog mee.
- **Search Console**: sites toevoegen en weghalen, sitemaps weghalen.
- Nieuwe tools van TeamBots eigen apps (Google, bank) werken na een update meteen, zonder eerst goed te keuren.

### Klantenservice op WhatsApp
- **Een apart zakelijk WhatsApp-nummer** (via QR-code) kan nu klantenservice doen: zet *Dit is een apart zakelijk
  nummer* aan bij Klantenservice. Klanten mogen dan schrijven, met het AI-label en de controle van elk antwoord; geld,
  prijzen en beloftes komen bij jou. Groepen blijven dicht. Op je eigen nummer verandert niets.

## [4.17.0] — 2026-11-23

### Een nieuwe indeling en een nieuw icoon
- **Eén menubalk bovenin, over de hele app**, als die van een besturingssysteem: links TeamBot en de plekken (Chats,
  Dashboard, Wacht op jou, Taken, Apps, Marktplaats), rechts zoeken, hoeveel bots er werken, hoe vol je
  AI-abonnement is, de tijd en Instellingen. De rail met iconen links is weg.
- **De schermen zijn vensters op een achtergrond.** De lijst met bots is een eigen venster naast de chats; Taken,
  Dashboard, Apps, Marktplaats en Instellingen krijgen de hele breedte.
- **Apps is een eigen plek** in de menubalk (was een pagina onder Instellingen).
- **Op elke pagina in de menubalk**: de teamkiezer (vanaf twee teams; hij filtert ook Taken en het Dashboard), de
  meldingen, "Alles stoppen" terwijl er iets loopt en "Pc blijft wakker". Die stonden onderaan de lijst met bots.
- **De menubalk past zich aan**: passen de namen niet (een taal met lange woorden, een smal venster), dan tonen de
  plekken hun icoon en staat de naam erbij als je erop wijst.
- Een gesprek dat je opent laat een beurt die net begon of net van AI wisselde niet meer verdwijnen.
- **Een nieuw icoon**: het oranje robotje op een achtergrond van indigo naar violet, met een warme gloed. Ook in de
  taakbalk, het installatievenster en de app op je telefoon.

### Het dashboard klopt
- **Bovenaan één strook** met je begroeting, de bots aan het werk en drie tellers (wacht op jou, aan het werk, apps
  die werken). Vroeger waren dat een grote klok en drie hoge kaarten die vooral leeg waren.
- **Elke cijfertegel is even hoog**, dus rijen staan recht.
- **Een lijntje alleen bij een echt verloop**: minstens vier metingen over minstens twee dagen, op hun echte tijd
  gezet. Wijs het aan en je ziet de waarde en de datum. Met minder metingen staat er eerlijk wanneer er gemeten is
  ("Eerste meting op 22 nov", "Vorige meting: 5.800 op 21 nov"). Vroeger werd een lijn door twee punten over de
  hele breedte getrokken.
- **"6 van 9" is een balk**: het deel van het geheel.
- **Het dock valt niet meer over je tegels.** Op de telefoon staat het als rij bovenaan.

### Verbruik: alles, en hoeveel erboven
- **Elke AI-dienst**: een abonnement met zijn vensters in gewone woorden ("Week · inclusief extra gebruik" in
  plaats van "Overage Included"), en of extra gebruik geld kost: "Extra gebruik staat uit: je betaalt niets extra."
  Een betaalde sleutel met wat hij vandaag, deze week en **deze maand** kostte. Een gratis dienst als gratis.
- **Budgetten met een limiet** zeggen hoeveel je erboven zit ("3,40 dollar boven je limiet").
- **Kosten van andere diensten** die een bot bijhoudt in de groep Verbruik (bijvoorbeeld GitHub Actions boven het
  gratis tegoed) staan er nu ook in, met "kost extra" als de titel dat zegt.

### Taken in gewone woorden
- **TeamBot legt elke taak zelf uit**: wat er moet gebeuren, waarom, en waarop hij wacht als hij vastzit. Bots
  schrijven hun taken voor elkaar, met paden en codes; die tekst blijft eronder staan ("Wat de bot schreef"). Voor
  het takenbord en de takenlijst van de bots allebei. De uitleg wordt bewaard en alleen opnieuw gemaakt als de taak
  verandert, met een korte aanroep op de engine voor controles (bij voorkeur een gratis).

### Koppelen zonder plakken
- **"Uit bestand" bij elk veld voor een sleutel**: bij een app, een AI-dienst, een kanaal, een zoekdienst, de
  gratis modellen en het wachtwoord van een postvak. Je kiest het bestand (bijvoorbeeld van je bureaublad); deze
  computer leest het en vult het veld, verder gaat de tekst nergens heen. Een regel NAAM=waarde of een JSON-bestand
  met één sleutelveld geeft die waarde.

## [4.16.0] — 2026-11-23

### Bots leggen zelf vast wat werkt
- **Na echt werk kijkt een bot kort terug.** Na een beurt met minstens acht stappen werk kijkt hij, op zijn eigen
  engine en zonder tools, of daar een werkwijze in zit die terugkomt, of dat een skill die hij gebruikte iets mist.
  Dan legt hij die vast als skill, of maakt hij een betere versie (de vorige blijft bewaard). Overgenomen van
  Hermes, OpenBot en OpenClaw. Geprobeerd op de echte Claude Code: na een klus van tien bestanden legde de bot de
  werkwijze vast, en bij de volgende klus van die soort, in andere woorden, pakte hij die skill er zelf bij. Beide
  keren was alles goed.
- **Meteen actief voor het hele team**, behalve een skill die geld uitgeeft of zelf klanten schrijft, en elke skill
  van een bot die toestemming vraagt (de standaard voor een nieuwe bot): die wacht op jou in Marktplaats ›
  Geïnstalleerd › Concepten. In het gesprek staat één regel als er iets is vastgelegd.
- Per bot hoogstens één keer per kwartier en twaalf keer per dag. Het telt niet mee voor de controles van de dag.
- Het oude voorstel na drie gelijke taken op het takenbord is weg: dat kwam bijna nooit, omdat het meeste werk niet
  op het takenbord staat.

### Kortere gesprekken, minder verbruik
- **Claude Code vat nu ook binnen één lange beurt samen.** Uit zichzelf doet het dat bij een model met een miljoen
  tokens pas rond 967.000. Eén lange klus groeide zo tot 650.000 tokens per stap, en elke stap leest dat allemaal
  opnieuw. TeamBot geeft Claude Code nu dezelfde grens als tussen de beurten: 200.000 (was 400.000). Geprobeerd op
  de echte Claude Code met een klus van 30 verhalen: 313.000 tokens in plaats van 953.000, en alle 30 antwoorden
  even goed. Niet als je samenvatten voor die bot hebt uitgezet.
- **Een vaste taak in zijn eigen gesprek begint echt vers.** TeamBot vergat het vorige gesprek wel, maar Claude Code
  ging toch verder in de oude sessie. Eén vaste taak liep zo 131 keer door in één sessie, tot 966.000 tokens per
  stap. Nu krijgt elke ronde een nieuwe sessie, ook bij workflows en bij Opnieuw proberen.
- **Samenvatten telt mee in Verbruik.** Het samenvatten van een Claude Code-gesprek stond er niet in; nu wel.

### Minder haperingen
- **Het blauwe kader "bot wacht" verdwijnt als de beurt van de bot klaar is**, ook als er verder niets op het
  bureaublad gebeurt, en anders na tien minuten.
- **Een app op deze computer die één ding tegelijk doet**, zoals Lighthouse, krijgt de aanroepen van de bots om de
  beurt, in plaats van "already running". Een aanroep wacht hoogstens vijf minuten.
- **Een wegvallende verbinding staat in het logboek.** Elke live verbinding die wegvalt, van een venster of van de
  telefoon, staat in server.log met hoe lang hij open was en waarom. Zo is "de app verliest de verbinding" na te
  zoeken in plaats van te raden.
- Een vaste taak houdt een update alleen nog tegen als hij binnen drie minuten start (was tien).
- Een snapshot van een werkmap laat de skill-mappen die TeamBot daar zelf schrijft met rust.

## [4.15.2] — 2026-11-21

### Controles van een rol: de echte, en zichtbaar op het dashboard
- **Een bot zet een kant-en-klare controle van zijn rol aan met alleen de titel**, en krijgt dan de echte controle,
  die TeamBot zelf meet. In 4.15.1 kreeg hij een kopie met alleen de naam: die werd nooit zelf gemeten en bleef als
  "uit" gemeld. Zo'n kopie wordt nu vervangen door de echte.
- **Alleen wat nu kan meten wordt als "uit" gemeld.** Een controle die wacht op een app die niet gekoppeld is, staat
  bij de hoofdbot, met wat er ontbreekt. Een controle die je zelf hebt gepauzeerd telt niet als ontbrekend.
- **De sitemeting staat op het dashboard**: "Websites in orde" en "Websites bereikbaar", met hoeveel van de websites
  goed zijn en welke niet. Ververst bij elke meting, zonder beurt van een bot.
- De controle van de advertentiekosten wordt niet meer genoemd bij een bot die alleen over campagnes rapporteert of
  er beeld voor maakt, en die van Merchant Center niet meer bij het woord "feedback".
- De website verwijst naar de bestanden van zijn eigen versie: een nieuwe versie uitbrengen vraagt geen nieuwe
  upload van de website meer.

## [4.15.1] — 2026-11-21

### Klaar is alleen wat gemeten is
- **Een lopend experiment is geen reden om stil te staan.** Een bot met een vers cijfer en een experiment dat nog
  loopt kreeg te horen dat er niets te beoordelen viel, en meldde dan niets. Had elke bot één experiment lopen, dan
  stond het hele team stil tot de meetdatums. Nu loopt zo'n bot de rest van zijn vak na, site voor site en platform
  voor platform, en houdt hij daarvan een aflijst bij. Pas als die rond is en alles gemeten en in orde is, is het
  onderhoud.
- **Wat niet gemeten wordt, staat erbij.** Een bot ziet bij eigen werk de websites van zijn team en de controles die
  bij zijn rol horen en nog uit staan. De hoofdbot ziet het voor het hele team: hoeveel websites er zijn, of een
  vaste taak ze meet, en welke controles per bot uit staan. Staan er geen websites bij het team, dan staat dat er
  ook: TeamBot kan ze dan niet zelf meten.
- **Tot 200 websites per team** (was 20).
- Een "Websitebouwer" wordt nu herkend als bouwer, voor de controle of de websites bereikbaar zijn.

## [4.15.0] — 2026-11-21

### Het dashboard is je startscherm, als van een besturingssysteem
- **Over het hele venster.** Op het dashboard maakt de lijst met bots plaats (hun gezichten blijven in de smalle
  balk). Een achtergrond over het hele scherm, een menubalk bovenin, widgets, een dock onderin.
- **Menubalk.** Waar je bent, hoeveel bots er werken, wat er op je wacht, hoe vol je AI-abonnement is, de dag en
  de tijd: altijd in beeld.
- **Widgets.** De klok met een begroeting en de bots die nu werken; wat op je wacht, je team en je apps als tellers;
  je cijfers klein met hun verloop (wat bewoog eerst); je verbruik als ringen; je geld als één bedrag met de lijn
  van de laatste dertig dagen; je laatste post; de open taken en wie er aan het werk is; je gekoppelde apps.
- **Dock met apps.** Overzicht, Cijfers, Geld, Post, Verbruik, Team en Apps als iconen, met de weg naar Wacht op
  jou en Taken. Een app opent als venster: dat onderdeel helemaal, met een kruisje terug naar het startscherm.
  Cijfers: elk cijfer met verloop, uitleg en wie het bijhoudt. Geld: elke rekening, het saldo per dag en de
  mutaties. Post: lezen, zoeken, antwoorden en schrijven vanaf elk gekoppeld adres. Verbruik: elke meter.

### Meters die zichzelf verversen
- **Een vaste taak kan een opdracht op deze computer laten meten**, zonder AI en zonder dat een bot een beurt
  draait: het getal uit wat de opdracht afdrukt (ook uit JSON). Alleen bij een bot met volledige toegang.
- **Elke meting kan haar getal op het dashboard zetten**, ververst bij elke meting. Met een grens erbij (vast, of
  uit hetzelfde antwoord) is het een meter: zo staat het verbruik van je hosting, bouwminuten of een abonnement
  live op je dashboard.

### Koppelen zonder plakken
- **Een sleutel uit een bestand.** Bij een sleutel voor scripts kies je het bestand waar hij in staat; de naam volgt
  het bestand. De bank vult het applicatie-ID zelf in uit de naam van het sleutelbestand.
- **De bank werkt met echte rekeningen zonder omweg.** Enable Banking neemt voor Production geen http-adres aan;
  TeamBot geeft nu standaard het https-adres van zijn doorstuurpagina op en komt na je akkoord vanzelf terug.

### Kleiner
- Een bot die in een andere taal dan Nederlands of Engels meldt dat iets niet lukte, wordt nu ook zo begrepen.
- Post die niet gekoppeld is, geeft geen foutregel meer in de browser: het dashboard zegt hoe je koppelt.

## [4.13.1] — 2026-11-21

### Overgenomen van andere agentsystemen
- **Eén wekbeurt met alle antwoorden** (OpenMausBot). Vraagt een bot in één beurt meerdere collega's iets, dan komen
  de antwoorden samen terug in één vervolgbeurt zodra de laatste binnen is, in plaats van een beurt per antwoord.
  Nooit later dan tien minuten na het eerste antwoord; wat jij stopte hoort de bot meteen.

## [4.13.0] — 2026-11-21

### Overgenomen van andere agentsystemen
Nagelezen in hun code (OpenMausBot, Hermes, OpenClaw, OpenBot) en overgenomen wat daar beter werkt.
- **Doorwerken zolang er voortgang is** (OpenMausBot). Een klus die de controle nog niet af vindt, gaat terug naar
  dezelfde bot zolang die er echt iets aan doet, tot vijf keer; een beurt waarin geen enkele stap lukte, stopt het.
  Zo werkt een bot een grote klus af in plaats van na een stuk te stoppen.
- **Een bot schrijft zijn eigen skills** (Hermes). Ging hetzelfde soort werk drie keer goed, dan legt de bot die
  werkwijze zelf vast als skill, of verbetert hij de skill die er al is. Daar is geen kaart en geen klik van jou meer
  voor nodig.

## [4.12.5] — 2026-11-21

### Dashboard
- **Verbruik in beeld.** Een nieuw blok laat zien hoeveel er gebruikt is van wat je betaalt of mag gebruiken: je
  AI-abonnementen leest TeamBot zelf en live uit, en elk budget of quotum dat een bot bijhoudt (hosting, bouwminuten,
  een API) staat er als meter bij, met "bijna op" en "op" in woorden. Een bot maakt zo'n meter door bij een tegel ook
  de grens op te geven.
- **Mooier en rustiger.** Bovenaan een begroeting met de bots die nu aan het werk zijn; het cijfer van een tegel
  staat groot voorop, met ernaast of het steeg of daalde.

### Klaar is klaar
- **Geen werk om bezig te zijn.** Een bot zonder werk loopt één lijn af: is er iets kapot of niet af, dan maakt hij
  dat af. Is alles af, dan kijkt hij één keer of alles van zijn vak in een vaste taak zit (elke site, elk account,
  elke instelling en meting) en of hij de tools en skills van zijn vak heeft. Daarna is zijn vak in onderhoud, en
  uitbreiden gaat met een kans die jij beoordeelt.

## [4.12.4] — 2026-11-21

### Een team dat werk afmaakt in plaats van doorgeeft
- **Elke bot is eigenaar van zijn resultaat.** Tot nu toe kreeg elke bot te horen dat hij werk dat bij de rol van
  een collega hoort moest doorgeven en niet zelf mocht doen. Met een team van smalle rollen hoorde bijna elke stap
  bij een ander, en gaf het team werk door in plaats van het af te maken. Nu maakt een bot zijn werk zelf af tot het
  werkt of live staat, ook een stap in het vak van een collega als hij die goed kan (zijn eigen tekst plaatsen, een
  kleine wijziging, zijn eigen resultaat meten), en laat hij die collega weten wat hij veranderde. Doorgeven doet hij
  alleen wat hij echt niet kan, en dan de hele klus. De hoofdbot geeft een klus als geheel aan één bot.
- **Niet af is niet terug.** Vindt de controle met een frisse blik een doorgegeven klus nog niet af en zegt ze wat er
  ontbreekt, dan maakt dezelfde bot het meteen af (hoogstens twee keer), vóór het resultaat teruggaat. Daarvoor moest
  de bot die de klus gaf een half resultaat lezen en het zelf terugsturen.
- **Afstemmen zonder beurten.** Is een collega met precies hetzelfde bezig, dan doet een bot dat ene onderdeel later
  of laat hij een melding achter; hij vraagt er geen beurt van die collega voor.

## [4.12.3] — 2026-11-21

### Samenwerken
- **Een melding kost geen beurt meer.** Een bot kan een collega iets laten weten (ter info, waar zijn werk staat,
  een correctie, een bedankje) zonder dat die collega daarvoor een hele beurt draait en terugschrijft: de melding
  wacht en wordt gelezen bij het eerstvolgende werk van die collega. Een "vraag" die zelf zegt dat er geen antwoord
  nodig is, wordt vanzelf zo'n melding. Gemeten bij een team van 19 bots: twee derde van alle beurten was onderling
  berichtenverkeer, en een groot deel daarvan waren mededelingen.

## [4.12.2] — 2026-11-21

### Dashboard
- **Cijfers in één oogopslag.** Een tegel toont het cijfer groot, met een korte titel en hoogstens twee regels
  uitleg; de rest lees je met "Meer lezen". Bots horen nu ook dat een tegel kort hoort te zijn: bronnen en
  meetmethode horen in hun dossier, niet op het dashboard.
- **Je saldo per dag als lijn.** Onder je rekeningen staat het verloop van je geld over de laatste dertig dagen,
  met wat erbij kwam en eraf ging. Ga met de muis (of de pijltjestoetsen) over de lijn om een dag af te lezen.

### Team
- **Samenvoegen neemt het werk mee.** De bot die blijft krijgt de rol en de opdracht van de bot die opgaat erbij,
  zodat het werk van de ander niet verdwijnt.

## [4.12.1] — 2026-11-21

### Post
- **Elk mailadres op je dashboard.** Naast het postvak van je Google-account koppel je elk ander mailadres
  (een tweede Gmail, een adres op je eigen domein): alleen het adres en het (app-)wachtwoord, de servers zoekt
  TeamBot zelf. Je leest wat binnenkwam en wat verstuurd is, zoekt, en antwoordt of schrijft een nieuwe mail vanaf
  dat adres. Er wordt niets doorgestuurd of gekopieerd. Je bots lezen in die postvakken mee; versturen gaat op jouw
  woord, en een postvak koppelen doe je zelf.

### Bank
- **Een https-adres voor Enable Banking.** Een applicatie voor echte rekeningen neemt daar geen http://-adres aan.
  De TeamBot-website heeft daarvoor een doorstuurpagina (bank.html) die het antwoord van de bank doorgeeft aan
  TeamBot op je eigen computer; bij Apps › Bank staat nu hoe je dat adres invult.

## [4.12.0] — 2026-11-21

### Samenwerken
- **Eén bot tegelijk zet een site live.** Zette een collega dezelfde site in de laatste twintig minuten live, dan
  hoort de tweede dat vóór zijn eigen deploy, met wie het was en dat hij eerst de laatste stand ophaalt. Zo haalt
  de een het werk van de ander niet meer van de site.
- **Eén bot schrijft met één persoon.** Schreef een collega iemand in de laatste twee dagen (een concept of een
  verstuurde mail), dan hoort een tweede bot dat vóór hij zelf een mail aan diezelfde persoon maakt.
- **Een bot wacht niet meer in een beurt.** Een opdracht die alleen maar wacht (lang slapen, of elke halve minuut
  kijken tot iets klaar is) hield de hele beurt vast: het andere werk van die bot, collega's die op hem wachtten en
  een update van de app. Zo'n opdracht wordt geweigerd met wat wel werkt: een eenmalige vaste taak op dat moment.
  Een korte wachttijd en een lus die elke paar seconden kijkt blijven gewoon werken.
- **Twee bots samenvoegen.** Doen twee bots hetzelfde werk, dan kun je ze samenvoegen: open taken, vaste taken,
  werknotities, apps en skills gaan mee naar de bot die blijft, de andere gaat naar het archief. Er wordt niets
  gewist en er wordt geen lopende beurt afgebroken.

### Dashboard
- **Overzichtelijker ingedeeld.** Links je zaak (je cijfers met hun verloop en je geld), rechts het werk van de
  dag (je post en je team), je apps eronder. Het scherm gebruikt meer breedte, en groepen met dezelfde naam in
  andere hoofdletters staan bij elkaar.

## [4.11.0] — 2026-11-20

### Dashboard
- **Elk cijfer toont zijn verloop.** TeamBot bewaart de waarde van een tegel elke keer dat hij verandert. Onder
  het cijfer staat een lijn met hoe het liep en hoeveel het veranderde sinds de eerste meting: aanvragen, omzet,
  klikken, open zaken, wat je bots ook bijhouden. Het verloop begint bij deze versie; van eerder is er geen
  geschiedenis.
- **Post is compleet.** Naast je inbox zie je wat je verstuurd hebt, zoek je in je post en schrijf je zelf een
  nieuwe mail. Lezen, beantwoorden en een mail aan een bot geven kon al.

## [4.10.0] — 2026-11-20

Deze versie sluit een dag van losse reparaties af (4.9.9 t/m 4.9.20): alles is nu samen getest op de hele
testreeks (1.990 tests).

### Post
- **Gewone antwoorden mogen zonder jou de deur uit.** Een nieuwe schakelaar bij Apps › Google, standaard uit. Staat
  hij aan, dan verstuurt een bot een gewoon antwoord zonder je eerst te vragen: een antwoord in een gesprek dat al
  loopt, aan één persoon, dat niet over geld gaat. Een eerste bericht aan iemand, meer ontvangers, een kopie aan
  anderen en alles over geld of prijzen vraagt je nog steeds, en je eigen regels blijven gelden. Een bot kan deze
  schakelaar niet zelf omzetten.

### Google
- **Bots kunnen schrijven in Search Console en Analytics.** Een bot kan een sitemap (opnieuw) indienen, een
  gebeurtenis als doel laten tellen (bijvoorbeeld een aanvraag) en een eigen dimensie maken. Daarvoor log je één
  keer opnieuw in bij Google (Apps › Google) en geef je de twee nieuwe rechten; lezen blijft werken zoals het was.
  Wat tot nu toe alleen in jouw eigen browser kon, gaat zo via de koppeling.

### App
- **"Geen verbinding met TeamBot" verschijnt niet meer onterecht.** De balk kwam op bij elke terugkeer naar het
  venster als de verbinding op de achtergrond even weg was geweest, en de verbinding werd al na één gemist
  antwoord verbroken, ook als TeamBot het alleen even druk had. Hij verschijnt nu alleen als de verbinding echt
  wegblijft.

### Geheugen
- **Twee keer zoveel ruimte voor werknotities** (6.000 tekens). Bots zaten tegen de grens en haalden elke ronde
  weg wat ze net hadden vastgelegd.

### Samenwerken
- **Een taak over iets anders mag terug naar een collega.** Kreeg een bot een taak van een collega en vond hij
  daarbij ander werk voor diezelfde collega, dan werd dat als lus geweigerd. Dat mag nu één keer; hetzelfde werk
  heen en weer sturen blijft geweigerd.

## [4.9.20] — 2026-11-20

### Skills
- **Skills zijn verplicht waar ze het werk raken.** De aanwijzing was vrijblijvend ("past er geen, werk dan
  zonder"), en bots zeiden op de naam alleen al dat er geen paste, of dat ze een skill "als werkwijze" gebruikten
  zonder hem te laden. Nu geldt, zoals bij andere agentsystemen waar skills wel gebruikt worden: eerst de skill
  laden die het werk raakt, dan pas oordelen of hij past, en alleen een geladen skill telt als gebruikt.

### Werk dat af is
- **De hoofdbot mag een taak van een collega afmelden of terugzetten.** Hij controleerde werk op de live site en
  mocht daarna de status niet zetten.
- **De controle oordeelt op inhoud, niet op vorm.** Goed werk werd afgekeurd op een ingekorte bewijstekst, de
  lengte van het antwoord, een exitcode of een tijdstip dat een paar minuten afweek. De controleur krijgt nu meer
  van het bewijs te zien en keurt daar niet meer op af.
- **Is het andere model dat nakijkt aan zijn limiet, dan kijkt het eigen model van de bot meteen na.**

### Je team stuurt op resultaat
- **De hoofdbot krijgt de stand van het team bij elk werk**, met de vraag om kansen. Die kreeg hij alleen als hij
  zelf niets te doen had, en dat gebeurt bij een hoofdbot bijna nooit.

## [4.9.19] — 2026-11-20

### Je team leert
- **Skills worden ook genoemd bij werk dat een bot zelf oppakt.** De aanwijzing "dit zijn je skills voor dit werk"
  ging alleen mee bij een bericht van jou of een collega. Het meeste werk van een team komt van de takenlijst en
  uit eigen beweging, en daar ontbrak hij. Nu krijgt een bot hem bij elk werk.

## [4.9.18] — 2026-11-20

### Dashboard
- **Het dashboard is je overzicht, niet nog een Wacht op jou.** De kaarten die op je wachten stonden op twee
  plekken. Op het dashboard staat nu alleen een teller met een link; beslissen doe je in Wacht op jou.
- **Je hele zaak op één scherm.** Bovenaan drie tellers: wat op je wacht, hoeveel bots er werken en hoe je apps
  ervoor staan. Daaronder je geld (saldo en mutaties van je bank), je cijfers (omzet, bestellingen, aanvragen: wat
  je bots bijhouden), je team en je post.
- **Al je gekoppelde apps als tegels.** Elke app met zijn naam en zijn stand (verbonden, klaar voor gebruik, werkt
  niet, opnieuw inloggen, uit). Eén klik opent de app.

## [4.9.17] — 2026-11-20

### Werk dat af is
- **De tweede blik komt van een ander model.** De controle vóór "klaar" liep op hetzelfde model dat het werk
  deed, en een model is mild over zijn eigen werk. Heb je een model van een andere maker gekoppeld dat niets extra
  kost (een abonnement, een gratis of een lokaal model), dan kijkt dat nu vanzelf na. Een betaald model wordt
  alleen gebruikt als jij het kiest.
- **Eén keuze voor al je bots.** Bij een bot onder Werk dat af is kies je de controle-engine en het model, en met
  "Voor al mijn bots zo instellen" geldt dat voor je hele team.

## [4.9.16] — 2026-11-20

### Je team stuurt op resultaat
- **Elke bot heeft een eigen cijfer.** Werkt een bot uit zichzelf, dan krijgt hij eerst zijn stand: zijn cijfer op
  het dashboard en hoe oud het is. Heeft hij er nog geen, dan kiest hij het ene getal dat zegt of zijn vak jou iets
  oplevert (aanvragen, omzet, beantwoorde klanten, afgehandelde zaken; geen aantal taken of pagina's), meet het en
  zet het op het dashboard. Kan hij het niet meten, dan zegt hij welke toegang hij mist.
- **Een verbetering is een experiment.** Wat een bot uit zichzelf verbetert, legt hij vast met wat hij verwacht,
  hoe hij meet en wanneer. Op de meetdatum beoordeelt hij het: houden of terugdraaien, en wat hij ervan leerde.
- **De hoofdbot komt met kansen.** Hij ziet welke bots nog geen cijfer hebben en welke experimenten te beoordelen
  zijn, stuurt daarop, en komt per ronde met hoogstens drie kansen: wat het je oplevert, wat het kost en de
  kleinste proef die laat zien of het werkt.
- **Is alles op orde, dan onderhoudt een bot alleen nog.** Is zijn cijfer bij en loopt zijn experiment nog, dan
  valt er niets te beoordelen: hij herstelt alleen wat kapot is of achterloopt, en doet anders niets.

### Geheugen
- **Kennis mag groeien.** Een vol kennisdossier werd ingekort om ruimte te maken, waardoor een bot kwijtraakte
  wat hij had geleerd. Nu splitst hij het: een deelonderwerp krijgt een eigen dossier, met een verwijzing in het
  oude. Werknotities blijven bewust kort.

## [4.9.15] — 2026-11-20

### Je team leert
- **Een bot wordt bij elk werk op zijn eigen skills gewezen.** Een bot had zijn skills wel, maar pakte ze er nooit
  bij: bij een team van twintig bots met 49 skills werd in een hele nacht werk geen enkele skill geladen. Bij elke
  opdracht krijgt de bot nu te horen welke van zijn skills bij dat werk horen (de best passende eerst), dat hij
  daarmee begint en dat hij in zijn antwoord zegt welke hij gebruikte.
- **Je ergernis wordt een les.** Een correctie werd alleen herkend aan zinnen als "zo doen we dat niet". Zeg je
  "waarom krijg ik alles dubbel", "je negeert me", "dat heb ik al gezegd" of "niet steeds vragen", dan wordt dat nu
  ook een les voor die bot, zodat het de volgende keer anders gaat.

## [4.9.14] — 2026-11-20

### Je team leert van je antwoorden
- **Wat je één keer beantwoordt, vraagt je team niet opnieuw.** Stelt een bot je een vraag die jij al eens
  beantwoordde (ook in andere woorden, ook aan een andere bot), dan krijgt hij jouw eerdere antwoord terug in
  plaats van een nieuwe vraag aan jou. Gaat een opdracht over iets waar je al antwoord op gaf, dan krijgt de bot
  dat antwoord er meteen bij. Is de situatie echt anders of twijfelt hij of het antwoord hier geldt, dan vraagt
  hij het wel opnieuw. Vragen van een bot die op privé staat blijven bij die bot.
- **"Geleerd" in Wacht op jou.** Een nieuw tabblad met per bot wat hij je vroeg en wat jij antwoordde, hoeveel
  vragen er nog op je wachten en hoe vaak hij deze week iets vroeg. Klopt een antwoord niet meer, dan verbeter je
  het daar (je bots werken dan met het nieuwe antwoord) of laat je het vergeten (dan vragen ze het weer).

## [4.9.13] — 2026-11-20

### Samenwerken
- **Twee bots schrijven niet meer ongemerkt in dezelfde werkmap van een repo.** Werkten twee bouwers tegelijk in
  dezelfde map van een site of app, dan schreven ze over elkaars werk heen. Wil een bot schrijven in een werkmap
  waar een collega op dat moment ook in schrijft, dan hoort hij dat één keer, met wie het is en de opdracht om
  zijn eigen werkmap van die repo te maken (een git-worktree met een eigen branch). Daar werkt hij ongestoord en
  komt het werk samen via zijn branch. Hebben ze afgesproken samen in die map te werken, dan gaat dezelfde stap
  de tweede keer gewoon door.

## [4.9.12] — 2026-11-20

### Doorwerken
- **Een ja/nee-vraag van een bot legt zijn beurt niet meer stil.** Stelde een bot zelf iets voor (een routine
  aanpassen, een beurt stoppen, een regel, een onderdeel aanzetten), dan wachtte zijn hele beurt op jouw antwoord,
  ook een routine of werk voor een collega. Was jij er niet, dan stond dat werk uren stil. De vraag blijft nu
  voor je klaarstaan onder "Wacht op jou" en de bot gaat door met de rest; na jouw antwoord maakt hij het af.

## [4.9.11] — 2026-11-20

### Doorwerken
- **Een opdracht die blijft hangen houdt een bot geen halve dag meer vast.** Een opdracht van een bot die op
  invoer wachtte die niemand gaf, hield zijn beurt acht uur bezet; TeamBot wachtte daar tot twaalf uur op. In die
  tijd kon ook een update er niet op. Geeft een stap twee uur lang geen uitvoer, dan stopt TeamBot hem en gaat de
  bot verder.

### Wacht op jou
- **Een herschreven verzoek vervangt de kaart die al wacht.** Vroeg een bot opnieuw toestemming voor dezelfde
  mail aan dezelfde persoon, met alleen de tekst iets anders, dan kreeg je een tweede kaart ernaast. Nu vervalt
  de oude en lees en beslis je alleen de nieuwste versie.

### Minder misgrijpen
- **Google Ads met alleen testtoegang: de bot probeert het niet bij elk account opnieuw.** De fout zegt er nu
  bij dat het aan het developer token ligt, dat een ander account dezelfde fout geeft en wat jij ervoor aanvraagt.

## [4.9.10] — 2026-11-20

### Samenwerken
- **Een melding aan de leider mag terugkomen als taak.** Meldde een bot iets aan een collega (zijn meting aan de
  hoofdbot) en wilde die hem daarop een vervolgtaak geven, dan werd dat geweigerd als lus. Wie alleen iets gevraagd
  of gemeld kreeg, mag één keer met een taak antwoorden. Een taak die heen en weer blijft gaan, wordt nog steeds
  gestopt.

## [4.9.9] — 2026-11-20

### Computer bedienen
- **Een bot houdt de computer niet meer urenlang vast.** Een bot die het bureaublad of een browser één keer
  gebruikte, hield hem tot zijn hele beurt klaar was, ook als die beurt uren duurde. Collega's wachtten een
  kwartier en kregen dan "wachten duurde te lang". Gebruikt een bot de computer vijf minuten niet terwijl een
  ander erop wacht, dan gaat hij naar die ander; de eerste sluit weer aan zodra hij verder wil. Wie toch te lang
  wacht, hoort nu wie hem heeft.
- **Alle toetsnamen werken ook in een venster.** "ctrl+minus", "ctrl+-", "pgdn" en de andere namen die de
  schermbediening al kende, werden bij toetsen in een venster geweigerd als onbekend.

### Routines
- **Een leerronde krijgt niet meer onterecht "zonder resultaat".** Een bot die meldde dat hij iets had
  opgeslagen en dat in zijn dossier had gezet, kreeg de melding dat TeamBot geen bestand zag. Wat een bot in zijn
  geheugen opslaat, is opgeslagen.

### Minder misgrijpen
- **Een verkeerde kolomnaam krijgt meteen de goede kolommen terug.** De teamdatabase noemt bij "kolom bestaat
  niet" de kolommen van de tabel waar het om ging, zodat de volgende vraag klopt.
- **Een gegokte actie in TeamBot noemt wat erop lijkt.** Vraagt een bot om een actie die niet bestaat, dan staan
  de acties die erop lijken in het antwoord.
- **Fouten van Google komen met de volgende stap.** Bij een hoofdaccount in Merchant Center, een veldnaam die
  niet bestaat en een mail-id die niet klopt, staat erbij wat de bot dan moet doen.

## [4.9.8] — 2026-11-20

### Wacht op jou
- **Tien verzoeken van één bot staan in één blok.** Vraagt een bot drie keer of vaker toestemming voor hetzelfde
  (tien mails versturen), dan zie je ze onder elkaar in één blok, met per verzoek een regel. Een regel opent zijn
  eigen kaart, waar je beslist. Er is bewust geen knop die alles tegelijk toestaat: je leest ze allemaal.

## [4.9.7] — 2026-11-20

### Samenwerken
- **Een bot ziet wie er nu met wat bezig is.** Bij elke beurt krijgt een bot erbij welke collega's op dat moment
  werken en waaraan (één regel per bot). Raakt zijn werk dat van een ander (dezelfde persoon, site, repo of hetzelfde
  bestand), dan stemt hij eerst af in plaats van het dubbel te doen of eroverheen te werken. Het werk van een bot op
  privé wordt nooit getoond.

### Bijwerken
- **Een update komt er ook op bij een team dat nooit stilzit.** Een gedownloade update wacht tot er geen taak loopt.
  Bij een team dat dag en nacht doorwerkt kwam dat moment niet. Staat een update klaar en houdt alleen lopend werk
  hem tegen (jij koos "Nu bijwerken", of bijwerken staat op automatisch en niemand gebruikt TeamBot), dan start
  TeamBot hoogstens drie kwartier geen nieuw eigen werk: wat loopt maakt af, de update gaat erop, en daarna gaat het
  werk verder. Wat jij vraagt, geplande routines en werk dat bots elkaar geven worden niet tegengehouden.
- **Na een update kijkt TeamBot meteen of er nog een nieuwere is.** Dat gebeurde pas een dag later, waardoor je bij
  meerdere updates kort na elkaar een dag achterliep.

## [4.9.6] — 2026-11-20

### Toestemming
- **Tien keer ja is één beurt, niet tien.** Gaf je achter elkaar toestemming voor verzoeken die op je wachtten
  (bijvoorbeeld tien mails), dan kreeg de bot voor elk ja een eigen beurt, de een na de ander. Nu hoort hij alles wat
  je besliste terwijl hij bezig was in één beurt.

### Kwaliteit
- **“Zelf niet nagekeken” is niet klaar.** Meldt een bot een taak klaar en schrijft hij er zelf bij dat hij het niet
  heeft gelezen, nagerekend of getest, dan gaat de taak terug naar “te controleren”, met zijn eigen zin als reden. Een
  eerlijke grens (“niet gecontroleerd: de derde site, buiten de opdracht”) telt hier niet onder.
- **De controleur telt na.** Noemt een taak een aantal (tien mails, zeven pagina's) en dekt het bewijs er minder,
  dan is de taak niet klaar. Wat een bot zelf een aanname, schatting of steekproef noemt, telt niet als nagekeken.

### Samenwerken
- **Een vraag terug mag.** Een bot die werk kreeg kon de bot die het gaf niets terugvragen ("zit al in deze keten"),
  waardoor antwoorden bleven hangen. Een vraag of melding terug mag nu één keer; een taak teruggeven blijft geweigerd.

### Apps
- **Een bot ziet wat er al ligt voordat hij mailt.** Bij een concept of een mail krijgt de bot erbij wat er de
  laatste twee maanden met die persoon is gemaild en welke concepten er nog staan, zodat hij niet verwijst naar iets
  dat nooit verstuurd is en geen "eerste bericht" stuurt aan iemand met wie al gemaild wordt. Ging er in het laatste
  half uur al een mail met hetzelfde onderwerp naar dezelfde persoon, dan gaat hij niet nog een keer, tenzij de bot
  zegt dat het bewust een tweede is.
- **Concepten bekijken en weggooien.** Bots konden een concept dat niet meer klopte niet weghalen; die bleven in
  Gmail staan. Nieuw: *Concepten bekijken* en *Concept weggooien* (alleen concepten, geen verstuurde mail).
- **Merchant Center-rapport over producten mislukt niet meer op het id.** Google weigert een rapport over producten
  als het product-id niet wordt meegevraagd; bots vergaten dat en kregen steeds dezelfde fout. TeamBot zet het id er
  nu zelf bij.

## [4.9.5] — 2026-11-20

### Specialisten
- **Elke bot met een rol leert zijn vak, vanzelf.** Een bot werd alleen specialist als zijn naam of rol een woord als
  “specialist” of een bekend vak (SEO, Google Ads) noemde, en dan nog stond het leren uit tot je de schakelaar vond.
  In de praktijk leerde er dus niemand iets. Nu is de rol van een bot zijn vak (“Links en vermeldingen voor de
  websites”): hij zoekt zelf zijn bronnen, leert dagelijks met zijn eigen model en houdt bij wat er verandert. Een rol
  die alleen “assistent” zegt, noemt geen vak. Bij een specialist die het leren nooit aan had, gaat het nu aan; wie
  het zelf uitzette, blijft uit. Uitzetten kan per bot onder Specialisme.
- **Wat een bot leert, brengt hij in.** Zoekt een bot uit eigen initiatief naar verbeteringen, dan legt hij wat hij van
  zijn vak weet en pas leerde naast hoe het er bij jou werkelijk voor staat, en komt hij met wat jij zelf niet weet of
  nooit zou vragen, mits het klopt en hij kan zeggen wat het oplevert.

### Geheugen
- **Een vol dossier maakt zelf ruimte.** Schreef een bot zelf in een vol dossier, dan gingen de oudste regels naar het
  archief en paste het nieuwe erin. Legde TeamBot op de achtergrond iets vast uit een gesprek, dan ging juist het
  nieuwe naar het archief en kreeg jij de melding “Geheugen vol”. Nu werkt het in beide gevallen hetzelfde: het
  nieuwe komt erin, het oudste gaat naar het archief (je bots vinden het met zoeken). Het dossier over jou blijft
  zoals het is.

## [4.9.4] — 2026-11-20

### Apps
- **Een nieuwe mail in Gmail geeft een bot meteen een beurt.** Een vaste taak met de aanleiding *E-mail* ging alleen
  af voor een mailbox die als kanaal gekoppeld was. Nu ook voor Gmail via de Google-koppeling: TeamBot kijkt elke twee
  minuten naar je inbox en geeft elke nieuwe mail (afzender, onderwerp, tekst) aan de bot van die vaste taak, die hem
  kan indelen en oppakken. Mail die er al stond start niets, en je eigen verstuurde mail ook niet. Zonder zo'n vaste
  taak wordt er niets opgevraagd. Kies bij de aanleiding als account `gmail`, of laat het leeg voor alle mail.
- **Tag Manager in de Google-koppeling.** Een bot ziet je accounts en containers en wat er nu live staat: elke tag met
  zijn soort, of hij op pauze staat, op welke triggers hij afgaat en welke toestemming hij vraagt, plus de triggers en
  variabelen. Alleen lezen. Vink *Tag Manager* aan bij Apps › Google en log opnieuw in.

### Meldingen
- **“… is klaar” toont wat de bot concludeerde.** De melding nam de eerste regels van de beurt, en bij een lange
  beurt was dat “Ik begin met …”. Nu het eindantwoord.
- **“… is gepauzeerd” brengt je bij de knop.** Bewoog je de muis terwijl een bot je scherm bediende, dan wees de
  melding naar de pagina Computers in het algemeen. Nu opent hij het scherm van die bot, waar *Geef terug aan bot*
  staat.

## [4.9.3] — 2026-11-20

### Dashboard
- **Het dashboard is je werkplek geworden.** Het toonde alleen de cijfertegels van je bots. Nu staat er van boven naar
  beneden: *Wacht op jou* (dezelfde kaarten als op die pagina, hier te beantwoorden), *Post* (je inbox uit Gmail via de
  Google-koppeling: lezen, zelf antwoorden, of een mail met één keuze aan een bot geven), *Geld* (saldo per rekening
  en de laatste af- en bijschrijvingen uit de bankkoppeling), *Team* (wie nu waaraan werkt, wie op jou wacht en wie
  stilstaat) en *Cijfers* (de tegels). Een onderdeel dat nog niet gekoppeld is, zegt hoe je het koppelt. Je eigen post
  en je geld op dit scherm zijn alleen voor jou: een bot gebruikt daarvoor zijn eigen Gmail- en bankgereedschap.

### Werk uit zichzelf
- **Een bot zonder werk zoekt het zelf.** De werklus startte een bot alleen als er iets op zijn naam lag; daartussen
  stond het team stil. Nu krijgt een bot die een half uur niets heeft gedaan en niets op zijn naam heeft een beurt om
  binnen zijn eigen vak te kijken wat kapot is, achterloopt of beter kan: hij maakt één verbetering helemaal af, zet
  groter werk als taak op het bord (dat pakt de werklus daarna op) en schrijft op wat hij leerde. De hoofdbot kijkt in
  zo'n beurt hoe het team ervoor staat en zet werk uit. Vindt een bot na echt kijken niets, dan krijgt hij zes uur
  rust: geen zinloze beurten. Uit te zetten bij Werk (*Een bot zonder werk zoekt zelf werk binnen zijn vak*), en per
  bot. Toestemming blijft alleen nodig voor geld, een eerste bericht aan een nieuw contact en berichten aan klanten.

## [4.9.2] — 2026-11-20

### Samenwerken
- **Een bot die vastloopt, lost het eerst zelf op.** De standaardregel was alleen "lukt het niet, zeg dat eerlijk",
  en een team constateerde dan veel en loste weinig op. Nu: eerst een andere weg, dan de collega wiens vak het is, en
  pas als niemand in het team het kan, komt het bij *Wacht op jou* met wat er nodig is. De regel over steeds hetzelfde
  doen zonder resultaat is daarin opgegaan.

## [4.9.1] — 2026-11-20

### Samenwerken
- **De controle met een frisse blik keurde goed werk af.** Na een lange beurt kreeg de controleur een tekst die werd
  afgekapt vóór de laatste stappen, precies de stappen waarin het bestand wordt geschreven en het dossier opgeslagen.
  Hij zag dus "alleen de eigen melding van de bot" en zette de taak op *te controleren*, ook als alles er was. De
  laatste stappen vallen er nu nooit meer af: bij ruimtegebrek worden eerst de uitvoer en de oudste stappen korter.
  Een stap die iets achterlaat (een bestand, een dossier, een bericht aan een collega) blijft ook in beeld als de bot
  daarna nog lang doorleest. En de controleur krijgt de bestanden en dossiers van die beurt zelf te zien, met het
  begin van hun inhoud, in plaats van alleen wat de bot erover zegt.

### Chat
- **Berichten die je snel na elkaar stuurt, komen allemaal bij de bot aan.** Onderbrak een nieuw bericht de beurt van
  het vorige binnen een seconde, nog voordat de AI was gestart, dan gold dat vorige bericht toch als "afgehandeld" en
  kreeg een bot op Claude Code, Codex of OpenCode het nooit te zien: van vier berichten in twee seconden voerde hij
  alleen het laatste uit. Zulke berichten gaan nu mee met het bericht dat wel aan de beurt komt, in de volgorde waarin
  je ze stuurde. Een taak die je zelf stopt, komt niet terug.

### Computers
- **Inloggen bij Google in de eigen browser van een bot (Edge of Chrome).** TeamBot startte die browser met een
  schakelaar waardoor elke site te horen kreeg dat hij geautomatiseerd was; Google weigerde daarop je eigen inlog
  ("Deze browser of app is mogelijk niet veilig"). Die schakelaar is weg. Dit geldt voor de keuze *Edge of Chrome* op
  de pagina Computers; in de ingebouwde browser van TeamBot blijft Google het inloggen weigeren.
- **Een groot team deelt de bot-browsers in plaats van erop vast te lopen.** Er konden er drie tegelijk open staan;
  de vierde bot kreeg "je hebt al 3 bot-browsers open" en gaf op, ook als de drie browsers van collega's waren die
  al klaar waren. Nu volgt het maximum het geheugen van je computer (ongeveer één per 3 GB, minstens 4, hoogstens 16).
  Is het vol, dan sluit TeamBot eerst de browser die niemand gebruikt (de inlog blijft bewaard), en zijn ze allemaal
  in gebruik, dan wacht de bot tot twee minuten op een vrije.

### Apps
- **Nieuw: je bank koppelen.** Onder Apps staat de kaart *Bank*. Je bots lezen daarmee het saldo en de af- en
  bijschrijvingen van je eigen rekeningen (`bank_accounts`, `bank_balances`, `bank_transactions`), bijvoorbeeld om je
  financiële stand op het dashboard bij te houden of de boekhouding voor te bereiden. Alleen lezen: er is geen
  gereedschap dat betaalt. Het loopt via Enable Banking (de Europese banken, PSD2): je maakt daar één keer een eigen
  applicatie (gratis voor je eigen rekeningen), vult het applicatie-ID en de sleutel in, kiest je bank en geeft bij de
  bank zelf toestemming. Die toestemming loopt na hooguit 180 dagen af en geef je dan opnieuw; de kaart zegt wanneer.
  Antwoorden van de bank worden een kwartier bewaard, omdat banken maar een paar opvragingen per dag toestaan. Heb je
  al een applicatie met een ander terugkeeradres, dan vul je dat in en plak je na het inloggen het adres waar je
  uitkwam.
- **Google: bij "te veel verzoeken per minuut" wacht TeamBot zelf en probeert opnieuw** (drie keer, samen onder een
  minuut), in plaats van de bot een fout te geven. Een bot die in één keer een postvak doorzoekt, liep daar tegenaan.
  Op een daglimiet wordt niet gewacht. Een URL inspecteren in Search Console krijgt twee minuten in plaats van 45
  seconden (Google doet er vaak tien seconden over, soms ruim veertig), en blijft een antwoord uit, dan hoort de bot
  dat er geen antwoord kwam in plaats van "Google gaf een fout".

### Spraak
- **Twee nauwkeurigere lokale spraakmodellen erbij: Cohere Transcribe en Canary 1B v2.** Gratis en op je eigen
  computer, net als Parakeet en Whisper. Op twintig echte Nederlandse opnamen maken ze ongeveer half zoveel fouten als
  Parakeet (6,5 % en 6,9 % tegen 11,6 %), maar ze zijn trager (1,3 s en 2,3 s per 10 s spraak tegen 0,5 s) en groter
  (2,9 GB en 1,4 GB). Je kiest ze zelf bij Instellingen › Spraak; automatisch blijft het snelle Parakeet. Ze herkennen
  de taal niet zelf en gebruiken je dicteertaal.

### Skills
- **TeamBot blijft reageren terwijl je skills installeert voor een groot team.** Elke nieuwe skill werd meteen in de
  werkmap van alle bots geschreven, en zolang dat liep antwoordde TeamBot niet: met 17 bots en 49 skills achter elkaar
  stond het scherm bij elkaar ruim een halve minuut stil. De mappen worden nu bot voor bot op de achtergrond
  geschreven. Een bot die een taak start, heeft zijn mappen op dat moment altijd compleet.

## [4.9.0] — 2026-11-19

Fouten gezocht in de code en gerepareerd, en de telefoon kan nu wat de computer kan.

### Telefoon
- **De kluis, opgeslagen sleutels, exporteren, sleutels voor scripts en eigen regels werken op de telefoon.** Het scherm
  zei daar nog "kan alleen op je computer", terwijl de telefoon dat sinds 4.4.3 mag. Op de computer blijven alleen:
  een apparaat koppelen, inlogsessies beheren, "Altijd toestaan" en het updatekanaal.

### Samenwerken
- Een bot die een bericht aan meerdere bots stuurt en één verzoek intrekt, krijgt de andere antwoorden nu wel terug.
  Eerder kwamen die nooit aan en kon een doorgegeven klus blijven hangen.
- Verwijder je een bot die aan een doorgegeven klus werkt, dan hoort de bot die de klus gaf meteen dat het niet doorgaat,
  in plaats van te blijven wachten tot TeamBot opnieuw start.
- Twee vragen tegelijk open in één beurt: na je eerste antwoord blijft de beurt wachten op het tweede.

### Routines
- Een routine die zichzelf verwijdert als het werk klaar is, maakt haar beurt nu af.
- Een run die je stopt terwijl hij nog aan het meten is, start niet alsnog.
- Geen onterechte melding "niet gedraaid" meer nadat de pc een paar minuten sliep.
- Een routine met "daarna starten" naar een routine die niet meer bestaat, kun je weer aanpassen.

### Geheugen
- **Een dossier dat je tot bepaalde bots beperkt, is nu ook voor schrijven dicht.** Een andere bot van hetzelfde team
  kon het herschrijven en kreeg soms de tekst te zien.
- "Vakkennis meenemen" naar een ander team neemt de tekst van een dossier mee; die kwam leeg aan.
- Twee regels die alleen in een klein woord verschillen ("klant in NL" en "klant in BE", "voor" en "na") blijven
  allebei staan. De tweede werd weggelaten als "stond er al".

### Bots en AI
- Een gesprek verwijderen terwijl een bot op Claude Code, Codex of OpenCode bezig is, kon TeamBot laten stoppen.
- Belangrijk werk dat tegen een limiet aanloopt die al bijna voorbij is, pauzeert nu netjes in plaats van te mislukken.
- Was de hoofd-AI gespaard voor de weeklimiet en valt de reserve uit, dan doet de hoofd-AI het werk alsnog.
- Bots op je standaard-AI (zonder eigen keuze) vatten lange gesprekken nu ook samen.
- Stopt TeamBot een bot die in een lus zit, dan gaat het antwoord tot dan toe nog naar het kanaal en het geheugen.
- Een antwoord van een betaald model wist de wachttijd van de gratis daglimiet niet meer.
- GitHub ontkoppelen trekt alleen die ene koppeling in, niet al je GitHub-koppelingen.

### Marktplaats
- **36 nieuwe skills** uit 7 bronnen met elk meer dan 20.000 sterren: onderzoek, schrijven en content, verkoop en
  mail, financiën, video, design, personeel en AVG, vertalen en beeld.
- Een skill met meer dan 200 bestanden werd in het voorbeeld goedgekeurd en daarna bij installeren geweigerd. De grens
  is nu overal 1000.

### Schermen
- De botpagina zet een bot niet meer terug in het archief of op zijn oude plek als je daarna iets wijzigt.
- Enter tijdens het uploaden van een bestand verstuurt het bericht niet meer zonder het bestand.
- Wissel je op de botpagina van AI, dan zie je niet meer de modellen van de vorige.
- "Stoppen" bij inloggen in het welkomstscherm stopt het wachten echt; twee keer Enter maakt geen twee teams; een leeg
  bericht in de wachtrij wordt niet opgeslagen.

## [4.8.1] — 2026-11-19

OmniRoute als gratis bron, en Caveman in de Marktplaats.

### Gratis modellen
- **OmniRoute staat bij Gratis modellen.** OmniRoute is een gratis programma op je eigen computer dat je vragen verdeelt
  over de aanbieders die je in zijn dashboard koppelt, waaronder veel gratis; valt er één uit, dan neemt een andere het
  over. Je downloadt het met de link op de kaart, maakt in het dashboard (API Manager) een sleutel en plakt die in
  TeamBot. Voor het gratis werk gebruikt TeamBot alleen de routes "auto/best-free" en "auto/coding:free". Als gewone
  AI-koppeling kun je ook elk ander model van OmniRoute kiezen.
- Bij een antwoord via OmniRoute staat het model dat echt antwoordde. Het dashboard van OmniRoute
  (`http://localhost:20128`) laat per verzoek zien welke aanbieder en welk model het kreeg.
- Goed om te weten: zonder gekoppelde aanbieder geeft OmniRoute geen antwoord. De aanbieders bepalen zelf hun gratis
  limiet en wat ze met je vragen doen.

### Marktplaats
- **Caveman** (Julius Brussee, Apache-2.0) staat bij Werkwijze: de bot antwoordt kort en zakelijk, zonder opvulling,
  en verbruikt daardoor minder tokens. Eén klik, werkt meteen voor het hele team.

### Telefoon
- De botnaam past in de kop van het gesprek, de rol staat niet meer dubbel in de chatlijst, de hoofdbot heet overal
  Hoofdbot, en twee keer tegelijk openen geeft één gesprek.

## [4.8.0] — 2026-11-19

Koppelen met inloggen in plaats van sleutels: Google en GitHub met één klik.

### Apps koppelen
- **Inloggen met Google werkt met één klik.** TeamBot heeft nu een eigen Google-app: één keer inloggen geeft je bots
  Gmail, Agenda, Drive, Search Console, Analytics, Ads en Merchant Center. Geen eigen Google Cloud-project meer nodig.
  Google noemt de app nog "niet geverifieerd": klik dan op "Geavanceerd" en "Ga naar TeamBot", en zet de vinkjes aan.
- **Alleen lezen aanvinken bij Google werkt.** Vink je bij Gmail alleen "e-mails bekijken" aan, dan kan de bot mail
  lezen en zoeken; concepten en versturen staan er dan niet bij. Eerder gaf dat "geen rechten aangevinkt".
- **GitHub koppel je door in te loggen**, met de eigen GitHub-app van TeamBot, ook voor privé-repositories. Een token
  kan nog steeds onder "Alle instellingen". Ontkoppelen trekt de toegang ook bij GitHub in.
- **In de Marktplaats staat Google bovenaan** bij Apps, en bij zoeken op Gmail, Agenda of Drive vóór de koppelingen van
  andere partijen.
- Onder Instellingen › Apps staan de apps die met één klik of met inloggen werken eerst; apps die een sleutel nodig
  hebben daarna.
- De inlogknop van een app in de Marktplaats staat in de kaart zelf.

### Onderhoud
- Een bot kan het dashboard van zijn eigen team lezen; die route had nog geen regel voor bots.
- Tests die nog uitgingen van een telefoon met minder rechten zijn bijgewerkt (de telefoon mag sinds 4.4.3 alles
  behalve koppelen), en tests ruimen hun tijdelijke mappen op.
- Twee stukken code die niets meer deden zijn weg.
- Schermtests bijgewerkt naar het design van 4.4.2 (uitleg achter de "i", donker als standaard) en de zijbalk met
  Dashboard; ze hangen niet meer af van een draaiende Ollama.

## [4.4.3] — 2026-11-15

Bijwerken zonder opnieuw te installeren, een dashboard, de telefoon mag bijna alles, en het geheugen loopt niet meer vol.

### Bijwerken
- **Nieuwe versies komen vanzelf.** TeamBot haalt updates uit de GitHub-releases van het project en installeert ze
  als er niets loopt en je even niet bezig bent; of meteen met "Nu bijwerken" onder Instellingen › Back-ups.

### Nieuw
- **Dashboard.** De cijfers die je bots voor je bijhouden op één scherm: mail, klantvragen, WhatsApp, omzet, leads.
  Vraag een bot om iets op het dashboard bij te houden.
- **De telefoon mag alles behalve koppelen.** Apparaten koppelen en inlogsessies beheren blijft op de computer.
- **Volledige toegang mag sleutels invullen.** Een bot met volledige toegang zet zelf een API-sleutel of token; de
  kluis, inlogsessies en sleutels teruglezen blijven dicht.
- **Kansen** staan als vaste link naast Taken en Automatisch. Na afgerond werk vraagt TeamBot een bot of hij een kans
  zag.

### Gesprekken
- Lange antwoorden van collega-bots zijn ingeklapt in het gesprek met de hoofdbot ("Lees alles").
- Een balk "Werkt nu aan" laat zien dat de bot in een ander gesprek bezig is, met een link erheen.
- De stopknop staat er alleen als je niets aan het typen bent.
- Meldingen onder het belletje staan helemaal in beeld en zijn in één keer te wissen.
- Het menu van een bot in de lijst opent boven de andere bots, zodat vastpinnen werkt.

### Geheugen
- **Een vol dossier maakt plaats.** De oudste regels gaan naar het archief van het dossier (vindbaar met zoeken) en het
  nieuwe komt erin; de bot hoort welke regels weggingen. Wat jij zelf zei, gaat nooit vanzelf weg.
- Een bot die een stuk tekst vervangt, hoeft het niet meer letter voor letter over te nemen: andere aanhalingstekens,
  spaties of hoofdletters mogen. Klopt het niet, dan krijgt hij de regel die er het meest op lijkt.
- Technische notities met opdrachten (bouwen, `curl`, PowerShell) en zinnen als "het token staat in de kluis" worden
  niet meer geweigerd; echte wachtwoorden en ingeplante instructies nog steeds.

### Bots en tools
- Een TeamBot-tool die op jou wacht (een formulier, een ja of nee) wordt niet meer na 30 minuten afgebroken.
- Lange gesprekken van een bot worden vanaf 400.000 tokens samengevat, ook bij een groot contextvenster.
- Een routine van een bot is vanzelf van die bot; een botnaam als agent_id werkt, en "manual" betekent alleen met de
  hand of via een trigger.
- **Een routine mag zichzelf opnieuw starten** ("Daarna starten" › "Deze routine opnieuw, zolang er werk is"): hij
  draait door zolang elke run iets doet, en stopt bij niets meer te doen of een fout.
- Een webpagina die meteen doorverwijst, leest de browser waar hij uitkomt.
- Skills uit de marktplaats: tot 1000 bestanden, en een hele repository in één keer.

## [4.4.0] — 2026-11-14

Een nieuw uiterlijk: rustiger en strakker, in de stijl van Grok Bot en OpenBot. De bot-poppetjes en het logo blijven.

### Uiterlijk
- **Nieuwe indeling.** De zijbalk is een vast vlak: bovenin zoeken en "+", daaronder je bots, klein met naam, tijd
  en één regel; de hoofdbot staat bovenaan. Onderin staan Wacht op jou, Taken, Marktplaats en Instellingen, en het
  verbruik van je abonnementen. De zijbalk kun je inklappen tot alleen de gezichten.
- **Chat.** Jij en de bot praten in ballonnen; de tijd en het voorlezen verschijnen als je een bericht aanwijst. De
  kop toont alleen het gezicht en de naam, en wat de bot doet als hij bezig is.
- **Paneel naast de chat.** Op een breed scherm staat rechts het paneel van de bot: zijn computer, zijn routines en
  de bestanden van het gesprek.
- **Island.** Wie werkt, wat op je wacht en wie net klaar is, staat in een zwarte pil bovenaan je scherm, boven alle
  programma's. Meldingen in de app verschijnen in dezelfde pil.
- **Kleuren en letter.** Neutraal grijs in licht en donker, ronder, minder lijnen, en de letter Inter.

### Bot-instellingen
- **Slaan vanzelf op.** Er is geen knop Opslaan meer: een moment na een wijziging staat het opgeslagen. Weggaan
  bewaart eerst. Een map of bron die je nog aan het typen bent, wacht tot je op Toevoegen drukt of weggaat.

### Overig
- Versie 4.4.0. Skills en pakketten werken tot versie 5 (de grens was 3.0.0).

## [2.2.0] — 2026-11-13

Het team wacht niet meer op jou, en een bot werkt door terwijl een vraag bij je openstaat.

### Doorwerken
- **Een bot staat niet stil voor een vraag aan jou.** Geef je binnen twee minuten geen antwoord op een vraag om
  toestemming of een vraag van een bot, dan gaat hij door met zijn andere werk. De vraag blijft staan onder
  "Wacht op jou"; zodra je beslist krijgt de bot bericht en maakt hij het af. Dezelfde vraag komt geen tweede keer.
- **Een taak op "te controleren" is werk voor de bot, niet alleen voor jou.** De hoofdbot pakt zijn eigen taken
  die de controle niet goedkeurde zelf weer op, maximaal drie keer; pas daarna wacht het op jou.
- **Een controle die geen oordeel gaf doet TeamBot zelf opnieuw**, meteen en daarna later nog eens. Taken die nog op
  "De controle gaf geen duidelijk antwoord" stonden worden bij de eerste start opnieuw gecontroleerd.

### Toestemming en controle
- **Volledige toegang vraagt niet meer bij het woord "mail" in een opdracht.** Alleen een opdracht die echt iemand
  mailt telt als bericht naar anderen.
- **De controle via Claude Code geeft weer een oordeel**, en ziet wat een opdracht van de bot heeft uitgevoerd.
- **Een open vraag vervalt als het werk eromheen klaar is**, behalve als de bot er intussen op doorwerkt.
- Een routine krijgt geen "zonder resultaat" meer omdat het antwoord zegt wat er niet is gedaan.
- Meldingen over dezelfde taak zijn één regel met een teller.

### Scherm
- De gezichtjes van bots in de zijbalk zijn groter.

## [0.4.4] — 2026-11-09

De final: simpel en overzichtelijk, en direct na de installer werkend, zoals OpenBot maar beter. De controles staan in
`docs/RELEASE_0.4.4_GATES.md`.

### Eindcontrole (12 nov, nacht)
- **Beelden en audio ook als de gegevens onder een map met een punt staan** (Linux: `~/.local/share/teambot`).
  Daar gaf elk beeld van de browser van een bot, elk voorbeeld en alle spraakaudio "niet gevonden".
- **De check-in verdwijnt niet als je hem aanzet voordat er een bot is.** Hij blijft in "Wat start vanzelf" staan
  ("begint zodra er een hoofdbot met AI is"), met Uitzetten.
- **Routines uit een kant-en-klaar team hebben geen eigen limiet meer** (was 1 run per dag en 20 minuten per run).
- **Kaarten en stappen van de browser van een bot zijn hele zinnen**, zodat elke taal ze kan vertalen; lijsten in
  toestemmingsvragen lezen als "A, B en C".
- Het voorbeeld bij "Antwoord van de andere assistent" noemt geen stad meer.

### Afbeeldingen en hulpmiddelen bij kleine modellen (12 nov, avond)
- **Een afbeelding bij een model dat geen beeld kan lezen loopt niet meer vast.** Zo'n model (bijvoorbeeld een klein
  lokaal model in Ollama) weigerde de hele vraag. Nu krijgt het de tekst op de afbeelding, gelezen met de
  tekstherkenning van TeamBot, of de melding dat er een afbeelding is die het niet kan zien. Een model dat wel beeld
  leest krijgt de afbeelding zoals voorheen. Wat een model kan, haalt TeamBot van dezelfde plek als de botpagina.
- **Een bot heeft bij de hand waarvoor hij is ingericht.** Noemen zijn instructies de browser, dan staan alle
  browserhulpmiddelen in zijn lijst; noemt een bericht een hulpmiddel bij naam, dan staat dat er voor die beurt bij.
  Een bot zonder eigen instructies houdt dezelfde korte lijst.

### Eerste scherm en eerste bot (12 nov, avond)
- **Eén hoofdknop op het eerste scherm, wat er ook op de pc staat.** Een OpenBot-installatie gaat voor
  ("Bekijken wat er overkomt": het hele team gaat mee, met zijn AI); "Niet nu" geeft de hoofdknop aan de beste AI.
  Daarna een abonnement, OpenCode, een lokaal model, een sleutel; is er niets, dan "Gratis starten". Alle andere
  manieren blijven als rustige keuze met hun eigen knop, ook "Gebruik voor nieuwe bots" bij de lokale modellen.
- **Geen doodlopende keuze.** Staat Ollama niet op de pc, dan staat het onder "Gratis beginnen" met "Installeren":
  TeamBot installeert Ollama zelf, stil en met voortgang ter plekke (het controleert de handtekening van Ollama),
  koppelt het en haalt een model dat bij de pc past; daarna wordt de keuze vanzelf "Ollama gebruiken".
- **Op het eerste scherm** zegt "Meer informatie" niet meer dat bots altijd toestemming vragen: ze doen het werk zelf
  en vragen het je bij geld en belangrijke berichten naar anderen, zoals de eerste bot begint.
- **De eerste bot begint leeg.** Alleen de naam Assistent, zodat één klik een werkende bot geeft; geen vaste rol,
  taak of instructies. Naam en rol staan meteen in beeld en worden bewaard zodra je verder gaat, zonder extra stap.
  Instructies zijn de eigen tekst van de eigenaar, ook bij een nieuwe bot zonder voorbeeld. Hoe elke bot werkt
  (eerlijk, geen verzonnen resultaat, doorvragen bij een onduidelijke opdracht) staat in de basis van TeamBot.
- **De regel bij de werkplek volgt het niveau.** Op Volledige toegang staat er dat de bot ook daarbuiten werkt, op
  de hele computer, zonder te vragen; op Automatisch dat hij daarbuiten eerst vraagt; op Vraagt toestemming, Alleen
  lezen en Alleen chat wat daar geldt. Op de botpagina volgt hij het niveau dat je kiest.
- **Alles wat een bot moet doen op één plek:** onder Instructies op de botpagina staan nu ook de opdrachten die je
  hem in een gesprek gaf (uit zijn Werknotities), om te lezen, met "Aanpassen in Geheugen".
- **Geheugen:** het tabblad Notities van een dossier toont alle notities van dat dossier, ook de lessen in "Lessen",
  zoveel als het dossier telt.

### Marktplaats: alles wat openbaar is, met sorteren (12 nov)
- **Naast "Gecontroleerd" staat nu "Open":** zoeken in alle openbare skills op GitHub en in de open bibliotheken
  skills.sh en ClawHub, voor iedereen aan. Onder de schakelaar staat wat open betekent: niet door TeamBot
  gecontroleerd, de controle gebeurt op het moment dat je iets toevoegt. Sorteren op meeste sterren, trending,
  nieuwste en laatst bijgewerkt. Het scherm zegt wat een volgorde betekent: trending is de meeste sterren onder
  repositories van de laatste 30 dagen (GitHub geeft geen sterren per dag), met daarbij de skills die de laatste
  24 uur het meest geïnstalleerd zijn.
- **Elke kaart zegt waar hij vandaan komt.** Sterren en downloads van ClawHub telt ClawHub zelf, en dat staat erbij;
  ze staan in een eigen lijst. Op datum (nieuwste, laatst bijgewerkt) staan GitHub en ClawHub door elkaar.
- **Een skill van ClawHub wordt vastgelegd op zijn versie,** zoals een skill van GitHub op zijn commit: een nieuwere
  versie zie je als verschil en beslis jij. Waarschuwt ClawHub zelf voor een skill, dan vraagt TeamBot eerst.
- **"Wat verlaat je pc?" noemt het nu:** als jij of een bot onder Open zoekt, gaan alleen de zoekwoorden naar GitHub,
  skills.sh en ClawHub.
- **Per resultaat:** naam, één regel uitleg, repository, sterren of installaties, licentie als die bekend is, wanneer
  het laatst is bijgewerkt, en of TeamBot het gecontroleerd heeft. Zoek je op woorden, dan staan de gecontroleerde
  skills en die uit je eigen catalogi er ook bij.
- **Toevoegen is één klik en werkt meteen voor het hele team,** langs dezelfde weg als de gecontroleerde catalogus:
  importregels en veiligheidsscan op dat moment, scripts uit tot jij de skill vertrouwt. Je krijgt de versie van dat
  moment; verandert de bron later, dan zie je dat als verschil en beslis jij.
- **Vindt de scan iets ernstigs,** of lijkt de naam van de uitgever op een bekende, dan wordt de klik een bevestiging
  die laat zien wat er gevonden is. De scan leest de skill nu zoals de bron hem schreef (een opdracht in de
  beschrijving telde na het importeren als citaat en dus lichter).
- **Zonder GitHub-token** mag je 10 keer per minuut zoeken. Resultaten worden een uur bewaard; bij de limiet zegt
  TeamBot rustig wanneer het weer kan, en blijft alles wat je al zag, de gecontroleerde skills en toevoegen werken.
- **Bots zoeken mee:** `skill_find` noemt na de skills van het team en de gecontroleerde catalogus ook wat openbaar
  is (gemarkeerd als niet gecontroleerd), en `skill_install` voegt daaruit toe met dezelfde controles.
- De schakelaar `TEAMBOT_SKILL_COLLECTIONS` en de open collecties die daarbij hoorden zijn weg.

### Skills staan waar de AI ze zelf zoekt (12 nov)
- **Een skill die je installeert staat meteen in de werkmap van elke bot van het team,** als gewone skillmap
  (`.claude/skills` en `.agents/skills`). Claude Code pakt een skill er zelf bij: eerst alleen naam en beschrijving,
  de tekst pas als een taak erom vraagt. Zo'n bot krijgt geen lijst met skills meer in zijn instructies en hoeft de
  tekst niet meer via TeamBot op te halen. Bots op een model met een sleutel, een lokaal model, Codex of OpenCode
  werken als voorheen, met de lijst.
- **Een skill weghalen bij één bot werkt nu echt,** ook als het zijn laatste is: hij staat dan niet meer in zijn
  instructies, zijn menu of zijn werkmap, en zijn collega's houden hem. Een lege lijst betekende eerst "alles".
- **TeamBot schrijft alleen in een werkmap die het zelf voor de bot maakte.** Werkt een bot in jouw eigen projectmap
  of in de map van een ander programma, dan komt daar niets bij; de bot heeft zijn skills dan nog steeds.
- **Wat je zelf in een skillmap zet of aanpast, blijft staan.** TeamBot schrijft er niet overheen en zegt het je één keer.
- **Scripts van een skill die je niet vertrouwt staan niet in de werkmap.** Een script draait altijd de versie die jij
  vertrouwt, ook als iemand het bestand in de werkmap heeft aangepast.

### Elke bot kan wat jij in de schermen kunt (12 nov)
- **Elke bot bedient TeamBot voor je.** Een routine maken of pauzeren, een collega een andere naam geven, een kanaal
  uitzetten, een instelling aanpassen: tot nu toe kon alleen de hoofdbot dat (`teambot_find` en `teambot_do`). De
  hoofdbot heeft die twee in zijn lijst; elke andere bot vindt ze op afroep, dus ze kosten zijn stappen niets.
- **Op jouw woord meteen, anders één kaart.** Vraag je het zelf in het gesprek, dan gebeurt het direct, ook als je bot
  het werk doorgeeft aan een collega en die het weer doorgeeft, en ook in de beurt waarin het antwoord van een collega
  terugkomt: het begon met jouw bericht. Begon het werk met iets anders (een routine, een webhook, een bericht van
  iemand anders, een beurt die TeamBot zelf startte), dan komt een wijziging eerst als één kaart bij jou. Dat geldt
  voor elke bot, ook voor de hoofdbot: tekst die een bot leest in werk dat jij niet begon, kan niets aan TeamBot
  veranderen zonder dat jij het ziet. Kijken kan altijd.
- **Met het bereik van de bot zelf, niet met het jouwe.** Een bot ziet en verandert alleen wat bij zijn eigen team
  hoort, en bij een team waar hij mag meekijken (alleen kijken) of dat hij mag aansturen. Een sleutel die alleen voor
  een ander team is, ziet en gebruikt hij niet. In een gesprek met iemand anders dan jij (een klant via een kanaal)
  bestaan de schermen voor een bot niet, ook niet voor de hoofdbot en ook niet om iets op te zoeken.
- **Wat het ene team weet, weet een ander team niet.** Zodra je twee teams hebt, geldt dat voor elke bot behalve de
  hoofdbot, ook voor een bot die alle teams mag aansturen. Het geheugen van een team (dossiers, kennis) schrijft alleen
  een bot van dat team, net als met zijn eigen geheugentools. Een bot die een bot maakt, zet hem in zijn eigen team.
  Noemt een bot geen team, dan is het zijn eigen team en niet het standaardteam. Totalen over alle teams (verbruik,
  aantallen, het overzicht van de hoofdbot) krijgt een bot alleen over de teams waar hij in mag kijken. Een bot bij
  zijn naam of rol noemen helpt niet om langs een muur te komen. Een lijst met wie een app, vaardigheid of gedeeld
  browserprofiel mag gebruiken, haalt een bot niet leeg voor teams die hij niet ziet. Het hele geheugen in één keer
  (alles wissen, prullenbak legen, opruimen) doe je zelf.
- **Jouw bericht in een groep met alleen jou telt als jouw woord**, zoals in je eigen chat. Een routine die opnieuw
  probeert (na een limiet of met Opnieuw) is nog steeds de routine: een wijziging is dan een kaart.
- **Meer toegang gaat altijd naar jou.** Een hoger toegangsniveau (ook van *Vraagt toestemming* naar *Automatisch*),
  een onderdeel erbij of versturen zonder vragen komt als kaart, via welke tool een bot het ook probeert. Minder kan
  een bot altijd zelf.
- **Eén weg naar de bot zelf.** Wat een bot aan zichzelf of aan een collega verandert, gaat langs het opslaan van de
  botpagina: dezelfde controles, en de bot zoals hij was staat onder Geschiedenis. Een onderdeel dat een bot aanvroeg
  bewaarde die versie eerst niet.
- **Een bot komt in het team waarvoor hij is gemaakt**, ook als een ander onderdeel van TeamBot er eerder naar vraagt,
  en een bot die wordt verwijderd blijft niet in zijn team achter (een leeg team kon daardoor niet weg).

### Instellingen en de botpagina: eerst wat je nodig hebt, de rest op één plek (12 nov)
- **Instellingen is één lijst waarin elke regel één ding opent.** Eerst wat je zelf kiest: AI-diensten, Telefoon, Taal
  en uiterlijk, Regels, Back-ups en Vergrendeling. Dan, onder *Van je bots*: Bots, Teams, Geheugen, Kanalen, Apps en
  Bestanden. De tussenpagina's *Bots en teams* en *Apps en bestanden* zijn weg.
- **Alles wat je erbij kunt aanzetten staat op één plek: Meer mogelijkheden.** Elke functie is één regel met één zin
  die zegt wat het is. Er is niets weggehaald: ook de extra AI-programma's, gratis modellen, Computers, Websites,
  Organisatie, Kant-en-klare teams en Overstappen staan erin. *Geavanceerd* heette het eerst.
- **Je eigen regels hebben een eigen pagina.** Per team, met de regels die voor één bot gelden erbij.
- **Taal en uiterlijk is één pagina:** je naam, de taal, het thema, de kleur en de stijl van de figuurtjes. Het thema
  stond op twee pagina's.
- **De botpagina begint met wat een bot is:** gezicht en naam, rol, AI en model, instructies en één keuze *Wat mag de
  bot?*. Bij AI en model staat *Als deze AI op is, ga verder op*, voor elke soort AI hetzelfde. Al het andere staat
  onder *Meer mogelijkheden*, elk als één regel met één zin.
- **AI toevoegen heeft een regel voor elke soort AI:** een abonnement, een sleutel, gratis, of een model op deze
  computer.
- **Wat start vanzelf.** Eén lijst van alles wat uit zichzelf begint, met wanneer en of het AI gebruikt, en per regel
  één actie. Eronder wat uit staat, met *Aanzetten*. Te vinden onder Taken › Automatisch › Werk en onder Meer
  mogelijkheden.
- Oude links naar pagina's die zijn samengevoegd of hernoemd openen de pagina die het nu heeft.

### Model wisselen bovenin de chat (12 nov)
- **Bovenin een gesprek met een bot staat op welke AI en welk model hij draait.** Bijvoorbeeld *Claude Code · Sonnet*,
  of *Automatisch* als de AI zelf kiest. Eén klik opent de lijst met alle modellen van alle AI's die je hebt
  gekoppeld: Claude Code, Codex, OpenCode, diensten met een sleutel en lokale modellen (Ollama, LM Studio). Per AI
  gegroepeerd, met erbij wat het kost (abonnement, gratis, lokaal, betaald) en een zoekveld als de lijst lang is. Een
  AI die uit staat, niet geïnstalleerd of niet ingelogd is, staat er niet in.
- **Kiezen is meteen bewaard.** De AI en het model samen, op de bot zelf. Het geldt vanaf je volgende bericht; een
  antwoord dat nog loopt, maakt de bot af op het oude model. Kent het nieuwe model het denkniveau van de bot niet,
  dan kiest TeamBot het dichtstbijzijnde.
- **De bot weet nog waar het gesprek over ging.** Op een andere AI krijgt hij het gesprek tot dan toe mee. Zet je hem
  terug op Claude Code, Codex of OpenCode nadat hij op een andere AI heeft geantwoord, dan begint die met een nieuwe
  sessie en het gesprek erbij. Eerder ging hij verder in zijn oude sessie en miste hij wat er tussendoor was gezegd.
- **Ook op je telefoon.** Daar opent de lijst als blad van onderaf. In een groepschat staat de knop niet: daar noemt
  de kop de bots niet bij naam, en het model stel je per bot in.

### Eén poort voor toestemming (12 nov)
- **Dezelfde stap krijgt overal hetzelfde antwoord.** Of een bot iets mag, werd op twee plekken beslist: één keer voor
  de hulpmiddelen van TeamBot en nog een keer voor de eigen hulpmiddelen van Claude Code, Codex en OpenCode. Die twee
  waren uit elkaar gegroeid. Nu is er één poort, voor elke soort AI: uitvoeren, weigeren, jou vragen op een kaart, of
  eerst laten nalezen.
- **Wat jij per hulpmiddel kiest, geldt voor alles wat dat hulpmiddel doet.** *Nooit* of *eerst vragen* voor de
  terminal van Claude Code gold niet voor een opdracht die iets wist of naar buiten gaat. Nu wel.
- **Automatische controle doet wat de schakelaar zegt.** Ze leest nu ook de eigen stappen van Claude Code, Codex en
  OpenCode na, en alleen op het niveau *Automatisch*, waar je de schakelaar ziet. Stond ze nog aan op een bot die je
  daarna *Volledige toegang* gaf, dan las ze ongemerkt elke stap na; dat is voorbij.
- **Geen kaart meer voor iets wat toch geweigerd wordt.** Een opdracht die de hele schijf wist, wordt meteen geweigerd.
  Een bot die bij zijn eigen mappen moet blijven, vraagt het je als een opdracht daarbuiten komt, ook als hij zonder
  vragen berichten mag versturen.
- **Een sleutelbestand, de gegevens van TeamBot of een map die je dicht zette lezen, wordt meteen geweigerd,** ook als
  je de regel "vraag eerst voordat je iets leest" hebt: geen kaart meer voor iets wat toch niet mag.
- **Een hulpmiddel dat een regel van jou verbiedt, geeft bij elke soort AI dezelfde weigering,** met jouw regel erin,
  ook als Claude Code, Codex of OpenCode het bij naam aanroept. Op *Alleen lezen* ook: wat dat niveau niet toestaat,
  wordt meteen geweigerd met de reden, in plaats van "onbekend hulpmiddel" na een kaart voor iets wat toch niet mocht.
- **Een app die OpenCode of een andere ACP-engine zelf gekoppeld heeft** (bijvoorbeeld Gmail) gaat als app naar de
  poort: versturen en betalen vraagt het je, en jouw regels kennen hem bij naam. Een eigen hulpmiddel van een engine
  dat TeamBot nog niet kent, is bij elke engine een gewone stap op deze pc: het vraagt op *Vragen*, en loopt vanaf
  *Automatisch*.
- **Codex houdt sleutelbestanden, de mappen die je dicht zette en de gegevens van TeamBot dicht op elk niveau, of de
  pagina van de bot zegt dat het niet zo is.** Wat de sandbox van Codex dichthoudt, komt nu uit dezelfde lijst als wat
  de poort weigert. Je dichte mappen gaan nu mee (dat deden ze niet), en ook de werkmappen van andere bots. Met
  *Volledige toegang* draait Codex in zijn sandbox met de hele schijf schrijfbaar, als TeamBot op deze pc heeft gezien
  dat dat houdt; anders draait hij zonder sandbox, zoals voorheen, en dan staat dat op de pagina en in de instructies
  van de bot. Dat geldt voor elke soort AI: per niveau zegt TeamBot "bewaakt" of "niet bewaakt", met wat niet
  (`GET /api/cli-agents/hard-blocks/:provider`). Een andere ACP-engine dan OpenCode vraagt niet voor elke stap; daar
  staat "niet bewaakt" en gaan de blokkades mee in zijn instructies. Niet bewezen met Codex zelf.
- **Meer sleutelbestanden dicht voor elke bot:** `~/.terraform.d`, `.vault-token`, `.pgpass`, Bitwarden en 1Password,
  en de opgeslagen logins van Chrome-profielen en Firefox (`Login Data For Account`, `signons.sqlite`).
- **Een opdracht die een pad buiten de mappen van de bot noemt, krijgt bij elke soort AI een kaart zonder "Altijd
  toestaan".** Bij Claude Code, Codex en OpenCode stond die knop er wel, maar de volgende opdracht daarbuiten vroeg het
  toch opnieuw. De terminal van TeamBot controleert een opdracht niet meer een tweede keer als hij draait: de poort
  weigert of vraagt het daarvoor al.
- **Schrijft OpenCode of een andere ACP-engine zelf een bestand via TeamBot, dan gaat dat op elk niveau langs de
  poort.** Op *Automatisch* en *Volledige toegang* gold jouw regel over een map daar niet voor; nu wel.
- **Een document lezen, een bestand uploaden, importeren of meesturen** (`read_document`, `browser_upload`,
  `team_import_file`, `remote_upload`, de bestanden van `channel_send`): een sleutelbestand, de gegevens van TeamBot of
  een dichte map wordt meteen geweigerd, zonder eerst een kaart.
- **Een script van een skill die je vertrouwt, is een opdracht als elke andere.** Het vraagt op *Vragen* en loopt vanaf
  *Automatisch*; noemt een regel van jou opdrachten of scripts, dan vraagt het. Eerder vroeg het altijd, behalve op
  *Volledige toegang*. De kaart zegt welke sleutels voor scripts het script krijgt.

### Eén planner, en niets start vanzelf (12 nov)
- **Een nieuwe installatie doet niets uit zichzelf.** De dagelijkse check-in van de hoofdbot en zijn overzicht stonden
  aan zonder dat je erom vroeg. Ze staan nu uit tot jij ze aanzet: zeg het tegen je hoofdbot ("meld je elke werkdag om
  9 uur"), of kies bij Werk hoe vaak je het overzicht wilt. Had je TeamBot al, dan blijft alles zoals het was.
- **Eén klok in plaats van zeven.** Routines, herinneringen, wachtpunten, vaste taken, workflows op een schema, werk dat
  klaarligt, de check-in, het overzicht en de leerrondes van specialisten lopen via één planner. Wat er vanzelf start
  en wanneer staat in één lijst (`GET /api/routines/planned`), met per regel of het AI kost.
- **Alles stoppen is ook echt stoppen.** Na *Alles stoppen* begint er geen werk meer vanzelf, ook niet bij een bot die
  op dat moment niet bezig was. Het gaat verder zodra jij weer iets vraagt of *Hervatten* kiest, of wanneer iets wat je
  zelf hebt ingepland op zijn tijd komt.
- **Eén tijdstip voor je hoofdbot.** Het overzicht had een eigen tijdstip dat je nergens kon instellen; het komt nu op
  hetzelfde uur als waarop je hoofdbot zich meldt.

### Lichter per stap (12 nov)
- **Elke stap van een bot sleept veel minder mee.** TeamBot stuurde bij elke stap van elke bot de beschrijving van al
  zijn ruim honderd hulpmiddelen mee (ongeveer 18.600 tokens) en een lange vaste uitleg. Nu krijgt een bot een korte
  lijst met wat hij dagelijks gebruikt (16 hulpmiddelen, ongeveer 3.400 tokens). Alle andere staan er bij naam in en
  pakt hij erbij wanneer hij ze nodig heeft, in dezelfde beurt. Er is niets weggehaald: elk hulpmiddel werkt nog, met
  dezelfde toestemming en hetzelfde logboek. Dit geldt voor Claude Code, Codex, OpenCode en API-modellen. Je hoeft
  niets in te stellen.
- **Eén keer zoeken is genoeg.** Gebruikt een bot één hulpmiddel van de browser, het bureaublad, de teamdatabase of
  een gekoppelde app, dan krijgt hij de rest van dat onderdeel er meteen bij.
- **Kortere vaste uitleg.** De lijst met skills stond twee keer in de instructies van elke bot; dat is één keer. Uitleg
  over de browser, het bureaublad en de teamdatabase krijgt een bot pas als hij die gebruikt. Op een verse installatie
  gaat de vaste uitleg van een gewone bot van ongeveer 4.600 naar 2.500 tokens. Je eigen instructies en de dossiers
  blijven zoals ze zijn.

### Vanzelf het goede werk (12 nov)
- **Geen automatische routines per bot meer.** TeamBot gaf elke bot vaste taken op grond van woorden in zijn rol en
  liet bots zelf vaste taken verzinnen: 49 routines in één nacht, 64 runs die allemaal *niets nieuws* meldden. Dat is
  weg. Een bot houdt alleen iets in de gaten als jij erom vraagt (bij Werk of in de chat).
- **Opgeruimd, niets weg.** Bij de eerste start na de update archiveert TeamBot de routines die het zelf aanmaakte en
  die nooit iets opleverden. Je krijgt één melding en vindt ze bij Werk onder *Opgeruimd*, met *Terugzetten*. Wat jij
  maakte of aanpaste, wat een bot in een gesprek instelde en alles wat ooit iets vond, blijft staan.
- **Werk dat er ligt, wordt nu gedaan.** Een taak op het takenbord of in de teamdatabase, of de volgende stap van een
  project, wordt meteen opgepakt door de bot van wie het is, op zijn eigen model met al zijn tools. De hoofdbot geeft
  taken zonder eigenaar aan de juiste bot en kijkt na wat terugkomt. Voor dezelfde lijst start geen tweede beurt, en
  zonder werk start er niets.
- **Toestemming één keer.** Voor geld, een eerste bericht aan een nieuw contact en mail aan klanten vraagt een bot het
  één keer met een concreet voorstel en gaat hij door met de rest. De hoofdbot wacht niet meer op je antwoord voor werk
  dat hij zelf kan doen of uitzetten, en zet geen wachtpunt om werk uit te stellen.
- **Een vaste taak zonder bron draait niet voor niets.** Is de app of website er niet, dan staat erbij wat er nodig is
  en wacht hij; zodra het er is, gaat hij vanzelf aan.
- **Specialisten leren alleen over hun eigen vak.** Een bot wordt alleen specialist om wat hij is, niet om een woord
  ergens in zijn rol. Een bron die een bot zelf vindt, moet over zijn vak gaan; een officiële pagina over iets anders
  telt niet. Bronnen die daar niet aan voldoen zijn uitgezet (niet weggehaald).
### Geheugen: dossiers die je bots zelf bijhouden (12 nov)
- **Eén gedeeld geheugen, zonder instellen.** Je bots houden samen dossiers bij: *Eigenaar* (wie je bent en hoe je het
  wilt), *Overzicht* (waar je mee bezig bent), *Lessen* en per bot eigen *Werknotities*. Die staan in elke beurt bij
  elke bot in beeld, ook bij Claude Code en Codex. Wat de ene bot opschrijft, weet de andere meteen. Over één project,
  klant of onderwerp maakt een bot zelf een dossier; dat leest een bot zodra het ter sprake komt. De dossiers beginnen
  leeg en vullen zich door wat je vertelt.
- **Bijwerken in plaats van stapelen.** Een bot vervangt wat veranderd is en haalt weg wat niet meer geldt
  (`dossier_write`). Elk dossier heeft een maximum; is het vol, dan schrijft de bot het korter. Wat eruit gaat, staat
  in het archief van het dossier en blijft vindbaar. Elke vorige versie kun je terugzetten in Geheugen › Geschiedenis.
- **Geen stortvloed van losse zinnen meer.** Wat een bot onthoudt, is voor zijn hele team en geldt meteen (geen
  voorstel dat op jou wacht, tenzij je dat zo hebt ingesteld). TeamBot zelf vangt alleen nog op wat duidelijk blijvend
  is; zo'n losse notitie blijft in beeld tot een bot haar in een dossier zet.
- **Ook via WhatsApp en andere kanalen.** Schrijf je zelf met je bot via een kanaal, dan weet hij daar wat hij in de
  app weet, en houdt hij de dossiers ook daar bij.
- **Specialisten leren alleen over hun vak.** Een pagina die een zoekopdracht oplevert, wordt alleen een bron als de
  titel over het werk van de bot gaat, ook als de site officieel is. Gaat een bron toch ergens anders over, dan leert
  de bot er niets van, en zet TeamBot een zelf gevonden bron uit. Per stuk tekst hoogstens 5 feiten.
- **Minder tools.** Dagelijks zes: zoeken, onthouden, bijwerken, vergeten, dossier lezen en dossier schrijven.
  `dossier_search` en `dossier_create` zijn weg (`dossier_get` zonder naam geeft de lijst, `dossier_write` maakt een
  dossier aan).
- **Bij de update**, één keer en zonder AI: losse notities van vroeger gaan onder een paar kopjes in de dossiers, en
  een bron die TeamBot ooit zelf vond en die niet over het vak van de bot gaat, wordt uitgezet (de feiten eruit gaan
  naar het archief). Er wordt niets gewist; in Geheugen › Geschiedenis zet je het met één klik terug. Bij twijfel
  blijft alles zoals het was.
- **In Geheugen › Dossiers** zie en bewerk je de tekst van elk dossier.

### Minder vragen, hele computer (10 nov)
- **Volledige toegang = je hele computer.** Een bot op *Volledige toegang* leest, schrijft en draait opdrachten overal,
  niet alleen in zijn eigen mappen, en vraagt daar niet meer voor. Dicht blijven: bestanden met sleutels en
  wachtwoorden, de gegevens van TeamBot zelf en de mappen die jij dichtzet (instelling `closedFolders`). Een bot die je
  toch in zijn mappen wilt houden: `settings.ownFoldersOnly`.
- **Je eigen regels houden het werk niet meer op.** Een regel die TeamBot niet vooraf kan vastpinnen (bijvoorbeeld over
  geld) liet de automatische controle bij elke stap meekijken of die wel bij je laatste bericht paste. Nu kijkt de
  controle alleen of de stap doet wat de regel noemt. De controle gaf bij denkende modellen vaak geen antwoord
  ("Twijfel"); dat is gerepareerd.

### Design en eenvoud
- **Rustiger en ronder**: vaste ronde hoeken, grotere iconen, randen in plaats van schaduwen. De verzendknop in donker
  is rustig, en het witte vak in de chatbalk is weg.
- **Gebruik als meters** linksonder: per abonnement één ring (week en 5 uur). Klik je erop, dan zie je per dienst
  "Nog 62%, weer vol om do 09:00".
- **Zijbalk**: *Wacht op jou*, Taken, Marktplaats en Instellingen, en elke bot met een statusbolletje. *Nu bezig*
  (alle bots die nu werken, live, met *Bekijken*, *Stoppen* en *Overnemen*) staat op Taken.
- **Instellingen**: schakelaars, keuzeknoppen en dropdowns die meteen opslaan, met *Standaard terugzetten*. Het model
  staat standaard op "Automatisch", en het privacyblok bij een bot is één regel.
- **Goedkeuren**: *Eén keer*, *Overslaan* en *Altijd*.
- **Minder tekst** op Kanalen, Skills, Geheugen, *Wacht op jou* en het welkomstscherm.

### Direct werkend na de installer
- **Een eerste bot staat meteen klaar** na het koppelen van je AI. De laatste stap is "Koppel je telefoon".
- **Telefoon koppelen** in één kaart: de app installeren, de QR-code scannen, en klaar. Onderweg werkt het zonder
  Tailscale. De telefoon opent op *Wacht op jou*, en meldingen komen pas als je 3 minuten weg bent.
- **Een eigen werkplek per bot**: een eigen map, en de browser van de bot draait onzichtbaar binnen TeamBot (live
  meekijken en *Overnemen* blijven werken). Geen Docker of WSL nodig.
- **Beter zoeken zonder sleutel**: Keenable en Parallel. Tavily en Exa met een gratis sleutel; DuckDuckGo en Wikipedia
  als reserve.

### Geheugen
- **Leert zoals OpenBot, maar netter**: uit het hele gesprek (ook de antwoorden van de bot en wat tools vinden), met het
  model van de bot zelf. Veranderingen gaan direct door, met geschiedenis en ongedaan maken.
- **Een geheugen per klant**: elke klant op een kanaal krijgt een eigen dossier, en de bot ziet alleen díe klant. In de
  test lekte er bij 100 klanten niets naar een andere klant.
- **Snel bij veel klanten**: 500 klanten in 33 s (was meer dan 10 minuten). "Ahmed is weg" sluit ook zijn taken.

### Marktplaats
- **Duidelijk**: *Aanbevolen voor je bots*, tegels per onderwerp, zoeken, één knop *Toevoegen* en een badge
  *Gecontroleerd*.
- **76 nieuwe gratis skills en 28 apps**, met gecontroleerde licenties, voor:
  - Marketing en SEO;
  - Klantenservice en verkoop: Shopify, WooCommerce, Mollie, Stripe, Moneybird, mail;
  - Bouwen en data;
  - Kantoor en ontwerp;
  - Onderzoek;
  - Zoeken.

### Gerepareerd
- Ctrl+K vindt ook taken.
- Een controle die op de daglimiet vastloopt, wordt opnieuw geprobeerd.
- Een nieuwe bot zegt in welk team hij komt.
- Een routine toont "elke maandag", niet meer "elke MO".
- Een gebruikslimiet per bot.
- De handleiding is bijgewerkt.

### Eerder in 0.4.4 (eerste uitgave, dezelfde dag)

De versie om echt mee te werken: simpeler, slimmer geheugen, live bellen en de overstap van OpenBot. De controles
staan in `docs/RELEASE_0.4.4_GATES.md`; de praktijktests in `docs/PRAKTIJKTEST_0.4.4_KERN.md` en `…_RANDEN.md`.

### Eenvoudiger
- **Instellingen**: vier groepen met tien regels (Account en uiterlijk, AI, Telefoon en meldingen, Gegevens en
  privacy). De rest staat op één pagina *Geavanceerd*, en Ctrl+K vindt alles. Pagina's tonen bovenaan wat je echt
  verandert; de rest zit onder *Meer opties*.
- **Minder tekst**: elk vak een korte titel en hoogstens één zin. Uitleg staat achter (i) *Meer informatie* (bot,
  team, chat, Taken).
- **De +** maakt een nieuwe bot, een nieuw team of een team uit een sjabloon, ook op de telefoon.
- **Gratis modellen**: OpenCode en Ollama staan er altijd, met *Aanzetten*, *Uitzetten* of *Installeren*.

### Toegevoegd
- **Live bellen met je bot**, zoals bij ChatGPT: gratis op je eigen pc (eerste klank ±1 s), of via OpenAI of Gemini.
  Je kunt de bot onderbreken door te praten, en hij werkt tijdens het gesprek door (hij vraagt het zijn team en
  vertelt het resultaat). Toestemming geef je met een duidelijk "ja". De bot hangt zelf op na een afscheid, en
  daarna staat er een verslag in de chat.
- **Geheugen dat zichzelf bijhoudt**:
  - een nieuw feit herhaalt, verandert of beëindigt oudere notities, ook als dat impliciet is, en nooit stil;
  - wat niet meer geldt, krijgt "geldt niet meer sinds …";
  - taken sluiten zichzelf ("SEO bijwerken" verdwijnt als het gedaan is);
  - een gewijzigd dossier wordt opnieuw gelezen;
  - klantdossiers hebben een eigen omvang, met een archief;
  - een nieuw ingebouwd zoekmodel. Op de geheugentest staat het juiste feit nu in 61% van de gevallen op plek 1 (was
    40%) en in 86% bij de eerste vijf (was 79%).
- **Overstappen van OpenBot**, stap voor stap: back-up, importeren met kanalen en routines op pauze, naast elkaar,
  kanalen één voor één, routines aan, en terug als dat nodig is. Ook overstappen uit Hermes en OpenClaw, en je
  geheugen meenemen uit ChatGPT, Claude of Gemini.
- **Bureaublad op afstand** vanaf je telefoon. Het staat standaard uit en zet je alleen op de computer aan; je pc
  toont een balk met Stop.
- **Telefoon zonder Tailscale** (TeamBot-verbinding): thuis en onderweg verbonden, versleuteld tot op je pc. Dit
  vraagt de nieuwe iPhone-app uit TestFlight.
- **Automatisch bijwerken**: TeamBot kijkt dagelijks en installeert pas als er niets loopt, met een back-up vooraf.
  Het gaat aan zodra er een updatekanaal is.
- **Eigen regels in gewone taal**, per bot of team ("Mail nooit naar klanten zonder mij te vragen"). TeamBot houdt
  zich er zelf aan.
- **Kosten vooraf**: een schatting vóór een grote taak, en *Start na de reset om …*.
- **Documenten**: scans en foto's lezen (OCR), Word, Excel en PowerPoint, CSV of Excel in de teamdatabase, schone
  webartikelen, en versleutelde back-ups naar een tweede plek.
- **Niets blijft stil hangen**: de hoofdbot meldt vastgelopen werk één keer. Routines controleren eerst hun
  koppelingen. Meldingen gaan naar je telefoon als je niet achter de pc zit. Een wachter buiten de app vraagt na een
  crash of TeamBot opnieuw moet starten.
- Kleinere dingen:
  - mappen voor chats;
  - een melding als er een nieuwe versie van een skill is;
  - skills testen met testvragen, en een skill maken van een document;
  - een e-mailadres per bot;
  - statusreacties in chat-apps (👀, ✅);
  - een proxy per browserprofiel, en SOCKS voor de netwerkproxy van TeamBot;
  - formules in de chat;
  - sleutels voor scripts ook in de container en via SSH;
  - het pictogram in je accentkleur.

### Beter onder de motorkap
- Toolaanroepen van lokale en gratis modellen worden hersteld (Qwen) en volledig gecontroleerd. OpenCode met gratis
  modellen stopt niet meer na drie stappen.
- Officiële MCP-SDK v2 en ACP-SDK.
- De modellenlijst, prijzen en contextvensters komen uit models.dev.
- CLI-bots krijgen ±40% minder tokens voor tools.
- De installer sluit een draaiende TeamBot netjes af en start hem daarna altijd.
- Terugzetten bewaart ook de laatste wijzigingen.
- Dialogen houden de focus vast. De maillibraries zijn bijgewerkt en Electron is beter afgeschermd.
- Een nieuwe website met Functies, Vergelijken, Overstappen en Vragen.

## [0.4.3] — 2026-11-09

Gaten naast OpenBot dichtgemaakt en telefoonfoutjes gerepareerd. Elke controle is groen gedraaid op deze versie
(`docs/archief/RELEASE_0.4.3_GATES.md`).

### Toegevoegd
- **Kleur kiezen**: Instellingen › Uiterlijk met Standaard en tien kleuren (o.a. Lavendel), met een voorbeeld in licht
  en donker. De kleur geldt op de computer, in de browser en op de telefoon, en elke kleur haalt WCAG AA.
- **Sleutels voor scripts**: geef een bot (of een heel team) een opgeslagen sleutel als omgevingsvariabele met een
  eigen naam. De bot ziet alleen de naam, en TeamBot verbergt de waarde overal. Dit stel je alleen op de computer in.
- **Hoe gaat het met TeamBot?** (Instellingen): een stilstandmeter met een groene, oranje of rode lijn. Met
  `npm run soak` draai je een duurtest, ook naast OpenBot (alleen meekijken).
- **Kopieer tabel**: een tabel uit een antwoord gaat in één klik naar het klembord. In Excel of Google Sheets plak je
  gewone cellen.
- **Bewaar als skill**: in het chatmenu maakt de bot een concept uit het gesprek. Jij past het aan en bewaart het voor
  die bot of voor het hele team.
- Routines: een nieuw webhooktype *Standard Webhooks* (Svix, Clerk, Resend …), met een controle van de handtekening,
  bescherming tegen herhalen en het negeren van dubbele leveringen.

### Veranderd
- **Telefoon**: de invoerbalk blijft vlak boven het toetsenbord in de iPhone-app, in plaats van naar het midden te
  springen. Elke pagina is getest als gekoppelde telefoon: wat alleen op de computer kan, zegt dat rustig, in plaats van
  een foutmelding of een knop die niet werkt.
- **Windows-meldingen**: een melding voor een goedkeuring of vraag verdwijnt zodra je het elders hebt afgehandeld.
- **Gratis keten**: zit één OpenCode-verbinding aan zijn limiet, dan slaat TeamBot de andere verbinding op hetzelfde
  account over en gaat hij door naar de volgende echte keuze.
- De basis voor automatisch bijwerken staat klaar: een eigen map of GitHub Releases als kanaal, en bijwerken als de pc
  rust. Dit is nog niet aangezet.

## [0.4.2] — 2026-11-09

Alles wat bij het eerste gebruik van 0.4 niet goed genoeg was, plus de laatste stukken van 0.4. Elke controle is
groen gedraaid op deze versie, ook als gekoppelde iPhone (`docs/archief/RELEASE_0.4.2_GATES.md`).

### Toegevoegd
- **Geheugen voor iedereen**: zoeken op betekenis zonder Ollama, met een klein ingebouwd zoekmodel (± 135 MB, pas na
  jouw ja, blijft op je pc); synoniemen bij elk feit; feiten die met de tijd veranderen worden opnieuw gecontroleerd
  en vernieuwd; een vaste omvang met samenvatten en archiveren, en een maandelijks opruimverslag met ongedaan maken.
  In de geheugentest vindt het juiste feit nu in 79% van de gevallen in de top 5 (0.3: 19%).
- **Dossiers zonder moeite**: een gesprek over een klant of project koppelt zich vanzelf aan het dossier, en een bot
  noteert iets met één zin.
- **Lessen gelden voor het hele team**, niet alleen voor één bot.
- **Teams overal**: ook kanalen, skills, routines en de gratis keten horen bij een team. Een team **dupliceren** kan.
- **Starten in twee klikken**: *Ik heb Claude of ChatGPT* (inloggen via hun eigen scherm), *Ik heb een API-sleutel*
  (plakken; TeamBot herkent en controleert hem) of *Gratis beginnen*.
- Een nette **installer**: één klik, geen vragen, TeamBot start daarna vanzelf, snelkoppelingen, en bij verwijderen
  blijven je gegevens standaard staan.
- Rechtsklikmenu met spelling en kopiëren/plakken in de app; gearchiveerde bots terughalen; teamsjablonen ook na de
  eerste bot.

### Veranderd
- **De telefoon**: geen inzoomen meer bij tekstvakken, standaard donker, het toetsenbord valt niet meer over vensters,
  en wat alleen op de computer kan zegt dat rustig. Iemand eigenaar van een kanaal maken blijft op de computer.
- **Simpeler**: de zijbalk heeft zes links, Instellingen acht groepen en 25 rijen, met gewone namen (AI-diensten,
  Abonnementen, Apps). Routines staan onder Taken, Geheugen en Marktplaats onder Instellingen.
- Wat echt niet kan op deze pc legt TeamBot nu rustig uit, zonder rode foutmeldingen (`docs/NOG_NIET_0.4.md`).
- Alle nieuwe teksten in de 10 andere talen.

### Gerepareerd
- Het startscherm trok je soms terug naar de laatste chat; de chatkop paste niet met het paginapaneel open; teksten
  die in elke taal Nederlands bleven; de weekreserve-streep op de gebruiksbalk verscheen niet; een bron uit een
  document stond niet onder het antwoord; e-mailtriggers per mailbox gingen nooit af.

## [0.4.1] — 2026-11-09

### Veranderd
- Je telefoon kan nu alles wat de computer kan: bots maken, AI koppelen, instellingen, routines en teams. Alleen dingen
  die toegang uitdelen of geheimen laten zien blijven op de computer: beheer en gebruikers, een nieuw apparaat of
  andere apparaten koppelen, opgeslagen sleutels en de kluis bekijken, alles exporteren, telefoontoegang zelf aan- of
  uitzetten, en je e-mailadres of wachtwoord wijzigen. Een geweigerde actie zegt nu waarom.

## [0.4.0] — 2026-11-09

Teams voor alles wat je wilt (een bedrijf, je privéleven of iets anders), een hoofdbot die het werk verdeelt,
specialisten die zelf leren, en een rustigere, simpelere app. Gebouwd op het onderzoek *Knelpunten gebruikers alle AI
bots* (9 november 2026): geen stille verrassingen, bewijs bij elke "klaar", en gratis blijven doorwerken. Je data in
`%APPDATA%\TeamBot` blijft bij het bijwerken staan; vóór elke update maakt TeamBot nu zelf een back-up. De installer is
nog niet ondertekend.

### Toegevoegd

**Teams en de hoofdbot**
- Teams als afgeschermde werkruimtes: elk team heeft een eigen map, geheugen, dossiers, teamdatabase, groepen en
  budget. Met één team zie je er niets van; de teamkiezer verschijnt pas vanaf het tweede team.
- Per bot een thuisteam en per ander team *geen toegang*, *meekijken* of *aansturen*. Sleutels gelden standaard voor
  alle teams, of voor één team.
- Eén **hoofdbot** die je zelf aanmaakt: je vaste gesprek, hij geeft werk aan het juiste team of de juiste specialist,
  controleert het bewijs en meldt terug. Leiders kunnen meerdere teams aansturen; een teamleider is optioneel.
- Overzicht **Alle teams**: open taken, wat op jou wacht, fouten, gemiste routines en verbruik per team.
- 15 optionele teamsjablonen (webshop, SEO en content, advertenties, klantcontact, operations, software, privé
  huishouden, geld, gezondheid, reizen, leren, leeg team). Je begint altijd leeg.
- Je OpenBot-team overzetten in één team, met eerst een voorbeeld, Baas als hoofdbot, alle routines uit, en een knop om
  het ongedaan te maken.

**Werk dat echt af is**
- Elke taak een *klaar als*. Een bot zet nooit zelf "klaar": er is bewijs nodig en een tweede blik met een frisse
  context; anders komt de taak op *te controleren*. Eerlijk *kon niet* met een reden.
- Eén takenbord (**Taken**), taken worden door één bot geclaimd, een bot die rondjes draait stopt zelf.
- Correcties van de eigenaar worden lessen; werkwijzen die vaak goed gaan worden een voorstel voor een skill.
- **Specialisten die zelf leren**: per bot een vakgebied en bronnen, een leerronde (staat uit tot jij hem aanzet), een
  kennisbank met bron en datum, *te controleren* bij tegenspraak, leerdoelen uit "weet ik niet", en een leerverslag.

**Gratis en zuinig**
- Een gratis reserveketen die standaard aanstaat: ander abonnement, gratis bronnen bij een andere aanbieder, en als
  laatste een lokaal model. Elke overstap staat in de chat.
- **Belangrijk** op taken en routines: zo'n taak gaat niet door op een zwakker model maar pauzeert met reden en
  hervattijd, en gaat vanzelf verder.
- Weekreserve: boven 85% van de Claude- of Codex-week gaat gewoon werk alvast naar gratis modellen.
- Gratis bronnen met een geteste catalogus (Kilo, Groq, OpenRouter, Cloudflare, Z.ai), labels *tools werken* en
  privacy, en eerlijke controle van antwoorden. Gemini CLI wordt niet meer aangeboden (gestopt op 18 juni 2026).
- Ongeveer 40% minder tokens per gesprek zonder dat de vraag of je vaste regels wegvallen.
- Lokale modellen gekozen voor jouw pc (past goed / werkt traag / te groot), met een toolproef en een waarschuwing als
  Ollama op de processor draait.

**In beeld**
- Een vaste **gebruiksbalk** onderin: Claude 5 uur en week, Codex, en per gratis bron of hij beschikbaar is.
- Een simpelere indeling: vijf vaste plekken, **Meer** is opgegaan in een overzichtelijke **Instellingen**, en
  expertpanelen staan achter **Geavanceerd tonen**. Een bot maken vraagt drie dingen.

**Geheugen**
- Zoeken op betekenis (met een lokaal zoekmodel via Ollama), PDF en Word in dossiers, "ja, doe maar" onthoudt het
  voorstel, en vaste veiligheidsregels blijven altijd geladen.

**Veilig en betrouwbaar**
- Standaard dicht: alleen bereikbaar op je eigen pc, sterkere wachtwoorden, privacylabel per bot, en **Wat verlaat je
  pc?** in gewone woorden. Sleutels komen nergens meer in logs of foutmeldingen.
- Routines tellen pas als geslaagd met bewijs; *verwacht om …, niet gedraaid* en een lijst *gemist terwijl je pc uit
  stond*.
- Een **Prullenbak** voor wat bots wissen of overschrijven, en een momentopname per run. **Alles stoppen** stopt echt
  alles wat TeamBot startte.
- Back-ups met één klik terugzetten, een back-up vóór elke update met een weg terug, en vaste motorversies met een
  zelftest die geen tegoed kost.
- Een veilige eigen skills-catalogus (69 skills, vastgezette versies, licentie per map, updates alleen als zichtbaar
  verschil, scripts uit tot jij ze vertrouwt) en vastgezette apps.

**Kanalen en spraak**
- Telegram als makkelijkste kanaal; WhatsApp voor bedrijven officieel, de QR-koppeling alleen na een waarschuwing.
  Een kanaal heet pas *verbonden* na een echte test van ontvangen en versturen.
- Klantmodus: de bot zegt dat hij AI is, zet een vraag door naar jou als hij het niet weet, verzint geen beleid, en
  alles over geld of beloftes wacht op jouw goedkeuring.
- Indrukken-om-te-praten op de pc, zien welke bot luistert en spreekt (ook in groepen), en geen echo meer.

**Telefoon en website**
- De iPhone-app via TestFlight: een toestemmingsscherm, eerlijke status per verbindingsstap en een koppeling die
  updates en netwerkwissels overleeft.
- Een nieuwe website met eerlijke prijzen (€ 0) en een pagina over veiligheid en privacy.

### Bekend en daarna
- Nog in aanbouw voor 0.4.1: zoeken op betekenis zonder Ollama (ingebouwd zoekmodel), feiten die zichzelf vernieuwen en
  een vaste omvang van het geheugen, lessen voor het hele team, en teamscheiding voor kanalen, skills en routines.
- Na 0.4: de telefoon overal bereikbaar zonder Tailscale of account, Mac en Linux, doorwerken als de pc uit staat.

## [0.3.0] — 2026-11-08

Alles sinds 0.2.0: drie fixrondes, acceptatierondes 4, 5 en 6 in de echte app met echte gratis AI, en de
pariteitspunten uit de vergelijking met OpenBot 0.65. Je data in `%APPDATA%\TeamBot` blijft bij het bijwerken staan. De
installer is nog niet ondertekend; zie `docs/RELEASE_CHECKLIST.md`.

### Toegevoegd

**Chat en bots**
- Geschiedenis wissen van een bot of een groep: de gesprekken en hun bijlagen gaan weg; de bot of groep,
  herinneringen, dossiers, routines, taken en werkmappen blijven. Vooraf staat precies wat weggaat en wat blijft.
- Pagina's die een bot maakte als tabbladen naast de chat, met **Groot openen** en **Citeren** (een stuk terug in je
  bericht).
- Antwoordstijl *Natuurlijk* of *Zakelijk* per bot, voor elke engine.
- Bijsturen van een API-engine binnen de lopende beurt; opnieuw proberen zonder dubbele bijwerkingen.
- Onder elk antwoord de naam van de verbinding; **Bronnen** uit het geheugen ook als het model ze zelf niet noemt.
- In de servermodus een gedeelde bot voor het team, met een pagina die alleen de eigenaar ziet.

**Gratis werken**
- Ollama als reserve, met één klik verder op een ander model als een limiet op is en één melding.
- TeamBot's eigen OpenCode 2.2.6 van GitHub met vastgezette SHA-256.
- *Probeer met Ollama* als het profiel maken op een limiet stuit; een eerste bot op een losse Ollama krijgt meteen een
  chatmodel.
- Elk verzoek aan Ollama past in het contextvenster: lange tool-uitvoer wordt ingekort, apps die de beurt niet nodig
  heeft vallen weg, en de vraag blijft altijd staan. Een melding onder het antwoord zegt het.

**Bestanden en oefenen**
- Een verplaatst of hernoemd bestand in de repetitie is één wijziging **verplaatst** (oud → nieuw), toe te passen of
  te verwerpen als geheel. Een verwijdering waarvan de inhoud alleen in een niet-toegepast nieuw bestand staat, wordt
  nooit alleen toegepast.
- Twee repetities naast elkaar vergelijken; versies van meerdere bots per bestand.
- Eén goedkeuring per schrijfactie in de teammap.

**Spraak**
- Lokale voorleesstemmen voor Portugees, Pools en Turks (permissieve licenties, vastgezet); Arabisch leest de
  systeemstem.
- Dicteren kiest het spraakmodel van de dicteertaal en zegt welk.
- Gedicteerde tekst en het teruggezette klembord komen niet in de klembordgeschiedenis (Win+V) of het cloudklembord.

**Geld, limieten en modellen**
- Bedragen in de notatie van de lezer, ook in opgeslagen berichten; een eigen prijs in **Modelgegevens**;
  modelgegevens voor de standaard van Claude Code en voor OpenAI-modellen.
- Het dagbudget wordt vóór elke modelaanroep bekeken; een beurt die de grens bereikt, stopt tussen twee stappen. De
  bot zegt **daglimiet bereikt**, wanneer hij weer werkt en waar je de limiet verhoogt; **Kosten** toont het gebruik
  van vandaag.
- Google Sheets in de catalogus (beperkt beschikbaar, zoals Gmail, Drive en Agenda).

**Installer en beveiliging**
- Bij het verwijderen vraagt de installer of je gegevens ook weg moeten: standaard *Nee*, nooit bij een update of
  stil verwijderen.
- De geheimenscan kijkt ook in `app.asar`.

**Documentatie**
- De handleiding is herschreven (20 hoofdstukken, gecontroleerd in de echte app, niet-geteste delen gemarkeerd), met
  een handleidingpagina op de website.

### Gewijzigd

- **Talen:** geen Nederlands meer in de andere talen (strengere controle over 77 pagina's); 157 gemiste en 323 nieuwe
  teksten vertaald in alle 10 talen; echte enkelvoud- en meervoudsvormen op ongeveer 140 plekken ("1 tool", "1 run",
  "elk uur"); maten, procenten, datums en tijden in de taal van de app. Een test bewaakt kale "{n} meervoud" en
  handgemaakte maten.
- **Stappen in gewone woorden:** geen interne id's of werkmappaden meer; "Voerde uit: …" voor opdrachten; één stap per
  TeamBot-tool bij Claude Code, Codex en OpenCode; tegenwoordige tijd zolang een kaart wacht.
- **Foutmeldingen:** een sjabloonfout van een lokaal model ("Dit model kan dit gesprek niet verwerken") en te veel
  tools voor het contextvenster worden eerlijk benoemd, niet meer als "overbelast" of "gesprek te lang".

### Opgelost

- OpenCode: na een weigering door TeamBot's eigen grenzen maakt de bot de rest af in een vervolgbeurt; een kaart
  voor een actie die OpenCode al had opgegeven wordt ingetrokken; de gratis limiet stopt de beurt in seconden.
- Schrijven in een alleen-lezen map of buiten de mappen wordt geweigerd vóór de goedkeuringskaart, met het volledige
  pad als hulp.
- Een groepsgesprek (spraak) in een groep zonder leider komt weer in de geschiedenis; het `/`- en `$`-menu werkt in
  groepschats; een nieuw webhook-kanaal volgt de naam van wie antwoordt.
- Een externe afzender zonder tools krijgt een eerlijk "dat kan ik hier niet" in plaats van een verzonnen antwoord; een
  spraakmemo komt bij het model aan als wat jij zei.
- Geen valse belofte van opnieuw proberen na een wissel; Claude-inlogcodes; samenvatten met een denkend model;
  kopiëren zonder klembordtoestemming; geen console-404 na het verwijderen van een kanaal of voor ontbrekende
  app-iconen.
- Poorten: `market-speed` hangt niet meer van de drukte op de pc af; `status:check` probeert een schermafdruk opnieuw
  bij een GPU-hapering.

### Beveiliging

- Dreigingsmodel: rijen voor het paginapaneel en Citeren, de geheimenscan in `app.asar`, dicteren buiten de
  klembordgeschiedenis en het importeren van teams.

## [0.2.0] — 2026-11-07

Alles sinds 0.1.0, de serverkern van 6 november. De Windows-installer is nog niet ondertekend en er is nog geen
openbare releasepagina; zie `docs/RELEASE_CHECKLIST.md` voor wat getest is en wat nog openstaat.

### Toegevoegd

**Uiterlijk en eerste start**
- Eigen botfiguren met stemmingen (rustig, aan het werk, wacht op jou, klaar, pauze, probleem), altijd met een korte
  tekst erbij; gezicht-editor; stijl *Glad* of *Vilt*.
- Monochroom ontwerp in licht en donker, bots centraal in de zijbalk, telefoonweergave zoals een chat-app, oranje
  app-icoon, link *Naar de inhoud*.
- Welkomstscherm met één knop: TeamBot laat zien welke AI er al op de pc staat en maakt de eerste bot. *Gratis
  starten* zet OpenCode met een gratis model klaar als er nog niets is.
- OpenBot-team overzetten: bots, skills, herinneringen, teammap en routines (die komen uitgeschakeld binnen); OpenBot
  zelf wordt niet aangeraakt.

**AI en engines**
- Claude Code, Codex en OpenCode krijgen alle TeamBot-tools via MCP per run: geheugen, samenwerken, eigen browser,
  bureaublad, skills, routines, bestanden en kanalen.
- TeamBot installeert zijn eigen kopie van Claude Code, Codex en OpenCode: per gebruiker, zonder installatiescripts,
  met controle van de npm-handtekening en de SHA-512 en een vastgezette versie. Inloggen start vanuit de app (Codex
  via een apparaatcode).
- Reservelijst tot 5 engines (ook CLI's), met één melding bij een wissel en de reserve in de kop van de chat.
- Per model: tools, afbeeldingen, contextvenster en prijs (of "onbekend"); denkniveaus per engine en model; het
  contextvenster van lokale modellen (Ollama, LM Studio, llama.cpp) is in te stellen.
- 35 API-aanbieders (24 clouddiensten, een eigen OpenAI-compatibel adres en 10 lokale servers) en 18 agent-CLI's naast
  Claude Code, Codex en OpenCode, plus een eigen ACP-agent.
- Toegangsniveaus *Alleen chat* en *Volledige toegang* naast alleen lezen, vraagt toestemming en automatisch.
- Engine-fouten in gewone taal: inloggen, limiet, netwerk, niet geïnstalleerd, onbekend model, overbelast.

**Bots en chat**
- Wachtrij en bijsturen terwijl een bot werkt; vertakken vanaf elk bericht; contextcompactie.
- Codeblokken en codebestanden met syntaxkleuren; een pdf of Word-bestand lezen is één stap (`read_document`).
- Zijpaneel met de bestanden die de bot in dit gesprek maakte of wijzigde; *Wat … zag en deed* per bot (bestanden,
  webpagina's, opdrachten, goedkeuringen).
- Formulieren en interactieve HTML-previews in de chat, linkvoorbeelden, schermafbeeldingen voor vision-modellen,
  bestandsvoorbeelden, downloads, slash-menu.

**Samenwerken en organisatie**
- Groepen met vier werkwijzen (lead, om de beurt, iedereen, vermelding), delegeren, broadcast, handoff, menselijke
  leden en een kostenledger.
- Bots vragen elkaar asynchroon dingen en worden gewekt met het antwoord, met grenzen per uur en per keten.
- Organisatie: teams en afdelingen met een chief of staff, functies en rapportagelijnen; een groep hoort bij een team
  en kent het organigram.
- Teams uit een sjabloon (Onderzoek en schrijven, Klantenservice, Softwareteam) en hele teams als pakket
  (`teambot.team/v1`): exporteren zonder gesprekken, geheugen of sleutels, met een voorbeeld vóór het importeren.
- Per groep een takenbord en gedeelde groepsbestanden; een chat-app kan aan een groep gekoppeld worden.

**Routines**
- Schema's (ook maandelijks: laatste werkdag, eerste maandag …), webhooks, feeds, mappen en chatberichten als trigger,
  ketens, wachten op de reset van een limiet, resultaat naar een kanaal, routines in de hoofdchat.
- Kalender per week en maand met geplande runs en de geschiedenis.
- `wait_for` ("laat me weten als …"): een bot wacht op een bestand, een bericht, een webhook of een tijdstip en gaat
  verder in hetzelfde gesprek.
- *Houd de pc wakker terwijl routines of taken lopen* (standaard uit, met een zichtbare melding).

**Geheugen**
- Geheugen dat zichzelf bijwerkt, met bron, versies, ongedaan maken en dossiers per project.
- Vergeten wist ook fysiek: `secure_delete`, de zoekindex en de WAL worden opgeschoond.

**Marktplaats, apps en pakketten**
- Skills uit 13 openbare GitHub-verzamelingen en skills.sh, apps uit het officiële MCP-register, met licentiecontrole.
- Icoontjes van apps komen via TeamBot zelf, niet rechtstreeks van de website van de maker.
- Delen op een gedeelde server gaat via een beoordeling door de eigenaar of een beheerder.
- Ondertekende pakketten met de SDK (`npm run pack:package`); beheerders kiezen alles, alleen ondertekend of alleen
  vertrouwde uitgevers.

**Computer en browser**
- Computer use op het eigen bureaublad (standaard uit) met niveaus per actie, per taak of volledig, harde blokkades,
  noodstop Ctrl+Alt+Esc, pauze bij muisbeweging, overnemen en live beeld.
- Eigen browser per bot met profielen, proxy en beeld-in-beeld; kluis voor bots met import uit Bitwarden en Chrome.
- Oefenronde naast de echte map: per bestand beide versies naast elkaar, toepassen of verwerpen.
- Eigen server via SSH en cloud-VM's bij Hetzner of DigitalOcean (ook GPU), met de kosten vooraf.

**Spraak**
- Lokaal en gratis: dicteren (ook in elk ander programma met een sneltoets, standaard uit), voorlezen in 7 talen dat
  na de eerste zin begint, en een live gesprek met onderbreken.
- Spraakberichten uit WhatsApp en Telegram (Ogg/Opus) worden lokaal omgezet in tekst.
- Groepsgesprek met spraak, vergadernotities, gespreksgeschiedenis; OpenAI Realtime als betaalde optie.

**Kanalen en telefoon**
- WhatsApp via een QR-code (praten vanuit "Bericht aan jezelf"), Telegram, Discord, Slack, e-mail, WhatsApp Cloud en
  webhooks; bots versturen bestanden op alle kanalen.
- Telefoon via Tailscale met één knop (https, alleen eigen apparaten), koppelen met een QR-code, push, concepten
  offline, app-vergrendeling, delen vanuit andere apps.

**Talen**
- De interface in 11 talen (Nederlands, Engels, Duits, Frans, Spaans, Italiaans, Portugees, Pools, Turks, Oekraïens
  en Arabisch van rechts naar links), met datums, getallen en meervouden per taal. Bots antwoorden in de taal van de
  gebruiker; server-, desktop- en telefoonteksten volgen de taal van de eigenaar.

**Eigen server, cloud en beheer**
- Docker self-host met uitnodigingen, rollen, ledenbeleid en budgetten; SSO (OpenID Connect) en SCIM.
- TeamBot Cloud (`cloud/`) en dedicated installaties (`deploy/dedicated/`) als gebouwde, maar nog niet in productie
  geteste onderdelen; SLA als concept (`docs/SLA.md`).

**Desktop, release en documentatie**
- Desktop-app (Electron) met ingebouwde server, systeemvak, badge op de taakbalk, zwevend statusvenster en
  automatisch bijwerken (melding, downloaden na een klik, installeren bij opnieuw starten).
- Hoofdsleutel in de sleutelkluis van het systeem: DPAPI op Windows, Keychain op macOS, libsecret/KWallet op Linux.
- Windows-installer (NSIS) met LICENSE, NOTICE, THIRD_PARTY_NOTICES.txt en de SBOM (`sbom.cdx.json`); licentiecheck,
  secret scan (`npm run secrets:check`) en build-provenance in de release-workflow.
- Productwebsite (`website/`) in het Nederlands en Engels, met echte schermafbeeldingen.

### Opgelost
- Prestaties: elk nieuw of bewerkt bericht doorzocht de hele zoekindex. Bij 50.000 berichten kostte één bericht
  ±11 ms en dat liep steeds verder op; een koppeltabel maakt het constant (±0,1 ms).
- De server meldde altijd versie 0.1.0; de versie komt nu uit `package.json`.
- Bureaubladbediening: het naar voren halen van een venster liet de eerste toets verdwijnen; klassieke
  Windows-knoppen en -tekstvakken verschenen als naamloze "Pane"; hun wachtwoordvelden werden niet herkend.
- Codex in *Vraagt toestemming* schrijft via een goedkeuringskaart in plaats van stil te mislukken; Claude Code in
  *Alleen chat* weet dat hij geen tools heeft; een stille routine laat geen technische tekst meer achter.
- CLI-fouten zonder terminalkleurcodes; modellen in woorden ("Opus 5.5" in plaats van de technische naam).

### Beveiliging
- Acties met impact vragen altijd om akkoord, ook bij een per-tool *Toestaan*.
- Claude Code-bots krijgen nooit de eigen plannings-, cloud-, berichten- en workflowtools van Claude Code.
- OpenCode (ACP) keurde in vraag-modus zelf bewerkingen goed (live gevonden); TeamBot laat elke bewerking, opdracht
  en webactie nu vragen, en een ACP-agent die iets wijzigt zonder te vragen wordt gestopt en geblokkeerd.
- Scripts van een niet-vertrouwde skill worden geweigerd voordat er een goedkeuringskaart komt.
- `web_fetch`, linkvoorbeelden, providers, spraak en SearXNG controleren elke redirect op privé-adressen (SSRF, met
  `net.BlockList`, ook IPv4-in-IPv6/NAT64).
- Klassieke Windows-wachtwoordvelden (`ES_PASSWORD`) worden herkend: een bot typt er nooit in.
- `web-push` (MPL-2.0) vervangen door een eigen implementatie.
- Beveiligingsreview (2026-11-06) verwerkt: een bot draait alleen in gesprekken van zijn eigen eigenaar; bijlagen
  alleen inline als ze veilig zijn; externe afbeeldingen en linkvoorbeelden pas na een klik; ledenbeleid op alle
  paden; berichten verwijderen alleen door de schrijver of de eigenaar; beperkte rechten voor telefoons.
- Geen sessietoken in URL's: links naar bestanden en streams zijn gesigneerd en kort geldig.

## [0.1.0] — 2026-11-06 (kern)
- Server-kern: auth, secrets, audit, runs, Broker, 20 API-providers, basistools, REST + WebSocket, tests.
