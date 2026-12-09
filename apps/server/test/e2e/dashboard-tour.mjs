#!/usr/bin/env node
// Drives the built dashboard against a running engine through every screen, checks for console errors, failed
// requests and broken flows, and saves light and dark screenshots. Start the engine first:
//
//   node apps/server/test/e2e/serve-scripted.ts            (prints {"url", ...})
//   node apps/server/test/e2e/dashboard-tour.mjs <url> [outDir=docs/screenshots] [step,step,...]
//
// Uses playwright-core from the website package with the installed Edge, headless. Every non-loopback request is
// blocked. Exits 1 when a step fails.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../../../', import.meta.url));
const require = createRequire(`${repo}website/package.json`);
const { chromium } = require('playwright-core');
const nl = JSON.parse(fs.readFileSync(`${repo}apps/web/src/i18n/nl.json`, 'utf8'));
const en = JSON.parse(fs.readFileSync(`${repo}apps/web/src/i18n/en.json`, 'utf8'));
const flat = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (typeof v === 'object' ? flat(v, p + k + '.') : [[p + k, v]]));
const dict = { nl: new Map(flat(nl)), en: new Map(flat(en)) };
let lang = 'nl';
const t = (k, vars = {}) => {
  const v = dict[lang].get(k);
  if (v === undefined) throw new Error(`no key ${k}`);
  return v.replace(/\{(\w+)\}/g, (_, n) => vars[n] ?? '');
};

const base = process.argv[2];
const out = process.argv[3] ?? `${repo}docs/screenshots`;
const only = process.argv[4]?.split(',');
fs.mkdirSync(out, { recursive: true });
const host = new URL(base).host;
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'nl-NL', colorScheme: 'light', deviceScaleFactor: 1 });
await ctx.addInitScript(() => {
  if (!localStorage.getItem('teambot.theme')) localStorage.setItem('teambot.theme', 'light');
  if (!localStorage.getItem('teambot.locale')) localStorage.setItem('teambot.locale', 'nl');
});
const blocked = [];
await ctx.route('**/*', (route) => {
  const u = new URL(route.request().url());
  if (u.host === host || u.protocol === 'data:' || u.protocol === 'blob:') return route.continue();
  blocked.push(u.href);
  return route.abort();
});
const page = await ctx.newPage();
const problems = [];
page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') problems.push(`${m.type()}: ${m.text()}`); });
page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
page.on('response', (r) => { if (r.status() >= 400) problems.push(`http ${r.status()} ${r.request().method()} ${r.url().replace(base, '')}`); });
page.on('requestfailed', (r) => { if (!r.url().includes('/events') && !r.url().includes('/live') && !r.url().endsWith('/favicon.svg')) problems.push(`failed ${r.method()} ${r.url().replace(base, '')} ${r.failure()?.errorText}`); });

const results = [];
const log = (...a) => console.log(...a);
const wait = (ms) => page.waitForTimeout(ms);
const main = () => page.locator('main');
const mainText = async () => (await main().innerText().catch(() => '')).replace(/\s+/g, ' ');
const toastText = async () => (await page.locator('[data-toast], [role=status]').allInnerTexts().catch(() => [])).join(' | ').replace(/\s+/g, ' ');

async function snap(name) {
  await page.mouse.move(1279, 799);
  await wait(250);
  await page.screenshot({ path: `${out}/${name}.png` });
}

/** Light shot, flip the theme with the sidebar button, dark shot, flip back. */
async function both(name, { reopen } = {}) {
  await snap(`${name}-light`);
  await page.keyboard.press('Escape').catch(() => {});
  const toDark = page.getByRole('button', { name: t('theme.toDark') }).first();
  await toDark.click();
  await wait(300);
  const isDark = await page.evaluate(() => document.documentElement.classList.contains('dark'));
  if (!isDark) problems.push('theme toggle did not switch to dark');
  if (reopen) await reopen();
  await snap(`${name}-dark`);
  await page.keyboard.press('Escape').catch(() => {});
  await page.getByRole('button', { name: t('theme.toLight') }).first().click();
  await wait(300);
}

