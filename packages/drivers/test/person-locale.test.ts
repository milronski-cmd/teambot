import { afterEach, describe, expect, it } from "vitest";
import { join } from "node:path";
import type { Locale } from "@teambot/contracts";
import { Db, EventLog } from "@teambot/store";
import { createAcpDriver } from "../src/acp.ts";
import type { ExternalAgentDriver } from "../src/types.ts";
import { nodeLaunch, request, teambotHttp, tempDir } from "./helpers.ts";

const drivers: ExternalAgentDriver[] = [];
afterEach(async () => {
  await Promise.all(drivers.splice(0).map((d) => d.close()));
});

function make(locale: () => Locale, env: Record<string, string> = {}) {
  const bus = new EventLog(Db.memory());
  const driver = createAcpDriver({
    env: { ...process.env, FAKE_LOG: join(tempDir(), "log.jsonl"), ...env },
    bus,
    locale,
    agent: { name: "fake", label: "Fake ACP", command: "fake-acp", launch: nodeLaunch("fake-acp.mjs"), args: ["--acp"] },
  });
  drivers.push(driver);
  const warnings = () => bus.since(0).flatMap((e) => (e.type === "system" ? [e.data.message] : []));
  return { driver, warnings };
}

describe("driver warnings in Settings.locale", () => {
  it("are written in the person's language, read when they are written", async () => {
    let locale: Locale = "nl";
    const { driver, warnings } = make(() => locale, { FAKE_NO_LOAD: "1" });
    const first = await driver.run(request().req);
    await driver.run(request({ resumeSessionId: first.sessionId! }).req);
    expect(warnings()).toEqual(["Fake ACP kan geen sessies hervatten; elke beurt begint een nieuwe."]);

    locale = "en";
    await driver.run(request({ mcpServers: [teambotHttp] }).req);
    expect(warnings().at(-1)).toBe("Fake ACP cannot use TeamBot's MCP server over HTTP and the run has no stdio entry for it.");
  });
});
