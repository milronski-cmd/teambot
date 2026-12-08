export { createMemoryService, type TeamBotMemory } from "./service.ts";
export { createMemoryTools } from "./tools.ts";
export { DEFAULT_LIMITS, type CoreOp, type CoreTarget, type EntityInput, type ItemDraft, type MemoryDeps, type MemoryLimits } from "./core.ts";
export { MemoryError, type MemoryErrorCode } from "./errors.ts";
export { acceptCoreEntry, type Acceptance } from "./acceptance.ts";
export { scanThreats } from "./threats.ts";
export type { DreamResult } from "./dream.ts";
export type { SearchOptions } from "./search.ts";
