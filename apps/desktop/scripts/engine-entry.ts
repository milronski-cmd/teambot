import type { StartEngine } from "@teambot/contracts";
import { FACTORY_NAMES, startEngineWith, type PackageFactories } from "@teambot/server";
import { factories } from "../../server/src/wiring/packages.ts";

/**
 * Server entry of the packaging bundle (scripts/bundle.ts): @teambot/server loads its platform packages through a
 * computed import() that a bundler cannot follow, so this entry binds them statically and passes them in.
 */
const table: Partial<Record<string, unknown>> = factories;
const missing = FACTORY_NAMES.filter((name) => typeof table[name] !== "function");
if (missing.length > 0) throw new Error(`platform packages are missing factories: ${missing.join(", ")}`);

export const startEngine: StartEngine = (opts) => startEngineWith(opts, { factories: factories as unknown as PackageFactories });
