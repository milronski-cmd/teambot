import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type BrowserProduct = "chrome" | "msedge" | "chromium";

export interface FoundBrowser {
  product: BrowserProduct;
  executablePath: string;
  source: "configured" | "installed" | "downloaded";
}

export interface DetectEnv {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  home: string;
  exists: (p: string) => boolean;
  list: (dir: string) => string[];
  /** Browser executable chosen in the configuration (ComputerConfig.browserPath); wins when it exists. */
  override?: string;
}

export const defaultDetectEnv = (): DetectEnv => ({
  platform: process.platform,
  env: process.env,
  home: homedir(),
  exists: existsSync,
  list: (dir) => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  },
});

function productOf(path: string): BrowserProduct {
  const p = path.toLowerCase();
  if (p.includes("msedge") || p.includes("microsoft edge")) return "msedge";
  if (p.includes("chromium") || p.includes("ms-playwright")) return "chromium";
  return "chrome";
}

function installedCandidates(d: DetectEnv): string[] {
  if (d.platform === "win32") {
    const roots = [d.env["ProgramFiles"] ?? "C:\\Program Files", d.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", d.env["LOCALAPPDATA"] ?? join(d.home, "AppData", "Local")];
    return [
      ...roots.map((r) => join(r, "Google", "Chrome", "Application", "chrome.exe")),
      ...roots.map((r) => join(r, "Microsoft", "Edge", "Application", "msedge.exe")),
    ];
  }
  if (d.platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ];
  }
  return ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/microsoft-edge", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium"];
}

/** Chromium downloaded by `playwright-core install chromium` (ms-playwright cache). */
function downloadedCandidates(d: DetectEnv): string[] {
  const cache = d.env["PLAYWRIGHT_BROWSERS_PATH"] ?? (d.platform === "win32"
    ? join(d.env["LOCALAPPDATA"] ?? join(d.home, "AppData", "Local"), "ms-playwright")
    : d.platform === "darwin" ? join(d.home, "Library", "Caches", "ms-playwright") : join(d.home, ".cache", "ms-playwright"));
  const dirs = d.list(cache).filter((n) => /^chromium-\d+$/.test(n)).sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
  const rel = d.platform === "win32" ? [["chrome-win64", "chrome.exe"], ["chrome-win", "chrome.exe"]]
    : d.platform === "darwin" ? [["chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"], ["chrome-mac-arm64", "Chromium.app", "Contents", "MacOS", "Chromium"]]
    : [["chrome-linux64", "chrome"], ["chrome-linux", "chrome"]];
  return dirs.flatMap((dir) => rel.map((parts) => join(cache, dir, ...parts)));
}

/**
 * Finds the browser for agent computers: the configured path, then installed Chrome, then Edge,
 * then a Chromium downloaded by playwright. Always the same executable for agents and the login
 * station, so their identity matches.
 */
export function findBrowser(d: DetectEnv = defaultDetectEnv()): FoundBrowser | undefined {
  const override = d.override;
  if (override && d.exists(override)) return { product: productOf(override), executablePath: override, source: "configured" };
  for (const p of installedCandidates(d)) if (d.exists(p)) return { product: productOf(p), executablePath: p, source: "installed" };
  for (const p of downloadedCandidates(d)) if (d.exists(p)) return { product: "chromium", executablePath: p, source: "downloaded" };
  return undefined;
}
