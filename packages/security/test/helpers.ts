import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentDefinition, nowIso, type TeamBotEvent } from "@teambot/contracts";
import { Db, EventLog } from "@teambot/store";

export function makeAgent(over: Record<string, unknown> = {}): AgentDefinition {
  const access = (over.access as Record<string, unknown> | undefined) ?? {};
  return AgentDefinition.parse({
    id: "agt_seo",
    slug: "seo",
    name: "SEO",
    role: "SEO specialist",
    model: { primary: "cli:claude-code" },
    autonomy: 2,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    ...over,
    access: { tools: ["*"], ...access },
  });
}

export function makeBus(db = Db.memory()): { db: Db; bus: EventLog; seen: TeamBotEvent[] } {
  const bus = new EventLog(db);
  const seen: TeamBotEvent[] = [];
  bus.subscribe((e) => seen.push(e));
  return { db, bus, seen };
}

export const tempDir = (): string => mkdtempSync(join(tmpdir(), "tb5-security-"));

export const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms));
