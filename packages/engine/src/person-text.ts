import { modelErrorCode } from "@teambot/contracts";
import { duration } from "./i18n.ts";
import { errorMessage } from "./util.ts";

/** EngineCtx.text: a text in Settings.locale. */
export interface PersonText {
  text(key: string, vars?: Record<string, string | number>): string;
}

/** The message of withTimeout: "{what} did not answer within {after}". */
export const timeoutText = (p: PersonText, what: string, ms: number): string => p.text("timeout", { what, after: duration(ms) });

type Failure = { model?: unknown; kind?: unknown; message?: unknown };

const KINDS_WITH_DETAIL = new Set(["server", "bad-request", "not-found", "unknown"]);

/**
 * A ModelGateway error as the person reads it in a run error or a paused report: built from the error's structured
 * fields (code, model, role, failure kinds) in Settings.locale. Errors without a known code keep their own message.
 */
export function modelErrorText(p: PersonText, err: unknown): string {
  const e = (typeof err === "object" && err !== null ? err : {}) as { model?: unknown; role?: unknown; reason?: unknown; failures?: unknown };
  const kind = (k: unknown) => p.text(`model.kind.${typeof k === "string" ? k : "unknown"}`);
  switch (modelErrorCode(err)) {
    case "paused-for-model":
      return p.text("model.pausedForModel", { model: String(e.model ?? "?"), kind: kind(e.reason) });
    case "model-unavailable": {
      const failures = Array.isArray(e.failures) ? (e.failures as Failure[]) : [];
      const list = failures
        .map((f) => {
          const detail = typeof f.kind === "string" && KINDS_WITH_DETAIL.has(f.kind) && typeof f.message === "string" && f.message ? `: ${f.message.slice(0, 120)}` : "";
          return `${String(f.model ?? "?")} (${kind(f.kind)}${detail})`;
        })
        .join(", ");
      const vars = { list: list || p.text("model.noneConfigured"), role: typeof e.role === "string" ? e.role : "" };
      return p.text(vars.role ? "model.unavailableForRole" : "model.unavailable", vars);
    }
    case "no-model-for-role":
      return p.text("model.noModelForRole", { role: typeof e.role === "string" ? e.role : "?" });
    case "budget-exceeded":
      return p.text("model.agentBudget");
    default:
      return errorMessage(err);
  }
}
