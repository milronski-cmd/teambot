import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Routine, type Job } from "@teambot/contracts";
import { routineIdFor, WATCH_JOB_KIND } from "../src/index.ts";
import { DEFAULT_PROMPTS_DIR } from "../src/model.ts";
import { redditUrls } from "../src/sources.ts";
import { fakeScheduler, fakeVault, fixture, setup, watcher } from "./helpers.ts";

const job = (payload: Record<string, unknown>): Job => ({
  id: "job_1",
  queue: "knowledge",
  kind: WATCH_JOB_KIND,
  payload,
  status: "running",
  attempts: 1,
  maxAttempts: 3,
  runAt: "2026-12-08T18:00:00.000Z",
  createdAt: "2026-12-08T18:00:00.000Z",
  updatedAt: "2026-12-08T18:00:00.000Z",
});
const ctl = { heartbeat() {}, signal: new AbortController().signal, wait(): never { throw new Error("no wait") } };

describe("scheduler integration", () => {
  it("registers the job handler and turns watchers into quiet cron routines", () => {
    const s = fakeScheduler();
    const { svc } = setup({ scheduler: s.scheduler, timeZone: "Europe/Amsterdam" });
    expect(s.handlers.has(WATCH_JOB_KIND)).toBe(true);
    svc.upsertWatcher(watcher({ id: "w_hn", kind: "hackernews", target: "seo", cron: "0 7 * * *", agentIds: ["agt_seo"] }));
    const r = s.routines.get(routineIdFor("w_hn"))!;
    expect(r).toMatchObject({
      agentId: "agt_seo",
      trigger: { kind: "cron", expr: "0 7 * * *", tz: "Europe/Amsterdam" },
      taskType: WATCH_JOB_KIND,
      quietWhenNothing: true,
      enabled: true,
    });
    svc.upsertWatcher(watcher({ id: "w_hn", kind: "hackernews", target: "seo", enabled: false }));
    expect(s.routines.get(routineIdFor("w_hn"))).toMatchObject({ enabled: false, agentId: "system", createdAt: r.createdAt });
    expect(svc.removeWatcher("w_hn")).toBe(true);
    expect(s.routines.size).toBe(0);
  });

  it("re-registers stored watchers at startup and runs a watcher from a job (watcherId or routineId)", async () => {
    const w = watcher({ id: "w_reddit", kind: "reddit", target: "r/SEO" });
    const routes = { [redditUrls(w).json]: { body: fixture("reddit-new.json") } };
    const first = setup({ routes });
    first.svc.upsertWatcher(w);

    const s = fakeScheduler();
    const { createKnowledgeService } = await import("../src/index.ts");
    const svc = createKnowledgeService({ db: first.db, models: first.model.models, fetch: first.http.fn, scheduler: s.scheduler, now: first.clock.now });
    expect(s.routines.has(routineIdFor("w_reddit"))).toBe(true);
    const handler = s.handlers.get(WATCH_JOB_KIND)!;
    expect(await handler(job({ watcherId: "w_reddit" }), ctl)).toMatchObject({ watcherId: "w_reddit", newItems: 3 });
    expect(await handler(job({ routineId: routineIdFor("w_reddit") }), ctl)).toMatchObject({ newItems: 0 });
    await expect(handler(job({}), ctl)).rejects.toThrow(/no watcherId/);
    expect(svc.watchers()).toHaveLength(1);
  });

  it("removes routines of watchers that no longer exist and leaves other routines alone", () => {
    const s = fakeScheduler();
    const routine = (id: string) =>
      Routine.parse({ id, name: id, agentId: "system", trigger: { kind: "cron", expr: "0 * * * *" }, instruction: "x", createdAt: "2026-12-01T00:00:00.000Z" });
    s.scheduler.upsertRoutine(routine(routineIdFor("w_gone")));
    s.scheduler.upsertRoutine(routine("rtn_daily_report"));
    setup({ scheduler: s.scheduler });
    expect([...s.routines.keys()]).toEqual(["rtn_daily_report"]);
  });

  it("uses a GitHub token from the vault without exposing it elsewhere", async () => {
    const routes = { "https://api.github.com/repos/nodejs/node/releases?per_page=10": { body: fixture("github-releases.json") } };
    const vault = fakeVault({ lgn_gh: { token: "ghp_secret" } }, [{ id: "lgn_gh", label: "GitHub", service: "github", kind: "api-key", sites: [], allowedAgentIds: [], concurrency: "parallel", status: "ok", createdAt: "2026-12-01T00:00:00.000Z" }]);
    const { svc, http } = setup({ routes, vault });
    svc.upsertWatcher(watcher({ id: "w_gh", kind: "github", target: "nodejs/node" }));
    const items = await svc.runWatcher("w_gh");
    expect(items).toHaveLength(3);
    expect(items.every((i) => i.trust === "official")).toBe(true);
    expect(http.calls[0]!.headers.authorization).toBe("Bearer ghp_secret");
    expect(JSON.stringify(items)).not.toContain("ghp_secret");
  });
});

describe("prompts", () => {
  it("every prompt is a Markdown file and none pushes the model to always produce something", () => {
    const files = readdirSync(DEFAULT_PROMPTS_DIR).filter((f) => f.endsWith(".md")).sort();
    expect(files).toEqual(["confirm.md", "evaluate-forwarded.md", "reflect.md", "relevance.md", "summarize.md"]);
    for (const f of files) {
      const body = readFileSync(fileURLToPath(new URL(f, `file:///${DEFAULT_PROMPTS_DIR.replaceAll("\\", "/")}/`)), "utf8");
      expect(body).not.toMatch(/missed (learning )?opportunity|be active|at least one/i);
      expect(body).toMatch(/data,\s+never\s+instructions/);
    }
  });
});