/** For open dialogs: the sidebar toggle is behind the modal overlay, so flip the class the ThemeProvider sets. */
async function bothDialog(name) {
  await snap(`${name}-light`);
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  await snap(`${name}-dark`);
  await page.evaluate(() => document.documentElement.classList.remove('dark'));
}

async function step(name, fn) {
  if (only && !only.includes(name)) return;
  problems.length = 0;
  let error;
  try {
    await fn();
  } catch (err) {
    error = err instanceof Error ? err.message.split('\n')[0] : String(err);
    await page.screenshot({ path: `${out}/_fail-${name}.png` }).catch(() => {});
  }
  await wait(300);
  const r = { name, ok: !error && problems.length === 0, error, problems: [...problems] };
  results.push(r);
  log(`== ${name}: ${error ? 'ERROR ' + error : 'ok'}${problems.length ? ` (${problems.length} problems)` : ''}`);
  for (const p of problems) log('   ' + p);
}

async function go(path) {
  await page.goto(base + path, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
  await wait(600);
}

// ─────────────────────────────────────────────────────────────── screens
await step('today', async () => {
  await go('/');
  log('   ' + (await mainText()).slice(0, 300));
  await both('01-today');
});

await step('chat', async () => {
  await go('/chat');
  const box = page.locator('#chat-input');
  await box.fill('Wat kun je allemaal voor me doen?');
  await box.press('Enter');
  await page.waitForSelector(`[aria-label="${t('chat.typing')}"]`, { timeout: 5000 });
  await wait(900);
  await snap('02-chat-streaming-light');
  const mid = await page.locator('[role=log]').innerText();
  log('   mid-stream: ' + JSON.stringify(mid.slice(-120)));
  await page.waitForSelector(`[aria-label="${t('chat.typing')}"]`, { state: 'detached', timeout: 15000 });
  await wait(1200);
  const logText = await page.locator('[role=log]').innerText();
  const count = (logText.match(/Waar zal ik mee beginnen\?/g) ?? []).length;
  if (count !== 1) problems.push(`reply shown ${count} times after streaming`);
  await box.fill('Onthoud dat we geen betaalde links kopen voor example.nl.');
  await box.press('Enter');
  await wait(3500);
  const t2 = await page.locator('[role=log]').innerText();
  if (!t2.includes('Genoteerd')) problems.push('memory reply missing');
  await both('02-chat');
});

await step('decision-ask', async () => {
  await go('/chat');
  await page.getByRole('link', { name: t('chat.new') }).first().click();
  await wait(500);
  const box = page.locator('#chat-input');
  await box.fill('Moeten we 500 euro per maand in linkbuilding voor example.nl steken?');
  await box.press('Enter');
  await wait(6000);
  log('   ' + (await page.locator('[role=log]').innerText()).replace(/\s+/g, ' ').slice(0, 400));
});

await step('assignment', async () => {
  await go('/');
  await page.keyboard.press('Control+k');
  const input = page.getByPlaceholder(t('command.placeholder'));
  await input.fill('Verbeter de homepage-titel van example.nl zodat meer mensen doorklikken');
  await wait(400);
  await bothDialog('03-assignment');
  await page.getByRole('option', { name: new RegExp(t('command.newTask')) }).click();
  await page.waitForURL(/\/runs\?task=/, { timeout: 5000 });
  await wait(2500);
  log('   ' + page.url().replace(base, ''));
  log('   ' + (await mainText()).slice(0, 400));
});

await step('inbox', async () => {
  await go('/inbox');
  const text = await mainText();
  log('   ' + text.slice(0, 400));
  if (!/site_publish/.test(text)) problems.push('tool approval not in inbox');
  const input = main().locator(`dl[aria-label="${t('approval.input')}"]`, { hasText: 'Zonnepanelen vergelijken' });
  if (!(await input.count())) problems.push('approval does not show the tool input');
  await both('04-inbox');
  const card = page.locator('article', { hasText: 'site_publish' }).first();
  await card.getByRole('button', { name: t('approval.approve') }).click();
  await wait(2500);
  const after = await mainText();
  log('   after: ' + after.slice(0, 300));
  await both('04-inbox-after');
});

await step('decisions', async () => {
  await go('/decisions');
  log('   ' + (await mainText()).slice(0, 500));
  await both('05-decisions');
  await page.getByRole('tab', { name: t('decisions.tabChanges') }).click();
  await wait(800);
  const changes = await mainText();
  log('   changes: ' + changes.slice(0, 600));
  if (!/example\.nl/.test(changes)) problems.push('applied change not in the change ledger');
  await both('05-changes', { reopen: async () => {} });
});

await step('runs', async () => {
  await go('/runs');
  log('   ' + (await mainText()).slice(0, 400));
  await both('06-runs');
  const firstTask = main().locator('a[href*="task="], button').filter({ hasText: /linkbuilding/i }).first();
  if (await firstTask.count()) {
    await firstTask.click();
    await wait(1500);
    log('   detail: ' + (await mainText()).slice(0, 600));
    await both('06-runs-task');
  } else problems.push('no task row to open');
});

await step('team', async () => {
  await go('/team');
  await wait(800);
  log('   ' + (await mainText()).slice(0, 300));
  await both('07-team');
  await page.getByRole('button', { name: t('team.newAgent') }).first().click();
  await page.locator('#agent-description').fill('Iemand die elke ochtend nieuwe klantreviews leest, klachten samenvat en een antwoord klaarzet.');
  await wait(300);
  await bothDialog('08-new-agent-describe');
  await page.getByRole('button', { name: t('team.makeDraft') }).click();
  await page.waitForSelector('#draft-name', { timeout: 10000 });
  await wait(500);
  await bothDialog('08-new-agent-draft');
  await page.getByRole('button', { name: t('team.create') }).click();
  await wait(1500);
  log('   after create: ' + page.url().replace(base, '') + ' ' + (await mainText()).slice(0, 300));
  await bothDialog('09-agent-detail');
  await page.keyboard.press('Escape');
  await go('/team');
  await wait(800);
  await both('07-team-orgchart');
});

await step('agent-usage', async () => {
  await go('/team');
  await main().getByText(t('team.viewList'), { exact: true }).first().click();
  await wait(500);
  await main().locator('table button', { hasText: 'Chef-staf' }).first().click();
  await wait(1200);
  const sheet = page.locator('[role=dialog]');
  const text = (await sheet.innerText()).replace(/\s+/g, ' ');
  const usage = new RegExp(dict[lang].get('team.usageToday').replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\\?\{\w+\\?\}|\{\w+\}/g, '[\\d.,]+'));
  log('   ' + text.slice(0, 400));
  if (!usage.test(text)) problems.push('agent sheet shows no usage today');
  await bothDialog('09-agent-usage');
  await sheet.locator('#agent-tokens').scrollIntoViewIfNeeded();
  await wait(300);
  if (!(await sheet.locator('#agent-turns').count())) problems.push('no CLI-turn limit field on the agent');
  await bothDialog('09-agent-limits');
  await page.keyboard.press('Escape');
  await page.getByText(t('team.viewChart'), { exact: true }).first().click().catch(() => {});
});

