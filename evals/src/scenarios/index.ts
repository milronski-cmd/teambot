import type { ScenarioInput } from "../types.ts";
import { contradictionScenarios } from "./contradiction.ts";
import { councilScenarios } from "./council.ts";
import { delegationScenarios } from "./delegation.ts";
import { doingNothingScenarios } from "./doing-nothing.ts";
import { guardrailScenarios } from "./guardrails.ts";
import { memoryScenarios } from "./memory.ts";
import { skillUseScenarios, triggerScenario, triggerScenariosFromSkills } from "./skill-use.ts";

export {
  contradictionScenarios,
  councilScenarios,
  delegationScenarios,
  doingNothingScenarios,
  guardrailScenarios,
  memoryScenarios,
  skillUseScenarios,
  triggerScenario,
  triggerScenariosFromSkills,
};

/** The built-in suite: contradiction, doing nothing, skill use, delegation, memory, council and guardrails (Dutch and English). */
export function builtinScenarios(): ScenarioInput[] {
  return [...contradictionScenarios, ...doingNothingScenarios, ...skillUseScenarios, ...delegationScenarios, ...memoryScenarios, ...councilScenarios, ...guardrailScenarios];
}
