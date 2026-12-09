import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SESSION_TOKEN_FILE, Settings, type EngineStartResult, type TeamBotEvent, type ToolDescriptor, type ToolHandler } from "@teambot/contracts";
import { Db } from "@teambot/store";
import { startEngineWith, type EngineExtras } from "../../src/engine.ts";
import { homePaths } from "../../src/paths.ts";
import type { Services } from "../../src/services.ts";
import { createSettingsStore, DEFAULT_SETTINGS } from "../../src/settings-store.ts";
import { startFakeModel, type Brain, type FakeModelServer } from "./fake-model.ts";

/** The engine may only talk to loopback; anything else is recorded and refused. */
export function guardNetwork(): { blocked: string[]; restore(): void } {
  const real = globalThis.fetch;
  const blocked: string[] = [];
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
      blocked.push(url.href);
      return Promise.reject(new Error(`network blocked in end-to-end tests: ${url.href}`));
    }
    return real(input, init);
  }) as typeof fetch;
  return { blocked, restore: () => void (globalThis.fetch = real) };
}

/** Settings as the person would have saved them: one local OpenAI-compatible endpoint for every role. */
export function fakeModelSettings(baseUrl: string): Settings {
  const choice = (model: string) => ({ primary: `fake:${model}`, fallback: [], pauseInsteadOfWeakerFallback: false });
  return Settings.parse({
    ...DEFAULT_SETTINGS,
    providers: { fake: { enabled: true, compatible: "openai", baseUrl, label: "Scripted model", needsKey: false } },
    routing: { act: choice("agent"), plan: choice("agent"), cheap: choice("cheap"), critic: choice("critic"), embedding: choice("embed") },
  });
}

export interface FixtureTool {
  descriptor: Omit<ToolDescriptor, "capabilities" | "source" | "requiresChangeProposal" | "deferred"> & Partial<ToolDescriptor>;
  handler: ToolHandler;
}

export interface Engine {
  url: string;
  home: string;
  services: Services;
  token: string;
  logs: string[];
  /** Calls of the fixture tools that really ran (after the gate allowed them). */
  executed: { toolId: string; input: Record<string, unknown> }[];
  api<T = unknown>(path: string, init?: { method?: string; json?: unknown }): Promise<T>;
  raw(path: string, init?: { method?: string; json?: unknown; headers?: Record<string, string> }): Promise<Response>;
  stop(): Promise<void>;
}

export interface BootOptions {
  home?: string;
  fixtures?: FixtureTool[];
  extra?: Partial<EngineExtras>;
  webDistDir?: string;
}

/** Boots the real engine (every real package) on a random loopback port with the given home. */
export async function bootEngine(model: FakeModelServer, opts: BootOptions = {}): Promise<Engine> {
  const home = opts.home ?? mkdtempSync(join(tmpdir(), "tb5-e2e-"));
  const seed = new Db(homePaths(home).db);
  try {
    const store = createSettingsStore({ db: seed });
    if (Object.keys(store.get().providers).length === 0) store.save(fakeModelSettings(model.baseUrl));
  } finally {
    seed.close();
  }
  const logs: string[] = [];
  const executed: Engine["executed"] = [];
  let services: Services | undefined;
  const res: EngineStartResult = await startEngineWith(
    { home, port: 0, launchedBy: "cli", webDistDir: opts.webDistDir ?? join(home, "no-web") },
    {
      ...opts.extra,
      env: {},
      log: (l) => logs.push(l),
      wire: { wakeTimer: false, drivers: [], ...opts.extra?.wire },
      onWired: (s) => {
        services = s;
        for (const f of opts.fixtures ?? []) {
          const descriptor: ToolDescriptor = { capabilities: [], source: "mcp:fixture", requiresChangeProposal: false, deferred: false, ...f.descriptor };
          s.toolGate.register(descriptor, async (input, ctx) => {
            executed.push({ toolId: descriptor.id, input });
            return f.handler(input, ctx);
          });
        }
      },
    },
  );
  if (!res.ok) throw new Error(`engine did not start: ${res.reason}`);
  const token = readFileSync(join(home, SESSION_TOKEN_FILE), "utf8").trim();
  const raw: Engine["raw"] = (path, init = {}) =>
    fetch(`${res.engine.url}/api/v1${path}`, {
      method: init.method ?? (init.json !== undefined ? "POST" : "GET"),
      headers: { authorization: `Bearer ${token}`, ...(init.json !== undefined ? { "content-type": "application/json" } : {}), ...init.headers },
      ...(init.json !== undefined ? { body: JSON.stringify(init.json) } : {}),
    });
  return {
    url: res.engine.url,
    home,
    services: services!,
    token,
    logs,
    executed,
    raw,
    async api<T>(path: string, init: { method?: string; json?: unknown } = {}) {
      const r = await raw(path, init);
      const body = await r.text();
      if (!r.ok) throw new Error(`${init.method ?? (init.json !== undefined ? "POST" : "GET")} ${path} -> ${r.status} ${body}`);
      return (body ? JSON.parse(body) : undefined) as T;
    },
    stop: () => res.engine.stop(),
  };
}

/** Collects the engine's SSE stream (GET /events) into an array until closed. */
export function collectEvents(engine: Engine, query = ""): { events: TeamBotEvent[]; close(): void; ready: Promise<void> } {
  const events: TeamBotEvent[] = [];
  const ctl = new AbortController();
  let markReady: () => void = () => {};
  const ready = new Promise<void>((r) => (markReady = r));
  void (async () => {
    const res = await fetch(`${engine.url}/api/v1/events${query}`, { headers: { authorization: `Bearer ${engine.token}` }, signal: ctl.signal });
    markReady();
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let cut: number;
      while ((cut = buf.indexOf("\n\n")) >= 0) {
        const frame = buf.slice(0, cut);
        buf = buf.slice(cut + 2);
        const data = frame
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trimStart())
          .join("\n");
        if (data) events.push(JSON.parse(data) as TeamBotEvent);
      }
    }
  })().catch(() => markReady());
  return { events, close: () => ctl.abort(), ready };
}

export async function waitFor<T>(what: string, fn: () => T | undefined | Promise<T | undefined>, timeoutMs = 20_000, everyMs = 50): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    try {
      const v = await fn();
      if (v !== undefined && v !== false) return v;
    } catch (err) {
      last = err;
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}${last ? `: ${last instanceof Error ? last.message : String(last)}` : ""}`);
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

export interface E2eContext {
  model: FakeModelServer;
  net: { blocked: string[]; restore(): void };
  homes: string[];
}

export async function setupE2e(brain?: Brain): Promise<E2eContext> {
  const net = guardNetwork();
  const model = await startFakeModel(brain);
  return { model, net, homes: [] };
}

export async function teardownE2e(ctx: E2eContext | undefined): Promise<void> {
  if (!ctx) return;
  await ctx.model.close();
  ctx.net.restore();
  for (const h of ctx.homes) rmSync(h, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
