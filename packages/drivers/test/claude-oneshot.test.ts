import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createClaudeCodeDriver } from "../src/claude.ts";
import { claudeProjectDir, jsonFromAnswer } from "../src/claude-oneshot.ts";
import type { ClaudeCodeOptions, ExternalAgentDriver } from "../src/types.ts";
import { nodeLaunch, readLog, request, tempDir } from "./helpers.ts";

const drivers: ExternalAgentDriver[] = [];
afterEach(async () => {
  await Promise.all(drivers.splice(0).map((d) => d.close()));
});

function make(env: Record<string, string> = {}, claude: ClaudeCodeOptions = {}) {
  const log = join(tempDir(), "log.jsonl");
  const driver = createClaudeCodeDriver({ env: { ...process.env, FAKE_LOG: log, ANTHROPIC_API_KEY: "sk-test", ...env }, claude: { launch: nodeLaunch("fake-claude.mjs"), ...claude } });
  drivers.push(driver);
  return { driver, log };
}

describe("claude code driver: one-shot generate", () => {
  it("runs claude -p without tools, MCP servers, settings or a stored session, with the prompt on stdin", async () => {
    const { driver, log } = make();
    const res = await driver.generate!({ system: "You classify tasks.", prompt: "Check the SEO of warmtewijzer.nl", model: "haiku" });
    expect(res).toMatchObject({ finish: "stop", text: "echo: Check the SEO of warmtewijzer.nl" });
    expect(res.usage).toEqual({ inputTokens: 42, outputTokens: 7, cachedInputTokens: 30, costUsd: 0 });
    const call = readLog(log).find((e) => e.kind === "oneshot")!;
    const argv = call.argv as string[];
    const after = (f: string) => argv[argv.indexOf(f) + 1];
    expect(after("--output-format")).toBe("json");
    expect(after("--tools")).toBe("");
    expect(after("--setting-sources")).toBe("");
    expect(after("--model")).toBe("haiku");
    expect(argv).toEqual(expect.arrayContaining(["-p", "--no-session-persistence", "--strict-mcp-config", "--disable-slash-commands", "--system-prompt-file"]));
    expect(argv).not.toContain("--resume");
    expect(call.system).toBe("You classify tasks.");
    expect(call.stdin).toBe("Check the SEO of warmtewijzer.nl");
    expect(call.env).toMatchObject({ ANTHROPIC_API_KEY: null });
    expect(existsSync(call.cwd as string)).toBe(false);
  });

  it("asks for JSON in the system prompt and returns the parsed object, or structured_output when the CLI sends it", async () => {
    const schema = { type: "object", properties: { type: { type: "string" } }, required: ["type"] };
    const fenced = make({ FAKE_ONESHOT: JSON.stringify({ result: 'Sure:\n```json\n{"type":"seo-audit"}\n```' }) });
    const res = await fenced.driver.generate!({ system: "Classify.", prompt: "x", responseSchema: schema });
    expect(res.json).toEqual({ type: "seo-audit" });
    const system = readLog(fenced.log).find((e) => e.kind === "oneshot")!.system as string;
    expect(system).toContain("Classify.");
    expect(system).toContain(JSON.stringify(schema));

    const structured = make({ FAKE_ONESHOT: JSON.stringify({ result: "", structured_output: { type: "general" } }) });
    expect((await structured.driver.generate!({ prompt: "x", responseSchema: schema })).json).toEqual({ type: "general" });
  });

  it("reports a usage limit as finish limit and other failures as error, never throwing", async () => {
    const { driver } = make();
    expect(await driver.generate!({ prompt: "[limit]" })).toMatchObject({ finish: "limit", error: expect.stringContaining("usage limit") });
    const broken = make({ FAKE_ONESHOT: JSON.stringify({ subtype: "error_during_execution", is_error: true, result: "API Error: 500" }) });
    expect(await broken.driver.generate!({ prompt: "x" })).toMatchObject({ finish: "error", error: "API Error: 500" });
  });

  it("counts the CLI's reported cost only when it bills an API key", async () => {
    const { driver } = make({}, { useApiKey: true });
    expect((await driver.generate!({ prompt: "x" })).usage.costUsd).toBe(0.0042);
  });

  it("offers haiku as its small model unless configured otherwise", () => {
    expect(make().driver.smallModel).toBe("haiku");
    expect(make({}, { smallModel: "sonnet" }).driver.smallModel).toBe("sonnet");
    expect(make({}, { smallModel: false }).driver.smallModel).toBeUndefined();
  });

  it("parses the JSON object out of a chatty answer", () => {
    expect(jsonFromAnswer('{"a":1}')).toEqual({ a: 1 });
    expect(jsonFromAnswer('Here you go: {"a":{"b":2}} done')).toEqual({ a: { b: 2 } });
    expect(jsonFromAnswer("no json")).toBeUndefined();
  });
});

