import { app, BrowserWindow } from "electron";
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
console.log(results.join("\n"));
console.log(ok ? "SMOKE OK" : "SMOKE FAILED");
app.exit(ok ? 0 : 1);
}

// Electron emits "ready" only after the entry module finished evaluating: no top-level await on it here.
await import("../src/main.ts");
void run();
