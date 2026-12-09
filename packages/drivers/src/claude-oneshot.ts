import { existsSync, mkdtempSync, readdirSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { killTree, spawnCli, Tail, type Env, type Launch } from "./proc.ts";
import type { Prompts } from "./prompts.ts";
import { asNumber, asRecord, asString, LIMIT_WORDS, zeroUsage } from "./shared.ts";
import type { DriverGenerateRequest, DriverGenerateResult } from "./types.ts";

const STDOUT_MAX = 8 * 1024 * 1024;

export interface OneShotDeps {
  env: Record<string, string>;
  prompts: Prompts;
  settingSources: readonly string[];
  /** The CLI bills an API key (useApiKey): its reported cost is real money; otherwise it is subscription use. */
  billsKey: boolean;
  timeoutMs: number;
}

/** The CLI's JSON answer: structured_output when it sent one, else the JSON object in the result text. */
export function jsonFromAnswer(text: string): unknown {
  const s = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
  try {
    return JSON.parse(s);
  } catch {
    const a = s.indexOf("{");
    const b = s.lastIndexOf("}");
    if (a < 0 || b <= a) return undefined;
    try {
      return JSON.parse(s.slice(a, b + 1));
    } catch {
      return undefined;
    }
  }
}

/** The last stdout line that is a JSON object with type "result" (warnings may come before it). */
function resultOf(stdout: string): Record<string, unknown> | undefined {
  const whole = stdout.trim();
  const tryParse = (s: string): Record<string, unknown> | undefined => {
    try {
      const o = asRecord(JSON.parse(s));
      return o.type === "result" ? o : undefined;
    } catch {
      return undefined;
    }
  };
  return tryParse(whole) ?? whole.split(/\r?\n/).reverse().map(tryParse).find((o) => o !== undefined);
}

/**
 * One completion through `claude -p` with no tools, no MCP servers, no settings, no slash commands and no session on
 * disk (--no-session-persistence). The prompt goes in on stdin; the system prompt replaces Claude Code's own.
 */
export function claudeOneShot(l: Launch, req: DriverGenerateRequest, deps: OneShotDeps): Promise<DriverGenerateResult> {
  if (req.signal?.aborted) return Promise.resolve({ text: "", usage: zeroUsage(), finish: "stopped" });
  const tmp = mkdtempSync(join(tmpdir(), "teambot-claude-"));
  const system = [req.system?.trim() ?? "", req.responseSchema ? deps.prompts.render("json-answer", { schema: JSON.stringify(req.responseSchema) }) : ""].filter(Boolean).join("\n\n");
  const mcpFile = join(tmp, "mcp.json");
  const systemFile = join(tmp, "system.md");
  const args = [
    "-p",
    "--output-format", "json",
    "--tools", "",
    "--no-session-persistence",
    "--setting-sources", deps.settingSources.join(","),
    "--strict-mcp-config",
    "--mcp-config", mcpFile,
    "--disable-slash-commands",
    ...(req.model ? ["--model", req.model] : []),
    ...(system ? ["--system-prompt-file", systemFile] : []),
  ];
  let child: ChildProcessWithoutNullStreams;
  try {
    writeFileSync(mcpFile, JSON.stringify({ mcpServers: {} }), { mode: 0o600 });
    if (system) writeFileSync(systemFile, system, { mode: 0o600 });
    child = spawnCli(l, args, { cwd: tmp, env: deps.env });
  } catch (err) {
    rmSync(tmp, { recursive: true, force: true });
    return Promise.resolve({ text: "", usage: zeroUsage(), finish: "error", error: `Claude Code could not start: ${(err as Error).message}` });
  }
  return new Promise((resolve) => {
    let stdout = "";
    const stderr = new Tail();
    let ended: DriverGenerateResult["finish"] | undefined;
    const stop = (why: DriverGenerateResult["finish"]) => {
      ended ??= why;
      killTree(child);
    };
    const onAbort = () => stop("stopped");
    req.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => stop("error"), deps.timeoutMs);
    timer.unref();
    child.stdout.setEncoding("utf8").on("data", (d: string) => {
      if (stdout.length < STDOUT_MAX) stdout += d;
    });
    child.stderr.setEncoding("utf8").on("data", (d: string) => stderr.push(d));
    child.stdin.on("error", () => {});
    let done = false;
    const finish = (r: DriverGenerateResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      req.signal?.removeEventListener("abort", onAbort);
      try {
        rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // a locked temp file is left for the OS to clean up
      }
      resolve(r);
    };
    child.on("error", (err) => finish({ text: "", usage: zeroUsage(), finish: "error", error: `Claude Code could not start: ${err.message}` }));
    child.on("close", (code) => {
      if (ended === "stopped") return finish({ text: "", usage: zeroUsage(), finish: "stopped" });
      if (ended === "error") return finish({ text: "", usage: zeroUsage(), finish: "error", error: `Claude Code did not answer within ${deps.timeoutMs} ms` });
      const r = resultOf(stdout);
      if (!r) {
        const why = stderr.toString().slice(-500) || stdout.trim().slice(-500) || `exit code ${String(code)}`;
        return finish({ text: "", usage: zeroUsage(), finish: LIMIT_WORDS.test(why) ? "limit" : "error", error: `Claude Code: ${why}` });
      }
      const u = asRecord(r.usage);
      const cacheRead = asNumber(u.cache_read_input_tokens) ?? 0;
      const reported = asNumber(r.total_cost_usd);
      const usage = {
        inputTokens: (asNumber(u.input_tokens) ?? 0) + cacheRead + (asNumber(u.cache_creation_input_tokens) ?? 0),
        outputTokens: asNumber(u.output_tokens) ?? 0,
        cachedInputTokens: cacheRead,
        costUsd: deps.billsKey ? (reported ?? 0) : 0,
      };
      const text = asString(r.result) ?? "";
      if (r.is_error === true || (typeof r.subtype === "string" && r.subtype !== "success")) {
        const error = text || (Array.isArray(r.errors) ? r.errors.map(String).join("; ") : "") || String(r.subtype ?? "error");
        return finish({ text: "", usage, finish: LIMIT_WORDS.test(error) ? "limit" : "error", error });
      }
      const json = req.responseSchema ? (r.structured_output ?? jsonFromAnswer(text)) : undefined;
      finish({ text, ...(json !== undefined ? { json } : {}), usage, finish: "stop" });
    });
    child.stdin.end(req.prompt);
  });
}

