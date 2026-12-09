import { app, BrowserWindow } from "electron";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Manual end-to-end check of the shell in real Electron with the fake engine (no network, temp TEAMBOT_HOME):
 * pnpm --filter @teambot/desktop smoke. Exits 0 when the engine started through the host's startEngine, the
 * indicator appeared on host.control "in-use", its Stop button reached POST /api/v1/host/stop and hid it again,
 * presence was reported, and Quit sent POST /api/v1/system/shutdown and let the engine process exit.
 */
const home = mkdtempSync(join(tmpdir(), "teambot-desktop-smoke-"));

/** The home holds this Electron's own profile, which stays locked until the process is gone: a detached Node removes it. */
function removeAfterExit(dir: string): void {
  const script = `const { rmSync } = require("node:fs"); const end = Date.now() + 30000; (function attempt() { try { rmSync(${JSON.stringify(dir)}, { recursive: true, force: true }); } catch { if (Date.now() < end) setTimeout(attempt, 500); } })();`;
  spawn(process.execPath, ["-e", script], { detached: true, stdio: "ignore", windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } }).unref();
}
process.env["TEAMBOT_HOME"] = home;
process.env["TEAMBOT_DESKTOP_AUTOSTART"] = "0";
process.env["TEAMBOT_PORT"] = process.env["TEAMBOT_PORT"] ?? "18791";
process.env["TEAMBOT_ENGINE_MODULE"] = pathToFileURL(join(import.meta.dirname, "..", "test", "fixtures", "demo-engine.ts")).href;
process.argv.push("--hidden");

const results: string[] = [];
const check = (name: string, ok: boolean) => {
  results.push(`${ok ? "ok  " : "FAIL"} ${name}`);
  return ok;
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const indicator = () => BrowserWindow.getAllWindows().find((w) => w.getBounds().height === 40 && w.getBounds().width === 460);

async function run(): Promise<void> {
await app.whenReady();
let ok = true;
await wait(4_500);
const w = indicator();
ok = check("indicator window exists after host.control in-use", !!w) && ok;
ok = check("indicator visible", !!w?.isVisible()) && ok;
ok = check("indicator always on top", !!w?.isAlwaysOnTop()) && ok;
ok = check("indicator not focusable", w ? !w.isFocusable() : false) && ok;
if (w) {
  const { width } = w.getContentBounds();
  w.webContents.sendInputEvent({ type: "mouseDown", x: width - 30, y: 20, button: "left", clickCount: 1 });
  w.webContents.sendInputEvent({ type: "mouseUp", x: width - 30, y: 20, button: "left", clickCount: 1 });
}
await wait(2_000);
ok = check("indicator hidden after Stop", !indicator()?.isVisible()) && ok;
const log = readFileSync(join(home, "logs", "desktop.log"), "utf8");
ok = check("host stop requested from the indicator", log.includes("host stop requested")) && ok;
ok = check("no stop-all for a PC-control stop", !log.includes("stop-all requested")) && ok;
ok = check("stop hotkey active", /stop hotkey .* active/.test(log)) && ok;
ok = check("presence reported", log.includes("presence: pc")) && ok;
if (process.env["TEAMBOT_SMOKE_KEYS"] === "1" && process.platform === "win32") {
  // Opt-in: types a synthetic Ctrl+Alt+Pause into the real session to prove the global hotkey end to end.
  const keys = `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class K { [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra); }';
foreach ($v in 0x11,0x12,0x13) { [K]::keybd_event($v,0,0,[UIntPtr]::Zero) }; foreach ($v in 0x13,0x12,0x11) { [K]::keybd_event($v,0,2,[UIntPtr]::Zero) }`;
  spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", keys], { shell: false, windowsHide: true });
  await wait(1_500);
  const after = readFileSync(join(home, "logs", "desktop.log"), "utf8");
  ok = check("Ctrl+Alt+Pause reached host stop", (after.match(/host stop requested/g) ?? []).length >= 2) && ok;
}
const started = Date.now();
const realExit = app.exit.bind(app);
// The shell ends with app.exit(0) after its logs are flushed; the smoke reports and sets the exit code there.
app.exit = () => {
  const final = readFileSync(join(home, "logs", "desktop.log"), "utf8");
  ok = check("POST /system/shutdown accepted", !final.includes("did not accept POST /system/shutdown")) && ok;
  ok = check("engine process exited on its own (no kill)", !final.includes("engine did not stop in time")) && ok;
  ok = check(`quit took ${Date.now() - started} ms`, Date.now() - started < 10_000) && ok;
  console.log(results.join("\n"));
  console.log(ok ? "SMOKE OK" : `SMOKE FAILED (home kept: ${home})`);
  if (ok) removeAfterExit(home);
  realExit(ok ? 0 : 1);
};
app.quit();
}

// Electron emits "ready" only after the entry module finished evaluating: no top-level await on it here.
await import("../src/main.ts");
void run();
