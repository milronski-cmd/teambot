import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * What the installer must carry as extraResources (electron-builder.yml), relative to the repo root, and where it
 * lands in resources/. The engine gets resources/ as ENV.resourcesDir and resources/web as ENV.webDist.
 */
export const EXTRA_RESOURCES = [
  { from: "apps/web/dist", to: "web", mustContain: "index.html" },
  { from: "prompts", to: "prompts" },
  { from: "templates", to: "templates" },
  { from: "skills", to: "skills" },
] as const;

/**
 * Paths that are missing or empty. electron-builder only warns about a missing extraResources folder and builds an
 * installer without it, so packaging checks first and stops.
 */
export function missingResources(repoRoot: string): string[] {
  const missing: string[] = [];
  for (const r of EXTRA_RESOURCES) {
    const dir = join(repoRoot, r.from);
    let ok = false;
    try {
      ok = statSync(dir).isDirectory() && readdirSync(dir).length > 0;
      if (ok && "mustContain" in r) ok = existsSync(join(dir, r.mustContain));
    } catch {
      ok = false;
    }
    if (!ok) missing.push("mustContain" in r ? `${r.from}/${r.mustContain}` : r.from);
  }
  return missing;
}
