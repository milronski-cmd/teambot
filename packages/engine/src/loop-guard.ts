import { shortHash, stableStringify } from "./util.ts";

export type LoopVerdict =
  | { kind: "ok" }
  | { kind: "warn"; count: number }
  | { kind: "loop"; toolId: string; count: number; why: "same-result" | "same-input" };

/**
 * Detects an agent going round in circles: the same tool with the same input giving the same result
 * `repeatLimit` times, or the same tool with the same input `sameInputLimit` times whatever the result
 * (polling that makes progress gets a different result and is not counted as the first kind).
 */
export class LoopGuard {
  private readonly repeatLimit: number;
  private readonly sameInputLimit: number;
  private readonly inputs = new Map<string, number>();
  private readonly outcomes = new Map<string, number>();

  constructor(repeatLimit: number, sameInputLimit: number) {
    this.repeatLimit = Math.max(2, repeatLimit);
    this.sameInputLimit = Math.max(this.repeatLimit + 1, sameInputLimit);
  }

  /** Records a call before it runs; "loop" on the sameInputLimit-th call with this input (that call is not run). */
  beforeCall(toolId: string, input: unknown): LoopVerdict {
    const key = `${toolId}\u0000${stableStringify(input)}`;
    const n = (this.inputs.get(key) ?? 0) + 1;
    this.inputs.set(key, n);
    if (n >= this.sameInputLimit) return { kind: "loop", toolId, count: n, why: "same-input" };
    return { kind: "ok" };
  }

  /** Records a result; "warn" one repetition before the limit, "loop" at the limit. */
  afterCall(toolId: string, input: unknown, output: unknown): LoopVerdict {
    const key = `${toolId}\u0000${stableStringify(input)}\u0000${shortHash(output)}`;
    const n = (this.outcomes.get(key) ?? 0) + 1;
    this.outcomes.set(key, n);
    if (n >= this.repeatLimit) return { kind: "loop", toolId, count: n, why: "same-result" };
    if (n === this.repeatLimit - 1 && n > 1) return { kind: "warn", count: n };
    return { kind: "ok" };
  }
}
