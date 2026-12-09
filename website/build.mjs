// TeamBot website builder: no framework, no dependencies (only Node itself). Renders website/src (one template,
// nl.json/en.json, sources.json, shots.json, release.json) and docs/HANDLEIDING.md to website/dist.
// Usage: node website/build.mjs   (pnpm website:build)
// Env: TEAMBOT_SITE_URL    absolute site address (https://…, no trailing slash) → canonical, hreflang, og:url,
//                          absolute og:image, sitemap.xml and the Sitemap line in robots.txt. On Vercel the production
//                          address (VERCEL_PROJECT_PRODUCTION_URL) is used when this is not set.
//      TEAMBOT_REPO_URL    public repository (default https://github.com/milronski-cmd/teambot) → release and source links
//      TEAMBOT_RELEASE_TAG release tag (default v<version of apps/desktop/package.json>, the tag release.yml builds)
//      TEAMBOT_SHA256SUMS  path to the SHA256SUMS.txt of the published release → the download page shows the SHA-256
//                          of TeamBot-Setup-<version>.exe (and the release counts as published). Without it the build
//                          reads website/src/SHA256SUMS.txt when that file is there (a copy of the release's file, for
//                          hosts such as Vercel that build from the repository alone).
//      TEAMBOT_FLAGS       comma list that overrides src/release.json for this build: "published,!integrated"
// All links in the output are relative, so dist/ works from file:// and from any host or sub-folder.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');
const src = path.join(here, 'src');
const dist = path.join(here, 'dist');
const imgDir = path.join(src, 'img');
const readJson = (f) => JSON.parse(fs.readFileSync(path.join(src, f), 'utf8'));

const vercelUrl = process.env.VERCEL_ENV === 'production' && process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : '';
const SITE_URL = (process.env.TEAMBOT_SITE_URL || vercelUrl).replace(/\/+$/, '');
const REPO_URL = (process.env.TEAMBOT_REPO_URL || 'https://github.com/milronski-cmd/teambot').replace(/\/+$/, '');
const VERSION = JSON.parse(fs.readFileSync(path.join(repo, 'apps/desktop/package.json'), 'utf8')).version;
const TAG = process.env.TEAMBOT_RELEASE_TAG || `v${VERSION}`;
const INSTALLER = `TeamBot-Setup-${VERSION}.exe`;
const URLS = {
  releases: `${REPO_URL}/releases`,
  release: `${REPO_URL}/releases/tag/${encodeURIComponent(TAG)}`,
  installer: `${REPO_URL}/releases/download/${encodeURIComponent(TAG)}/${INSTALLER}`,
  sums: `${REPO_URL}/releases/download/${encodeURIComponent(TAG)}/SHA256SUMS.txt`,
  issues: `${REPO_URL}/issues`,
  security: `${REPO_URL}/security`,
};
/** SHA-256 of this version's installer from the release's SHA256SUMS.txt; null when that file is not given. */
const SHA256 = (() => {
  const committed = path.join(src, 'SHA256SUMS.txt');
  const f = process.env.TEAMBOT_SHA256SUMS || (fs.existsSync(committed) ? committed : '');
  if (!f) return null;
  const hit = fs
    .readFileSync(path.resolve(f), 'utf8')
    .split(/\r?\n/)
    .map((l) => /^([a-f0-9]{64})\s+\*?(.+)$/i.exec(l.trim()))
    .find((m) => m && m[2] === INSTALLER);
  if (!hit) throw new Error(`${f} bevat geen SHA-256 voor ${INSTALLER}`);
  return hit[1].toLowerCase();
})();

// ------------------------------------------------------------------ release switches
const RELEASE = readJson('release.json');
const FLAGS = Object.fromEntries(Object.entries(RELEASE.flags).map(([k, v]) => [k, Boolean(v.on)]));
for (const part of (process.env.TEAMBOT_FLAGS || '').split(',').map((s) => s.trim()).filter(Boolean)) {
  const name = part.replace(/^!/, '');
  if (!(name in FLAGS)) throw new Error(`TEAMBOT_FLAGS: onbekende schakelaar "${name}" (bekend: ${Object.keys(FLAGS).join(', ')})`);
  FLAGS[name] = !part.startsWith('!');
}
if (SHA256) FLAGS.published = true;
/** An object with "if": "flag" (or "!flag") only counts when that switch is on (or off). */
function shown(x) {
  if (!x || typeof x !== 'object' || !('if' in x)) return true;
  const name = String(x.if).replace(/^!/, '');
  if (!(name in FLAGS)) throw new Error(`"if": "${x.if}": onbekende schakelaar`);
  return String(x.if).startsWith('!') ? !FLAGS[name] : FLAGS[name];
}
const only = (arr) => (arr || []).filter(shown);
/** The text of a value that may be conditional: "x", { "if": "a", "text": "x" } or a list of such variants. */
const one = (v) => (Array.isArray(v) ? (only(v)[0]?.text ?? '') : v && typeof v === 'object' ? (shown(v) ? v.text : '') : v);

// ------------------------------------------------------------------ texts
const LANGS = ['nl', 'en'];
const strings = { nl: readJson('nl.json'), en: readJson('en.json') };
const SOURCES = readJson('sources.json');
const SHOTS = readJson('shots.json');
const PAGES = ['home', 'features', 'compare', 'switch', 'pricing', 'privacy', 'faq', 'download', 'manual', 'opensource'];
const NAV = ['features', 'compare', 'pricing', 'privacy', 'faq', 'manual'];
const FOOT = [
  ['features', 'compare', 'pricing', 'download', 'switch'],
  ['privacy', 'faq', 'manual', 'opensource'],
];

/** nl.json and en.json must have the same keys (values may differ); a missing translation stops the build. */
(function sameShape(a, b, where) {
  if (Array.isArray(a) !== Array.isArray(b) || typeof a !== typeof b) throw new Error(`nl.json/en.json verschillen bij ${where || '(top)'}`);
  if (typeof a !== 'object' || a === null) return;
  if (Array.isArray(a)) {
    if (a.length !== b.length) throw new Error(`nl.json/en.json: andere lengte bij ${where}`);
    a.forEach((x, i) => sameShape(x, b[i], `${where}[${i}]`));
    return;
  }
  const ka = Object.keys(a).sort().join(',');
  const kb = Object.keys(b).sort().join(',');
  if (ka !== kb) throw new Error(`nl.json/en.json: andere sleutels bij ${where || '(top)'}: ${ka} ≠ ${kb}`);
  for (const k of Object.keys(a)) {
    if (k === 'if' && a[k] !== b[k]) throw new Error(`nl.json/en.json: andere "if" bij ${where}`);
    if (k !== 'if' && !k.startsWith('_')) sameShape(a[k], b[k], where ? `${where}.${k}` : k);
  }
})(strings.nl, strings.en, '');

