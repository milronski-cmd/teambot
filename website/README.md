# TeamBot-website

De productwebsite van TeamBot 5: statische HTML zonder framework en zonder afhankelijkheden, in het Nederlands (`/`)
en het Engels (`/en/`). Alle links tussen pagina's zijn relatief, dus `website/dist/` werkt vanaf `file://`, vanaf elk
domein en vanuit een submap. Geen cookies, geen trackers, geen lettertypen of scripts van andere servers.

De site zegt alleen wat gebouwd is. Wat nog niet kan, staat op de home, onderaan *Functies* en in hoofdstuk 18 van de
handleiding. Schakelaars in `src/release.json` houden de teksten eerlijk zolang de engine nog niet samengevoegd is,
de installer nog niet gepubliceerd is of de iPhone-app nog met TeamBot 4 praat.

## Pagina's

| Pagina | NL | EN | Wat |
|---|---|---|---|
| Home | `index.html` | `en/index.html` | Wat TeamBot is, de download, *zo werkt het*, vier pijlers met schermafbeelding (team, tegenspraak, slim niet druk, skills), lokaal, veiligheid, telefoon, wat nog niet kan. |
| Functies | `functies.html` | `en/features.html` | Dertien onderdelen, elk met een schermafbeelding of opsomming en een link naar het hoofdstuk in de handleiding; daarna *wat nog niet kan* (`#not-yet`). |
| Vergelijken | `vergelijking.html` | `en/comparison.html` | TeamBot 5 naast OpenClaw, Hermes Agent, OpenMausBot, OpenBot, Grok Bot en Bloks op negen punten, met een genummerde bron per cel (`src/sources.json`). |
| Overstappen | `overstappen.html` | `en/switching.html` | TeamBot 4 en 5 naast elkaar, wat je meeneemt, en van andere platforms. |
| Prijzen | `prijzen.html` | `en/pricing.html` | € 0; wat je eventueel zelf betaalt (abonnement, API-sleutel, lokaal) en hoe budgetten werken. |
| Veiligheid | `privacy.html` | `en/privacy.html` | Wat op je pc blijft, wat hem verlaat, geheimen, controle, alles verwijderen, deze website, een probleem melden. |
| Vragen | `vragen.html` | `en/faq.html` | Uitklapbare vragen per onderwerp. |
| Download | `download.html` | `en/download.html` | `TeamBot-Setup-<versie>.exe` en `SHA256SUMS.txt` van GitHub Releases, installeren, controleren, eisen, bijwerken, zelf bouwen. |
| Handleiding | `handleiding.html` | `en/manual.html` | Rechtstreeks uit `docs/HANDLEIDING.md` (alleen Nederlands; de Engelse pagina zegt dat). |
| Open source | `open-source.html` | `en/open-source.html` | Licentie, hoe het in elkaar zit (met links naar de mappen in de repo bij de release-tag), zelf bouwen. |
| Niet gevonden | `404.html` | (zelfde pagina) | Eén pagina in beide talen. |

`bank.html` is geen pagina van TeamBot 5: TeamBot 4 (bij mensen geïnstalleerd) stuurt het antwoord van de bank via
deze vaste https-pagina terug naar de eigen pc. Laat hem staan zolang TeamBot 4 in gebruik is.

## Opbouw

| Bestand | Wat |
|---|---|
| `build.mjs` | Bouwt `dist/`: pagina's, 404, de handleiding (eigen kleine Markdown-lezer), favicon, `_headers`, `robots.txt` en, met een site-adres, `sitemap.xml`. Alleen Node, geen pakketten. |
| `src/template.html` | De omlijsting van elke pagina: kop, menu, voet, het kleine inline themascript. |
| `src/nl.json`, `src/en.json` | Alle teksten. Beide bestanden hebben exact dezelfde vorm; de build stopt als dat niet zo is. `**vet**`, `*schuin*`, `` `code` `` en `[tekst](doel)` mogen; een doel is `page:<id>`, `page:<id>#anker`, `repo:<pad>`, `url:<naam>` (releases, issues, security), `#anker` of `https://…`. |
| `src/sources.json` | De vergelijking: producten, rijen, per cel een oordeel (`yes`, `partial`, `no`, `info`) met bronnen, en de bronnen zelf. Datum van controle in `checked`. |
| `src/release.json` | Schakelaars (zie hieronder). |
| `src/shots.json` | Welke schermafbeelding in welk vak staat. |
| `src/site.css` | Eén stylesheet. De kleuren zijn de tokens van het dashboard (`apps/web`), licht en donker; systeemlettertypen (Segoe UI Variable op Windows). |
| `src/site.js` | Themaknop (onthoudt licht/donker, en wisselt dan ook de schermafbeeldingen) en het telefoonmenu. |
| `src/img/` | Schermafbeeldingen (`<vak>-<nl|en>-<light|dark>.webp`), `og-nl.png`, `og-en.png` (1200×630) en `apple-touch-icon.png`. Alleen afbeeldingen die een pagina gebruikt, gaan mee naar `dist/`. |
| `screenshots.mjs` | Maakt `src/img/` opnieuw (zie hieronder). |
| `check.mjs` | Controleert `dist/` (zie hieronder). |
| `serve.mjs` | Lokale server met opnieuw bouwen bij elke wijziging. |

