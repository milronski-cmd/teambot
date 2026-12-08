import { describe, expect, it } from "vitest";
import { Db, EventLog } from "../src/index.ts";
import { AgentDefinition, nowIso } from "@teambot/contracts";

describe("store", () => {
  it("migrates once and runs transactions", () => {
    const db = Db.memory();
    db.migrate("t", ["CREATE TABLE a (x INTEGER)"]);
    db.migrate("t", ["CREATE TABLE a (x INTEGER)"]);
    expect(() => db.tx(() => { db.run("INSERT INTO a VALUES (1)"); throw new Error("boom"); })).toThrow();
    expect(db.all("SELECT * FROM a")).toHaveLength(0);
  });

  it("persists events and replays since seq", () => {
    const db = Db.memory();
    const log = new EventLog(db);
    const seen: string[] = [];
    log.subscribe((e) => seen.push(e.type));
    log.publish({ type: "system", data: { level: "info", message: "hello" } });
    log.publish({ type: "run.text", runId: "run_1", data: { delta: "hi", messageId: "msg_1" } });
    expect(seen).toEqual(["system", "run.text"]);
    expect(log.since(0).map((e) => e.type)).toEqual(["system"]);
    expect(new EventLog(db).lastSeq()).toBe(1);
  });

  it("parses an agent definition with defaults", () => {
    const a = AgentDefinition.parse({ id: "agt_1", slug: "seo", name: "SEO", role: "SEO specialist", model: { primary: "cli:claude-code" }, createdAt: nowIso(), updatedAt: nowIso() });
    expect(a.autonomy).toBe(1);
    expect(a.access.policy.publish).toBe("ask");
  });
});
