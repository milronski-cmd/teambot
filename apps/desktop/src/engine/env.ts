import { join } from "node:path";
import { ENV } from "@teambot/contracts";
import type { DesktopConfig } from "../config.ts";
import { HOST_ENV } from "./host.ts";

export interface ResourceRoots {
  /** Holds prompts/, templates/ and skills/ (ENV.resourcesDir). */
  resourcesDir: string;
  /** Built dashboard (ENV.webDist). */
  webDistDir: string;
}

/**
 * Installed app: everything sits in process.resourcesPath (electron-builder extraResources, see
 * electron-builder.yml). Dev and unpacked bundles: the repo root and apps/web/dist next to apps/desktop.
 */
export function resourceRoots(input: { packaged: boolean; resourcesPath: string; appDir: string }): ResourceRoots {
  if (input.packaged) return { resourcesDir: input.resourcesPath, webDistDir: join(input.resourcesPath, "web") };
  const repo = join(input.appDir, "..", "..");
  return { resourcesDir: repo, webDistDir: join(repo, "apps", "web", "dist") };
}

/** Environment of the engine's utilityProcess. Values the user set for ENV.resourcesDir / ENV.webDist win. */
export function engineEnv(input: {
  base: Record<string, string | undefined>;
  config: Pick<DesktopConfig, "home" | "port" | "host">;
  roots: ResourceRoots;
  version: string;
  engineModule: string;
}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.base)) if (v !== undefined) env[k] = v;
  env[ENV.home] = input.config.home;
  env[ENV.port] = String(input.config.port);
  env[ENV.resourcesDir] = input.base[ENV.resourcesDir] || input.roots.resourcesDir;
  env[ENV.webDist] = input.base[ENV.webDist] || input.roots.webDistDir;
  env[HOST_ENV.host] = input.config.host;
  env[HOST_ENV.version] = input.version;
  env[HOST_ENV.engineModule] = input.engineModule;
  return env;
}