## Schakelaars: `src/release.json`

Een tekst in `nl.json`/`en.json` met `"if": "<naam>"` verschijnt alleen als die schakelaar aan staat; met
`"if": "!<naam>"` alleen als hij uit staat. Voor één build overschrijven: `TEAMBOT_FLAGS=published,!integrated`.

| Schakelaar | Zet aan als |
|---|---|
| `published` | `TeamBot-Setup-<versie>.exe` en `SHA256SUMS.txt` op GitHub Releases staan onder tag `v<versie>`. Uit: de downloadpagina zegt dat de installer nog niet gepubliceerd is en wijst naar de releasepagina. `TEAMBOT_SHA256SUMS` zet hem vanzelf aan. |
| `integrated` | Alle pakketten in de engine van de geïnstalleerde app draaien (geen `pending` diensten meer in `apps/server/src/wire.ts`). Uit: overal de melding dat de onderdelen nog worden samengevoegd. |
| `iphone` | De iPhone-app met de API van TeamBot 5 praat. |
| `signed` | De gepubliceerde installer ondertekend is. Uit: de downloadpagina legt de SmartScreen-melding uit. |

## Schermafbeeldingen

`pnpm website:screenshots` bouwt het dashboard in demomodus (`vite build --mode mock`: verzonnen Nederlandse gegevens,
geen engine, geen netwerk, geen echte gebruikersdata) in een tijdelijke map, serveert dat op een willekeurige
loopback-poort en fotografeert het met de geïnstalleerde Edge (of Chrome) zonder venster, in het Nederlands en Engels,
licht en donker. Elk verzoek naar een andere server wordt geblokkeerd en de klok staat vast op woensdag 9 december
2026, 09:40, zodat elke run dezelfde beelden geeft. Daarna maakt het de twee social-afbeeldingen en het touch-icoon.

- `--only chat,runs`: alleen deze vakken;
- `--dist <map>`: een bestaande mock-build gebruiken;
- `--images`: alleen `og-*.png` en `apple-touch-icon.png` (uit `today-<taal>-light.webp`).

Vakken staan in `src/shots.json`, alt-teksten en bijschriften onder `shots.<vak>` in `nl.json`/`en.json`. Verandert het
dashboard, maak de beelden dan opnieuw en kijk ze na.

## Commando's

Vanuit de root van de repo:

| Commando | Wat |
|---|---|
| `pnpm website:build` (of `node website/build.mjs`) | Bouwt `website/dist`. |
| `pnpm website:dev` | Bouwt, serveert op http://127.0.0.1:4800 (`PORT=…` voor een andere poort) en bouwt opnieuw bij elke wijziging. |
| `pnpm website:check` | Bouwt en controleert alles (Edge of Chrome nodig). `--screens <map>` bewaart ook schermafbeeldingen van elke pagina. |
| `pnpm website:screenshots` | Maakt de beelden in `src/img/` opnieuw. |

`website:check` controleert:

- **statisch:** geldige `lang`/`hreflang`; elke interne link en elk `#anker` bestaat; geen script, stylesheet,
  lettertype of afbeelding van een andere server; geen dubbele id's; per pagina een titel, een metabeschrijving, de
  Open Graph-tags en precies één `<h1>`; afbeeldingen met `alt`, `width` en `height`; geldige JSON-LD; geen inline
  `style` en de hash van het inline themascript staat in de CSP; nergens "unlimited", "onbeperkt", "beter dan" of
  "better than"; elk schermafbeeldingvak heeft zijn vier bestanden; de social-afbeeldingen en iconen bestaan;
- **in Edge/Chrome:** axe-core (WCAG 2.x A/AA en best practices) op elke pagina bij 320, 360, 390, 768, 1280 en 1360 px
  in licht en donker; geen horizontaal scrollen; geen pagina- of consolefouten; geen verzoek naar een andere server;
