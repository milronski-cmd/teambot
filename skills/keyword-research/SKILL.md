---
name: keyword-research
description: Find and prioritise search keywords for a site, page or market using free data sources (Search Console, Google suggestions, Trends, Keyword Planner ranges, Bing tools), with honest demand estimates and their sources. Use for keyword research, content planning and finding topics with search demand.
license: Apache-2.0
metadata:
  teambot:
    requiredForTaskTypes: [keyword-research]
    triggers:
      should:
        - Zoek zoekwoorden voor onze nieuwe categoriepagina
        - Op welke zoektermen moeten we ons richten met de blog?
        - Find keywords with search volume for electric bikes in the Netherlands
        - Which topics do people search for around home batteries?
      shouldNot:
        - Fix the broken contact form on the website
        - Maak een factuur voor klant Jansen
        - Summarise this week's results for the team
---

# Keyword research

Goal: a short list of keywords worth targeting, each with evidence of demand, the intent behind it and the page that
should rank for it. Never invent search volumes. A range with a named source beats a precise number without one.

## 1. Frame
- Market (country), language, the offer, and who the customer is. Keywords in the customer's words, not the
  company's jargon.
- What exists already: which pages, and what they rank for (Search Console).

## 2. Collect candidates (free sources)
1. **Search Console** queries for the site (last 3–16 months): queries with impressions but low clicks or position
   8–30 are the cheapest wins.
2. **Google suggestions**: autocomplete, "People also ask" and related searches for each seed term, in the target
   language and market.
3. **Google Trends**: relative interest over 5 years and seasonality; compare candidates against each other.
4. **Google Keyword Planner** (free with a Google Ads account): volume ranges per month.
5. **Bing Webmaster Tools keyword research** (free): absolute estimates; Bing is smaller, use it to compare.
6. **Forums and communities** (Reddit, niche forums, reviews): the words customers really use and their questions.
7. Paid tools (Ahrefs, Semrush, DataForSEO) only when the user has them; mark their numbers as tool estimates.

See `references/sources.md` for how to read each source and its limits.

## 3. Group and judge
- Group keywords that share one intent and one result page (same top results) into one topic.
- Label intent: informational, commercial investigation, transactional, navigational, local.
- Judge difficulty from the live results: big brands and strong sites only, or also forums, small sites and thin
  pages? The second is an opening.
- Note seasonality and trend direction.

## 4. Output
| Topic / main keyword | Market | Intent | Demand (range, source) | Trend | Who ranks now | Target page (existing or new) | Confidence |
|---|---|---|---|---|---|---|---|

- Recommend at most 10 topics, best first, with the reason.
- Say plainly when demand is too small or the evidence too thin to justify a page.