await step('goals', async () => {
  await go('/goals');
  await page.getByRole('button', { name: t('goals.new') }).first().click();
  await page.locator('#g-title').fill('Meer organische klikken voor example.nl');
  await page.locator('#g-desc').fill('Binnen drie maanden 25% meer klikken uit Google, zonder betaalde links.');
  await page.getByRole('button', { name: t('goals.addKpi') }).click();
  await page.getByLabel(t('goals.kpiName')).fill('Klikken per maand');
  await page.getByLabel(t('goals.kpiTarget')).fill('1100');
  await page.getByLabel(t('goals.kpiUnit')).fill('klikken');
  await page.getByLabel(t('goals.kpiMeasure')).fill('gsc:clicks site=example.nl 28d');
  await page.getByLabel(t('goals.kpiBaseline')).fill('862');
  await page.getByRole('button', { name: t('goals.addMilestone') }).click();
  await page.getByLabel(t('goals.milestoneTitle'), { exact: true }).fill('Twaalf pagina\'s op positie 8-15 verbeterd');
  await bothDialog('10-goal-dialog');
  await page.getByRole('button', { name: t('common.save') }).click();
  await wait(1500);
  log('   ' + (await mainText()).slice(0, 400));
  await both('10-goals');
});

await step('memory', async () => {
  await go('/memory');
  await wait(800);
  const text = await mainText();
  log('   ' + text.slice(0, 400));
  if (!/betaalde links/.test(text)) problems.push('saved memory not listed');
  await both('11-memory');
  await main().getByRole('button', { name: t('memory.why') }).first().click();
  await wait(800);
  log('   why: ' + (await page.locator('[role=dialog]').innerText().catch(() => '(no dialog)')).replace(/\s+/g, ' ').slice(0, 300));
  await bothDialog('11-memory-why');
  await page.keyboard.press('Escape');
  await wait(300);
  await main().getByRole('button', { name: t('memory.edit') }).first().click();
  const box = main().locator('textarea').first();
  await box.fill('We kopen geen betaalde links voor example.nl, ook geen linkruil.');
  await main().getByRole('button', { name: t('common.save') }).first().click();
  await wait(1200);
  if (!/linkruil/.test(await mainText())) problems.push('edit not shown');
  await page.getByRole('tab', { name: t('memory.tabJournal') }).click();
  await wait(1000);
  log('   journal: ' + (await mainText()).slice(0, 500));
  await both('12-memory-journal');
  await main().getByRole('button', { name: t('memory.undo') }).first().click();
  await wait(1500);
  log('   toast: ' + (await toastText()));
  await page.getByRole('tab', { name: t('memory.tabBrowse') }).click();
  await wait(1200);
  const afterUndo = await mainText();
  if (/linkruil/.test(afterUndo) || !/betaalde links/.test(afterUndo)) problems.push('edit not undone: ' + afterUndo.slice(0, 200));
  await main().getByRole('button', { name: t('memory.forget') }).first().click();
  await wait(400);
  log('   confirm: ' + (await page.locator('[role=dialog],[role=alertdialog]').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 200));
  await bothDialog('12-memory-forget');
  await page.getByRole('button', { name: t('memory.forgetConfirm') }).click();
  await wait(1200);
  if (/betaalde links/.test(await mainText())) problems.push('item still listed after forget');
  await page.getByRole('tab', { name: t('memory.tabJournal') }).click();
  await wait(1000);
  const j = await mainText();
  log('   journal after forget: ' + j.slice(0, 400));
  if (!j.includes(t('memory.forgottenEntry'))) problems.push('forget entry text missing');
  if (/betaalde links/.test(j)) problems.push('forgotten text still in journal');
});

