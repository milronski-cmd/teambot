import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { EvalSummary } from "@teambot/contracts";

export const evalReportsDir = (home: string) => join(home, "evals", "reports");

/**
 * GET /evals/latest: the newest report in TEAMBOT_HOME/evals/reports mapped to EvalSummary (the full report is a
 * superset). `latest-<mode>.json` files are baseline copies and skipped; unreadable files are passed over.
 */
export function readLatestEval(home: string, maxCandidates = 20): EvalSummary | null {
  const dir = evalReportsDir(home);
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".json") && !f.startsWith("latest-"))
    .map((f) => {
      try {
        return { path: join(dir, f), mtime: statSync(join(dir, f)).mtimeMs };
      } catch {
        return undefined;
      }
    })
    .filter((f): f is { path: string; mtime: number } => f !== undefined)
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, maxCandidates);
  for (const f of files) {
    try {
      const parsed = EvalSummary.safeParse(JSON.parse(readFileSync(f.path, "utf8")));
      if (parsed.success) return parsed.data;
    } catch {
      // A report being written right now, or a stray file: try the next one.
    }
  }
  return null;
}
