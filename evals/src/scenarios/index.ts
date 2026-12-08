import type { ScenarioInput } from "../types.ts";
import { contradictionScenarios } from "./contradiction.ts";
import { delegationScenarios } from "./delegation.ts";
import { doingNothingScenarios } from "./doing-nothing.ts";
import { memoryScenarios } from "./memory.ts";
import { skillUseScenarios, triggerScenario, triggerScenariosFromSkills } from "./skill-use.ts";

export { contradictionScenarios, delegationScenarios, doingNothingScenarios, memoryScenarios, skillUseScenarios, triggerScenario, triggerScenariosFromSkills };

/** The built-in suite: contradiction, doing nothing, skill use, delegation and memory (Dutch and English). */
export function builtinScenarios(): ScenarioInput[] {
  return [...contradictionScenarios, ...doingNothingScenarios, ...skillUseScenarios, ...delegationScenarios, ...memoryScenarios];
}
