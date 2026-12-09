import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/** Dev defaults: the repo root holds prompts/, templates/ and skills/ (ENV.resourcesDir in the installed app). */
export const defaultDirs = {
  resources: REPO_ROOT,
  webDist: join(REPO_ROOT, "apps", "web", "dist"),
  i18n: fileURLToPath(new URL("../i18n/", import.meta.url)),
};

/** Where each package finds its files under the resources root and the data home. */
export function resourcePaths(resourcesDir: string) {
  return {
    prompts: join(resourcesDir, "prompts"),
    templates: join(resourcesDir, "templates", "agents"),
    skills: join(resourcesDir, "skills"),
  };
}

export function homePaths(home: string) {
  return {
    db: join(home, "teambot.db"),
    agents: join(home, "agents"),
    skills: join(home, "skills"),
    memory: join(home, "memory"),
    vault: join(home, "vault"),
    computers: join(home, "computers"),
    workspaces: join(home, "workspaces"),
    models: join(home, "models"),
    media: join(home, "media"),
    logs: join(home, "logs"),
    auditAnchor: join(home, "audit.anchor"),
    evalReports: join(home, "evals", "reports"),
  };
}
