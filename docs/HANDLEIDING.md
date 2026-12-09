# TeamBot 5 — handleiding

Voor TeamBot 5.0 (alpha). Elk hoofdstuk gaat over iets wat je wilt doen. **Instellingen › Modellen** betekent
"klik op Instellingen en dan op het tabblad Modellen". Knoppen en keuzes staan vet en heten precies zo als in de app.

> **Dit is een alpha.** Alles in deze handleiding is gebouwd, heeft automatische tests en draait samen in één engine.
> Een paar onderdelen zijn nog niet met echte accounts of programma's geprobeerd, en nog weinig mensen hebben TeamBot 5
> gebruikt. Wat nog niet kan, staat in [hoofdstuk 18](#18-wat-nog-niet-kan).

<!-- inhoud -->
**Inhoud**

1. [Wat TeamBot is](#1-wat-teambot-is)
2. [Installeren](#2-installeren)
3. [De app en het systeemvak](#3-de-app-en-het-systeemvak)
4. [Het dashboard](#4-het-dashboard)
5. [Modellen kiezen](#5-modellen-kiezen)
6. [Je team: agents en de chef-staf](#6-je-team-agents-en-de-chef-staf)
7. [Taken en doelen](#7-taken-en-doelen)
8. [Beslissingen en tegenspraak](#8-beslissingen-en-tegenspraak)
9. [Wijzigingen: slim, niet druk](#9-wijzigingen-slim-niet-druk)
10. [Skills](#10-skills)
11. [Geheugen](#11-geheugen)
12. [Kennis en bijleren](#12-kennis-en-bijleren)
13. [Routines en automatisch werk](#13-routines-en-automatisch-werk)
14. [Browser, logins en je pc](#14-browser-logins-en-je-pc)
15. [Akkoorden en veiligheid](#15-akkoorden-en-veiligheid)
16. [Je telefoon en kanalen](#16-je-telefoon-en-kanalen)
17. [Waar staat je data?](#17-waar-staat-je-data)
18. [Wat nog niet kan](#18-wat-nog-niet-kan)
19. [Problemen oplossen](#19-problemen-oplossen)
<!-- /inhoud -->

## 1. Wat TeamBot is

TeamBot is een programma voor Windows waarmee een team van AI-agents op je eigen pc voor je werkt. Je praat met één
**chef-staf**. Die zet je vraag om in taken en verdeelt die over specialisten, zoals een SEO-agent, een
leads-agent of een agent voor je inbox. Elke taak wordt gecontroleerd voordat hij klaar heet, en je hoort alleen iets
als er een besluit of akkoord van jou nodig is.

Drie dingen maken TeamBot anders dan een gewone chat-app:

- **Het spreekt je tegen als de data iets anders zegt.** Bij belangrijke beslissingen kijkt een criticus op een
  model van een andere aanbieder mee ([hoofdstuk 8](#8-beslissingen-en-tegenspraak)).
- **Slim, niet druk.** Niets verandert zonder reden en bewijs, en elke wijziging wordt gemeten en zo nodig
  teruggedraaid ([hoofdstuk 9](#9-wijzigingen-slim-niet-druk)).
- **Skills worden aantoonbaar gebruikt.** Verplichte skills worden afgedwongen, en je ziet per run welke skills echt
  geladen zijn ([hoofdstuk 10](#10-skills)).

TeamBot draait helemaal op je eigen pc. Er is geen account en geen TeamBot-server. Je gebruikt je eigen
AI-abonnement, je eigen API-sleutels of modellen op je eigen pc.

## 2. Installeren

### Downloaden

Download `TeamBot-Setup-<versie>.exe` via de downloadpagina van de website of rechtstreeks van
[GitHub Releases](https://github.com/milronski-cmd/teambot/releases). Bij elke release staat ook `SHA256SUMS.txt`. Controleer je download in PowerShell:

```
Get-FileHash .\TeamBot-Setup-<versie>.exe -Algorithm SHA256
```

De uitkomst moet gelijk zijn aan de regel in `SHA256SUMS.txt`. Is hij anders, voer het bestand dan niet uit.

### Installeren

1. Open het bestand. De installer is nog niet ondertekend, dus Windows toont *Windows heeft uw pc beschermd*. Klik op
   *Meer informatie* en dan op *Toch uitvoeren*.
2. TeamBot installeert zich alleen voor jou, zonder beheerdersrechten, in `%LOCALAPPDATA%\Programs\teambot-5`. In het
   Startmenu staat de snelkoppeling **TeamBot 5**.
3. TeamBot start en verschijnt in het systeemvak. Het dashboard gaat open.

TeamBot 5 draait naast TeamBot 4: andere map, andere snelkoppeling, andere gegevensmap. Ze delen niets.

### Wat je nodig hebt

- Windows 10 of 11, 64-bit (getest op Windows 11).
- Edge of Chrome voor de browsers van je agents. Edge zit in Windows.
- Een AI: je Claude Code- of Codex-abonnement, een API-sleutel, of een lokaal model ([hoofdstuk 5](#5-modellen-kiezen)).

### Bijwerken en verwijderen

- **Bijwerken:** download de nieuwe installer en voer hem uit. Je gegevens blijven staan. Vanzelf bijwerken komt pas
  als de installer ondertekend is.
- **Verwijderen:** Windows-instellingen › Apps › **TeamBot 5**. Je gegevens in `%USERPROFILE%\.teambot` blijven staan
  tot je die map zelf verwijdert.

## 3. De app en het systeemvak

TeamBot bestaat uit twee delen: de **engine**, die het werk doet, en de **app** met het dashboard. Sluit je het
venster, dan verdwijnt alleen het venster: je agents werken door, en TeamBot blijft in het systeemvak.

### Het systeemvak

Het icoon in het systeemvak heeft een kleur per toestand: uit, rustig, aan het werk, wacht op jou, kijkt mee of bedient
je pc, of een fout. Beweeg erover voor één regel uitleg. Met de rechtermuisknop:

| Keuze | Wat het doet |
|---|---|
| **Dashboard openen** | Opent het venster weer. |
| **Alle agents stoppen** | Stopt alle lopende taken en pauzeert de rest. |
| **Engine opnieuw starten** | Start de engine opnieuw, bijvoorbeeld na een fout. |
| **Starten bij aanmelden** | TeamBot start vanzelf als je inlogt (standaard aan). |
| **Logboekmap openen** | Opent de map met `engine.log` en `desktop.log`. |
| **TeamBot afsluiten** | Sluit de app af. Draait de engine in de app zelf, dan stoppen ook je agents. |

### De noodstop

**Ctrl+Alt+Pause** stopt overal en altijd alle agents, ook als het venster dicht is. Je kunt de toets wijzigen in
**Instellingen › Algemeen › Noodstop pc-besturing**. Lukt het niet om de toets in te stellen (een ander programma
gebruikt hem al), dan zegt TeamBot dat met een melding; stoppen kan dan via het systeemvak.

Bedient een agent je pc, dan staat er bovenaan je scherm een smalle **rode balk** met de naam van de agent en een
knop **Stop**.

### Meldingen

Windows-meldingen krijg je alleen als iets op jou wacht, zoals een akkoord of een vraag, of bij een belangrijke
wijziging. Staat het dashboard vooraan,
dan krijg je geen melding (behalve bij iets urgents). Komen er veel tegelijk, dan krijg je één samenvatting.

## 4. Het dashboard

Links staat het menu, in vier groepen: wat je dagelijks gebruikt, **Werk**, **Team en kennis** en **Beheer**. Bovenin
staat **Zoeken of vragen** (ook met **Ctrl+K**): typ een vraag voor je chef-staf, start een taak of ga naar een agent
of scherm.

| Scherm | Wat je er ziet en doet |
|---|---|
| **Vandaag** | Eerst wat op jou wacht, dan de resultaten van vandaag met hun bewijs, dan wat het team nu doet en je doelen. Bovenaan in één regel: hoeveel er wacht, wie er werkt en de kosten van vandaag. |
| **Inbox** | Alles wat jouw akkoord of antwoord nodig heeft: goedkeuringen, vragen en leervoorstellen. |
| **Chat** | Gesprekken met je chef-staf of een andere agent. **Nieuw gesprek** begint een nieuw onderwerp. |
| **Taken** | Elke taak stap voor stap, in gewone zinnen, met skills, tools, akkoorden en bewijs. Het tabblad **Alle runs** toont ook runs zonder taak. |
| **Beslissingen** | Voorstellen met tegenspraak, en op het tabblad **Wijzigingen** alles wat er veranderd is en de meting. |
| **Doelen** | Je doelen met hun cijfers, het verloop en wie eigenaar is. **Nieuw doel** maakt er een bij. |
| **Routines** | Wat vanzelf gebeurt, in een weekoverzicht. **Nieuwe routine** maakt er een bij. Systeemroutines (onderhoud door TeamBot zelf) staan apart. |
| **Team** | Je agents als **Organogram**, **Lijst** of per team, met wat ze nu doen en welk model ze gebruiken. **Nieuwe agent** maakt er een bij. |
| **Geheugen** | Wat je team weet, met bron, en een logboek van wijzigingen. |
| **Skills & kennis** | Wat je team kan, hoe goed het werkt, de kennis die het verzamelt en wat het deze week leerde. |
| **Computers** | De computers van de agents en wie jouw pc bedient. |
| **Logins** | De accounts waarmee je agents werken, en of ze nog in orde zijn. |
| **Instellingen** | Taal, thema en meldingen (**Algemeen**), **Modellen**, **Apparaten**, **Kanalen**, **MCP-servers**, **Beveiliging** en **Kwaliteit** (de uitslag van de meetset). |

Taal (Nederlands of Engels) en thema (licht, donker of systeem) kies je onder **Instellingen › Algemeen**, of met de
knoppen onderaan het menu. Het dashboard werkt ook op een smal scherm.

## 5. Modellen kiezen

TeamBot werkt met drie soorten modellen, die je kunt mengen:

- **Je abonnement via een CLI.** Heb je Claude Code of Codex geïnstalleerd en ben je daar ingelogd, dan gebruikt
  TeamBot die login. Het werk telt mee in de limieten van je abonnement. Andere agents die het Agent Client Protocol
  (ACP) spreken, zoals Gemini CLI, werken op dezelfde manier.
- **Een API-sleutel.** Anthropic, OpenAI, Google, xAI, OpenRouter of een andere dienst die OpenAI-compatibel is. Plak
  de sleutel onder **Instellingen › Modellen** bij de aanbieder en klik op **Opslaan**. De sleutel gaat versleuteld de
  kluis in en wordt nooit meer getoond.
- **Lokaal.** Ollama, LM Studio of llama.cpp op je eigen pc. Er gaat niets naar buiten en het kost niets, maar je hebt
  een snelle pc nodig.

Onder **Instellingen › Modellen** zie je per aanbieder of hij beschikbaar is, en bij abonnementen hoeveel van je
limiet al gebruikt is.

### Welk model voor welk werk

TeamBot kiest per soort werk een model: **Plannen**, **Uitvoeren**, **Tegenspraak**, **Eenvoudig werk**, **Lokaal**,
**Zoekindex** en **Beeld**. Elk heeft een eerste keus en reserves. Is een model even niet bereikbaar of zit je aan je
limiet, dan gaat TeamBot naar de volgende reserve.

- Belangrijk werk **pauzeert** liever dan dat het op een zwakker model doorgaat. Je ziet waarom en wanneer het verder
  gaat.
- Achtergrondwerk leent nooit het dure model.
- Voor **Tegenspraak** is een model van een *andere* aanbieder nodig dan voor plannen en uitvoeren
  ([hoofdstuk 8](#8-beslissingen-en-tegenspraak)).

In deze alpha zie je de keuzes onder **Instellingen › Modellen › Welk model voor welk werk**, maar aanpassen kan nog
niet in het dashboard.

### Kosten en budgetten

TeamBot rekent de kosten per run uit met een meegeleverde prijstabel. Lokale modellen kosten niets. Je stelt een
budget per agent in (**Team** › agent › **Budget per dag ($)**); daarnaast kan er een budget per team, per dag en
per maand zijn. Werk via je abonnement (Claude Code, Codex) kost TeamBot $ 0; begrens zo'n agent met **Tokens per
dag** of **CLI-beurten per dag**. **Vandaag** toont de tokens en het deel via je abonnement. Bij de grens pauzeert het
werk en krijg je een melding.

### Het zoekmodel

Voor skills en het geheugen gebruikt TeamBot een klein zoekmodel dat op je eigen pc draait. Het moet één keer van
Hugging Face (huggingface.co) worden gedownload, ongeveer 130 MB, en staat daarna in `%USERPROFILE%\.teambot\models`.
Dat downloaden staat standaard **uit**: Hugging Face is geen AI-aanbieder die jij gekozen hebt. Zet het aan onder
**Instellingen › Modellen › Lokaal zoekmodel › Zoekmodel downloaden toestaan**. Daar zie je ook of het model er al
is, hoe ver de download is en waarom hij mislukte. Er gaat alleen een verzoek om de modelbestanden naartoe, geen
gegevens van jou, en je hoeft TeamBot niet opnieuw te starten. Zonder het model zoeken skills en geheugen op
trefwoorden: dat werkt meteen, maar vindt minder (een Nederlandse vraag vindt dan bijvoorbeeld geen Engelse skill).

## 6. Je team: agents en de chef-staf

Elk team begint met een **chef-staf**: je vaste aanspreekpunt, dat het werk verdeelt. Daaronder komen
specialisten.

### Een agent toevoegen

Klik op **Team** › **Nieuwe agent**. Je hebt twee manieren:

- **Beschrijf wat de agent moet doen**, in een paar zinnen. Bijvoorbeeld: *Houdt elke week de reviews van mijn
  webshops bij en meldt negatieve reviews meteen.* Klik op **Maak voorstel**. TeamBot maakt een voorstel met naam,
  rol en rechten; jij controleert het en klikt op **Agent aanmaken**.
- **Begin met een sjabloon**: SEO, leads, content, agenda, inbox, onderzoek, financiën of developer.

Een agent die TeamBot voor je opstelt, krijgt hooguit zelfstandigheid 2, rapporteert aan je chef-staf en mag
niemand buiten je team berichten. Controleer het voorstel voordat je op **Agent aanmaken** klikt.

### Wat een agent mag

Klik in **Team** op een agent en kies het tabblad **Profiel**.

- **Zelfstandigheid**:
  - **0 · Alleen advies**: doet voorstellen, voert niets uit.
  - **1 · Vraagt eerst**: leest en zoekt zelf, vraagt akkoord voor elke wijziging.
  - **2 · Zelfstandig binnen grenzen**: doet routinewerk zelf, vraagt akkoord voor geld, publiceren en
    onomkeerbare stappen.
  - **3 · Volledig zelfstandig**: handelt zelf binnen het budget; jij krijgt achteraf een overzicht.
- **Wat mag deze agent?** Per soort actie (**Lezen**, **Wijzigen**, **Publiceren**, **Geld uitgeven**,
  **Mensen berichten**, **Systeem aanpassen**): **Mag**, **Vraagt eerst** of **Nooit**. **Nooit** wint altijd.
- **Toegang tot je pc**: **Geen**, **Alleen kijken**, **Bedienen na akkoord** of **Volledig**
  ([hoofdstuk 14](#14-browser-logins-en-je-pc)).
- **Model**, **Reserve** en **Criticus**, **Rapporteert aan** en **Budget per dag ($)**.

Een agent is een gewoon tekstbestand (`<naam>.agent.md`) in `%USERPROFILE%\.teambot\agents`.

## 7. Taken en doelen

### Iets vragen

Typ in **Chat** of met **Ctrl+K** wat je wilt. Je chef-staf doet altijd dezelfde stappen: **Begrijpen**,
**Uitzoeken**, **Plannen**, **Verdelen**, **Controleren** en **Melden**.

- Elke taak krijgt **één eigenaar**. Grote taken worden opgedeeld in deeltaken.
- Elke taak heeft een **Klaar als** en **Vereist bewijs**. Pas als het bewijs er is, heet de taak klaar.
- Ontbreekt het bewijs, dan volgt één herkansing. Lukt het dan nog niet, dan wordt de uitkomst **Deels** en zie je
  wat er ontbreekt.
- Loopt een agent vast, dan probeert hij het opnieuw, dan anders, dan vraagt hij een collega, en pas daarna jou.

Mogelijke uitkomsten: **Gelukt**, **Niets nodig**, **Deels**, **Mislukt** of **Beslissing nodig**. *Niets nodig* is
een goede uitkomst: niet elke vraag vraagt om actie.

### Taken terugkijken

Onder **Taken** zie je elke taak met zijn status. Klik op een taak voor de stappen, **Klaar als**, het bewijs, de
deeltaken en **Terugkijken**: per stap welk model, welke skill, welke tool en welk akkoord. Bij **Skills gebruikt**
staat *(uit de trace, niet zelf gemeld)*: dat is wat de engine heeft gezien, niet wat de agent zegt.

Een lopende taak kun je **Pauzeren**, **Hervatten** of **Annuleren**. Met **Bijsturen** geef je een lopende run een
extra instructie; de agent neemt die mee in de volgende stap.

### Doelen

Een doel is iets wat je wilt bereiken, met een cijfer dat je kunt meten: *50 leads per maand*, *top-10 voor het
hoofdzoekwoord van elke site*. Klik onder **Doelen** op **Nieuw doel**. Geef het doel een **Eigenaar** en een of meer
**Meetbare doelen (KPI's)**, elk met een **Doelwaarde**, **Eenheid**, **Richting** en **Hoe gemeten**. Onder **Doelen**
zie je daarna het verloop sinds de start.

Doelen worden regelmatig gecontroleerd. Ligt een doel op schema, dan kost die controle geen modelaanroep; pas als het
achterloopt, komt er een taak.

## 8. Beslissingen en tegenspraak

Bij beslissingen over **geld**, **reputatie**, **strategie**, iets **openbaars** of iets **onomkeerbaars** gaat een
voorstel eerst langs de beslis-raad.

1. **Bewijs eerst.** Een voorstel zonder data wordt niet in behandeling genomen.
2. **Een criticus op een ander model.** De criticus draait op een model van een andere aanbieder dan de agent die het
   voorstel deed. Hij kijkt naar aannames, ontbrekende data en de vraag *is niets doen beter?*
3. **Het besluit.** Je ziet onder **Beslissingen** het advies, de **Zekerheid**, de **Onderbouwing**, de **Opties**
   (met voor en tegen, en altijd **Niets doen**), de **Tegenspraak** en wat we nog niet weten.

Is jouw eigen idee zwakker dan het alternatief, dan staat er **Spreekt je tegen**, met **Jouw idee:** en **Advies:**
onder elkaar. Een afwijkende mening van de criticus blijft zichtbaar. Jij beslist: **Goedkeuren** of **Afwijzen**.

Is er maar één aanbieder ingesteld, dan zegt TeamBot dat de criticus op hetzelfde soort model draait. Je krijgt dan
een waarschuwing en beslist altijd zelf.

## 9. Wijzigingen: slim, niet druk

TeamBot verandert niets aan je sites, advertenties, prijzen, e-mailcampagnes of instellingen zonder reden. Elke
wijziging komt in het wijzigingslogboek (**Beslissingen › Wijzigingen**) met:

- het **probleem** en het **bewijs**;
- het **verwachte** effect en de **meting** die het moet laten zien;
- een **plan om terug te draaien**;
- een datum waarop gemeten wordt (**Meten op**).

Daarna gebeurt dit:

1. Een criticus van een andere aanbieder toetst of de wijziging nodig is.
2. Na de wijziging geldt een **afkoelperiode** per soort wijziging (**Niet opnieuw aanpassen tot**). Een nieuwe
   wijziging aan hetzelfde onderdeel wordt in die tijd afgewezen, met de reden erbij.
3. Op de meetdatum wordt gemeten: **Beter** blijft (**Behouden**); **Geen effect** of **Slechter** wordt
   **Teruggedraaid**. Is het **Onduidelijk**, dan zie je dat ook.
4. Wat het opleverde, komt als les in het geheugen (**Geleerd:**).

Routines die niets vinden, blijven stil: in de samenvatting staat dan één regel onder **Rustig gehouden**.

## 10. Skills

Een skill is een map met een `SKILL.md`: instructies en zo nodig scripts voor één soort werk. TeamBot gebruikt het
gangbare Agent Skills-formaat. Ingebouwd zijn **SEO-audit**, **Zoekwoordonderzoek**, **Domeinkeuze** en
**Weekrapport**.

### Hoe TeamBot skills gebruikt

- Een skill kan **verplicht** zijn voor een soort taak (**Verplicht bij:**). De engine laadt hem dan vóór de eerste
  modelaanroep. Zonder die skill begint de taak niet.
- Daarnaast kiest TeamBot per taak een paar passende skills, ook als je vraag in een andere taal is.
- Welke skills echt geladen zijn, komt uit de trace van de run ([hoofdstuk 7](#7-taken-en-doelen)).

Onder **Skills & kennis › Skills** zie je per skill de bron, het slagingspercentage, het aantal runs en meldingen
van agents.

### Nieuwe versies

Een nieuwe versie van een skill gaat eerst **Proefdraaien** op de helft van de runs. Is hij even goed of beter, dan
wordt hij de vaste versie; met **In gebruik nemen** doe je dat zelf. Gaat het daarna slechter, dan gaat hij vanzelf
terug. Elke versie blijft bewaard; met **Vorige versie** zet je zelf de vorige terug.

Een skill die je **Vastzet**, verandert niemand meer, ook TeamBot zelf niet.

### Een skill installeren

Klik op **Skill installeren** en kies de **Bron**: GitHub, een adres (URL) of een bestand. Een adres kan ook een
pagina van skills.sh of ClawHub zijn, of een zip-bestand. Bij **Bestand** typ je het pad van een map, een zip-bestand
of een `.md`-bestand op je pc. Een skill van GitHub of skills.sh wordt vastgezet op één commit, een skill van ClawHub op
één versie, zodat hij niet ongemerkt verandert. Klik op **Scannen en installeren**.

Elke skill wordt eerst gescand op gevaarlijke opdrachten, data die naar buiten gaat, verborgen code, netwerktoegang,
geheimen en prompt-injectie:

- **Geen problemen gevonden**: de skill wordt geïnstalleerd.
- **Let op**: de skill komt in **Quarantaine** tot jij de bevindingen hebt bekeken.
- **Geblokkeerd**: de skill wordt niet geïnstalleerd.

## 11. Geheugen

Je profiel en het kerngeheugen van je team staan in gewone Markdown-bestanden in `%USERPROFILE%\.teambot\memory`
(`USER.md` en `MEMORY.md`, en per team en per agent een eigen `MEMORY.md`). Je kunt ze zelf aanpassen; jouw
aanpassing gaat altijd voor. Losse feiten, gebeurtenissen en lessen staan in de database.

- Bij elk feit staan de **bron**, de datum en de **Zekerheid**. Vraag gerust *waarom weet je dit?*
- **Doorzoeken** werkt op woorden en op betekenis, in het Nederlands en het Engels.
- **Bewerken** past een feit aan. **Vergeten** verwijdert het echt, en het wordt niet opnieuw geleerd.
- Het tabblad **Wijzigingen** toont elke wijziging; met **Ongedaan maken** draai je hem terug, ook een hele nacht in
  één keer.

's Nachts ruimt het geheugen op: dubbele feiten worden samengevoegd, nieuwere informatie wint, en wat lang niet
gebruikt is, vervaagt na 180 dagen. Corrigeer je een agent, dan wordt dat een les voor de volgende keer.

## 12. Kennis en bijleren

Je team kan bronnen over je vak volgen: RSS-feeds, fora, nieuwsbrieven, Reddit, GitHub, Hacker News, webpagina's,
Google-updates en YouTube-kanalen (titels en beschrijvingen). Onder **Skills & kennis › Kennis** staat bij elk stuk
kennis een label: **Officieel**, **Community**, **Niet geverifieerd** of **Eigen resultaat**.

Na een taak kijkt een agent terug op zijn werk. Dat levert hooguit drie **leervoorstellen** op, elk met een citaat uit
het werk. Ze verschijnen in je **Inbox**; jij kiest **Overnemen** of **Afwijzen**. Een week zonder iets nieuws is
normaal: je team leert alleen als er iets te leren valt.

Zie je zelf iets interessants, plak de link dan onder **Skills & kennis › Kennis** en klik op **Beoordelen**. Een
agent zegt of het iets toevoegt en doet zo nodig een voorstel. Bronnen volgen stel je daar ook in, met **Bron
toevoegen**.

## 13. Routines en automatisch werk

Een routine is werk dat vanzelf gebeurt. Onder **Routines** zie je ze in een weekoverzicht.

Een routine kan starten:

- op een tijd: elke dag, elke werkdag, elke week, elke zoveel minuten of uur, of één keer;
- bij een gebeurtenis: een webhook, een nieuw bericht in een feed, een pagina die verandert, een e-mail, een nieuw
  bestand in een map, of een gebeurtenis in een gekoppelde app;
- bij een **doelcontrole**.

Per routine:

- **Aan**: de routine draait.
- **Alleen melden als er iets is**: niets gevonden betekent geen melding, alleen een regel in de samenvatting.
- **Pc wekken**: TeamBot zet een Windows-wektaak, zodat je pc uit de slaapstand komt voor deze routine.
- **Gemist?**: wat er gebeurt als de pc uit stond: **Overslaan**, **Eén keer inhalen** of **Alles inhalen**.

Klik op **Nieuwe routine** om er een te maken: kies de **Agent**, schrijf de **Opdracht** en kies **Wanneer**. Met het
potlood en de prullenbak bij een routine wijzig of verwijder je hem. Routines die starten bij een e-mail, een nieuw bestand in een map
of een gebeurtenis in een gekoppelde app kun je in het dashboard nog niet maken.

Het werk staat in een wachtrij die een herstart van je pc overleeft.

## 14. Browser, logins en je pc

### Een eigen browser per agent

Elke agent werkt in zijn eigen browserprofiel van Edge of Chrome, los van jouw browser. Je kunt live meekijken met wat
een agent doet.

### Logins

Onder **Logins** staan de accounts waarmee je agents werken. Wachtwoorden en sleutels toont TeamBot nooit.

1. Klik bij een account op **Inloggen** en dan op **Open inlogscherm**.
2. Er opent een afgeschermde browser. Log daar zelf in, eventueel met je tweestapscode.
3. TeamBot bewaart alleen de sessie. Agents die bij dit account mogen, gebruiken die sessie.

Google-diensten (Search Console, Analytics, Gmail) gaan altijd via OAuth, nooit via cookies. Per login zie je wie
hem mag gebruiken en hoeveel agents tegelijk (**Eén tegelijk**, **Tegelijk** of een maximum). Is een sessie verlopen,
dan staat er **Inloggen nodig** of **2FA nodig**.

### Je pc laten bedienen

Per agent stel je onder **Team** › agent › **Toegang tot je pc** in:

- **Geen**: de agent komt niet aan je pc.
- **Alleen kijken**: de agent mag je scherm bekijken.
- **Bedienen na akkoord**: de agent vraagt per keer toestemming.
- **Volledig**: de agent mag je pc bedienen.

Er bedient altijd maar één agent tegelijk je pc, en alleen als jij een tijdje niets doet. Bovenaan je scherm staat
dan een rode balk met **Stop**; **Ctrl+Alt+Pause** stopt ook. Dit onderdeel is nog niet op een echte pc getest.

## 15. Akkoorden en veiligheid

### Akkoord geven

Vraagt een agent om akkoord, dan staat dat in je **Inbox** en op **Vandaag**, en krijg je een melding. Je ziet wat
de agent wil doen en waarom. Kies bij **Geldt voor**:

- **Alleen deze keer**;
- **Deze hele taak**;
- **Altijd voor** deze agent.

Klik dan op **Goedkeuren** of **Afwijzen**. Een vraag die 24 uur blijft liggen, verloopt. Wijs je iets af, dan vraagt
de agent precies hetzelfde niet binnen 24 uur opnieuw.

### De regel van twee

Heeft een taak onbetrouwbare invoer gelezen (bijvoorbeeld een webpagina of een mail van een onbekende) én gevoelige
gegevens gezien (alles achter een login), dan vraagt elke actie die naar buiten gaat om akkoord, ook als de agent
dat normaal zelf mag. Een akkoord **Altijd voor** deze agent geldt dan niet.

### De kluis

API-sleutels, tokens en wachtwoorden staan in een kluis in `%USERPROFILE%\.teambot\vault`, versleuteld met
AES-256-GCM. De hoofdsleutel is beschermd door Windows (DPAPI), zodat alleen jouw Windows-account hem kan openen.
Agents zien nooit een geheim, en hun uitvoer wordt nagekeken op geheimen voordat jij of een kanaal hem ziet.

### Het logboek

Elke gevoelige actie komt in een logboek waarin elke regel verwijst naar de vorige. Onder **Instellingen ›
Beveiliging** staat of het logboek **aaneengesloten** is. Staat er *onderbroken bij regel …*, dan is er iets in
aangepast.

### Budgetten en noodstop

Budgetten per agent, team, dag en maand pauzeren het werk bij de grens ([hoofdstuk 5](#5-modellen-kiezen)).
**Ctrl+Alt+Pause** of **Alle agents stoppen** in het systeemvak stopt alles ([hoofdstuk 3](#3-de-app-en-het-systeemvak)).

## 16. Je telefoon en kanalen

### Een telefoon koppelen

De iPhone-app staat op TestFlight. Er is geen Android-app.

1. Ga naar **Instellingen › Apparaten** en zet onder **Netwerktoegang** de schakelaar **Bereikbaar voor je iPhone**
   aan. TeamBot luistert dan ook op het adres van je pc in je thuisnetwerk en op Tailscale. Alleen gekoppelde
   apparaten komen erin, en instellingen wijzigen kan alleen op je pc zelf. De eerste keer vraagt Windows of TeamBot
   je netwerk mag gebruiken: kies alleen **Privénetwerken**.
2. Klik op **Koppelcode maken**.
3. Scan de QR-code met de TeamBot-app, of typ de code van 8 tekens. De code is 5 minuten geldig.
4. Je telefoon staat daarna onder **Gekoppelde apparaten**. **Ontkoppelen** haalt hem er weer af.

Van buiten je thuisnetwerk bereikt de app je pc alleen via Tailscale, op je pc én je iPhone. Een eigen tunnel heeft
TeamBot niet.

Pushmeldingen naar de iPhone-app gaan via Apple. Daarvoor vul je onder **Instellingen › Apparaten › Pushmeldingen op
je iPhone** een sleutel van Apple in: Key ID, Team ID, de bundle-id van de app en het `.p8`-bestand, die je maakt op
developer.apple.com. Met **Testmelding sturen** kijk je of het werkt.

### Meldingen

Onder **Instellingen › Algemeen** zet je **Meldingen op je telefoon** aan of uit en stel je **Stille uren** in, zoals
`22:00-07:30`. Urgente zaken komen ook in stille uren door. Zit je achter je pc, dan krijg je alleen een melding op je
pc; ben je weg, dan op je telefoon en via Telegram. Eén keer per dag komt er een samenvatting.

### Telegram

Via Telegram chat je met je chef-staf en geef je akkoord met knoppen (alleen voor deze keer; *altijd* kan
bewust niet via een kanaal). Spraakberichten en foto's gaan mee als bijlage. Wie TeamBot niet kent, moet eerst
koppelen met een code; berichten van onbekenden worden niet doorgegeven.

Zo koppel je Telegram: maak met BotFather een bot en zet het token onder **Logins** in een login met dienst
`telegram`. Kies die login onder **Instellingen › Kanalen** bij **Bot-token (login)** en zet **Telegram aan**. Met
**Afzender koppelen** krijg je een code die je zelf naar de bot stuurt.

### E-mail

E-mail werkt als kanaal voor afzenders die je hebt gekoppeld, en alleen als hun mail de DMARC-controle haalt.
Akkoord geven per mail kan bewust niet. Je stelt het in onder **Instellingen › Kanalen**: het adres van de agents,
de SMTP-server en, om ook mail te ontvangen, de IMAP-server, elk met een login met wachtwoord.

### Koppelingen via MCP

Via MCP (Model Context Protocol) krijgen je agents extra tools, zoals een koppeling met je CMS of je boekhouding.
Voeg een server toe onder **Instellingen › MCP-servers › Server toevoegen**: een programma (stdio) dat TeamBot zelf
start, of een HTTP-server die al ergens draait. Vraagt de server om in te loggen, klik dan op **Inloggen**. Elke tool
gaat door dezelfde poort als de eigen tools: rechten, akkoorden en het logboek gelden ook hier. Geheimen van een
server gaan de kluis in, en een server die hapert, houdt de rest niet op.

## 17. Waar staat je data?

Alles staat in `%USERPROFILE%\.teambot` (een andere map kan met de omgevingsvariabele `TEAMBOT_HOME`):

| Map of bestand | Wat erin staat |
|---|---|
| `teambot.db` | De database: taken, runs, beslissingen, wijzigingen, instellingen en het logboek. |
| `agents` | Je agents, als `<naam>.agent.md`. |
| `skills` | Geïnstalleerde skills en hun versies. |
| `memory` | Je profiel en het kerngeheugen, als Markdown. |
| `vault` | De kluis met versleutelde geheimen. |
| `computers` | De browserprofielen van je agents. |
| `models` | Het lokale zoekmodel. |
| `logs` | `engine.log` en `desktop.log`. |

Er is geen TeamBot-server en geen telemetrie. Wat er wel naar buiten gaat: wat een agent aan je AI-aanbieder vraagt
(niets bij een lokaal model), wat een agent op internet doet, berichten via je kanalen, pushmeldingen en, alleen als
je het aanzet, één keer de download van het zoekmodel van Hugging Face (zonder gegevens van jou). Meer op de
pagina *Veiligheid* van de website.

## 18. Wat nog niet kan

Stand van versie 5.0 (alpha):

- **Telefoon.** Geen Android-app. Van buiten je thuisnetwerk werkt de iPhone-app alleen via Tailscale; een eigen
  tunnel is er niet. Pushmeldingen naar de iPhone vragen een sleutel van Apple die je zelf instelt
  ([hoofdstuk 16](#16-je-telefoon-en-kanalen)). Pushmeldingen naar je browser (Web Push) zitten nog niet in de app.
- **Kanalen.** Geen WhatsApp, Discord, Slack of Signal. Spraakberichten worden nog niet uitgeschreven. Telegram en
  e-mail zijn alleen met nagebootste diensten getest, nog niet met echte accounts.
- **Dashboard.** Welk model voor welk werk zie je wel, maar kies je nog niet. Routines die starten bij een e-mail, een
  nieuw bestand in een map of een gebeurtenis in een gekoppelde app maak je nog niet in het dashboard. Je chef-staf
  kan nog geen doelen of routines voor je aanmaken; dat doe je zelf onder **Doelen** en **Routines**.
- **Browser en pc.** Meekijken kan, overnemen nog niet. Wachtwoorden en 2FA laten invullen kan niet. Containers
  (Podman of Docker) en het bedienen van je pc zijn nog niet op een echte pc getest.
- **CLI's en modellen.** Claude Code is getest met een echt abonnement, op het kleinste model (Haiku). Codex en andere
  CLI's (ACP) zijn alleen met nagebootste programma's getest. De meetset (46 scenario's) draait nog niet met echte
  modellen.
- **Skills.** Installeren uit LobeHub kan niet. Installeren uit skills.sh en ClawHub is alleen met nagebootste
  antwoorden getest. Het verschil tussen twee versies zien en een oudere versie dan de vorige terugzetten kan nog niet
  in het dashboard.
- **Team.** Een ideeënlijst met eigen initiatief, teammappen en een versiegeschiedenis van agents in het dashboard
  ontbreken nog.
- **MCP.** MCP Apps en de resources en prompts van MCP-servers worden nog niet ondersteund. Bestaande servers uit
  Claude Code, Claude Desktop of Cursor overnemen kan nog niet vanuit de app; voeg ze zelf toe.
- **Installatie.** De installer is niet ondertekend en werkt niet vanzelf bij. Alleen Windows.
- **Overstappen.** Je gegevens uit TeamBot 4 importeren komt later.

## 19. Problemen oplossen

**Windows zegt "Windows heeft uw pc beschermd".**
De installer is nog niet ondertekend. Controleer de SHA-256 ([hoofdstuk 2](#2-installeren)), klik dan op *Meer
informatie* en *Toch uitvoeren*.

**Het venster zegt "De Engine draait niet".**
Klik op **Opnieuw proberen**, of kies **Engine opnieuw starten** in het systeemvak. Helpt dat niet, kies dan
**Logboekmap openen** en kijk in `engine.log`; de laatste regels zeggen meestal wat er mis is.

**Een scherm zegt dat iets niet geladen kon worden.**
Klik op **Opnieuw proberen**. Blijft de melding staan, kies dan **Logboekmap openen** in het systeemvak en kijk in
`engine.log`.

**De stopsneltoets werkt niet.**
Een ander programma gebruikt Ctrl+Alt+Pause waarschijnlijk al. TeamBot meldt dat. Kies een andere toets onder
**Instellingen › Algemeen › Noodstop pc-besturing**, of stop via het systeemvak.

**Een agent gebruikt het verkeerde model of pauzeert.**
Kijk onder **Instellingen › Modellen** of de aanbieder **Beschikbaar** is en of je limiet of budget op is. Belangrijk
werk pauzeert bewust liever dan dat het op een zwakker model doorgaat.

**Een login staat op "Inloggen nodig" of "2FA nodig".**
Ga naar **Logins** en klik op **Opnieuw inloggen**.

**Ik wil helemaal opnieuw beginnen.**
Sluit TeamBot af via het systeemvak, verwijder of hernoem de map `%USERPROFILE%\.teambot` en start TeamBot opnieuw.
Let op: dan zijn je agents, geheugen en sleutels weg.

**Iets anders?** Meld het op [GitHub](https://github.com/milronski-cmd/teambot/issues), met de laatste regels uit `engine.log` (sleutels worden daarin
al gemaskeerd).
