import { ServiceError } from "@teambot/contracts";

export type MemoryErrorCode =
  | "empty"
  | "not-found"
  | "threat"
  | "session-log"
  | "imperative"
  | "over-budget"
  | "no-match"
  | "ambiguous"
  | "would-empty"
  | "invalid"
  | "conflict"
  | "cannot-undo"
  | "forgotten";

const STATUS: Record<MemoryErrorCode, number> = {
  empty: 400,
  "not-found": 404,
  threat: 400,
  "session-log": 400,
  imperative: 400,
  "over-budget": 409,
  "no-match": 400,
  ambiguous: 400,
  "would-empty": 400,
  invalid: 400,
  conflict: 409,
  "cannot-undo": 409,
  forgotten: 409,
};

/**
 * Expected memory failure: a ServiceError (apps/server maps `status`), with a stable `code` the dashboard translates
 * and `detail` carrying data for the model or UI (current entries, closest matches, ...).
 */
export class MemoryError extends ServiceError {
  declare readonly code: MemoryErrorCode;
  readonly detail: Record<string, unknown>;
  constructor(code: MemoryErrorCode, message: string, detail: Record<string, unknown> = {}) {
    super(code, STATUS[code], message);
    this.name = "MemoryError";
    this.detail = detail;
  }
}
