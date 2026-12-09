import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { JOB_KIND, Routine, RoutineResult } from "@teambot/contracts";
import { createKnowledgeService } from "../src/index.ts";
import { DEFAULT_PROMPTS_DIR } from "../src/model.ts";
import { redditUrls } from "../src/sources.ts";
import { agent, fakeAgents, fakeLookup, fakeScheduler, fakeVault, fixture, job, jobControl, login, setup, watcher } from "./helpers.ts";

const routineOf = (routines: Map<string, Routine>, watcherId: string) => [...routines.values()].filter((r) => r.job?.payload.watcherId === watcherId);

describe("scheduler integration", () => {
  it("registers the knowledge.watch handler and keeps one quiet system routine per watcher, without an agent", () => {
    const s = fakeScheduler();
    const { svc } = setup({ scheduler: s.scheduler, timeZone: "Europe/Amsterdam" });
    expect(s.handlers.has(JOB_KIND.knowledgeWatch)).toBe(true);
    svc.upsertWatcher(watcher({ id: "w_hn", kind: "hackernews", target: "seo", cron: "0 7 * * *", agentIds: ["agt_seo"] }));
    const [r] = routineOf(s.routines, "w_hn");
    expect(r).toMatchObject({
      trigger: { kind: "cron", expr: "0 7 * * *", tz: "Europe/Amsterdam" },
      job: { kind: JOB_KIND.knowledgeWatch, payload: { watcherId: "w_hn" } },
      quietWhenNothing: true,
      catchUp: "run-once",
      enabled: true,
    });
    expect(r!.agentId).toBeUndefined();
    expect(r!.taskType).toBeUndefined();
    expect(r!.id).toMatch(/^rtn_/);

    svc.upsertWatcher(watcher({ id: "w_hn", kind: "hackernews", target: "seo", enabled: false }));
    expect(routineOf(s.routines, "w_hn")).toEqual([expect.objectContaining({ id: r!.id, enabled: false, createdAt: r!.createdAt })]);
    expect(svc.removeWatcher("w_hn")).toBe(true);
    expect(s.routines.size).toBe(0);
    expect(svc.removeWatcher("w_hn")).toBe(false);
  });

  it("re-registers stored watchers at startup and runs a watcher from a job (watcherId or routineId)", async () => {
    const w = watcher({ id: "w_reddit", kind: "reddit", target: "r/SEO" });
    const routes = { [redditUrls(w).json]: { body: fixture("reddit-new.json") } };
    const first = setup({ routes });
    first.svc.upsertWatcher(w);

    const s = fakeScheduler();
    const svc = createKnowledgeService({ db: first.db, models: first.model.models, fetch: first.http.fn, lookup: fakeLookup(), scheduler: s.scheduler, now: first.clock.now });
    const [routine] = routineOf(s.routines, "w_reddit");
    expect(routine).toBeDefined();
    const handler = s.handlers.get(JOB_KIND.knowledgeWatch)!;
    const result = await handler(job(JOB_KIND.knowledgeWatch, { watcherId: "w_reddit", routineId: routine!.id }), jobControl());
    expect(RoutineResult.parse(result)).toMatchObject({ nothing: false, important: false, needsYou: false, summary: "3 new knowledge item(s) from reddit r/SEO." });
    expect(result).toMatchObject({ watcherId: "w_reddit", itemIds: expect.any(Array) });
    expect(await handler(job(JOB_KIND.knowledgeWatch, { routineId: routine!.id }), jobControl())).toMatchObject({ nothing: true });
    await expect(handler(job(JOB_KIND.knowledgeWatch, {}), jobControl())).rejects.toThrow(/no watcherId/);
    expect(svc.watchers()).toHaveLength(1);
  });

  it("a job for a removed watcher finds nothing and removes the stale routine instead of failing forever", async () => {
    const s = fakeScheduler();
    setup({ scheduler: s.scheduler });
    s.scheduler.upsertRoutine(
      Routine.parse({
        id: "rtn_stale",
        name: "x",
        trigger: { kind: "cron", expr: "0 * * * *" },
        instruction: "x",
        job: { kind: JOB_KIND.knowledgeWatch, payload: { watcherId: "w_gone" } },
        createdAt: "2026-12-01T00:00:00.000Z",
      }),
    );
    const out = await s.handlers.get(JOB_KIND.knowledgeWatch)!(job(JOB_KIND.knowledgeWatch, { watcherId: "w_gone", routineId: "rtn_stale" }), jobControl());
    expect(out).toEqual({ nothing: true, important: false, needsYou: false });
    expect(s.routines.has("rtn_stale")).toBe(false);
  });

  it("removes routines of watchers that no longer exist and leaves other routines alone", () => {
    const s = fakeScheduler();
    const routine = (id: string, job?: Routine["job"]) =>
      Routine.parse({ id, name: id, ...(job ? { job } : { agentId: "agt_x" }), trigger: { kind: "cron", expr: "0 * * * *" }, instruction: "x", createdAt: "2026-12-01T00:00:00.000Z" });
    s.scheduler.upsertRoutine(routine("rtn_old", { kind: JOB_KIND.knowledgeWatch, payload: { watcherId: "w_gone" } }));
    s.scheduler.upsertRoutine(routine("rtn_daily_report"));
    s.scheduler.upsertRoutine(routine("rtn_sys_memory_dream", { kind: JOB_KIND.memoryDream, payload: {} }));
    setup({ scheduler: s.scheduler });
    expect([...s.routines.keys()].sort()).toEqual(["rtn_daily_report", "rtn_sys_memory_dream"]);
  });

  it("does not rewrite an unchanged routine at startup", () => {
    const s = fakeScheduler();
    const { db, model, http, clock } = setup({ scheduler: s.scheduler });
    const first = createKnowledgeService({ db, models: model.models, fetch: http.fn, lookup: fakeLookup(), scheduler: s.scheduler, now: clock.now, timeZone: "UTC" });
    first.upsertWatcher(watcher({ id: "w_a", kind: "hackernews", target: "seo" }));
    let writes = 0;
    const upsert = s.scheduler.upsertRoutine;
    s.scheduler.upsertRoutine = (r) => (writes++, upsert(r));
    createKnowledgeService({ db, models: model.models, fetch: http.fn, lookup: fakeLookup(), scheduler: s.scheduler, now: clock.now, timeZone: "UTC" });
    expect(writes).toBe(0);
    expect(routineOf(s.routines, "w_a")).toHaveLength(1);
  });

  it("uses a GitHub token from the vault without exposing it elsewhere", async () => {
    const routes = { "https://api.github.com/repos/nodejs/node/releases?per_page=10": { body: fixture("github-releases.json") } };
    const vault = fakeVault({ lgn_gh: { token: "ghp_secret" } }, [login("lgn_gh", "github")]);
    const { svc, http } = setup({ routes, vault });
    svc.upsertWatcher(watcher({ id: "w_gh", kind: "github", target: "nodejs/node" }));
    const items = await svc.runWatcher("w_gh");
    expect(items).toHaveLength(3);
    expect(items.every((i) => i.trust === "official")).toBe(true);
    expect(http.calls[0]!.headers.authorization).toBe("Bearer ghp_secret");
    expect(JSON.stringify(items)).not.toContain("ghp_secret");
  });

  it("writes the routine and its summary in the person's language (Settings.locale), not the watcher agents'", async () => {
    const w = watcher({ id: "w_reddit", kind: "reddit", target: "r/SEO", agentIds: ["agt_nl"] });
    const s = fakeScheduler();
    const nl = agent("agt_nl", "SEO", "SEO", { language: "en" });
    let locale: "nl" | "en" = "nl";
    const { svc } = setup({
      scheduler: s.scheduler,
      agents: fakeAgents([nl]),
      locale: () => locale,
      routes: { [redditUrls(w).json]: { body: fixture("reddit-new.json") } },
      handler: (name, input) =>
        name === "knowledge_relevance"
          ? { results: input.entries.map((e: { i: number }) => ({ i: e.i, agentId: "agt_nl", score: 0.9 })) }
          : { items: input.entries.map((e: { i: number }) => ({ i: e.i, summary: "Samenvatting." })) },
    });
    svc.upsertWatcher(w);
    const out = await s.handlers.get(JOB_KIND.knowledgeWatch)!(job(JOB_KIND.knowledgeWatch, { watcherId: "w_reddit" }), jobControl());
    expect(out).toMatchObject({ summary: "3 nieuw(e) kennisitem(s) uit reddit r/SEO." });
    expect(s.scheduler.routines()[0]).toMatchObject({ name: "Kennis volgen · reddit · r/SEO", instruction: "Haalt nieuwe items op uit reddit r/SEO en bewaart wat de agents kunnen gebruiken." });
    // The person switches the dashboard to English: the engine renames its routine (wire calls syncRoutines).
    locale = "en";
    svc.syncRoutines();
    expect(s.scheduler.routines()[0]).toMatchObject({ name: "Knowledge watch · reddit · r/SEO", instruction: "Fetches new items from reddit r/SEO and keeps what the agents can use." });
  });
});

