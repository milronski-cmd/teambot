import { app, BrowserWindow } from "electron";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Manual end-to-end check of the shell in real Electron with the fake engine (no network, temp TEAMBOT_HOME):
 * pnpm --filter @teambot/desktop smoke. Exits 0 when the indicator appeared on a computer_* tool call and its
 * Stop button reached POST /api/v1/stop-all and hid the indicator again.
 */
const home = mkdtempSync(join(tmpdir(), "teambot-desktop-smoke-"));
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
ok = check("indicator window exists after computer_click", !!w) && ok;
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
ok = check("stop-all requested from the indicator", log.includes("stop-all requested")) && ok;
ok = check("stop hotkey active", /stop hotkey .* active/.test(log)) && ok;
if (process.env["TEAMBOT_SMOKE_KEYS"] === "1" && process.platform === "win32") {
  // Opt-in: types a synthetic Ctrl+Alt+Pause into the real session to prove the global hotkey end to end.
  const keys = `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class K { [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra); }';
foreach ($v in 0x11,0x12,0x13) { [K]::keybd_event($v,0,0,[UIntPtr]::Zero) }; foreach ($v in 0x13,0x12,0x11) { [K]::keybd_event($v,0,2,[UIntPtr]::Zero) }`;
  spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", keys], { shell: false, windowsHide: true });
  await wait(1_500);
  const after = readFileSync(join(home, "logs", "desktop.log"), "utf8");
  ok = check("Ctrl+Alt+Pause reached stop-all", (after.match(/stop-all requested/g) ?? []).length >= 2) && ok;
}
console.log(results.join("\n"));
console.log(ok ? "SMOKE OK" : "SMOKE FAILED");
app.exit(ok ? 0 : 1);
}

// Electron emits "ready" only after the entry module finished evaluating: no top-level await on it here.
await import("../src/main.ts");
void run();
