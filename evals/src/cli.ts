import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { ModelGateway } from "@teambot/contracts";
import { teambotHome } from "@teambot/store";
import { runEvals } from "./harness.ts";
import { readReport, renderSummary } from "./report.ts";
import type { ServicesFactory } from "./services.ts";
import { Family } from "./types.ts";

/**
 * node evals/src/cli.ts --wiring <module.ts> [--mode offline|live] [--family memory] [--id x] [--tag t]
 *   [--report-dir dir] [--baseline report.json] [--concurrency n]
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
  },
});

if (!values.wiring) {
  console.error("usage: node evals/src/cli.ts --wiring <module.ts> [--mode offline|live] [--family f] [--id i] [--report-dir d] [--baseline file]");
  process.exit(2);
}
const mode = values.mode === "live" ? "live" : "offline";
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
const baselineFile = values.baseline ?? join(reportDir, `latest-${mode}.json`);
const report = await runEvals({
  services: wiring.createEvalServices,
  mode,
  ...(model ? { model } : {}),
  filter: {
    ...(values.family ? { families: values.family.map((f) => Family.parse(f)) } : {}),
    ...(values.id ? { ids: values.id } : {}),
    ...(values.tag ? { tags: values.tag } : {}),
  },
  ...(existsSync(baselineFile) ? { baseline: readReport(baselineFile) } : {}),
  reportDir,
  ...(values.concurrency ? { concurrency: Number(values.concurrency) } : {}),
});
console.log(renderSummary(report));
console.log(`\nReport: ${join(reportDir, `${report.runId}.json`)}`);
process.exit(report.pass ? 0 : 1);