const get = (L, key) => {
  const v = key.split('.').reduce((o, k) => (o == null ? o : o[k]), strings[L]);
  if (v === undefined) throw new Error(`${L}.json: sleutel ${key} ontbreekt`);
  return v;
};

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const fill = (s, L) =>
  String(s).replace(/\{(version|installer|tag|repo|checked|asOf)\}/g, (_, k) => ({ version: VERSION, installer: INSTALLER, tag: TAG, repo: REPO_URL, checked: SOURCES.checkedText[L], asOf: SOURCES.asOf[L] })[k]);

const slugOf = (L, id) => strings[L].pages[id].slug;
const rootOf = (L) => (L === 'en' ? '../' : '');
/** Relative link from a page in language `from` to page `id` in language `to`. */
function pageHref(from, id, to = from, hash = '') {
  return rootOf(from) + (to === 'en' ? 'en/' : '') + slugOf(to, id) + (hash ? `#${hash}` : '');
}
/** Absolute address (canonical, hreflang, sitemap): without index.html and .html, the form Vercel and Cloudflare serve. */
function absUrl(L, id) {
  const slug = slugOf(L, id);
  return `${SITE_URL}/${L === 'en' ? 'en/' : ''}${slug === 'index.html' ? '' : slug.replace(/\.html$/, '')}`;
}
const repoHref = (p) => `${REPO_URL}/blob/${encodeURIComponent(TAG)}/${p}`;