describe("claude code driver: sessions and tools", () => {
  it("loads TeamBot's MCP tools with the session instead of a ToolSearch round trip", async () => {
    const { driver, log } = make();
    await driver.run(request().req);
    expect(readLog(log).find((e) => e.kind === "spawn")!.env).toMatchObject({ ENABLE_TOOL_SEARCH: "false" });
  });

  it("forgets only the finished session's own files, and the project folder when it is empty", async () => {
    const config = tempDir();
    const cwd = join(tempDir(), "agents", "seo", "work");
    const { driver } = make({ CLAUDE_CONFIG_DIR: config });
    const dir = claudeProjectDir(cwd, { CLAUDE_CONFIG_DIR: config });
    expect(dir.startsWith(join(config, "projects"))).toBe(true);
    const done = "0b9f6c1e-1111-4222-8333-944455556666";
    const kept = "0b9f6c1e-aaaa-4bbb-8ccc-dddddddddddd";
    mkdirSync(join(dir, done), { recursive: true });
    writeFileSync(join(dir, `${done}.jsonl`), "{}\n");
    writeFileSync(join(dir, `${kept}.jsonl`), "{}\n");
    const other = join(config, "projects", "C--Users-someone-project");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, `${done}.jsonl`), "{}\n");

    await driver.forgetSession!(done, cwd);
    expect(readdirSync(dir)).toEqual([`${kept}.jsonl`]);
    expect(readdirSync(other)).toEqual([`${done}.jsonl`]);
    await driver.forgetSession!("../../etc", cwd);
    await driver.forgetSession!(kept, cwd);
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(other)).toBe(true);
  });

  it("removes TeamBot's project folder when Claude Code left only empty folders in it (memory/), and keeps it with a file", async () => {
    const config = tempDir();
    const cwd = join(tempDir(), "agents", "chief", "work");
    const { driver } = make({ CLAUDE_CONFIG_DIR: config });
    const dir = claudeProjectDir(cwd, { CLAUDE_CONFIG_DIR: config });
    const session = "0b9f6c1e-2222-4333-8444-955566667777";
    const next = "0b9f6c1e-3333-4444-8555-966677778888";
    mkdirSync(join(dir, "memory"), { recursive: true });
    writeFileSync(join(dir, `${session}.jsonl`), "{}\n");
    const other = join(config, "projects", "C--Users-someone-project");
    mkdirSync(join(other, "memory"), { recursive: true });

    await driver.forgetSession!(session, cwd);
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(join(other, "memory"))).toBe(true);

    mkdirSync(join(dir, "memory"), { recursive: true });
    writeFileSync(join(dir, "memory", "MEMORY.md"), "# notes\n");
    writeFileSync(join(dir, `${next}.jsonl`), "{}\n");
    await driver.forgetSession!(next, cwd);
    expect(readdirSync(join(dir, "memory"))).toEqual(["MEMORY.md"]);
  });
});
