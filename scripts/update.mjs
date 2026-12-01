// Update the installed TeamBot on this computer in one command, safely (the owner, 25 Nov 2026: "tests moeten slagen,
// controle na installatie, automatisch terugzetten").
//
//   node scripts/update.mjs [--version 4.19.0] [--skip-build]
//
// 1. version: --version, or the patch number + 1 (package.json), and a CHANGELOG entry from the commits (unless written);
// 2. typecheck + the full test suite must pass (one rerun of failing files, for a flaky timing test); else 1. is undone;
// 3. npm run dist:win → release/TeamBot-Setup-<version>.exe;
// 4. TeamBot is closed and its data folder copied to %APPDATA%\TeamBot-backup-voor-<version> (the last 3 are kept);
// 5. silent install, TeamBot started, then checked: it answers on the new version, and POST /mcp/health says every
//    app still works;
// 6. if a check fails: TeamBot closed, the previous installer reinstalled, the data folder put back, TeamBot started.
import { spawnSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const args = process.argv.slice(2);
const opt = (n) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : undefined);
const flag = (n) => args.includes(`--${n}`);
const APPDATA = process.env.APPDATA;
const DATA = path.join(APPDATA, 'TeamBot');
const EXE = path.join(process.env.LOCALAPPDATA, 'Programs', 'teambot', 'TeamBot.exe');
const PORT = 4747;
const KEEP_BACKUPS = 3;

