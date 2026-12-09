import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locale, TeamBotEvent } from "@teambot/contracts";
import { describe, expect, it } from "vitest";
import { createAgentRegistry } from "../src/index.ts";
import { createPrompts, defaultPromptsDir } from "../src/prompts.ts";
import { newDb, tempHome } from "./fakes.ts";

/** What the registry writes for the person (warnings, status details) follows Settings.locale. */
describe("agent registry texts in Settings.locale", () => {
  it("a broken agent file is reported in the person's language, read when it is written", () => {
    let locale: Locale = "nl";
    const { db, events } = newDb();
    const seen: TeamBotEvent[] = [];
    events.subscribe((e) => seen.push(e));
    const agentsDir = join(tempHome(), "agents");
    const registry = createAgentRegistry({ db, events, agentsDir, locale: () => locale });
    registry.ensureChiefOfStaff();
    writeFileSync(join(agentsDir, "kapot.agent.md"), "geen frontmatter");
    registry.sync();
    locale = "en";
    registry.sync();
    const warnings = seen.filter((e) => e.type === "system").map((e) => (e.data as { message: string }).message);
    expect(warnings[0]).toMatch(/^Agentbestand kapot\.agent\.md: /);
    expect(warnings[1]).toMatch(/^Agent file kapot\.agent\.md: /);
  });

  it("a switched-off agent's status detail is a word the dashboard can show", () => {
    const { db, events } = newDb();
    const registry = createAgentRegistry({ db, events, agentsDir: join(tempHome(), "agents"), locale: () => "nl" });
    const chief = registry.ensureChiefOfStaff();
    registry.upsert({ ...chief, enabled: false });
    expect(registry.status(chief.id)).toMatchObject({ state: "paused", detail: "uitgeschakeld" });
  });
});

describe("prompts whose text becomes a task's goal", () => {
  const prompts = createPrompts(defaultPromptsDir());
  const vars = { title: "Meet de posities", previousTitle: "Titels", previousId: "tsk_1", summary: "Gedaan." };

  it("have a Dutch version for a Dutch setup and stay English otherwise", () => {
    expect(prompts.render("follow-up", vars, "nl")).toMatch(/^Geplande controle: Meet de posities\n/);
    expect(prompts.render("follow-up", vars, "en")).toMatch(/^Scheduled check: Meet de posities\n/);
    expect(prompts.render("follow-up", vars)).toBe(prompts.render("follow-up", vars, "en"));
    expect(prompts.render("ladder-consult", { asker: "SEO", title: "Crawl", goal: "Crawl de site", reason: "timeout" }, "nl")).toContain("Waar het vastzit: timeout");
  });

  it("fall back to the English prompt when a language has no version of its own", () => {
    expect(prompts.get("verify", "nl")).toBe(prompts.get("verify"));
  });

  it("the Dutch versions use the same placeholders as the English ones", () => {
    const placeholders = (s: string) => [...s.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1]).sort();
    for (const name of ["follow-up", "ladder-consult"] as const) expect(placeholders(prompts.get(name, "nl"))).toEqual(placeholders(prompts.get(name)));
  });
});
