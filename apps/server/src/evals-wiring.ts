import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { engineServices } from "@teambot/evals";
import { loadPackageFactories, wireServices } from "./wire.ts";

/**
 * The wiring module of the eval suite (`node evals/src/cli.ts --wiring apps/server/src/evals-wiring.ts`): every
 * scenario runs on the real package composition, with the scenario's model gateway and clock and no CLI drivers.
 * Built-in skills are left out: a scenario installs the skills it is about, so the shipped skills/ folder cannot
 * collide with them or change what a scenario measures.
 */
export const createEvalServices = engineServices(async (env) => {
  const builtinSkillsDir = join(env.home, "no-builtin-skills");
  mkdirSync(builtinSkillsDir, { recursive: true });
  return wireServices({ ...env, factories: await loadPackageFactories(), drivers: [], wakeTimer: false, builtinSkillsDir, log: () => {} });
});