const log = (s) => console.log(`[update] ${s}`);
const die = (s) => {
  console.error(`[update] STOP: ${s}`);
  process.exit(1);
};
const run = (cmd, a, o = {}) => spawnSync(cmd, a, { stdio: 'inherit', shell: true, cwd: root, ...o }).status === 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const vparts = (v) => v.split('.').map(Number);
const vcmp = (a, b) => {
  const x = vparts(a), y = vparts(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
};

async function api(method, p, body) {
  const token = fs.readFileSync(path.join(DATA, 'local-token'), 'utf8').trim();
  const r = await fetch(`http://127.0.0.1:${PORT}/api${p}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error(`${method} ${p}: ${r.status}`);
  return r.json();
}

async function waitFor(version, ms = 120_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const s = await api('GET', '/system');
      if (!version || s.version === version) return s;
    } catch {
      /* not up yet */
    }
    await sleep(2000);
  }
  return null;
}

function closeTeamBot() {
  spawnSync('taskkill', ['/IM', 'TeamBot.exe', '/T'], { stdio: 'ignore' });
  for (let i = 0; i < 20; i++) {
    const r = spawnSync('tasklist', ['/FI', 'IMAGENAME eq TeamBot.exe'], { encoding: 'utf8' });
    if (!/TeamBot\.exe/i.test(r.stdout || '')) return;
    spawnSync('powershell', ['-NoProfile', '-Command', 'Start-Sleep -Milliseconds 500']);
  }
  spawnSync('taskkill', ['/IM', 'TeamBot.exe', '/T', '/F'], { stdio: 'ignore' });
  spawnSync('powershell', ['-NoProfile', '-Command', 'Start-Sleep -Seconds 2']);
  // A channel's own browser (WhatsApp Web) can outlive TeamBot and keep its cookie file locked: the backup would fail.
  const ps = `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${DATA.replace(/'/g, "''")}') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Seconds 1`;
  spawnSync('powershell', ['-NoProfile', '-Command', ps], { stdio: 'ignore' });
}

/**
 * 30 Nov 2026: after a silent install 16 small files (ssh2, sherpa-onnx, onnxruntime) were on disk at their right size
 * but full of zero bytes, and TeamBot would not start ("Invalid or unexpected token"). Every installed file is compared
 * with the build (release/win-unpacked); a file that differs is copied again. Returns the files it could not repair.
 */
function verifyInstall() {
  // With Smart App Control on, a copied file would not be allowed to run: a broken file is a reason to roll back.
  const SAC = smartAppControl();
  const from = path.join(root, 'release', 'win-unpacked');
  const to = path.dirname(EXE);
  if (!fs.existsSync(from)) return [];
  const bad = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const src = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(src);
        continue;
      }
      const rel = path.relative(from, src);
      const dst = path.join(to, rel);
      const same = () => {
        try {
          return fs.statSync(dst).size === fs.statSync(src).size && fs.readFileSync(dst).equals(fs.readFileSync(src));
        } catch {
          return false;
        }
      };
      if (same()) continue;
      if (SAC) {
        bad.push(rel);
        continue;
      }
      log(`kapot na installeren, opnieuw gezet: ${rel}`);
      try {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
      } catch {
        /* checked below */
      }
      if (!same()) bad.push(rel);
    }
  };
  walk(from);
  return bad;
}

const startTeamBot = () => spawn(EXE, [], { detached: true, stdio: 'ignore' }).unref();
/**
 * The silent installer. 1 Dec 2026: 4.26.2 failed twice with no word why; now its exit code is logged, and on a
 * failure whatever still runs from the install folder (a helper of a bot, the voice helper …) is closed, and it is
 * tried once more.
 */
const install = (exe) => {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const r = spawnSync(`"${exe}"`, ['/S', '/currentuser'], { stdio: 'inherit', shell: true });
    if (r.status === 0) return true;
    log(`installer stopte met code ${r.status ?? r.signal ?? r.error?.message}${attempt === 1 ? '; alles uit de installatiemap sluiten en nog één keer' : ''}`);
    if (attempt === 1) {
      closeTeamBot();
      const dir = path.dirname(EXE).replace(/'/g, "''");
      const ps = `Get-CimInstance Win32_Process | Where-Object { ($_.ExecutablePath -and $_.ExecutablePath.StartsWith('${dir}', 'OrdinalIgnoreCase')) -or ($_.CommandLine -and $_.CommandLine.Contains('${dir}')) } | ForEach-Object { Write-Output ('nog open: ' + $_.Name + ' ' + $_.ProcessId); Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Seconds 3`;
      const out = spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }).stdout || '';
      for (const l of out.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)) log(l);
    }
  }
  return false;
};
/** robocopy: exit codes below 8 are success. */
const mirror = (from, to) => (spawnSync('robocopy', [from, to, '/MIR', '/R:2', '/W:2', '/NFL', '/NDL', '/NJH', '/NJS', '/NP'], { stdio: 'inherit' }).status ?? 16) < 8;

// 1. Version and changelog first (the tests check that the running version has a "what is new" entry); both are
// put back when a test or the build fails.
const pkgFile = path.join(root, 'package.json');
const lockFile = path.join(root, 'package-lock.json');
const logFile = path.join(root, 'CHANGELOG.md');
const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
let version = pkg.version;
if (!flag('skip-build')) {
  const saved = [pkgFile, lockFile, logFile].map((f) => [f, fs.readFileSync(f)]);
  const restore = () => saved.forEach(([f, b]) => fs.writeFileSync(f, b));
  const fail = (why) => {
    restore();
    die(why);
  };
  const [a, b, c] = vparts(pkg.version);
  version = opt('version') || `${a}.${b}.${c + 1}`;
  if (!/^\d+\.\d+\.\d+$/.test(version)) die(`ongeldige versie ${version}`);
  pkg.version = version;
  fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + '\n');
  run('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund']);
  // Changelog: the commit subjects since the last version bump, unless the entry is already written by hand.
  const cl = fs.readFileSync(logFile, 'utf8');
  if (!cl.includes(`## [${version}]`)) {
    const since = spawnSync('git', ['log', '-1', '--format=%H', '--', 'package.json'], { cwd: root, encoding: 'utf8' }).stdout.trim();
    const subjects = spawnSync('git', ['log', '--format=%s', since ? `${since}..HEAD` : '-5'], { cwd: root, encoding: 'utf8' }).stdout.split('\n').map((x) => x.trim()).filter(Boolean);
    const items = (subjects.length ? subjects : ['Kleine verbeteringen']).map((x) => `- ${x}`).join('\n');
    const entry = `## [${version}] — ${new Date().toISOString().slice(0, 10)}\n\n### Nieuw\n${items}\n\n`;
    const at = cl.indexOf('## [');
    fs.writeFileSync(logFile, at >= 0 ? cl.slice(0, at) + entry + cl.slice(at) : cl + '\n' + entry);
  }
  log(`versie ${version}`);

  // 2. Tests.
  log('typecheck…');
  if (!run('npm', ['run', 'typecheck'])) fail('typecheck faalt');
  log('alle tests…');
  const out = spawnSync('node', ['--import', 'tsx', '--test', 'tests/**/*.test.ts'], { cwd: root, encoding: 'utf8', shell: true, maxBuffer: 256 * 1024 * 1024 });
  const text = (out.stdout || '') + (out.stderr || '');
  if (out.status !== 0) {
    const files = [...new Set([...text.matchAll(/^test at (tests[\\/][\w.-]+\.test\.ts)/gm)].map((m) => m[1]))];
    if (!files.length) fail(`tests falen (geen bestand gevonden in de uitvoer)\n${text.slice(-3000)}`);
    log(`opnieuw, alleen: ${files.join(' ')}`);
    if (!run('node', ['--import', 'tsx', '--test', ...files])) fail(`tests falen: ${files.join(', ')}`);
  }
  log('tests OK');

  // 3. Build.
  if (!run('npm', ['run', 'dist:win'])) fail('bouwen mislukt');
}
const setup = path.join(root, 'release', `TeamBot-Setup-${version}.exe`);
if (!fs.existsSync(setup)) die(`${setup} bestaat niet`);

// The installer to go back to: the version that runs now.
const before = (await waitFor(null, 5000))?.version || null;
const prev = before && path.join(root, 'release', `TeamBot-Setup-${before}.exe`);
if (!prev || !fs.existsSync(prev)) die(`geen installer van de huidige versie (${before ?? 'onbekend'}) om naar terug te gaan`);
const appsBefore = await api('POST', '/mcp/health').catch(() => null);
const brokenBefore = new Set((appsBefore?.results || []).filter((r) => !r.ok).map((r) => r.id));
if (brokenBefore.size) log(`let op, werkten al niet: ${appsBefore.results.filter((r) => !r.ok).map((r) => r.name).join(', ')}`);

// Closing TeamBot stops what the bots are doing ("Server gestopt"): wait until they are done (at most 10 minutes).
for (let i = 0; i < 60; i++) {
  const runs = await api('GET', '/runs').catch(() => []);
  const busy = (Array.isArray(runs) ? runs : []).filter((r) => r.status === 'running' || r.status === 'queued');
  if (!busy.length) break;
  if (i === 0) log(`wachten tot ${busy.length === 1 ? 'een bot klaar is' : `${busy.length} bots klaar zijn`} (hoogstens 10 minuten)…`);
  await sleep(10_000);
}

// 4. Backup.
const backup = path.join(APPDATA, `TeamBot-backup-voor-${version}`);
log(`TeamBot sluiten en back-up naar ${backup}…`);
closeTeamBot();
// 1 Dec 2026: the backup failed once on electronNetworkCookies, still locked just after TeamBot closed (or TeamBot
// was opened again meanwhile). Closed again and tried again a few times before giving up.
let backedUp = mirror(DATA, backup);
for (let i = 0; !backedUp && i < 3; i++) {
  log('een bestand was nog in gebruik, TeamBot nog eens sluiten en opnieuw proberen…');
  closeTeamBot();
  await sleep(5000);
  backedUp = mirror(DATA, backup);
}
if (!backedUp) {
  startTeamBot();
  die('back-up mislukt; niets geïnstalleerd');
}
for (const d of fs.readdirSync(APPDATA).filter((n) => /^TeamBot-backup-voor-\d+\.\d+\.\d+$/.test(n)).sort((x, y) => vcmp(y.split('-').pop(), x.split('-').pop())).slice(KEEP_BACKUPS)) {
  log(`oude back-up weg: ${d}`);
  fs.rmSync(path.join(APPDATA, d), { recursive: true, force: true });
}

// 5. Install and check.
async function check() {
  const s = await waitFor(version);
  if (!s) return `TeamBot ${version} start niet (geen antwoord binnen 2 minuten)`;
  await sleep(5000);
  // An app that fails can be a hiccup on the other side (30 Nov 2026: Google answered "The service is currently
  // unavailable" once, and a good update was rolled back): look again a few times before calling it broken.
  let broken = [];
  for (let i = 0; i < 4; i++) {
    if (i) {
      log(`app gaf een fout, over 20 s nog eens kijken: ${broken.map((r) => r.name).join(', ')}`);
      await sleep(20_000);
    }
    const h = await api('POST', '/mcp/health').catch((e) => ({ ok: false, results: [], error: String(e) }));
    if (h.error) {
      broken = [{ name: 'appcontrole', error: h.error }];
      continue;
    }
    broken = (h.results || []).filter((r) => !r.ok && !brokenBefore.has(r.id));
    if (!broken.length) return null;
  }
  return `apps werken niet meer: ${broken.map((r) => `${r.name} (${r.error})`).join('; ')}`;
}

/**
 * 1 Dec 2026: Smart App Control (Windows 11) blocks the old version's uninstaller, which the installer copies to a
 * temporary folder and starts; that copy is unsigned and unknown, so the installer stops with code 2 (Code Integrity
 * log, events 3033/3077). It cannot be allowed per app and turning it off needs a reinstall of Windows. Smart App
 * Control does trust what the installer itself writes, but not a copied file (also not the same TeamBot.exe copied
 * back: "geblokkeerd door een beleid voor toepassingsbeheer"). So: the old version is moved aside (a move keeps that
 * trust) and its entry under Apps is kept, and the installer installs as on a clean pc, without an old uninstaller.
 * A rollback moves the old folder back.
 */
const INSTDIR = path.dirname(EXE);
const appAside = path.join(path.dirname(INSTDIR), `teambot-voor-${version}`);
const UNINSTALL_KEYS = 'HKCU:/Software/Microsoft/Windows/CurrentVersion/Uninstall';
const keyAside = 'HKCU:/Software/TeamBot-update';
let movedAside = false;
const ps1 = (cmd) => spawnSync('powershell', ['-NoProfile', '-Command', cmd], { encoding: 'utf8' });
const freshInstall = (exe) => {
  closeTeamBot();
  fs.rmSync(appAside, { recursive: true, force: true });
  try {
    fs.renameSync(INSTDIR, appAside);
  } catch (e) {
    log(`oude versie kon niet opzij: ${e.message}`);
    return false;
  }
  movedAside = true;
  ps1(`Remove-Item '${keyAside}' -Recurse -Force -ErrorAction SilentlyContinue; New-Item '${keyAside}' -Force | Out-Null; Get-ChildItem '${UNINSTALL_KEYS}' | ForEach-Object { if ((Get-ItemProperty $_.PSPath).DisplayName -like 'TeamBot*') { Copy-Item $_.PSPath -Destination '${keyAside}' -Recurse -Force; Remove-Item $_.PSPath -Recurse -Force } }`);
  return spawnSync(`"${exe}"`, ['/S', '/currentuser'], { stdio: 'inherit', shell: true }).status === 0;
};
/** Back to the old version after freshInstall: its folder back in place and its entry under Apps. */
const putBackAside = () => {
  closeTeamBot();
  fs.rmSync(INSTDIR, { recursive: true, force: true });
  try {
    fs.renameSync(appAside, INSTDIR);
  } catch {
    return false;
  }
  ps1(`Get-ChildItem '${UNINSTALL_KEYS}' | ForEach-Object { if ((Get-ItemProperty $_.PSPath).DisplayName -like 'TeamBot*') { Remove-Item $_.PSPath -Recurse -Force } }; if (Test-Path '${keyAside}') { Get-ChildItem '${keyAside}' | ForEach-Object { Copy-Item $_.PSPath -Destination '${UNINSTALL_KEYS}' -Recurse -Force }; Remove-Item '${keyAside}' -Recurse -Force }`);
  return true;
};
const smartAppControl = () => /^\s*On\s*$/m.test(ps1('(Get-MpComputerStatus).SmartAppControlState').stdout || '');

log(`installeren: ${path.basename(setup)}…`);
let problem;
if (smartAppControl()) {
  log('Smart App Control staat aan (de oude verwijderaar mag niet starten): de oude versie gaat opzij en de nieuwe wordt schoon geïnstalleerd');
  problem = freshInstall(setup) ? null : 'schone installatie gaf een fout';
} else problem = install(setup) ? null : 'installer gaf een fout';
if (!problem) {
  // The installer may start TeamBot by itself: closed, so no file is in use while it is checked.
  closeTeamBot();
  const bad = verifyInstall();
  if (bad.length) problem = `bestanden kapot na installeren: ${bad.slice(0, 5).join(', ')}`;
}
if (!problem) {
  startTeamBot();
  problem = await check();
}
if (!problem) {
  if (movedAside) {
    fs.rmSync(appAside, { recursive: true, force: true });
    ps1(`Remove-Item '${keyAside}' -Recurse -Force -ErrorAction SilentlyContinue`);
  }
  log(`KLAAR: TeamBot ${version} draait, alle apps werken.`);
  process.exit(0);
}

// 6. Roll back.
log(`PROBLEEM: ${problem}`);
log(`terugzetten naar ${before}…`);
closeTeamBot();
// After a clean install the old version's folder goes back in place; otherwise the old installer.
const reinstalled = movedAside ? putBackAside() : install(prev);
// The installer may start TeamBot by itself: closed again, so no data file is open while the backup goes back.
closeTeamBot();
const restored = mirror(backup, DATA);
startTeamBot();
const back = await waitFor(before);
console.error(`[update] TERUGGEZET naar ${before}: installer ${reinstalled ? 'ok' : 'FOUT'}, gegevens ${restored ? 'ok' : 'FOUT'}, draait ${back ? 'ja' : 'NEE'}. Reden: ${problem}`);
process.exit(2);
