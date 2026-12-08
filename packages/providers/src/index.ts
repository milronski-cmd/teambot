export { createModelGateway, choiceForRole, parseJsonText, ROLE_INHERITANCE } from "./gateway.ts";
export type { ModelGatewayDeps, GatewayRequest, EmbedResult, ProvidersModelGateway } from "./gateway.ts";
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
export { parseModelRef, isLocalUrl, BUILTIN_PROVIDERS, DEFAULT_EMBEDDING_MODEL } from "./model-ref.ts";
export type { ParsedModelRef, ExecutableModelRef, EmbedderModelRef, DriverModelRef, ProviderSettings, ProviderFlavor } from "./model-ref.ts";
export { priceFor, costUsd, bundledPricesUpdatedAt } from "./pricing.ts";
export type { ModelPrice, PriceList } from "./pricing.ts";
export { createTransformersEmbedder } from "./embeddings.ts";
export type { LocalEmbedder, EmbedKind, TransformersEmbedderOptions } from "./embeddings.ts";
export { toolNameFor } from "./messages.ts";
export type { ProviderAuth } from "./factories.ts";