- **verder:** de site werkt vanaf `file://`, de themaknop wisselt en onthoudt licht/donker en wisselt de
  schermafbeeldingen mee, en het telefoonmenu opent en sluit met Escape.

## Instellingen bij het bouwen

| Variabele | Standaard | Wat |
|---|---|---|
| `TEAMBOT_SITE_URL` | leeg (op Vercel in productie: `https://$VERCEL_PROJECT_PRODUCTION_URL`) | Het adres van de site (`https://…`). Dan krijgt elke pagina canonical, `hreflang`, `og:url` en een absolute `og:image`, en komen er een `sitemap.xml` en een `Sitemap:`-regel in `robots.txt`. |
| `TEAMBOT_REPO_URL` | `https://github.com/milronski-cmd/teambot` | De repository: releases, issues en links naar bestanden. |
| `TEAMBOT_RELEASE_TAG` | `v<versie uit apps/desktop/package.json>` | De tag van de release. Links naar bestanden in de repo wijzen naar deze tag. |
| `TEAMBOT_SHA256SUMS` | leeg | Pad naar de `SHA256SUMS.txt` van de gepubliceerde release. De downloadpagina toont dan de SHA-256 van `TeamBot-Setup-<versie>.exe`, en `published` staat aan. Gebruik nooit een lokaal gebouwde installer: die heeft een andere hash. |
| `TEAMBOT_FLAGS` | leeg | Schakelaars voor deze build, bijvoorbeeld `published,!integrated`. |

## Publiceren

Vercel bouwt vanuit de root van de repo volgens `vercel.json`: geen installatie, bouwcommando
`node website/build.mjs`, uitvoermap `website/dist`, en `cleanUrls` zodat de adressen zonder `.html` (canonical,
sitemap) werken; `/prijzen.html` stuurt door naar `/prijzen` (met de query, dus ook `bank.html` voor TeamBot 4).

Wanneer Vercel bouwt, staat in `ignoreCommand` in `vercel.json` (dat gaat voor de instelling *Ignored Build Step* in
het Vercel-project): alleen vanaf `main`, en alleen als de push iets verandert in `website/`, `docs/HANDLEIDING.md`,
`apps/desktop/package.json` (de versie) of `vercel.json`. Anders: "Canceled by Ignored Build Step". Eenmalig met de
hand publiceren kan in Vercel via Deployments › de laatste deployment van `main` › Redeploy.

- **Headers:** `dist/_headers` (strikte Content-Security-Policy, cachetijden voor `/assets/*` en `/img/*`) werkt op
  Cloudflare Pages en Netlify. **Vercel leest `_headers` niet.** Wil je die headers op Vercel, zet ze dan in een
  `vercel.json` in de root; neem de CSP-regel letterlijk over uit `dist/_headers` (daar staat de juiste hash van het
  inline themascript) en werk hem bij als dat script verandert.
- **404:** Vercel, Cloudflare Pages en GitHub Pages tonen `404.html` bij een onbekend adres.
- **Adressen:** absolute adressen (canonical, sitemap) zijn zonder `.html` (`/prijzen`, `/en/pricing`).

## Vóór elke release

- `src/release.json` nalopen: `published`, `integrated`, `iphone`, `signed`.
- Na het publiceren van de installer: bouwen met `TEAMBOT_SHA256SUMS=<pad naar SHA256SUMS.txt>`, of de
  `SHA256SUMS.txt` van de release ongewijzigd in `src/` zetten (dat leest de build vanzelf; zo ook op Vercel). Staat er
  in dat bestand geen regel voor de installer van de huidige versie, dan faalt de build: haal het weg of vervang het
  bij een nieuwe versie.
- *Wat nog niet kan* bijwerken: `home.notyet`, `features.notyet` in `nl.json`/`en.json` en hoofdstuk 18 van
  `docs/HANDLEIDING.md`.
- **Vergelijking:** opnieuw lezen per bron in `src/sources.json`, teksten aanpassen en `checked`, `checkedText` en
  `asOf` bijwerken. Alleen openbare feiten van de makers zelf, met bron; wat je niet vindt, blijft *niet gevonden*.
- **Schermafbeeldingen** opnieuw maken als het dashboard veranderd is.
- **Teksten:** eerlijk en kort. Geen "onbeperkt", geen "beter dan" zonder gepubliceerde meting, geen verzonnen
  reviews, cijfers of functies.
