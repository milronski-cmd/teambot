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

/** Error with a stable code so the dashboard can translate it; `detail` carries data for the model or UI. */
export class MemoryError extends Error {
  readonly code: MemoryErrorCode;
  readonly detail: Record<string, unknown>;
  constructor(code: MemoryErrorCode, message: string, detail: Record<string, unknown> = {}) {
    super(message);
    this.name = "MemoryError";
    this.code = code;
    this.detail = detail;
  }
}
