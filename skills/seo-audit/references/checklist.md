# SEO audit checklist

## Indexing
- Important URLs return 200 (not 3xx chains, 4xx or 5xx); redirects are single-hop 301s.
- No accidental `noindex` (meta robots or `X-Robots-Tag` header) on pages that should rank.
- Canonical points to itself on canonical pages; no canonical to a redirected or non-200 URL.
- robots.txt does not block CSS/JS needed to render, nor important sections.
- Sitemap contains only canonical 200 URLs; it is referenced in robots.txt or submitted in Search Console.
- Search Console "Pages" report: look at "Crawled – currently not indexed" and "Duplicate without user-selected
  canonical" for patterns (thin pages, parameters, faceted navigation).

## Technical
- HTTPS everywhere, one preferred host (www or not), HTTP and the other host redirect to it.
- Mobile rendering works; content is the same on mobile and desktop.
- Core Web Vitals (field data): LCP < 2.5 s, INP < 200 ms, CLS < 0.1 at the 75th percentile.
- No orphan pages: every important page gets internal links from relevant pages.
- `hreflang` (multi-language sites) is reciprocal and uses correct language-region codes.
- Structured data validates (Rich Results Test) and matches visible content.

## On-page relevance
- The page answers the intent behind its main queries (compare with what ranks in the top 5).
- One clear `<h1>`; `<title>` names the topic first and stays under ~60 characters.
- No two pages target the same main query (keyword cannibalisation: check Search Console queries per page).
- Content is substantial where the intent needs depth; thin or duplicate pages are merged or improved, not multiplied.
- Facts, prices and dates on the page are current.

## Signals to read carefully
- A drop that matches a known Google update date points to quality/relevance, not to a technical bug.
- A drop on one template only (all product pages) points to a technical change on that template.
- Lower impressions with stable position means less demand (seasonality); check Google Trends before changing pages.
