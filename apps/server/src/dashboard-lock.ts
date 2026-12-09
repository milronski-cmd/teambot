import { createHash } from "node:crypto";
import type { Context } from "hono";
import { API_PREFIX, Api, DEVICE_TOKEN_STORAGE_KEY } from "@teambot/contracts";
import type { AppEnv } from "./http.ts";
import { createTranslator, requestedLocale, type Locale } from "./i18n.ts";

const STYLE = `body{margin:0;font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;background:#f6f7f7;color:#1c2424}
main{max-width:22rem;margin:12vh auto;padding:1.5rem;background:#fff;border:1px solid #dde3e2;border-radius:12px}
h1{margin:0 0 .5rem;font-size:1.15rem;color:#0f766e}p{margin:.5rem 0}label{display:block;margin-top:1rem;font-size:.85rem}
input{box-sizing:border-box;width:100%;margin-top:.25rem;padding:.55rem .7rem;font:inherit;letter-spacing:.15em;text-transform:uppercase;border:1px solid #c5cecd;border-radius:8px}
button{margin-top:.75rem;padding:.55rem 1rem;font:inherit;color:#fff;background:#0f766e;border:0;border-radius:8px}
@media (prefers-color-scheme:dark){body{background:#101616;color:#e4ecea}main{background:#172020;border-color:#2b3837}input{background:#101616;color:inherit;border-color:#3a4a48}h1{color:#5eead4}}`;

/**
 * The page's only code: the iPhone app's web view puts the device token in localStorage before any script runs; this
 * trades it for the device cookie (same origin, token in a header) and reloads into the dashboard. A browser without
 * a token can pair here with a code from the PC. A reload that still lands here shows the message instead of looping.
 */
function script(texts: Record<string, string>): string {
  const json = JSON.stringify(texts).replace(/</g, "\\u003c");
  return `(function(){var T=${json},K=${JSON.stringify(DEVICE_TOKEN_STORAGE_KEY)},S=${JSON.stringify(API_PREFIX + Api.dashboardSession.path)},P=${JSON.stringify(API_PREFIX + Api.pair.path)};
var msg=document.getElementById("msg"),form=document.getElementById("pair");
function show(t){msg.textContent=t;form.hidden=false;}
function enter(token){return fetch(S,{method:"POST",headers:{authorization:"Bearer "+token},credentials:"same-origin"}).then(function(r){
if(!r.ok)throw T.notPaired;var last=+(sessionStorage.getItem("teambot.enter")||0);
if(Date.now()-last<15000){show(T.failed);return;}sessionStorage.setItem("teambot.enter",String(Date.now()));location.reload();});}
var token=null;try{token=localStorage.getItem(K);}catch(e){}
if(token)enter(token).catch(function(){show(T.notPaired);});else show(T.notPaired);
form.addEventListener("submit",function(e){e.preventDefault();var code=form.elements.code.value.replace(/\\s+/g,"").toUpperCase();
fetch(P,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({code:code,name:T.browserName,platform:"web"})}).then(function(r){
if(r.status===429)throw T.tooMany;if(!r.ok)throw T.wrongCode;return r.json();}).then(function(j){try{localStorage.setItem(K,j.token);}catch(e){}return enter(j.token);})
.catch(function(err){show(typeof err==="string"?err:T.failed);});});})();`;
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
const sha256 = (s: string) => `'sha256-${createHash("sha256").update(s).digest("base64")}'`;

interface Page {
  html: string;
  csp: string;
}

function render(locale: Locale): Page {
  const t = createTranslator(locale);
  const texts = {
    notPaired: t("dashboardLock.notPaired"),
    failed: t("dashboardLock.failed"),
    wrongCode: t("dashboardLock.wrongCode"),
    tooMany: t("dashboardLock.tooMany"),
    browserName: t("dashboardLock.browserName"),
  };
  const js = script(texts);
  const html = `<!doctype html><html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>TeamBot</title><style>${STYLE}</style></head><body><main>
<h1>TeamBot</h1><p id="msg" role="status">${escapeHtml(t("dashboardLock.checking"))}</p>
<form id="pair" hidden><label for="code">${escapeHtml(t("dashboardLock.code"))}</label><input id="code" name="code" autocomplete="one-time-code" required>
<button type="submit">${escapeHtml(t("dashboardLock.pair"))}</button></form></main><script>${js}</script></body></html>`;
  const csp = `default-src 'none'; script-src ${sha256(js)}; style-src ${sha256(STYLE)}; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`;
  return { html, csp };
}

const pages = new Map<Locale, Page>();

/**
 * What another host gets instead of the dashboard while it has no device cookie (401): a sign-in page with none of
 * the dashboard's code or data. In the device's language (Accept-Language) when that is Dutch or English, otherwise
 * in Settings.locale.
 */
export const dashboardLockPage =
  (fallback: () => Locale) =>
  (c: Context<AppEnv>): Response => {
    const locale = requestedLocale(c.req.header("accept-language")) ?? fallback();
    return lockPageIn(c, locale);
  };

function lockPageIn(c: Context<AppEnv>, locale: Locale): Response {
  let page = pages.get(locale);
  if (!page) pages.set(locale, (page = render(locale)));
  c.header("Content-Security-Policy", page.csp);
  c.header("Cache-Control", "no-store");
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "no-referrer");
  return c.html(c.req.method === "HEAD" ? "" : page.html, 401);
}