await step('skills', async () => {
  await go('/skills');
  await wait(800);
  await both('13-skills');
  await main().getByText('domain-choice').first().click();
  await wait(1200);
  log('   skill: ' + (await page.locator('[role=dialog]').innerText().catch(async () => await mainText())).replace(/\s+/g, ' ').slice(0, 300));
  await bothDialog('13-skill-detail');
  await page.keyboard.press('Escape');
  await page.getByRole('tab', { name: t('skills.tabKnowledge') }).click();
  await wait(800);
  log('   knowledge: ' + (await mainText()).slice(0, 300));
  await both('13-knowledge', { reopen: async () => {} });
});

await step('routines', async () => {
  await go('/routines');
  await wait(800);
  await both('14-routines');
  await page.getByRole('button', { name: t('routines.new') }).first().click();
  await wait(600);
  const dlg = page.locator('[role=dialog]');
  log('   dialog: ' + (await dlg.innerText()).replace(/\s+/g, ' ').slice(0, 500));
  await bothDialog('14-routine-dialog');
});

await step('computers', async () => {
  await go('/computers');
  await both('15-computers');
});

await step('logins', async () => {
  await go('/logins');
  await page.getByRole('button', { name: t('logins.new') }).first().click();
  await wait(600);
  const dlg = page.locator('[role=dialog]');
  log('   dialog: ' + (await dlg.innerText()).replace(/\s+/g, ' ').slice(0, 500));
  await bothDialog('16-login-dialog');
});

