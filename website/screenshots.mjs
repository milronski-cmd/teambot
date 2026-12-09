// pnpm website:screenshots — real screenshots of the TeamBot 5 dashboard (apps/web) for the website, plus the social
// preview images (og-nl.png, og-en.png) and the touch icon.
// Builds the dashboard in mock mode (the in-memory demo backend with fictional Dutch data: no engine, no network, no
// real user data) into a temporary folder, serves it on a random loopback port, and photographs it with the installed
// Edge or Chrome (headless, playwright-core) in Dutch and English, light and dark. Every request that does not go to
// that local server is blocked. The clock in the page is fixed (Wednesday 9 December 2026, 09:40) so the greeting and
// the "25 minutes ago" texts are the same on every run.
// Output in website/src/img: <slot>-<nl|en>-<light|dark>.webp (encoded by the browser itself; no image tools needed),
// og-<nl|en>.png (1200×630) and apple-touch-icon.png (180×180).
// Options: --dist <dir>   use an existing mock build (vite build --mode mock) instead of building one
//          --only a,b     only these slots
//          --images       only the social preview images and the touch icon (uses today-<lang>-light.webp)
// Env: TEAMBOT_E2E_BROWSER=msedge|chrome. Hard time-out: 6 minutes.
// Which slot appears where is set in website/src/shots.json; alt texts are under shots.<slot> in nl.json/en.json.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const killer = setTimeout(() => {
  console.error('website:screenshots: time-out na 6 minuten');
  process.exit(2);
}, 360_000);
killer.unref();

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');
const webDir = path.join(repo, 'apps/web');
const out = path.join(here, 'src/img');
const require = createRequire(path.join(here, 'package.json'));
const { chromium } = require('playwright-core');
const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const only = arg('--only')?.split(',').map((s) => s.trim());
const imagesOnly = process.argv.includes('--images');

// ---------------------------------------------------------------- what to photograph
const TEXT = {
  nl: { changes: 'Wijzigingen', devices: 'Apparaten', pair: 'Koppelcode maken', ask: 'Welk domein kiezen we voor de nieuwe warmtepomp-site?' },
  en: { changes: 'Changes', devices: 'Devices', pair: 'Create pairing code', ask: 'Which domain should we pick for the new heat pump site?' },
};
const DESKTOP = { vw: 1280, vh: 800, dsf: 1.5 };
/** clip "main": the content area next to the sidebar, the full height of the window. */
const SHOTS = imagesOnly
  ? []
  : [
      { slot: 'today', path: '/', ...DESKTOP },
      { slot: 'chat', path: '/chat', ...DESKTOP, clip: 'main', act: chat },
      { slot: 'decisions', path: '/decisions', ...DESKTOP, clip: 'main' },
      { slot: 'changes', path: '/decisions', ...DESKTOP, clip: 'main', act: (p, t) => p.getByRole('tab', { name: t.changes }).click() },
      { slot: 'runs', path: '/runs', ...DESKTOP, clip: 'main' },
      { slot: 'team', path: '/team', ...DESKTOP, clip: 'main' },
      { slot: 'goals', path: '/goals', ...DESKTOP, clip: 'main' },
      { slot: 'skills', path: '/skills', ...DESKTOP, clip: 'main' },
      { slot: 'memory', path: '/memory', ...DESKTOP, clip: 'main' },
      { slot: 'routines', path: '/routines', ...DESKTOP, clip: 'main' },
      { slot: 'devices', path: '/settings', ...DESKTOP, clip: 'main', act: devices },
      { slot: 'phone', path: '/inbox', vw: 390, vh: 844, dsf: 2 },
    ].filter((s) => !only || only.includes(s.slot));

async function chat(page, t) {
  const box = page.getByRole('textbox').last();
  await box.fill(t.ask);
  await box.press('Enter');
  // the demo backend streams the canned reply word by word, then the task reports back with its result card
  await page.waitForTimeout(9000);
  await page.mouse.move(0, 0);
}
async function devices(page, t) {
  await page.getByRole('tab', { name: t.devices }).click();
  await page.getByRole('button', { name: t.pair }).click();
  await page.waitForTimeout(800);
}

