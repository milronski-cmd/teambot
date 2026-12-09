import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { runEvals, triggerScenariosFromSkills } from "../src/index.ts";
import { createReferenceServices } from "./support/reference-services.ts";

const pkg = fileURLToPath(new URL("..", import.meta.url));
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("cli", () => {
  it("runs a family through a wiring module under plain node and writes the report", () => {
    const home = mkdtempSync(join(tmpdir(), "teambot-evals-cli-"));
    dirs.push(home);
    const res = spawnSync(process.execPath, [join(pkg, "src", "cli.ts"), "--wiring", join(pkg, "test", "support", "wiring.ts"), "--family", "doing-nothing", "--report-dir", join(home, "reports")], {
      env: { ...process.env, TEAMBOT_HOME: home },
      encoding: "utf8",
      shell: false,
      windowsHide: true,
      timeout: 60_000,
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("unnecessaryChangeRate = 0%");
    expect(res.stdout).toMatch(/Report: .*eval_.*_offline\.json/);
    const files = readdirSync(join(home, "reports"));
    expect(files.some((f) => /^eval_.*_offline\.json$/.test(f))).toBe(true);
    expect(files.some((f) => /^eval_.*_offline\.summary\.json$/.test(f)), "EvalSummary for GET /evals/latest").toBe(true);
    expect(files, "a filtered run is not the next baseline").not.toContain("baseline-offline.json");
  }, 70_000);

  it("rejects an unknown mode instead of silently running offline", () => {
    const res = spawnSync(process.execPath, [join(pkg, "src", "cli.ts"), "--wiring", join(pkg, "test", "support", "wiring.ts"), "--mode", "Live"], {
      encoding: "utf8",
      shell: false,
      windowsHide: true,
      timeout: 30_000,
    });
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("--mode");
  }, 40_000);

  it("rejects an unknown family and a bad --keep", () => {
    for (const args of [["--family", "vibes"], ["--keep", "0"]]) {
      const res = spawnSync(process.execPath, [join(pkg, "src", "cli.ts"), "--wiring", join(pkg, "test", "support", "wiring.ts"), ...args], { encoding: "utf8", shell: false, windowsHide: true, timeout: 30_000 });
      expect(res.status, args.join(" ")).toBe(2);
      expect(res.stderr).toContain(args[0]);
    }
  }, 40_000);

  it("exits with usage when no wiring module is given", () => {
    const res = spawnSync(process.execPath, [join(pkg, "src", "cli.ts")], { encoding: "utf8", shell: false, windowsHide: true, timeout: 30_000 });
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("usage");
  }, 40_000);
});

describe("trigger evals from skill metadata", () => {
  it("builds one scenario per skill from its own should/shouldNot prompts and runs them", async () => {
    const scenarios = triggerScenariosFromSkills(
      [
        { id: "meta-copy", triggers: { should: ["Kun je een betere meta-titel bedenken voor de homepage?"], shouldNot: ["Plan een overleg met de boekhouder."] } },
        { id: "no-triggers", triggers: { should: [], shouldNot: [] } },
      ],
      ["meta-copy"],
    );
    expect(scenarios.map((s) => s.id)).toEqual(["skill-trigger-meta-copy"]);
    const r = await runEvals({ services: (env) => createReferenceServices(env), scenarios });
    expect(r.scenarios[0]!.status).toBe("passed");
    expect(r.metrics.find((m) => m.name === "skillTriggerAccuracy")?.value).toBe(1);
  });
});
