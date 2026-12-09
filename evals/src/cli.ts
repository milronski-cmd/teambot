import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { ModelGateway } from "@teambot/contracts";
import { teambotHome } from "@teambot/store";
import { runEvals } from "./harness.ts";
import { baselineFile, readReport, renderSummary } from "./report.ts";
import type { ServicesFactory } from "./services.ts";
import { Family, Mode } from "./types.ts";

/**
 * node evals/src/cli.ts --wiring <module.ts> [--mode offline|live] [--family memory] [--id x] [--tag t]
 *   [--report-dir dir] [--baseline report.json] [--concurrency n] [--keep n] [--require-all]
 * The wiring module (from the composition root) exports `createEvalServices(env)` and, for live mode,
 * `createModelGateway()`.
 */
const { values } = parseArgs({
  options: {
    wiring: { type: "string" },
    mode: { type: "string", default: "offline" },
    family: { type: "string", multiple: true },
    id: { type: "string", multiple: true },
    tag: { type: "string", multiple: true },
    "report-dir": { type: "string" },
    baseline: { type: "string" },
    concurrency: { type: "string" },
    keep: { type: "string" },
    "require-all": { type: "boolean", default: false },
  },
});

if (!values.wiring) {
  console.error("usage: node evals/src/cli.ts --wiring <module.ts> [--mode offline|live] [--family f] [--id i] [--tag t] [--report-dir d] [--baseline file] [--concurrency n] [--keep n] [--require-all]");
  process.exit(2);
}
const parsedMode = Mode.safeParse(values.mode);
if (!parsedMode.success) {
  console.error(`--mode must be offline or live, got "${values.mode}"`);
  process.exit(2);
}
const mode = parsedMode.data;
const concurrency = values.concurrency === undefined ? undefined : Number(values.concurrency);
if (concurrency !== undefined && !(Number.isInteger(concurrency) && concurrency >= 1)) {
  console.error(`--concurrency must be a positive integer, got "${values.concurrency}"`);
  process.exit(2);
}
const keep = values.keep === undefined ? undefined : Number(values.keep);
if (keep !== undefined && !(Number.isInteger(keep) && keep >= 1)) {
  console.error(`--keep must be a positive integer, got "${values.keep}"`);
  process.exit(2);
}
const families = values.family?.map((f) => Family.safeParse(f));
const badFamily = families?.find((f) => !f.success);
if (badFamily) {
  console.error(`--family must be one of ${Family.options.join(", ")}`);
  process.exit(2);
}
const wiringPath = isAbsolute(values.wiring) ? values.wiring : resolve(process.cwd(), values.wiring);
const wiring = (await import(pathToFileURL(wiringPath).href)) as { createEvalServices?: ServicesFactory; createModelGateway?: () => ModelGateway | Promise<ModelGateway> };
if (!wiring.createEvalServices) {
  console.error(`${wiringPath} does not export createEvalServices(env)`);
  process.exit(2);
}
const model = mode === "live" ? await wiring.createModelGateway?.() : undefined;
if (mode === "live" && !model) {
  console.error("live mode needs createModelGateway() in the wiring module");
  process.exit(2);
}
const reportDir = values["report-dir"] ?? join(teambotHome(), "evals", "reports");
const filtered = !!(values.family?.length || values.id?.length || values.tag?.length);
const baselinePath = values.baseline ?? (filtered ? undefined : baselineFile(reportDir, mode));
const report = await runEvals({
  services: wiring.createEvalServices,
  mode,
  ...(model ? { model } : {}),
  filter: {
    ...(families ? { families: families.flatMap((f) => (f.success ? [f.data] : [])) } : {}),
    ...(values.id ? { ids: values.id } : {}),
    ...(values.tag ? { tags: values.tag } : {}),
  },
  ...(baselinePath && existsSync(baselinePath) ? { baseline: readReport(baselinePath) } : {}),
  reportDir,
  ...(concurrency ? { concurrency } : {}),
  ...(keep ? { keepReports: keep } : {}),
  requireAll: values["require-all"],
});
process.stdout.write(`${renderSummary(report)}\n\nReport: ${join(reportDir, `${report.runId}.json`)}\n`, () => process.exit(report.pass ? 0 : 1));