// ---------------------------------------------------------------- 1. the dashboard in mock mode, on a random port
let tmp = null;
let server = null;
let base = '';
if (SHOTS.length) {
  let dist = arg('--dist') && path.resolve(arg('--dist'));
  if (!dist) {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-site-shots-'));
    dist = path.join(tmp, 'web');
    const vite = path.join(path.dirname(createRequire(path.join(webDir, 'package.json')).resolve('vite/package.json')), 'bin/vite.js');
    console.log('• dashboard bouwen in demomodus (vite build --mode mock)');
    const r = spawnSync(process.execPath, [vite, 'build', '--mode', 'mock', '--outDir', dist, '--emptyOutDir', '--logLevel', 'error'], { cwd: webDir, stdio: 'inherit', windowsHide: true });
    if (r.status !== 0) throw new Error('website:screenshots: het dashboard kon niet worden gebouwd');
  }
  if (!fs.existsSync(path.join(dist, 'index.html'))) throw new Error(`website:screenshots: geen index.html in ${dist}`);
  const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.woff2': 'font/woff2', '.png': 'image/png' };
  server = http.createServer((req, res) => {
    let rel;
    try {
      rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    } catch {
      res.writeHead(400).end();
      return;
    }
    let file = path.join(dist, rel);
    if (!file.startsWith(dist)) {
      res.writeHead(403).end();
      return;
    }
    // single-page app: every route without a file gets index.html
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(dist, 'index.html');
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(fs.readFileSync(file));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
}

// ---------------------------------------------------------------- 2. photograph
const browser = await chromium.launch({ channel: process.env.TEAMBOT_E2E_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chrome'), headless: true });
// PNG → WebP in the browser itself (canvas), so no image library is needed.
const conv = await (await browser.newContext()).newPage();
async function toWebp(png) {
  const b64 = await conv.evaluate(async (data) => {
    const img = new Image();
    img.src = 'data:image/png;base64,' + data;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    c.getContext('2d').drawImage(img, 0, 0);
    return c.toDataURL('image/webp', 0.82).split(',')[1];
  }, png.toString('base64'));
  return Buffer.from(b64, 'base64');
}

fs.mkdirSync(out, { recursive: true });
const made = [];
let failed = 0;
try {
  const host = base && new URL(base).host;
  for (const lang of ['nl', 'en']) {
    for (const theme of ['light', 'dark']) {
      for (const s of SHOTS) {
        const ctx = await browser.newContext({ viewport: { width: s.vw, height: s.vh }, deviceScaleFactor: s.dsf, colorScheme: theme, locale: lang === 'nl' ? 'nl-NL' : 'en-GB', reducedMotion: 'reduce' });
        await ctx.route('**/*', (route) => (new URL(route.request().url()).host === host ? route.continue() : route.abort()));
        await ctx.addInitScript(([th, l]) => {
          localStorage.setItem('teambot.theme', th);
          localStorage.setItem('teambot.locale', l);
        }, [theme, lang]);
        const page = await ctx.newPage();
        const errors = [];
        page.on('pageerror', (e) => errors.push(e.message));
        await page.clock.setFixedTime(new Date('2026-12-09T09:40:00'));
        const name = `${s.slot}-${lang}-${theme}`;
        try {
          await page.goto(base + s.path, { waitUntil: 'load' });
          await page.waitForSelector('main h1, main [role="tablist"], main textarea', { timeout: 15000 });
          await page.waitForTimeout(1600);
          if (s.act) await s.act(page, TEXT[lang]);
          // no focus ring from the scripted click in the picture
          await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
          await page.waitForTimeout(600);
          let clip;
          if (s.clip === 'main') {
            const b = await page.locator('main').boundingBox();
            clip = { x: Math.round(b.x), y: 0, width: Math.round(b.width), height: s.vh };
          }
          const webp = await toWebp(await page.screenshot({ clip, animations: 'disabled', caret: 'hide' }));
          fs.writeFileSync(path.join(out, `${name}.webp`), webp);
          made.push(`${name}.webp (${Math.round(webp.length / 1024)} kB)`);
          if (errors.length) console.warn(`  let op, paginafout bij ${name}: ${errors[0]}`);
        } catch (e) {
          failed++;
          console.error(`✖ ${name}: ${e.message.split('\n')[0]}`);
        }
        await ctx.close();
      }
    }
  }

  // ---------------------------------------------------------------- 3. social preview images and touch icon
  if (!only) {
    const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const face = (bg, fg) =>
      `<svg viewBox="0 0 32 32" xmlns="http://www.w3.org/2000/svg"><rect width="32" height="32" rx="8" fill="${bg}"/><circle cx="11" cy="13" r="3" fill="${fg}"/><circle cx="21" cy="13" r="3" fill="${fg}"/><path d="M9 21c2 2.5 12 2.5 14 0" stroke="${fg}" stroke-width="2.2" fill="none" stroke-linecap="round"/></svg>`;
    const ctx = await browser.newContext({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
    await ctx.route('**/*', (route) => (route.request().url().startsWith('data:') ? route.continue() : route.abort()));
    const page = await ctx.newPage();
    for (const lang of ['nl', 'en']) {
      const t = JSON.parse(fs.readFileSync(path.join(here, `src/${lang}.json`), 'utf8')).home.hero;
      const shotFile = path.join(out, `today-${lang}-light.webp`);
      if (!fs.existsSync(shotFile)) throw new Error(`website:screenshots: ${path.basename(shotFile)} ontbreekt; maak eerst de schermafbeeldingen`);
      const shot = `data:image/webp;base64,${fs.readFileSync(shotFile).toString('base64')}`;
      await page.setContent(`<!doctype html><html><head><meta charset="utf-8"><style>
        *{box-sizing:border-box;margin:0}
        body{width:1200px;height:630px;overflow:hidden;font-family:"Segoe UI Variable Display","Segoe UI",system-ui,sans-serif;color:oklch(0.22 0.015 255);
          background:radial-gradient(60% 70% at 15% 0%,oklch(0.93 0.04 190 / 0.7),transparent 70%),oklch(0.982 0.003 240)}
        .text{position:absolute;left:72px;top:72px;width:520px}
        .brand{display:flex;align-items:center;gap:14px;font-size:30px;font-weight:650;letter-spacing:-0.01em}
        .brand svg{width:56px;height:56px}
        h1{margin-top:44px;font-size:52px;line-height:1.1;font-weight:700;letter-spacing:-0.025em;text-wrap:balance}
        p{margin-top:28px;font-size:23px;line-height:1.45;color:oklch(0.42 0.015 255)}
        .shot{position:absolute;left:640px;top:84px;width:760px;border-radius:16px;border:1px solid oklch(0.85 0.008 250);
          box-shadow:0 24px 60px -12px oklch(0.2 0.02 255 / 0.28),0 2px 8px oklch(0.2 0.02 255 / 0.08)}
      </style></head><body><div class="text"><div class="brand">${face('#0f766e', '#fff')}<span>TeamBot</span></div><h1>${esc(t.h1).replace(/-/g, "\u2011")}</h1><p>${esc(t.facts.join(' · '))}</p></div><img class="shot" src="${shot}" alt=""></body></html>`);
      await page.evaluate(() => Promise.all([...document.images].map((i) => i.decode())));
      fs.writeFileSync(path.join(out, `og-${lang}.png`), await page.screenshot({ type: 'png' }));
      made.push(`og-${lang}.png`);
    }
    await page.setViewportSize({ width: 180, height: 180 });
    await page.setContent(`<!doctype html><html><head><style>*{margin:0}body{width:180px;height:180px;overflow:hidden}svg{display:block;width:180px;height:180px}</style></head><body>${face('#0f766e', '#fff').replace('rx="8"', 'rx="0"')}</body></html>`);
    fs.writeFileSync(path.join(out, 'apple-touch-icon.png'), await page.screenshot({ type: 'png' }));
    made.push('apple-touch-icon.png');
    await ctx.close();
  }
} finally {
  await browser.close();
  server?.close();
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
}
for (const m of made) console.log(`  ${m}`);
console.log(`website:screenshots: ${made.length} gemaakt in ${path.relative(repo, out)}${failed ? `, ${failed} mislukt` : ''}`);
process.exit(failed ? 1 : 0);
