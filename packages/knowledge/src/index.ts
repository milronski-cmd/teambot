export { createKnowledgeService, routineIdFor, validateWatcher, WATCH_JOB_KIND, type KnowledgeServiceImpl } from "./service.ts";
export { DEFAULT_LIMITS, type KnowledgeDeps, type KnowledgeLimits, type RawEntry } from "./types.ts";
export { parseFeed, type Feed, type FeedEntry } from "./feed.ts";
export { createHttpClient, HttpError, USER_AGENT, type FetchFn, type HttpClient } from "./http.ts";
export { GOOGLE_UPDATE_FEEDS } from "./sources.ts";
export { applyConfirmation, initialTrust, trustWeight, TRUST_RANK } from "./trust.ts";
export { reflectionGate, transcriptStats } from "./reflect.ts";
