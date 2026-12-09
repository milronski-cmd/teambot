// Test bridge for the practice test: the side roles (cheap: classify, verify, memory capture; critic) go through the
// ModelGateway, which cannot run a "cli:" ref (RequiresDriverError). With only a Claude subscription and no API key or
// local model, this bridge answers those calls with one `claude -p --model haiku` per request, on the loopback
// OpenAI-compatible server from fake-model.ts. It is test infrastructure, not part of TeamBot.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { locateCli } from "@teambot/drivers";
import type { Brain, ModelRequest, Reply } from "../fake-model.ts";

export interface BridgeCall {
  at: string;
  ms: number;
  schemaKeys: string[];
  system: string;
  ok: boolean;
  error?: string;
  output: string;
}

export interface Bridge {
  brain: Brain;
  calls: BridgeCall[];
  /** Refuses further calls (budget guard). */
  close(): void;
}

type RawMessage = { role: string; content?: unknown; tool_calls?: unknown[] };
const textOf = (c: unknown): string =>
  typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => (p && typeof p === "object" && "text" in p ? String((p as { text: unknown }).text ?? "") : "")).join("") : "";

function conversation(req: ModelRequest): string {
  const msgs = ((req.raw.messages as RawMessage[] | undefined) ?? []).filter((m) => m.role !== "system");
  if (msgs.length === 1 && msgs[0]!.role === "user") return textOf(msgs[0]!.content);
  return msgs.map((m) => `### ${m.role}\n${textOf(m.content)}`).join("\n\n");
}

function extractJson(out: string): unknown {
  const s = out.replace(/^\s*```(?:json)?\s*/i, "").replace(/\s*```\s*$/i, "");
  try {
    return JSON.parse(s);
  } catch {
    const a = s.indexOf("{");
    const b = s.lastIndexOf("}");
    if (a >= 0 && b > a) return JSON.parse(s.slice(a, b + 1));
    throw new Error("no JSON object in the answer");
  }
}

export function createHaikuBridge(opts: { model?: string; maxCalls: number; log: (line: string) => void }): Bridge {
  const launch = locateCli("claude");
  if (!launch) throw new Error("claude CLI not found on PATH");
  const calls: BridgeCall[] = [];
  let closed = false;

  const ask = (system: string, prompt: string): Promise<string> =>
    new Promise((resolve, reject) => {
      const dir = mkdtempSync(join(tmpdir(), "tb5-bridge-"));
      const sysFile = join(dir, "system.md");
      const mcpFile = join(dir, "mcp.json");
      writeFileSync(sysFile, system);
      writeFileSync(mcpFile, JSON.stringify({ mcpServers: {} }));
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN)$/i.test(k)) env[k] = v;
      env.DISABLE_AUTOUPDATER = "1";
      env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
      const args = [
        ...launch.args, "-p", "--model", opts.model ?? "haiku", "--output-format", "json", "--tools", "", "--setting-sources", "",
        "--strict-mcp-config", "--mcp-config", mcpFile, "--no-session-persistence", "--disable-slash-commands", "--system-prompt-file", sysFile,
      ];
      const child = spawn(launch.command, args, { cwd: dir, env, shell: false, windowsHide: true });
      let out = "";
      let err = "";
      const timer = setTimeout(() => child.kill(), 180_000);
      child.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
      child.stderr.setEncoding("utf8").on("data", (d: string) => (err += d));
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
        try {
          const r = JSON.parse(out) as { result?: string; is_error?: boolean; subtype?: string };
          if (r.is_error || r.subtype !== "success") reject(new Error(`claude -p: ${r.subtype ?? "error"} ${r.result ?? ""}`.trim()));
          else resolve(r.result ?? "");
        } catch {
          reject(new Error(`claude -p exited ${code}: ${(err || out).slice(-400)}`));
        }
      });
      child.stdin.end(prompt);
    });

  const brain: Brain = async (req): Promise<Reply | undefined> => {
    const keys = Object.keys((req.schema?.properties as Record<string, unknown>) ?? {});
    if (closed || calls.length >= opts.maxCalls) {
      opts.log(`[bridge] refused (budget): ${keys.join(",") || "text"}`);
      return req.schema ? { text: "{}" } : { text: "" };
    }
    const started = Date.now();
    const system = req.schema
      ? `${req.system}\n\nAnswer with exactly one valid JSON object and nothing else (no explanation, no code fence). It must match this JSON Schema:\n${JSON.stringify(req.schema)}`
      : req.system;
    const entry: BridgeCall = { at: new Date().toISOString(), ms: 0, schemaKeys: keys, system: req.system.slice(0, 300), ok: false, output: "" };
    calls.push(entry);
    try {
      const out = await ask(system, conversation(req));
      entry.ms = Date.now() - started;
      entry.output = out.slice(0, 4000);
      if (!req.schema) {
        entry.ok = true;
        return { text: out };
      }
      const json = extractJson(out);
      entry.ok = true;
      opts.log(`[bridge] ${keys.slice(0, 4).join(",")} ok in ${entry.ms} ms`);
      return { json };
    } catch (e) {
      entry.ms = Date.now() - started;
      entry.error = e instanceof Error ? e.message : String(e);
      opts.log(`[bridge] ${keys.slice(0, 4).join(",") || "text"} FAILED: ${entry.error}`);
      return req.schema ? { text: "{}" } : { text: "" };
    }
  };

  return { brain, calls, close: () => void (closed = true) };
}
