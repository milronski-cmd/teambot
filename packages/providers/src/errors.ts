import type { ModelRef, ModelRole } from "@teambot/contracts";

// CONTRACT-PROPOSAL: the `code` values of these errors ("paused-for-model", "model-unavailable",
// "requires-driver", "budget-exceeded", …) belong in contracts so callers can branch without importing this package.

/** Why a model call (or a candidate in the fallback chain) could not be used. */
export type FailureKind =
  | "rate-limit"
  | "server"
  | "timeout"
  | "network"
  | "auth"
  | "not-found"
  | "no-key"
  | "disabled"
  | "benched"
  | "bad-request"
  | "aborted"
  | "unknown";

export interface CandidateFailure {
  model: ModelRef;
  kind: FailureKind;
  message: string;
  retryAt?: string;
}

/**
 * Thrown instead of falling back when the ModelChoice has pauseInsteadOfWeakerFallback and the
 * primary model cannot be used. The caller pauses the task and resumes at retryAt (when known).
 */
export class PausedForModel extends Error {
  readonly code = "paused-for-model";
  readonly model: ModelRef;
  readonly role: ModelRole | undefined;
  readonly reason: FailureKind;
  readonly retryAt: string | undefined;
  readonly skipped: ModelRef[];

  constructor(init: { model: ModelRef; role?: ModelRole; reason: FailureKind; retryAt?: string; skipped: ModelRef[]; cause?: unknown }) {
    super(`Paused: ${init.model} is unavailable (${init.reason}) and the fallback would be a weaker model`, { cause: init.cause });
    this.name = "PausedForModel";
    this.model = init.model;
    this.role = init.role;
    this.reason = init.reason;
    this.retryAt = init.retryAt;
    this.skipped = init.skipped;
  }
}

/** Every candidate in the chain failed or was unavailable. */
export class ModelUnavailableError extends Error {
  readonly code = "model-unavailable";
  readonly role: ModelRole | undefined;
  readonly failures: CandidateFailure[];
  /** Earliest moment a benched candidate becomes usable again. */
  readonly retryAt: string | undefined;

  constructor(role: ModelRole | undefined, failures: CandidateFailure[], cause?: unknown) {
    super(`No model available${role ? ` for role ${role}` : ""}: ${failures.map((f) => `${f.model} (${f.kind})`).join(", ") || "none configured"}`, { cause });
    this.name = "ModelUnavailableError";
    this.role = role;
    this.failures = failures;
    this.retryAt = failures.map((f) => f.retryAt).filter((v): v is string => !!v).sort()[0];
  }
}

/** The role has no ModelChoice in the routing policy (and no allowed inheritance). */
export class NoModelForRoleError extends Error {
  readonly code = "no-model-for-role";
  readonly role: ModelRole;
  constructor(role: ModelRole) {
    super(`No model configured for role ${role}`);
    this.name = "NoModelForRoleError";
    this.role = role;
  }
}

/** The model ref is a subscription CLI / ACP agent; the engine must run it through a driver. */
export class RequiresDriverError extends Error {
  readonly code = "requires-driver";
  readonly model: ModelRef;
  constructor(model: ModelRef) {
    super(`${model} runs through an external agent driver, not the model gateway`);
    this.name = "RequiresDriverError";
    this.model = model;
  }
}

export class InvalidModelRefError extends Error {
  readonly code = "invalid-model-ref";
  readonly model: string;
  constructor(model: string, why: string) {
    super(`Invalid model ref "${model}": ${why}`);
    this.name = "InvalidModelRefError";
    this.model = model;
  }
}

export class BudgetExceededError extends Error {
  readonly code = "budget-exceeded";
  readonly agentId: string;
  constructor(agentId: string) {
    super(`Budget limit reached for agent ${agentId}`);
    this.name = "BudgetExceededError";
    this.agentId = agentId;
  }
}

/** The stream failed after output was already delivered, so it cannot be retried on another model. */
export class ModelStreamError extends Error {
  readonly code = "model-stream-error";
  readonly model: ModelRef;
  readonly kind: FailureKind;
  constructor(model: ModelRef, kind: FailureKind, cause: unknown) {
    super(`${model} failed mid-stream (${kind}): ${messageOf(cause)}`, { cause });
    this.name = "ModelStreamError";
    this.model = model;
    this.kind = kind;
  }
}

export class StructuredOutputError extends Error {
  readonly code = "structured-output";
  readonly text: string;
  constructor(text: string, cause?: unknown) {
    super("Model output is not valid JSON for the requested schema", { cause });
    this.name = "StructuredOutputError";
    this.text = text;
  }
}

export class InvalidRequestError extends Error {
  readonly code = "invalid-request";
  constructor(message: string) {
    super(message);
    this.name = "InvalidRequestError";
  }
}

export const isPausedForModel = (e: unknown): e is PausedForModel =>
  e instanceof PausedForModel || (typeof e === "object" && e !== null && (e as { code?: unknown }).code === "paused-for-model");

export function messageOf(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "string") return e;
  const m = typeof e === "object" && e !== null ? (e as { message?: unknown }).message : undefined;
  if (typeof m === "string" && m) return m;
  try {
    return JSON.stringify(e) ?? String(e);
  } catch {
    return String(e);
  }
}