/** Claude Code's folder for one working directory: <config dir>/projects/<cwd with every other character as "-">. */
export function claudeProjectDir(cwd: string, env: Env): string {
  const config = env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude");
  return join(config, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
}

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Removes one session TeamBot created and will not resume: <sessionId>.jsonl and its <sessionId> folder in the project
 * folder of `cwd`, and that project folder when it holds no files, only empty folders (Claude Code leaves an empty
 * memory/ there). Nothing else is touched.
 */
export function forgetClaudeSession(sessionId: string, cwd: string, env: Env): void {
  if (!SESSION_ID.test(sessionId)) return;
  const dir = claudeProjectDir(cwd, env);
  if (!existsSync(dir)) return;
  rmSync(join(dir, `${sessionId}.jsonl`), { force: true });
  rmSync(join(dir, sessionId), { recursive: true, force: true });
  try {
    if (onlyFolders(dir)) removeFolders(dir);
  } catch {
    // another process wrote to the folder meanwhile: it stays
  }
}

/** True when `dir` holds no files and no links at any depth. */
function onlyFolders(dir: string, depth = 0): boolean {
  if (depth > 8) return false;
  return readdirSync(dir, { withFileTypes: true }).every((e) => e.isDirectory() && onlyFolders(join(dir, e.name), depth + 1));
}

/** Bottom-up rmdir, which fails (and so keeps the folder) if a file appeared since onlyFolders looked. */
function removeFolders(dir: string): void {
  for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) removeFolders(join(dir, e.name));
  rmdirSync(dir);
}
