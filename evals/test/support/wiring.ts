import type { ScenarioEnv } from "../../src/index.ts";
import { createReferenceServices } from "./reference-services.ts";

export const createEvalServices = (env: ScenarioEnv) => createReferenceServices(env);
