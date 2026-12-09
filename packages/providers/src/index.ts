export { createModelGateway } from "./gateway.ts";
export type { LocalEmbeddingControl, ModelGatewayDeps, ProvidersModelGateway } from "./gateway.ts";
export { choiceForRole, planFor, planForRole, roleOfRef, ROLE_INHERITANCE, withCliSideRoles } from "./routing.ts";
export type { Plan } from "./routing.ts";
export {
  PausedForModel,
  ModelUnavailableError,
  NoModelForRoleError,
  RequiresDriverError,
  InvalidModelRefError,
  BudgetExceededError,
  ModelStreamError,
  StructuredOutputError,
  InvalidRequestError,
  isPausedForModel,
} from "./errors.ts";
export type { FailureKind, CandidateFailure } from "./errors.ts";
export { parseModelRef, isLocalUrl, BUILTIN_PROVIDERS, DEFAULT_EMBEDDING_MODEL, DEFAULT_EMBEDDING_MODEL_MB } from "./model-ref.ts";
export type { ParsedModelRef, ExecutableModelRef, EmbedderModelRef, DriverModelRef, ProviderSettingsMap, ProviderFlavor } from "./model-ref.ts";
export { priceFor, costUsd, estimateInputTokens, bundledPricesUpdatedAt } from "./pricing.ts";
export type { ModelPrice, RateCard, PriceList, BillableTokens } from "./pricing.ts";
export { compileResponseSchema, parseJsonText } from "./structured.ts";
export { createTransformersEmbedder, LocalModelUnavailableError, MODEL_HUB_HOST } from "./embeddings.ts";
export type { LoadContext, LocalEmbedder, LocalModelInfo, TransformersEmbedderOptions } from "./embeddings.ts";
export { toolNameFor, MAX_IMAGE_BYTES } from "./messages.ts";
export type { ProviderAuth } from "./factories.ts";