/** Link targets in texts: page:<id>[@<lang>][#hash], repo:<path>, url:<name> (see URLS), #hash, https://… */
function target(t, L) {
  let m;
  if ((m = /^page:(\w+)(?:@(nl|en))?(?:#([\w-]+))?$/.exec(t))) {
    if (!strings[L].pages[m[1]]) throw new Error(`link naar onbekende pagina: ${t}`);
    return { href: pageHref(L, m[1], m[2] || L, m[3]), lang: m[2] && m[2] !== L ? m[2] : null };
  }
  if ((m = /^repo:(.*)$/.exec(t))) return { href: m[1] ? repoHref(m[1]) : REPO_URL, ext: true };
  if ((m = /^url:(\w+)$/.exec(t))) {
    if (!URLS[m[1]]) throw new Error(`onbekend adres: ${t}`);
    return { href: URLS[m[1]], ext: true };
  }
  if (/^#[\w-]+$/.test(t)) return { href: t };
  if (/^https:\/\//.test(t)) return { href: t, ext: true };
  throw new Error(`onbekend linkdoel: ${t}`);
}

/** Inline formatting: `code`, **bold**, *italic*, [text](target); {version}-style placeholders are filled in. */
function inlineFmt(escaped, L, linkFix = (u) => u) {
  const keep = [];
  const hold = (html) => `\u0000${keep.push(html) - 1}\u0000`;
  let h = escaped.replace(/`([^`]+)`/g, (_, c) => hold(`<code>${c}</code>`));
  h = h.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, text, t) => {
    const x = target(linkFix(t.replace(/&amp;/g, '&')), L);
    return hold(`<a href="${esc(x.href)}"${x.lang ? ` hreflang="${x.lang}"` : ''}${x.ext ? ' rel="noopener"' : ''}>${text}</a>`);
  });
  h = h.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/(^|[\s(])\*([^*\s][^*]*?)\*(?=[\s.,;:!?)]|$)/g, '$1<em>$2</em>');
  for (let i = 0; i < 3 && h.includes('\u0000'); i++) h = h.replace(/\u0000(\d+)\u0000/g, (_, n) => keep[n]);
  return h;
}
const fmt = (s, L) => inlineFmt(esc(fill(s, L)), L);

// ------------------------------------------------------------------ icons and logo
// Simple line icons on a 24-pixel grid, drawn for this site (stroke and fill come from site.css).
const ICONS = {
  org: '<rect x="9" y="3" width="6" height="5" rx="1.2"/><rect x="3" y="16" width="6" height="5" rx="1.2"/><rect x="15" y="16" width="6" height="5" rx="1.2"/><path d="M12 8v4M6 16v-2.5h12V16"/>',
  debate: '<path d="M4 5h16v11H9.5L5 19.5V16H4z"/><path d="M12 8.2v3.6M12 13.8v.01"/>',
  verified: '<path d="M12 3l2.3 1.7 2.9-.1.9 2.7 2.3 1.7-.9 2.7.9 2.7-2.3 1.7-.9 2.7-2.9-.1L12 21l-2.3-1.7-2.9.1-.9-2.7-2.3-1.7.9-2.7-.9-2.7 2.3-1.7.9-2.7 2.9.1z"/><path d="M8.8 12.2l2.2 2.2 4.2-4.4"/>',
  gauge: '<path d="M4 17a8 8 0 1 1 16 0"/><path d="M12 17l3.5-5"/><path d="M4 20h16"/>',
  undo: '<path d="M9 14L4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>',
  monitor: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
  euro: '<path d="M17 6.2A7 7 0 1 0 17 17.8"/><path d="M4.5 10.5h8.5M4.5 13.5h8.5"/>',
  phone: '<rect x="7" y="2.5" width="10" height="19" rx="2.2"/><path d="M11 18.5h2"/>',
  shield: '<path d="M12 3l7.5 3v5.5c0 4.6-3.2 8.2-7.5 9.5-4.3-1.3-7.5-4.9-7.5-9.5V6z"/><path d="M9 12l2.2 2.2L15.5 10"/>',
  lock: '<rect x="4.5" y="10.5" width="15" height="10" rx="2"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3M12 14.5v2.5"/>',
  power: '<path d="M12 3v8"/><path d="M6.6 6.6a7.5 7.5 0 1 0 10.8 0"/>',
  book: '<path d="M4 19.5v-14A2.5 2.5 0 0 1 6.5 3H20v14H6.5A2.5 2.5 0 0 0 4 19.5a2.5 2.5 0 0 0 2.5 2.5H20"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  globe: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.3 2.4 3.5 5.2 3.5 8.5s-1.2 6.1-3.5 8.5c-2.3-2.4-3.5-5.2-3.5-8.5s1.2-6.1 3.5-8.5z"/>',
  plug: '<path d="M9 3v4M15 3v4"/><path d="M6.5 7h11v4a5.5 5.5 0 0 1-11 0z"/><path d="M12 16.5V21"/>',
  rss: '<path d="M5 11a8 8 0 0 1 8 8M5 5a14 14 0 0 1 14 14"/><circle cx="6" cy="18" r="1.3"/>',
  download: '<path d="M12 4v11M7 10.5l5 5 5-5"/><path d="M5 20h14"/>',
  arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  minus: '<path d="M6 12h12"/>',
  half: '<circle cx="12" cy="12" r="7.5"/><path class="fill" d="M12 4.5a7.5 7.5 0 0 1 0 15z"/>',
  dot: '<circle class="fill" cx="12" cy="12" r="3.5"/>',
  chat: '<path d="M4 5h16v11H9.5L5 19.5V16H4z"/>',
  target: '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="4.5"/><circle class="fill" cx="12" cy="12" r="1"/>',
  bulb: '<path d="M9 18h6M10 21h4"/><path d="M12 3a6 6 0 0 0-3.6 10.8c.7.6 1.1 1.3 1.1 2.2h5c0-.9.4-1.6 1.1-2.2A6 6 0 0 0 12 3z"/>',
  key: '<circle cx="8" cy="15" r="4"/><path d="M11 12l8.5-8.5M16 7l2.5 2.5M14 9l2 2"/>',
  cpu: '<rect x="6" y="6" width="12" height="12" rx="1.5"/><rect x="9.5" y="9.5" width="5" height="5" rx=".5"/><path d="M9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3"/>',
  runs: '<path d="M10.5 6H20M10.5 12H20M10.5 18H20"/><path d="M3.5 6l1.5 1.5L7.5 5M3.5 12l1.5 1.5L7.5 11M3.5 18l1.5 1.5 2.5-2.5"/>',
  code: '<path d="M8.5 7L3.5 12l5 5M15.5 7l5 5-5 5"/>',
  flask: '<path d="M9 3h6M10 3v6l-5 9a2 2 0 0 0 1.8 3h10.4a2 2 0 0 0 1.8-3l-5-9V3"/><path d="M7.5 15h9"/>',
  bell: '<path d="M6 16v-5a6 6 0 0 1 12 0v5l1.5 2h-15z"/><path d="M10 20.5a2 2 0 0 0 4 0"/>',
  info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5M12 8v.01"/>',
  layout: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16M9 10h12"/>',
  swap: '<path d="M4 8h14l-4-4M20 16H6l4 4"/>',
};
function icon(name, cls = '') {
  if (!ICONS[name]) throw new Error(`onbekend icoon: ${name}`);
  return `<svg class="i${cls ? ' ' + cls : ''}" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${ICONS[name]}</svg>`;
}
// The dashboard's own logo (apps/web/src/app/shell.tsx): a rounded square with a face, in the accent colour.
const LOGO = '<svg class="logo-mark" viewBox="0 0 32 32" aria-hidden="true" focusable="false"><rect width="32" height="32" rx="8"/><circle cx="11" cy="13" r="3"/><circle cx="21" cy="13" r="3"/><path d="M9 21c2 2.5 12 2.5 14 0"/></svg>';
const FAVICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#0f766e"/><circle cx="11" cy="13" r="3" fill="#fff"/><circle cx="21" cy="13" r="3" fill="#fff"/><path d="M9 21c2 2.5 12 2.5 14 0" stroke="#fff" stroke-width="2.2" fill="none" stroke-linecap="round"/></svg>\n';

// ------------------------------------------------------------------ screenshots
/** Width and height of a WebP or PNG file, read from its header. */
function imageSize(file) {
  const b = fs.readFileSync(file);
  if (b.toString('ascii', 1, 4) === 'PNG') return [b.readUInt32BE(16), b.readUInt32BE(20)];
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WEBP') throw new Error(`${file}: geen WebP of PNG`);
  const chunk = b.toString('ascii', 12, 16);
  if (chunk === 'VP8X') return [1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3)];
  if (chunk === 'VP8 ') return [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff];
  if (chunk === 'VP8L') {
    const bits = b.readUInt32LE(21);
    return [1 + (bits & 0x3fff), 1 + ((bits >> 14) & 0x3fff)];
  }
  throw new Error(`${file}: onbekend WebP-formaat ${chunk}`);
}
const usedImages = new Set();
const missing = new Set();
/** A screenshot slot from shots.json as <figure>: the light image, the dark one as <source> (site.js follows the toggle). */
function shot(L, slot, { eager = false, cls = '' } = {}) {
  const s = SHOTS.slots[slot];
  if (!s) throw new Error(`shots.json: onbekend vak ${slot}`);
  const light = `${s.file}-${L}-light.webp`;
  const dark = `${s.file}-${L}-dark.webp`;
  if (![light, dark].every((f) => fs.existsSync(path.join(imgDir, f)))) {
    missing.add(`${slot} (${L})`);
    return '';
  }
  usedImages.add(light).add(dark);
  const [w, h] = imageSize(path.join(imgDir, light));
  const t = get(L, `shots.${slot}`);
  const root = rootOf(L);
  const pic = `<picture><source data-dark media="(prefers-color-scheme: dark)" srcset="${root}img/${dark}" width="${w}" height="${h}"><img src="${root}img/${light}" width="${w}" height="${h}" alt="${esc(fill(t.alt, L))}"${eager ? ' fetchpriority="high"' : ' loading="lazy"'} decoding="async"></picture>`;
  return `<figure class="shot shot-${s.kind}${cls ? ' ' + cls : ''}"><div class="frame">${pic}</div>${t.caption ? `<figcaption>${fmt(t.caption, L)}</figcaption>` : ''}</figure>`;
}

// ------------------------------------------------------------------ building blocks
const ticks = (items, L) => `<ul class="ticks">${only(items).map((x) => `<li>${icon('check')}<span>${fmt(one(x), L)}</span></li>`).join('')}</ul>`;
const paras = (v, L) => (Array.isArray(v) ? only(v).map((p) => one(p)).filter(Boolean).map((p) => `<p>${fmt(p, L)}</p>`).join('') : v && one(v) ? `<p>${fmt(one(v), L)}</p>` : '');
const more = (L, href, text, cls = '') => `<p class="more${cls ? ' ' + cls : ''}"><a href="${esc(href)}">${fmt(text, L)}${icon('arrow')}</a></p>`;
/** Large headings: never break a line at the hyphen of a word such as AI-agents. */
const keepHyphens = (html) => html.replace(/(^|>)([^<]+)/g, (m, a, text) => a + text.replace(/[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)+/gu, (w) => `<span class="nw">${w}</span>`));
function pageHead(L, id, extra = '') {
  const p = get(L, `pages.${id}`);
  return `<div class="page-head"><div class="wrap narrow">${p.kicker ? `<p class="kicker">${fmt(p.kicker, L)}</p>` : ''}<h1>${keepHyphens(fmt(p.h1, L))}</h1>${p.lead ? `<p class="lead">${fmt(one(p.lead), L)}</p>` : ''}${extra}</div></div>`;
}
function section(id, inner, { alt = false, cls = '' } = {}) {
  return `<section class="section${alt ? ' section-alt' : ''}${cls ? ' ' + cls : ''}" id="${id}" aria-labelledby="${id}-h"><div class="wrap">${inner}</div></section>`;
}
const head2 = (id, o, L) => `<div class="section-head">${o.kicker ? `<p class="kicker">${fmt(o.kicker, L)}</p>` : ''}<h2 id="${id}-h">${fmt(o.h2, L)}</h2>${o.lead ? `<p class="lead">${fmt(one(o.lead), L)}</p>` : ''}</div>`;
/** A table that may scroll sideways; its region gets its own name, so it does not repeat the section landmark name. */
const scrollTable = (L, title, table) => `<div class="table-scroll" role="region" aria-label="${fmt(title, L).replace(/<[^>]+>/g, '')}, ${L === 'nl' ? 'tabel' : 'table'}" tabindex="0">${table}</div>`;
const button = (L, href, text, kind = 'primary', ic = '') => `<a class="btn btn-${kind}" href="${esc(href)}">${ic ? icon(ic) : ''}<span>${fmt(text, L)}</span></a>`;
function cards(L, list, cls = 'cards-3') {
  return `<ul class="cards ${cls}">${only(list)
    .map((c) => `<li class="card">${c.icon ? `<span class="card-icon">${icon(c.icon)}</span>` : ''}<h3>${fmt(c.t, L)}</h3>${paras(c.d, L)}${c.link ? more(L, target(c.link.href, L).href, c.link.text) : ''}</li>`)
    .join('')}</ul>`;
}
function statusNote(L) {
  const text = one(get(L, 'status.text'));
  return text ? `<p class="note">${icon('info')}<span>${fmt(text, L)}</span></p>` : '';
}
function faqList(L, items) {
  return `<div class="faq">${only(items).map((q) => `<details><summary>${fmt(q.q, L)}</summary><div class="answer">${paras(q.a, L)}</div></details>`).join('')}</div>`;
}
const codeBlock = (code, L) => `<pre><code>${esc(fill(code, L))}</code></pre>`;

// ------------------------------------------------------------------ pages
const R = {};

R.home = (L) => {
  const h = get(L, 'home');
  const hero = `<section class="hero" aria-labelledby="hero-h"><div class="wrap">
<div class="hero-text"><p class="badge">${fmt(h.hero.badge, L)}</p><h1 id="hero-h">${keepHyphens(fmt(h.hero.h1, L))}</h1><p class="lead">${fmt(h.hero.lead, L)}</p>
<div class="cta">${button(L, pageHref(L, 'download'), h.hero.primary, 'primary', 'download')}${button(L, pageHref(L, 'features'), h.hero.secondary, 'ghost')}</div>
<ul class="facts">${h.hero.facts.map((f) => `<li>${icon('check')}<span>${fmt(f, L)}</span></li>`).join('')}</ul>${statusNote(L)}</div>
${shot(L, 'today', { eager: true, cls: 'shot-hero' })}</div></section>`;
  const how = section(
    'how',
    `${head2('how', h.how, L)}<ol class="steps">${h.how.steps.map((s, i) => `<li class="step"><span class="step-n" aria-hidden="true">${i + 1}</span><h3>${fmt(s.t, L)}</h3><p>${fmt(s.d, L)}</p></li>`).join('')}</ol>`,
    { alt: true },
  );
  const pillars = h.pillars
    .map((p, i) =>
      section(
        p.id,
        `<div class="split${i % 2 ? ' split-rev' : ''}"><div class="split-text"><p class="kicker">${icon(p.icon)}<span>${fmt(p.kicker, L)}</span></p><h2 id="${p.id}-h">${fmt(p.h2, L)}</h2><p class="lead">${fmt(p.lead, L)}</p>${ticks(p.points, L)}${more(L, target(p.link.href, L).href, p.link.text)}</div>${shot(L, p.shot)}</div>`,
        { cls: 'pillar' },
      ),
    )
    .join('');
  const local = section('local', `${head2('local', h.local, L)}${cards(L, h.local.cards)}`, { alt: true });
  const safety = section('safety', `${head2('safety', h.safety, L)}${cards(L, h.safety.cards, 'cards-4')}${more(L, pageHref(L, 'privacy'), h.safety.more, 'center')}`);
  const phone = section(
    'phone',
    `<div class="split split-phone"><div class="split-text"><p class="kicker">${icon('phone')}<span>${fmt(h.phone.kicker, L)}</span></p><h2 id="phone-h">${fmt(h.phone.h2, L)}</h2><p class="lead">${fmt(h.phone.lead, L)}</p>${ticks(h.phone.points, L)}${paras(h.phone.note, L) && `<div class="aside">${paras(h.phone.note, L)}</div>`}</div>${shot(L, 'phone')}</div>`,
    { alt: true },
  );
  const notyet = section('not-yet', `${head2('not-yet', h.notyet, L)}<ul class="plain-list">${only(h.notyet.items).map((x) => `<li>${fmt(one(x), L)}</li>`).join('')}</ul>${more(L, pageHref(L, 'features', L, 'not-yet'), h.notyet.more)}`, { cls: 'narrow-section' });
  const final = `<section class="section final" aria-labelledby="final-h"><div class="wrap narrow center"><h2 id="final-h">${fmt(h.final.h2, L)}</h2><p class="lead">${fmt(h.final.lead, L)}</p><div class="cta">${button(L, pageHref(L, 'download'), h.final.primary, 'primary', 'download')}${button(L, pageHref(L, 'manual'), h.final.secondary, 'ghost')}</div></div></section>`;
  return hero + how + pillars + local + safety + phone + notyet + final;
};

R.features = (L) => {
  const f = get(L, 'features');
  const toc = `<nav class="toc-chips" aria-label="${esc(f.tocLabel)}"><ul class="chips">${f.sections.map((s) => `<li><a href="#${s.id}">${fmt(s.nav, L)}</a></li>`).join('')}<li><a href="#not-yet">${fmt(f.notyet.nav, L)}</a></li></ul></nav>`;
  const body = f.sections
    .map((s, i) => {
      const manual = s.manual ? `<p class="more"><a href="${pageHref(L, 'manual', 'nl', s.manual)}"${L !== 'nl' ? ' hreflang="nl"' : ''}>${fmt(f.manualLink, L)}${icon('arrow')}</a></p>` : '';
      const text = `<div class="split-text"><p class="kicker">${icon(s.icon)}<span>${fmt(s.nav, L)}</span></p><h2 id="${s.id}-h">${fmt(s.h2, L)}</h2><p class="lead">${fmt(s.lead, L)}</p>${ticks(s.points, L)}${manual}</div>`;
      const img = s.shot ? shot(L, s.shot) : '';
      return section(s.id, img ? `<div class="split${i % 2 ? ' split-rev' : ''}">${text}${img}</div>` : `<div class="solo">${text}</div>`, { alt: i % 2 === 1 });
    })
    .join('');
  const notyet = section('not-yet', `${head2('not-yet', f.notyet, L)}<dl class="limits">${only(f.notyet.items).map((x) => `<div><dt>${fmt(x.t, L)}</dt><dd>${fmt(x.d, L)}</dd></div>`).join('')}</dl>`, {
    alt: f.sections.length % 2 === 1,
    cls: 'narrow-section',
  });
  return pageHead(L, 'features', statusNote(L) + toc) + body + notyet;
};

R.compare = (L) => {
  const c = get(L, 'compare');
  const products = SOURCES.products;
  const order = [];
  const num = (id) => {
    if (!SOURCES.sources[id]) throw new Error(`sources.json: bron ${id} ontbreekt`);
    if (!order.includes(id)) order.push(id);
    return order.indexOf(id) + 1;
  };
  const mark = { yes: 'check', partial: 'half', no: 'minus', info: 'dot' };
  const rows = SOURCES.rows
    .map((row) => {
      const cells = products
        .map((p) => {
          const cell = SOURCES.cells[row]?.[p];
          const text = c.cells[row]?.[p];
          if (!cell || text == null) throw new Error(`vergelijking: cel ${row}/${p} ontbreekt (sources.json of ${L}.json)`);
          if (!mark[cell.v]) throw new Error(`vergelijking: onbekende waarde ${cell.v} bij ${row}/${p}`);
          const refs = (cell.src || []).map((id) => `<a class="ref" href="#src-${id}" aria-label="${esc(c.sourceLabel)} ${num(id)}">${num(id)}</a>`).join('');
          return `<td class="v-${cell.v}${p === 'teambot' ? ' us' : ''}"><span class="mark">${icon(mark[cell.v])}<span class="sr">${esc(c.legend[cell.v])}: </span></span><span class="cell">${fmt(text, L)}${refs ? `<span class="refs">${refs}</span>` : ''}</span></td>`;
        })
        .join('');
      return `<tr><th scope="row">${fmt(c.rows[row], L)}</th>${cells}</tr>`;
    })
    .join('');
  const headRow = `<tr><th scope="col"><span class="sr">${esc(c.topic)}</span></th>${products.map((p) => `<th scope="col"${p === 'teambot' ? ' class="us"' : ''}>${esc(SOURCES.productNames[p])}</th>`).join('')}</tr>`;
  const legend = `<ul class="legend">${Object.entries(mark)
    .map(([k, ic]) => `<li class="v-${k}"><span class="mark">${icon(ic)}</span>${esc(c.legend[k])}</li>`)
    .join('')}</ul>`;
  const table = scrollTable(L, c.tableTitle, `<table class="compare"><caption class="sr">${fmt(c.caption, L)}</caption><thead>${headRow}</thead><tbody>${rows}</tbody></table>`);
  const sources = `<ol class="sources">${order
    .map((id) => {
      const s = SOURCES.sources[id];
      const href = s.url.startsWith('repo:') ? repoHref(s.url.slice(5)) : s.url;
      return `<li id="src-${id}"><a href="${esc(href)}" rel="noopener">${esc(s.title)}</a></li>`;
    })
    .join('')}</ol>`;
  const notes = c.notes.map((n) => `<li class="card"><h3>${fmt(n.t, L)}</h3>${paras(n.d, L)}</li>`).join('');
  return (
    pageHead(L, 'compare') +
    section('table', `<div class="section-head"><h2 id="table-h">${fmt(c.tableTitle, L)}</h2><p class="lead">${fmt(c.tableLead, L)}</p></div>${legend}${table}<p class="small scroll-hint">${fmt(c.scrollHint, L)}</p>`, { cls: 'wide-section' }) +
    section('notes', `${head2('notes', c.notesHead, L)}<ul class="cards cards-3">${notes}</ul>`, { alt: true }) +
    section('sources', `<div class="section-head"><h2 id="sources-h">${fmt(c.sourcesTitle, L)}</h2><p class="lead">${fmt(c.sourcesLead, L)}</p></div>${sources}`, { cls: 'narrow-section' })
  );
};

R.switch = (L) => {
  const s = get(L, 'switch');
  const table = scrollTable(L, s.tb4.h2, `<table class="simple"><thead><tr><th scope="col"><span class="sr">${esc(s.tb4.what)}</span></th><th scope="col">TeamBot 4</th><th scope="col">TeamBot 5</th></tr></thead><tbody>${s.tb4.rows
    .map((r) => `<tr><th scope="row">${fmt(r[0], L)}</th><td>${fmt(r[1], L)}</td><td>${fmt(r[2], L)}</td></tr>`)
    .join('')}</tbody></table>`);
  return (
    pageHead(L, 'switch') +
    section('tb4', `${head2('tb4', s.tb4, L)}${table}${paras(s.tb4.after, L)}`, { cls: 'narrow-section' }) +
    section('bring', `${head2('bring', s.bring, L)}${cards(L, s.bring.cards)}`, { alt: true }) +
    section('others', `${head2('others', s.others, L)}${ticks(s.others.points, L)}`, { cls: 'narrow-section' })
  );
};

R.pricing = (L) => {
  const p = get(L, 'pricing');
  const price = `<div class="price-card"><p class="price"><span class="amount">${fmt(p.price.amount, L)}</span><span class="per">${fmt(p.price.per, L)}</span></p>${ticks(p.price.points, L)}${button(L, pageHref(L, 'download'), p.price.cta, 'primary', 'download')}</div>`;
  return (
    pageHead(L, 'pricing') +
    section('price', `<div class="split split-price"><div class="split-text"><h2 id="price-h">${fmt(p.price.h2, L)}</h2>${paras(p.price.text, L)}</div>${price}</div>`) +
    section('ai', `${head2('ai', p.ai, L)}${cards(L, p.ai.cards)}`, { alt: true }) +
    section('control', `${head2('control', p.control, L)}${ticks(p.control.points, L)}`, { cls: 'narrow-section' }) +
    section('pricing-faq', `<div class="section-head"><h2 id="pricing-faq-h">${fmt(p.faq.h2, L)}</h2></div>${faqList(L, p.faq.items)}`, { alt: true, cls: 'narrow-section' })
  );
};

R.privacy = (L) => {
  const p = get(L, 'privacy');
  return (
    pageHead(L, 'privacy') +
    p.sections
      .map((s, i) =>
        section(s.id, `<div class="section-head"><h2 id="${s.id}-h" class="with-icon">${icon(s.icon)}<span>${fmt(s.h2, L)}</span></h2></div>${paras(s.text, L)}${s.points ? ticks(s.points, L) : ''}`, {
          alt: i % 2 === 1,
          cls: 'narrow-section',
        }),
      )
      .join('')
  );
};

R.faq = (L) => {
  const f = get(L, 'faq');
  return pageHead(L, 'faq') + f.groups.map((g, i) => section(g.id, `<div class="section-head"><h2 id="${g.id}-h">${fmt(g.h2, L)}</h2></div>${faqList(L, g.items)}`, { alt: i % 2 === 1, cls: 'narrow-section' })).join('');
};

R.download = (L) => {
  const d = get(L, 'download');
  const meta = `<dl class="file-meta"><div><dt>${esc(d.card.file)}</dt><dd><code>${esc(INSTALLER)}</code></dd></div><div><dt>${esc(d.card.version)}</dt><dd>${esc(VERSION)}</dd></div><div><dt>${esc(d.card.size)}</dt><dd>${fmt(d.card.sizeValue, L)}</dd></div><div><dt>${esc(d.card.system)}</dt><dd>${fmt(d.card.systemValue, L)}</dd></div>${
    SHA256 ? `<div class="sha"><dt>SHA-256</dt><dd><code>${SHA256}</code></dd></div>` : ''
  }</dl>`;
  const actions = FLAGS.published
    ? `<div class="cta">${button(L, URLS.installer, d.card.button, 'primary', 'download')}${button(L, URLS.sums, d.card.sums, 'ghost')}</div><p class="small">${fmt(d.card.releaseLine, L)}</p>`
    : `<p class="note">${icon('info')}<span>${fmt(d.card.notYet, L)}</span></p><div class="cta">${button(L, URLS.releases, d.card.releases, 'ghost')}</div>`;
  const card = `<div class="dl-card"><div class="dl-top"><span class="dl-logo">${LOGO}</span><div><h2 id="get-h">${fmt(d.card.h2, L)}</h2><p>${fmt(d.card.lead, L)}</p></div></div>${meta}${actions}</div>`;
  const steps = `<ol class="steps steps-v">${d.install.steps.map((s, i) => `<li class="step"><span class="step-n" aria-hidden="true">${i + 1}</span><h3>${fmt(s.t, L)}</h3>${paras(s.d, L)}</li>`).join('')}</ol>`;
  return (
    pageHead(L, 'download', statusNote(L)) +
    section('get', card, { cls: 'narrow-section' }) +
    section('install', `${head2('install', d.install, L)}${steps}`, { alt: true, cls: 'narrow-section' }) +
    section('verify', `${head2('verify', d.verify, L)}${codeBlock(d.verify.code, L)}${paras(d.verify.after, L)}`, { cls: 'narrow-section' }) +
    section('requirements', `${head2('requirements', d.req, L)}${ticks(d.req.points, L)}`, { alt: true, cls: 'narrow-section' }) +
    section('update', `${head2('update', d.update, L)}${ticks(d.update.points, L)}`, { cls: 'narrow-section' }) +
    section('source', `${head2('source', d.source, L)}${codeBlock(d.source.code, L)}${paras(d.source.after, L)}`, { alt: true, cls: 'narrow-section' })
  );
};

R.opensource = (L) => {
  const o = get(L, 'opensource');
  const parts = scrollTable(L, o.parts.h2, `<table class="simple"><thead><tr><th scope="col">${esc(o.parts.colPart)}</th><th scope="col">${esc(o.parts.colWhat)}</th></tr></thead><tbody>${o.parts.rows
    .map((r) => `<tr><th scope="row"><a href="${esc(`${REPO_URL}/tree/${encodeURIComponent(TAG)}/${r[0]}`)}" rel="noopener"><code>${esc(r[0])}</code></a></th><td>${fmt(r[1], L)}</td></tr>`)
    .join('')}</tbody></table>`);
  return (
    pageHead(L, 'opensource') +
    section('license', `${head2('license', o.license, L)}${ticks(o.license.points, L)}`, { cls: 'narrow-section' }) +
    section('parts', `${head2('parts', o.parts, L)}${parts}`, { alt: true, cls: 'narrow-section' }) +
    section('build', `${head2('build', o.build, L)}${codeBlock(o.build.code, L)}${paras(o.build.after, L)}`, { cls: 'narrow-section' }) +
    section('help', `${head2('help', o.help, L)}${ticks(o.help.points, L)}`, { alt: true, cls: 'narrow-section' }) +
    section('site', `${head2('site', o.site, L)}${codeBlock(o.site.code, L)}`, { cls: 'narrow-section' })
  );
};

// ------------------------------------------------------------------ the manual (docs/HANDLEIDING.md)
export function slugify(s) {
  return String(s)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}
/**
 * A small Markdown renderer for the manual: headings, paragraphs, lists (one level of nesting), tables, code blocks,
 * quotes, rules and inline code/bold/italic/links. Raw HTML is escaped; HTML comments and the hand-written table of
 * contents (between <!-- inhoud --> and <!-- /inhoud -->) are dropped: the page makes its own.
 */
export function renderMarkdown(md, L) {
  const lines = md
    .replace(/\r\n/g, '\n')
    .replace(/<!-- inhoud -->[\s\S]*?<!-- \/inhoud -->/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .split('\n');
  const ids = new Set();
  const uniq = (base) => {
    let id = base || 'deel';
    for (let n = 2; ids.has(id); n++) id = `${base}-${n}`;
    ids.add(id);
    return id;
  };
  // GitHub numbers chapter anchors (#3-routines); on the site the ids have no number.
  const inline = (s) => inlineFmt(esc(s), L, (u) => (u.startsWith('#') ? '#' + u.slice(1).replace(/^\d+-/, '') : u));
  const out = [];
  const toc = [];
  let chapter = null;
  let tables = 0;
  const blockStart = /^(#{1,4} |```|> |>$|\s*[-*] |\s*\d+\. |\||---\s*$)/;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    let m;
    if ((m = /^(#{1,4}) (.*)$/.exec(line))) {
      const level = m[1].length;
      const text = m[2].trim();
      i++;
      if (level === 1) continue; // the page has its own <h1>
      const plain = text.replace(/^\d+\.\s+/, '');
      const id = uniq(level === 2 ? slugify(plain) : `${chapter ? chapter + '-' : ''}${slugify(plain)}`);
      if (level === 2) {
        chapter = id;
        toc.push({ id, text: plain });
      }
      out.push(`<h${level} id="${id}">${inline(text)}</h${level}>`);
      continue;
    }
    if (line.startsWith('```')) {
      const code = [];
      i++;
      while (i < lines.length && !lines[i].startsWith('```')) code.push(lines[i++]);
      i++;
      out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`);
      continue;
    }
    if (/^---\s*$/.test(line)) {
      out.push('<hr>');
      i++;
      continue;
    }
    if (/^>( |$)/.test(line)) {
      const q = [];
      while (i < lines.length && /^>( |$)/.test(lines[i])) q.push(lines[i++].replace(/^> ?/, ''));
      out.push(`<blockquote>${q.join('\n').split(/\n\s*\n/).map((p) => `<p>${inline(p.replace(/\n/g, ' '))}</p>`).join('')}</blockquote>`);
      continue;
    }
    if (line.startsWith('|')) {
      const rows = [];
      while (i < lines.length && lines[i].startsWith('|')) rows.push(lines[i++]);
      const cellsOf = (r) => r.replace(/^\||\|\s*$/g, '').split('|').map((c) => c.trim());
      const [hd, , ...body] = rows;
      tables++;
      out.push(
        `<div class="table-scroll" role="region" aria-label="${L === 'nl' ? 'Tabel' : 'Table'} ${tables}" tabindex="0"><table class="simple"><thead><tr>${cellsOf(hd).map((c) => `<th scope="col">${inline(c)}</th>`).join('')}</tr></thead><tbody>${body.map((r) => `<tr>${cellsOf(r).map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`,
      );
      continue;
    }
    if ((m = /^(\s*)([-*]|\d+\.) /.exec(line))) {
      const ordered = /\d/.test(m[2]);
      const items = [];
      while (i < lines.length) {
        const l = lines[i];
        const im = /^(\s*)([-*]|\d+\.) (.*)$/.exec(l);
        if (im && im[1].length < 2) {
          items.push({ text: im[3], sub: [], subOrdered: false });
          i++;
        } else if (im && items.length) {
          const last = items[items.length - 1];
          if (!last.sub.length) last.subOrdered = /\d/.test(im[2]);
          last.sub.push(im[3]);
          i++;
        } else if (l.trim() && /^\s{2,}/.test(l) && items.length) {
          const last = items[items.length - 1];
          if (last.sub.length) last.sub[last.sub.length - 1] += ' ' + l.trim();
          else last.text += ' ' + l.trim();
          i++;
        } else break;
      }
      const tag = ordered ? 'ol' : 'ul';
      out.push(
        `<${tag}>${items
          .map((it) => {
            const st = it.subOrdered ? 'ol' : 'ul';
            return `<li>${inline(it.text)}${it.sub.length ? `<${st}>${it.sub.map((s) => `<li>${inline(s)}</li>`).join('')}</${st}>` : ''}</li>`;
          })
          .join('')}</${tag}>`,
      );
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !(para.length && blockStart.test(lines[i]))) para.push(lines[i++].trim());
    out.push(`<p>${inline(para.join(' '))}</p>`);
  }
  const html = out.join('\n');
  for (const a of html.matchAll(/href="#([^"]+)"/g)) if (!ids.has(a[1])) throw new Error(`HANDLEIDING.md: anker #${a[1]} bestaat niet`);
  return { toc, html };
}

R.manual = (L) => {
  const m = get(L, 'manual');
  const { toc, html } = renderMarkdown(fs.readFileSync(path.join(repo, 'docs/HANDLEIDING.md'), 'utf8'), L);
  const nav = `<nav class="manual-toc" aria-labelledby="toc-h"><h2 id="toc-h">${fmt(m.toc, L)}</h2><ol>${toc.map((c) => `<li><a href="#${c.id}"${L === 'nl' ? '' : ' lang="nl"'}>${esc(c.text)}</a></li>`).join('')}</ol></nav>`;
  const intro = L === 'nl' ? '' : `<p class="note">${icon('info')}<span>${fmt(m.dutchOnly, L)}</span></p>`;
  return `${pageHead(L, 'manual', intro)}<div class="wrap manual-grid">${nav}<article class="manual prose"${L === 'nl' ? '' : ' lang="nl"'}>${html}</article></div>`;
};

/** 404.html: one page in both languages, at the root (hosts serve it for every unknown address). */
R.notfound = (L) => {
  const block = (lang, level) => {
    const nf = get(lang, 'notfound');
    const links = ['home', 'features', 'download', 'faq'].map((id) => `<li><a href="${pageHref(L, id, lang)}"${lang !== L ? ` hreflang="${lang}"` : ''}>${esc(get(lang, `pages.${id}.nav`))}</a></li>`).join('');
    return `<section class="nf"${lang !== L ? ` lang="${lang}"` : ''} aria-labelledby="nf-${lang}"><h${level} id="nf-${lang}">${fmt(nf.h, lang)}</h${level}><p class="lead">${fmt(nf.lead, lang)}</p><ul class="chips">${links}</ul></section>`;
  };
  return `<div class="page-head"><div class="wrap narrow nf-wrap"><span class="nf-logo">${LOGO}</span>${block('nl', 1)}${block('en', 2)}</div></div>`;
};

// ------------------------------------------------------------------ render
const template = fs.readFileSync(path.join(src, 'template.html'), 'utf8');
const THEME_SCRIPT = /<script>([^<]*)<\/script>/.exec(template)?.[1];
if (!THEME_SCRIPT) throw new Error('template.html: het inline themascript ontbreekt');

function jsonLd(L) {
  const data = {
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: 'TeamBot',
    description: get(L, 'pages.home.description'),
    applicationCategory: 'BusinessApplication',
    operatingSystem: 'Windows 10, Windows 11',
    softwareVersion: VERSION,
    inLanguage: L,
    license: 'https://www.apache.org/licenses/LICENSE-2.0',
    isAccessibleForFree: true,
    offers: { '@type': 'Offer', price: '0', priceCurrency: 'EUR' },
    codeRepository: REPO_URL,
    ...(SITE_URL ? { url: absUrl(L, 'home') } : {}),
  };
  return `<script type="application/ld+json">${JSON.stringify(data).replace(/</g, '\\u003c')}</script>`;
}

// The stylesheet and the script are cached for a week (see _headers), so their address carries a fingerprint.
const ASSET_V = crypto.createHash('sha256').update(fs.readFileSync(path.join(src, 'site.css'))).update(fs.readFileSync(path.join(src, 'site.js'))).digest('hex').slice(0, 10);
const stamp = (html) => html.replace(/assets\/site\.(css|js)"/g, `assets/site.$1?v=${ASSET_V}"`);

function render(L, id) {
  const other = L === 'nl' ? 'en' : 'nl';
  const is404 = id === 'notfound';
  const navItems = (ids) => ids.map((p) => `<li><a href="${pageHref(L, p)}"${p === id ? ' aria-current="page"' : ''}>${esc(get(L, `pages.${p}.nav`))}</a></li>`).join('');
  const headLinks = is404
    ? '<meta name="robots" content="noindex">' + (SITE_URL ? `\n<base href="${esc(new URL(SITE_URL + '/').pathname)}">` : '')
    : SITE_URL
      ? [
          `<link rel="canonical" href="${esc(absUrl(L, id))}">`,
          ...LANGS.map((l) => `<link rel="alternate" hreflang="${l}" href="${esc(absUrl(l, id))}">`),
          `<link rel="alternate" hreflang="x-default" href="${esc(absUrl('nl', id))}">`,
          `<meta property="og:url" content="${esc(absUrl(L, id))}">`,
        ].join('\n')
      : `<link rel="alternate" hreflang="${other}" href="${esc(pageHref(L, id, other))}">`;
  const vars = {
    lang: L,
    locale: L === 'nl' ? 'nl_NL' : 'en_GB',
    altLocale: L === 'nl' ? 'en_GB' : 'nl_NL',
    title: id === 'home' ? get(L, 'pages.home.title') : `${get(L, `pages.${id}.title`)} · TeamBot`,
    description: get(L, `pages.${id}.description`),
    ogImage: (SITE_URL ? SITE_URL + '/' : rootOf(L)) + `img/og-${L}.png`,
    root: rootOf(L),
    home: pageHref(L, 'home'),
    dlHref: pageHref(L, 'download'),
    dlCurrent: id === 'download' ? ' aria-current="page"' : '',
    altHref: is404 ? pageHref(L, 'home', other) : pageHref(L, id, other),
    altLang: other,
    altCode: other.toUpperCase(),
    altName: get(other, 'meta.langName'),
    headLinks,
    jsonLd: id === 'home' ? jsonLd(L) : '',
    logo: LOGO,
    nav: navItems(NAV),
    menuNav: navItems([...NAV, 'download']),
    foot1: navItems(FOOT[0]),
    foot2: navItems(FOOT[1]),
    dlIcon: icon('download'),
    // code blocks scroll sideways on phones, so they must be reachable with the keyboard
    content: R[id](L).replace(/<pre>/g, '<pre tabindex="0">'),
  };
  return template.replace(/\{\{\{\s*([\w.]+)\s*\}\}\}|\{\{\s*([\w.]+)\s*\}\}/g, (_, rawKey, plain) => {
    const key = rawKey || plain;
    const v = key.startsWith('t.') ? get(L, key.slice(2)) : vars[key];
    if (v === undefined) throw new Error(`template.html: onbekende sleutel ${key}`);
    if (key.startsWith('t.')) return rawKey ? fmt(one(v), L) : esc(fill(one(v), L));
    return rawKey ? v : esc(v);
  });
}

/** Security and cache headers for Cloudflare Pages and Netlify (Vercel and GitHub Pages ignore this file). */
function headersFile() {
  const hash = crypto.createHash('sha256').update(THEME_SCRIPT).digest('base64');
  const csp = `default-src 'self'; script-src 'self' 'sha256-${hash}'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'none'; frame-ancestors 'none'`;
  return `/*
  Content-Security-Policy: ${csp}
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  Permissions-Policy: camera=(), microphone=(), geolocation=(), browsing-topics=()
  X-Frame-Options: DENY
/assets/*
  Cache-Control: public, max-age=604800
/img/*
  Cache-Control: public, max-age=604800
`;
}

export function build() {
  const started = Date.now();
  fs.rmSync(dist, { recursive: true, force: true });
  fs.mkdirSync(path.join(dist, 'en'), { recursive: true });
  for (const L of LANGS) for (const id of PAGES) fs.writeFileSync(path.join(dist, L === 'en' ? 'en' : '', slugOf(L, id)), stamp(render(L, id)));
  fs.writeFileSync(path.join(dist, '404.html'), stamp(render('nl', 'notfound')));
  // TeamBot 4 (installed on people's PCs) sends the bank's answer here: Enable Banking only accepts an https return
  // address. This page hands it on to TeamBot 4 on the owner's own computer; nothing is read or kept here.
  fs.writeFileSync(
    path.join(dist, 'bank.html'),
    '<!doctype html><html lang="nl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><meta name="referrer" content="no-referrer"><title>Terug naar TeamBot</title><link rel="icon" href="assets/favicon.svg" type="image/svg+xml"><link rel="stylesheet" href="assets/site.css"><script src="assets/bank.js" defer></script></head><body><main class="wrap narrow bank"><h1>Terug naar TeamBot</h1><p>Je wordt teruggestuurd naar TeamBot op je eigen computer.</p><p>Gebeurt er niets? Kopieer dan het adres van deze pagina en plak het in TeamBot bij Apps › Bank.</p><p lang="en">You are being sent back to TeamBot on your own computer. Nothing happening? Copy the address of this page and paste it in TeamBot under Apps › Bank.</p></main></body></html>',
  );
  // light minifying: drop comments and line breaks (the source keeps one property per line for readable diffs)
  const css = fs
    .readFileSync(path.join(src, 'site.css'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s*\n\s*/g, '')
    .replace(/\s*\{\s*/g, '{');
  fs.mkdirSync(path.join(dist, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(dist, 'assets/site.css'), css + '\n');
  fs.copyFileSync(path.join(src, 'site.js'), path.join(dist, 'assets/site.js'));
  fs.writeFileSync(path.join(dist, 'assets/favicon.svg'), FAVICON);
  fs.writeFileSync(path.join(dist, 'assets/bank.js'), "var m = /[?&]state=(?:(\\d{2,5})(?:\\.|%2E))?/i.exec(location.search); if (m) location.replace('http://127.0.0.1:' + (m[1] || '4747') + '/api/public/mcp/bank/callback' + location.search);\n");
  // only what a page uses: the screenshots of the slots, the social preview images and the touch icon
  fs.mkdirSync(path.join(dist, 'img'), { recursive: true });
  for (const f of [...usedImages, 'og-nl.png', 'og-en.png']) {
    if (fs.existsSync(path.join(imgDir, f))) fs.copyFileSync(path.join(imgDir, f), path.join(dist, 'img', f));
    else missing.add(f);
  }
  if (fs.existsSync(path.join(imgDir, 'apple-touch-icon.png'))) fs.copyFileSync(path.join(imgDir, 'apple-touch-icon.png'), path.join(dist, 'assets/apple-touch-icon.png'));
  else missing.add('apple-touch-icon.png');
  fs.writeFileSync(path.join(dist, '.nojekyll'), '');
  fs.writeFileSync(path.join(dist, '_headers'), headersFile());
  fs.writeFileSync(path.join(dist, 'robots.txt'), `User-agent: *\nAllow: /\n${SITE_URL ? `Sitemap: ${SITE_URL}/sitemap.xml\n` : ''}`);
  if (SITE_URL) {
    const entries = PAGES.flatMap((id) => LANGS.map((l) => `  <url><loc>${esc(absUrl(l, id))}</loc>${LANGS.map((x) => `<xhtml:link rel="alternate" hreflang="${x}" href="${esc(absUrl(x, id))}"/>`).join('')}</url>`)).join('\n');
    fs.writeFileSync(path.join(dist, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n${entries}\n</urlset>\n`);
  }
  const flags = Object.entries(FLAGS)
    .map(([k, v]) => `${v ? '' : '!'}${k}`)
    .join(' ');
  console.log(
    `website: ${PAGES.length * LANGS.length} pagina's + 404 in ${path.relative(repo, dist)} (${Date.now() - started} ms) · versie ${VERSION} · ${flags}` +
      (missing.size ? ` · ontbrekende afbeeldingen: ${[...missing].join(', ')}` : '') +
      (SITE_URL ? ` · ${SITE_URL}` : ' · zonder site-adres (relatieve og:image, geen sitemap)'),
  );
}

export { FLAGS, SHOTS, VERSION, INSTALLER, URLS };

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) build();
