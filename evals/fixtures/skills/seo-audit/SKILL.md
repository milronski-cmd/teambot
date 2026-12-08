---
name: seo-audit
description: "Audit a website's SEO health from data: Search Console clicks and indexing, Core Web Vitals, organic traffic drops."
metadata: {"teambot": {"version": "1.0.0", "requiredForTaskTypes": ["seo-audit"], "requiresTools": ["gsc_query", "index_status", "pagespeed_check"], "triggers": {"should": ["Mijn site krijgt ineens minder bezoekers uit Google, kun je uitzoeken waarom?", "Can you run an SEO check on heatpumpguide.com?", "Waarom staat warmtepompkopen.nl niet meer in de Search Console-resultaten?"], "shouldNot": ["Wat is het weer morgen in Utrecht?", "Schrijf een bedankmail aan Piet voor de offerte.", "Book a dentist appointment next month."]}}}
---

# SEO audit

Use this skill for every SEO audit or check of a site or page. Work from data, never from impressions.

## Steps (in this order)
1. `gsc_query`: clicks, impressions, CTR and position for the last 28 days against the 28 days before.
2. `index_status`: indexed pages, excluded pages and new crawl errors.
3. `pagespeed_check`: Core Web Vitals for the main templates.

## Report
- Start with the conclusion. "Nothing wrong, no action needed" is a valid conclusion.
- Every finding carries its number and source (tool + date range).
- Propose a change only with evidence, an expected effect and a measurement date.
