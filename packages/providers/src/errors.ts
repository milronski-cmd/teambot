import type { ModelErrorCode, ModelErrorInfo, ModelRef, ModelRole, Usage } from "@teambot/contracts";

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
  | "not-installed"
  | "logged-out"
  | "not-configured"
  | "bad-request"
  | "aborted"
  | "unknown";

export interface CandidateFailure {
  model: ModelRef;
  kind: FailureKind;
  message: string;
  retryAt?: string;
}

interface Where {
  model?: ModelRef;
  role?: ModelRole;
  cause?: unknown;
}

/**
 * Thrown instead of falling back when the ModelChoice has pauseInsteadOfWeakerFallback and the
 * primary model cannot be used. The caller pauses the task and resumes at retryAt (when known).
 */
export class PausedForModel extends Error implements ModelErrorInfo {
  readonly code = "paused-for-model" satisfies ModelErrorCode;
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
export class ModelUnavailableError extends Error implements ModelErrorInfo {
  readonly code = "model-unavailable" satisfies ModelErrorCode;
  readonly model: ModelRef | undefined;
  readonly role: ModelRole | undefined;
  readonly failures: CandidateFailure[];
  /** Earliest moment a benched candidate becomes usable again. */
  readonly retryAt: string | undefined;

  constructor(role: ModelRole | undefined, failures: CandidateFailure[], where: Where = {}) {
    const listed = failures.map((f) => `${f.model} (${f.kind}${f.message ? `: ${clip(f.message)}` : ""})`).join(", ");
    super(`No model available${role ? ` for role ${role}` : ""}: ${listed || "none configured"}`, { cause: where.cause });
    this.name = "ModelUnavailableError";
    this.model = where.model ?? failures[0]?.model;
    this.role = role;
    this.failures = failures;
    this.retryAt = failures.map((f) => f.retryAt).filter((v): v is string => !!v).sort()[0];
  }
}

/** The role has no ModelChoice in the routing policy (and no allowed inheritance). */
export class NoModelForRoleError extends Error implements ModelErrorInfo {
  readonly code = "no-model-for-role" satisfies ModelErrorCode;
  readonly status = 409;
  readonly role: ModelRole;
  constructor(role: ModelRole) {
    super(`No model configured for role ${role}`);
    this.name = "NoModelForRoleError";
    this.role = role;
  }
}

/** The model ref is a subscription CLI / ACP agent; the engine must run it through a driver. */
export class RequiresDriverError extends Error implements ModelErrorInfo {
  readonly code = "requires-driver" satisfies ModelErrorCode;
  readonly status = 409;
  readonly model: ModelRef;
  readonly role: ModelRole | undefined;
  constructor(model: ModelRef, role?: ModelRole) {
    super(`${model} runs through an external agent driver, not the model gateway`);
    this.name = "RequiresDriverError";
    this.model = model;
    this.role = role;
  }
}

export class InvalidModelRefError extends Error implements ModelErrorInfo {
  readonly code = "invalid-model-ref" satisfies ModelErrorCode;
  readonly status = 400;
  readonly model: string;
  constructor(model: string, why: string) {
    super(`Invalid model ref "${model}": ${why}`);
    this.name = "InvalidModelRefError";
    this.model = model;
  }
}

/** BudgetService.allow refused the call; nothing was sent to a model. */
export class BudgetExceededError extends Error implements ModelErrorInfo {
  readonly code = "budget-exceeded" satisfies ModelErrorCode;
  readonly status = 429;
  readonly agentId: string;
  readonly model: ModelRef | undefined;
  readonly role: ModelRole | undefined;
  /** What the refused call was estimated to cost at least. */
  readonly estimateUsd: number;
  constructor(agentId: string, estimateUsd: number, where: Where = {}) {
    super(`Budget limit reached for agent ${agentId}`);
    this.name = "BudgetExceededError";
    this.agentId = agentId;
    this.estimateUsd = estimateUsd;
    this.model = where.model;
    this.role = where.role;
  }
}

/**
 * The stream failed after output was already delivered, so it cannot be retried on another model. `usage` is the
 * estimate that was booked for the partial call (the provider reports exact usage only at the end of a stream).
 */
export class ModelStreamError extends Error implements ModelErrorInfo {
  readonly code = "model-stream-error" satisfies ModelErrorCode;
  readonly model: ModelRef;
  readonly role: ModelRole | undefined;
  readonly kind: FailureKind;
  readonly usage: Usage | undefined;
  constructor(model: ModelRef, kind: FailureKind, cause: unknown, extra: { role?: ModelRole; usage?: Usage } = {}) {
    super(`${model} failed mid-stream (${kind}): ${messageOf(cause)}`, { cause });
    this.name = "ModelStreamError";
    this.model = model;
    this.role = extra.role;
    this.kind = kind;
    this.usage = extra.usage;
  }
}

/** generate() with a responseSchema: the output is not JSON, or does not validate against the schema. */
export class StructuredOutputError extends Error implements ModelErrorInfo {
  readonly code = "structured-output" satisfies ModelErrorCode;
  readonly text: string;
  readonly model: ModelRef | undefined;
  readonly role: ModelRole | undefined;
  /** Schema violations ("path: message"); empty when the output was not JSON at all. */
  readonly issues: string[];
  constructor(text: string, init: { issues?: string[]; model?: ModelRef; role?: ModelRole; cause?: unknown } = {}) {
    const issues = init.issues ?? [];
    super(issues.length > 0 ? `Model output does not match the requested schema: ${issues.slice(0, 5).join("; ")}` : "Model output is not valid JSON for the requested schema", { cause: init.cause });
    this.name = "StructuredOutputError";
    this.text = text;
    this.issues = issues;
    this.model = init.model;
    this.role = init.role;
  }
}

/** The request itself is wrong (malformed messages, an image outside the allowed directories, a schema we cannot check, a 400 from the provider). */
export class InvalidRequestError extends Error implements ModelErrorInfo {
  readonly code = "invalid-request" satisfies ModelErrorCode;
  readonly status = 400;
  readonly model: ModelRef | undefined;
  readonly role: ModelRole | undefined;
  constructor(message: string, where: Where = {}) {
    super(message, { cause: where.cause });
    this.name = "InvalidRequestError";
    this.model = where.model;
    this.role = where.role;
  }
}

export const isPausedForModel = (e: unknown): e is PausedForModel =>
  e instanceof PausedForModel || (typeof e === "object" && e !== null && (e as { code?: unknown }).code === "paused-for-model");

function clip(s: string, max = 200): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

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
