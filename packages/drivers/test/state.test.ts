import { describe, expect, it } from "vitest";
import { Db } from "@teambot/store";
import { DriverState } from "../src/state.ts";

describe("driver state", () => {
  it("forgets sessions unused for 30 days instead of growing forever", () => {
    const db = Db.memory();
    const state = new DriverState(db);
    const old = new Date(Date.now() - 31 * 24 * 3_600_000).toISOString();
    db.run("INSERT INTO drivers_sessions (driver, session_id, prefix, current_hash, updated_at) VALUES (?, ?, ?, ?, ?)", ["cli:x", "old", "p", "h", old]);
    state.saveSession("cli:x", "new", { prefix: "p", currentHash: "h" });
    expect(state.session("cli:x", "old")).toBeUndefined();
    expect(state.session("cli:x", "new")).toEqual({ prefix: "p", currentHash: "h" });
  });

  it("keeps a bounded number of sessions in memory, dropping the least recently saved", () => {
    const state = new DriverState();
    state.saveSession("cli:x", "first", { prefix: "p", currentHash: "h" });
    for (let i = 0; i < 1_000; i++) state.saveSession("cli:x", `s${i}`, { prefix: "p", currentHash: "h" });
    expect(state.session("cli:x", "first")).toBeUndefined();
    expect(state.session("cli:x", "s0")).toBeDefined();
    expect(state.session("cli:x", "s999")).toBeDefined();
  });
});