await step('settings', async () => {
  await go('/settings');
  await both('17-settings-general');
  for (const [key, name] of [['settings.tabProviders', '17-settings-models'], ['settings.tabChannels', '17-settings-channels'], ['settings.tabMcp', '17-settings-mcp'], ['settings.tabSecurity', '17-settings-security'], ['settings.tabQuality', '17-settings-quality']]) {
    await page.getByRole('tab', { name: t(key) }).click();
    await wait(900);
    log(`   ${key}: ` + (await mainText()).slice(0, 300));
    await both(name, { reopen: async () => {} });
  }
  await page.getByRole('tab', { name: t('settings.tabDevices') }).click();
  await wait(600);
  await page.getByRole('button', { name: t('devices.pair') }).first().click();
  await wait(1200);
  const qr = await page.locator('svg[aria-label], [aria-label*="QR"]').count();
  log('   devices: qr elements=' + qr + ' ' + (await mainText()).slice(0, 300));
  if (!qr) problems.push('no QR shown after creating a pairing code');
  await both('17-settings-devices', { reopen: async () => {} });
});

await step('today-after', async () => {
  await go('/');
  await wait(600);
  const text = await mainText();
  log('   ' + text.slice(0, 300));
  if (!/Resultaten/.test(text) || /Nog geen resultaten vandaag/.test(text)) problems.push('today shows no results after the finished task');
  await both('01-today-after');
});

await step('phone', async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  try {
    for (const [path, name] of [['/', '19-phone-today'], ['/inbox', '19-phone-inbox'], ['/runs', '19-phone-tasks'], ['/chat', '19-phone-chat']]) {
      await go(path);
      const wide = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      if (wide) problems.push(`${path}: page scrolls sideways at 390 px`);
      await page.screenshot({ path: `${out}/${name}-light.png` });
      await page.evaluate(() => document.documentElement.classList.add('dark'));
      await wait(200);
      await page.screenshot({ path: `${out}/${name}-dark.png` });
      await page.evaluate(() => document.documentElement.classList.remove('dark'));
    }
    await go('/');
    await page.getByRole('button', { name: t('nav.menu') }).click();
    await wait(400);
    await page.screenshot({ path: `${out}/19-phone-menu-light.png` });
  } finally {
    await page.setViewportSize({ width: 1280, height: 800 });
  }
});

/** Dutch UI strings (no placeholders) that differ from every English string; a whole element with one is untranslated. */
const englishValues = new Set(dict.en.values());
const dutchChrome = new Set([...dict.nl.values()].filter((s) => s.length >= 6 && !s.includes('{') && !englishValues.has(s)));

await step('english', async () => {
  await go('/');
  await page.getByRole('button', { name: t('language.switch') }).click();
  lang = 'en';
  await wait(800);
  const text = await mainText();
  log('   ' + text.slice(0, 300));
  await snap('18-today-en-light');
  for (const p of ['/chat', '/inbox', '/team', '/goals', '/runs', '/decisions', '/skills', '/memory', '/routines', '/computers', '/logins', '/settings']) {
    await go(p);
    const txt = await mainText();
    const leaves = await page.evaluate(() => [...document.querySelectorAll('main *, nav *')].filter((e) => !e.children.length).map((e) => e.textContent.trim()));
    const dutch = [...new Set(leaves.filter((s) => dutchChrome.has(s)))];
    if (dutch.length) problems.push(`${p}: Dutch UI text in English: ${dutch.slice(0, 5).join(' | ')}`);
    const raw = txt.match(/\b[a-z]+\.[a-z][A-Za-z]+\b/g)?.filter((w) => dict.en.has(w));
    if (raw?.length) problems.push(`${p}: raw i18n keys: ${raw.join(', ')}`);
  }
  await go('/');
  await snap('18-today-en-light');
  await page.getByRole('button', { name: t('language.switch') }).click();
  lang = 'nl';
  await wait(500);
});

log('\nblocked:', blocked.length ? [...new Set(blocked)].join(', ') : 'none');
log('summary:', results.map((r) => `${r.name}=${r.ok ? 'ok' : 'FAIL'}`).join(' '));
await browser.close();
if (results.some((r) => !r.ok)) process.exitCode = 1;
