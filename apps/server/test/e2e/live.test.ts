import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message, Run } from "@teambot/contracts";
import { Db } from "@teambot/store";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { homePaths } from "../../src/paths.ts";
import { createSettingsStore } from "../../src/settings-store.ts";
import { schemaKeys } from "./fake-model.ts";
import { bootEngine, fakeModelSettings, setupE2e, teardownE2e, waitFor, type E2eContext, type Engine } from "./harness.ts";

/**
 * Opt-in (TEAMBOT_LIVE=1): one tiny prompt through the real Claude Code CLI driver, on the person's own subscription.
 * The agent role runs on "cli:claude-code"; the side roles (understanding, memory) stay on the scripted local model.
 */
const live = process.env["TEAMBOT_LIVE"] === "1";

let ctx: E2eContext;
let engine: Engine | undefined;

describe.skipIf(!live)("live: the chief of staff answers through the Claude Code CLI", () => {
  beforeAll(async () => {
    ctx = await setupE2e((req) => (req.schema && schemaKeys(req).includes("items") ? { json: { items: [] } } : undefined));
    const home = mkdtempSync(join(tmpdir(), "tb5-live-"));
    ctx.homes.push(home);
    const db = new Db(homePaths(home).db);
    try {
      const base = fakeModelSettings(ctx.model.baseUrl);
      const cli = { primary: "cli:claude-code", fallback: [], pauseInsteadOfWeakerFallback: true };
      createSettingsStore({ db }).save({ ...base, routing: { ...base.routing, act: cli, plan: cli } });
    } finally {
      db.close();
    }
    engine = await bootEngine(ctx.model, { home, extra: { wire: { drivers: undefined } } });
  }, 60_000);

  afterAll(async () => {
    await engine?.stop();
    await teardownE2e(ctx);
  });

  test("one tiny prompt", async () => {
    const e = engine!;
    const chat = await e.api<{ run: Run; threadId: string }>("/chat", { json: { text: "Reply with exactly the single word: pong" } });
    const run = await waitFor(
      "the CLI run to finish",
      async () => {
        const { run: r } = await e.api<{ run: Run }>(`/runs/${chat.run.id}`);
        return ["succeeded", "failed", "stopped", "paused"].includes(r.status) ? r : undefined;
      },
      180_000,
      500,
    );
    expect(run, JSON.stringify(run)).toMatchObject({ status: "succeeded" });
    expect(run.model).toBe("cli:claude-code");
    const reply = (await e.api<Message[]>(`/threads/${chat.threadId}/messages`)).find((m) => m.role === "agent");
    expect(reply?.text.toLowerCase()).toContain("pong");
  }, 240_000);
});
