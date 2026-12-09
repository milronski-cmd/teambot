import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locale, TeamBotEvent } from "@teambot/contracts";
import { describe, expect, it } from "vitest";
import { createAgentRegistry } from "../src/index.ts";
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