describe("watcher validation", () => {
  it("refuses unusable watchers with a 400 ServiceError and unknown ids with 404", async () => {
    const { svc } = setup();
    const bad = [
      watcher({ id: "w_bad", kind: "rss", target: "not a url" }),
      watcher({ id: "w_bad2", kind: "github", target: "just-a-name" }),
      watcher({ id: "w_bad3", kind: "reddit", target: "" }),
      watcher({ id: "w_bad4", kind: "rss", target: "https://x.example/feed", trust: "own-result" }),
      watcher({ id: "w_bad5", kind: "google-updates", target: "not-a-feed" }),
    ];
    for (const w of bad) expect(() => svc.upsertWatcher(w)).toThrow(expect.objectContaining({ status: 400, code: "invalid-watcher" }));
    expect(() => svc.upsertWatcher({ id: "w", kind: "nope", target: "" } as never)).toThrow(expect.objectContaining({ status: 400 }));
    expect(svc.upsertWatcher(watcher({ id: "w_trend", kind: "github", target: "trending" })).target).toBe("trending");
    await expect(svc.runWatcher("nope")).rejects.toMatchObject({ status: 404, code: "not-found" });
  });
});

describe("prompts", () => {
  it("every prompt is a Markdown file and none pushes the model to always produce something", () => {
    const files = readdirSync(DEFAULT_PROMPTS_DIR).filter((f) => f.endsWith(".md")).sort();
    expect(files).toEqual(["confirm.md", "evaluate-forwarded.md", "reflect.md", "relevance.md", "summarize.md", "tools.md"]);
    for (const f of files) {
      const body = readFileSync(fileURLToPath(new URL(f, `file:///${DEFAULT_PROMPTS_DIR.replaceAll("\\", "/")}/`)), "utf8");
      expect(body).not.toMatch(/missed (learning )?opportunity|be active|at least one/i);
      expect(body).toMatch(/data,\s+never\s+instructions/);
    }
  });
});
