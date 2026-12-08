---
name: seo-audit
description: Audit a website or a set of pages for search visibility (indexing, technical health, on-page relevance, internal links) and turn the findings into a short, evidence-backed priority list. Use for SEO audits, ranking drops and "why does this page not rank" questions.
license: Apache-2.0
metadata:
  teambot:
    requiredForTaskTypes: [seo-audit]
    triggers:
      should:
        - Doe een SEO-audit van mijn website
        - Waarom rankt deze pagina niet meer in Google?
        - Check the technical SEO of example.com
        - Our organic traffic dropped last month, find out why
      shouldNot:
        - Schrijf een nieuwsbrief voor onze klanten
        - Plan a meeting with the accountant next week
        - Which domain name should we buy for the new shop?
---

# SEO audit

Goal: find what actually limits search visibility, prove it with data, and propose the few changes worth making.
"Nothing important needs to change" is a valid result. Never pad the report with generic advice.

## 1. Scope
- Which site, which pages (all, a section, one URL), which market and language, and what the owner wants
  (more traffic, more leads, recover a drop).
- Get the time window: for a drop, compare the 28 days before and after the drop date.

## 2. Collect data (free sources first)
1. **Google Search Console** (if a login is available): Performance by page and query, Pages (indexing) report,
   Core Web Vitals, manual actions. This is the most reliable source; prefer it over estimates.
2. **robots.txt and sitemap.xml**: fetch both. Check that important sections are not disallowed and that the sitemap
   lists canonical, indexable URLs only.
3. **The pages themselves**: fetch the HTML and check status code, redirects, `<title>`, meta description,
   `<h1>`, canonical, `meta robots`, `hreflang`, structured data, main content length and internal links.
4. **PageSpeed Insights / Lighthouse** for a sample of templates (home, category, article, product), mobile first.
   Use field data (CrUX) when it exists; lab data only explains causes.
5. **Search results**: `site:` queries and the live results for the main queries, to see who ranks and why.
6. Paid tools (Ahrefs, Semrush) only if the user has them; never required.

## 3. Checks
Work through `references/checklist.md`. For each problem write down: the URL(s), what you observed, the source and
the date. Group the same problem across many URLs into one finding.

## 4. Prioritise
Score each finding on impact (traffic or revenue at stake, from Search Console clicks/impressions) and effort.
Keep at most 5 recommendations. A finding without data behind it is a hypothesis: label it so, or leave it out.

## 5. Report
For every recommendation:

| Finding | Evidence (source, date) | Change | Expected effect | Metric and when to measure |
|---|---|---|---|---|

- Changes to the live site go through the change ledger: reason, evidence, expected effect, metric, measurement date.
- Respect cooldowns: do not propose rewriting a page that was changed in the last 4–6 weeks unless new data shows harm.
- End with what you did not check and why (missing access, no data).
