/**
 * Links in agent and web content (sources, knowledge items) are untrusted: only http(s) URLs become clickable, so a
 * `javascript:`, `data:` or `file:` URL from a scraped page never turns into a link in the dashboard.
 */
export function webHref(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : undefined;
  } catch {
    return undefined;
  }
}
