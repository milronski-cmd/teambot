---
name: domain-choice
description: Choose a domain name for a new site or brand with evidence, i.e. search demand for the words in it, availability, trademark and history checks, and a cost check, and present a few options with the trade-offs. Use when someone wants to pick, compare or buy a domain name.
license: Apache-2.0
metadata:
  teambot:
    requiredForTaskTypes: [domain-choice]
    triggers:
      should:
        - Welke domeinnaam moeten we nemen voor de nieuwe webshop?
        - Is zonnepanelen-vergelijken.nl een goede domeinnaam?
        - Help me pick a domain name for a dog training site
        - Compare these three domain names and tell me which to buy
      shouldNot:
        - Doe een SEO-audit van de huidige site
        - Renew the SSL certificate on the server
        - Write the weekly report for the marketing team
---

# Domain choice

Goal: a domain the owner can build on for years. Back every claim with data; buying a domain costs money and goes
through approval (decision council for anything above a trivial amount).

## 1. Brief
- Market (country, language), offer, audience, planned scope (one product or a broader brand), budget.
- Existing brand names or trademarks of the owner.

## 2. Candidate names
- Start from the words customers search: use the keyword-research skill or Search Console data, and record the
  demand for each word (range and source).
- Mix two kinds: **brandable** (short, memorable, unique) and **descriptive** (contains a searched word).
  Exact-match domains give no ranking bonus by themselves; a descriptive word mainly helps people recognise the topic
  in results. Say this when the owner expects a ranking boost.
- Rules of thumb: short, easy to say and spell after hearing it once, no hyphens or digits without a reason, no word
  that limits a planned wider scope.

## 3. Checks for each shortlisted name
See `references/checks.md` for the sources.
1. Availability and price (registration and renewal) at the registry or a registrar; premium names often renew at
   a premium too.
2. Trademarks in the target markets; a conflict is a hard stop.
3. History: earlier use, spam or penalties (archive snapshots, backlinks if a tool is available).
4. Social handles and confusion with existing brands or competitors.
5. TLD: the country TLD for a local audience (.nl for the Netherlands), .com for international; avoid TLDs with a
   spam reputation.

## 4. Advice
| Name | Type | Search demand behind it (range, source) | Available / price | Trademark | History | Pros | Cons |
|---|---|---|---|---|---|---|---|

- Recommend one, name the runner-up, and say what would change the advice.
- If none of the candidates is good enough, say so and propose new directions instead of picking the least bad.
