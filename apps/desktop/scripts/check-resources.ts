import { fileURLToPath } from "node:url";
import { missingResources } from "../src/packaging.ts";

/** Packaging step: stop before electron-builder when a resource the installed engine needs is missing. */
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const missing = missingResources(repoRoot);
if (missing.length > 0) {
  console.error(`Missing resources for the installer: ${missing.join(", ")}. Build the dashboard first (pnpm --filter @teambot/web build).`);
  process.exit(1);
}
console.log("resources ok: apps/web/dist, prompts, templates, skills");
