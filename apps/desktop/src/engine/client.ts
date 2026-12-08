import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { API_PREFIX, Api, type AgentDefinition, type AgentStatus, type Approval, type Settings } from "@teambot/contracts";

type Fetch = typeof globalThis.fetch;

// CONTRACT-PROPOSAL: Api.stopAll = { method: "POST", path: "/stop-all", response: StopAllResult } (apps/server has it as an extra route).
export const StopAllResult = z.object({
  ok: z.literal(true),
  stoppedRuns: z.array(z.string()).default([]),
  pausedTasks: z.array(z.string()).default([]),
  releasedComputers: z.array(z.string()).default([]),
  schedulerStopped: z.boolean().default(false),
  errors: z.array(z.object({ target: z.string(), error: z.string() })).default([]),
});
export type StopAllResult = z.infer<typeof StopAllResult>;

// CONTRACT-PROPOSAL: Api.session = { method: "GET", path: "/session", response: { token } } (loopback-only bootstrap).
const SessionResponse = z.object({ token: z.string().min(8) });

export type EngineHealth = z.infer<typeof Api.health.response>;

export class EngineHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface EngineClientDeps {
  /** http://127.0.0.1:<port> */
  baseUrl: string;
  /** Data home; <home>/session-token is the fallback token source when /session is unavailable. */
  home?: string;
  fetch?: Fetch;
  timeoutMs?: number;
  readTokenFile?: (path: string) => Promise<string>;
}

export interface EngineClient {
  readonly baseUrl: string;
  /** Undefined when nothing answers, or when what answers is not a TeamBot engine. */
  health(timeoutMs?: number): Promise<EngineHealth | undefined>;
  /** Local session token (cached; refreshed after a 401, since every engine start makes a new one). */
  token(): Promise<string | undefined>;
  invalidateToken(): void;
  stopAll(timeoutMs?: number): Promise<StopAllResult>;
  settings(): Promise<Settings | undefined>;
  agents(): Promise<{ agent: AgentDefinition; status: AgentStatus }[]>;
  approvals(): Promise<Approval[]>;
  /** Asks the engine to shut down cleanly; false when it refuses or cannot be reached. */
  shutdown(): Promise<boolean>;
}

export function createEngineClient(deps: EngineClientDeps): EngineClient {
  const doFetch = deps.fetch ?? globalThis.fetch;
  const timeoutMs = deps.timeoutMs ?? 5_000;
  const readTokenFile = deps.readTokenFile ?? ((p: string) => readFile(p, "utf8"));
  const api = (path: string) => `${deps.baseUrl}${API_PREFIX}${path}`;
  let cached: string | undefined;

  const request = async (path: string, init: RequestInit & { timeout?: number } = {}): Promise<Response> => {
    const { timeout, ...rest } = init;
    return doFetch(api(path), { ...rest, signal: AbortSignal.timeout(timeout ?? timeoutMs) });
  };

  const fetchToken = async (): Promise<string | undefined> => {
    try {
      const res = await request(`/session`, { headers: { accept: "application/json" } });
      if (res.ok) {
        const parsed = SessionResponse.safeParse(await res.json());
        if (parsed.success) return parsed.data.token;
      }
    } catch {
      // fall through to the token file
    }
    if (!deps.home) return undefined;
    try {
      const fromFile = (await readTokenFile(join(deps.home, "session-token"))).trim();
      return fromFile.length >= 8 ? fromFile : undefined;
    } catch {
      return undefined;
    }
  };

  const token = async () => (cached ??= await fetchToken());

  const authed = async (path: string, init: RequestInit & { timeout?: number } = {}): Promise<Response> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const t = await token();
      const headers = new Headers(init.headers);
      headers.set("accept", "application/json");
      if (t) headers.set("authorization", `Bearer ${t}`);
      const res = await request(path, { ...init, headers });
      if (res.status !== 401 || attempt === 1) return res;
      cached = undefined;
    }
    throw new Error("unreachable");
  };

  const json = async <T>(path: string, schema: z.ZodType<T>, init: RequestInit & { timeout?: number } = {}): Promise<T> => {
    const res = await authed(path, init);
    if (!res.ok) throw new EngineHttpError(res.status, `${init.method ?? "GET"} ${path} -> ${res.status}`);
    return schema.parse(await res.json());
  };

  return {
    baseUrl: deps.baseUrl,
    async health(t) {
      try {
        const res = await request(Api.health.path, { headers: { accept: "application/json" }, timeout: t ?? 2_000 });
        if (!res.ok) return undefined;
        const parsed = Api.health.response.safeParse(await res.json());
        return parsed.success && parsed.data.ok ? parsed.data : undefined;
      } catch {
        return undefined;
      }
    },
    token,
    invalidateToken: () => {
      cached = undefined;
    },
    stopAll: (t) => json("/stop-all", StopAllResult, { method: "POST", timeout: t ?? 4_000 }),
    async settings() {
      try {
        return await json(Api.settings.path, Api.settings.response);
      } catch {
        return undefined;
      }
    },
    agents: () => json(Api.listAgents.path, Api.listAgents.response),
    approvals: () => json(Api.approvals.path, Api.approvals.response),
    async shutdown() {
      try {
        const res = await authed("/system/shutdown", { method: "POST", timeout: 3_000 });
        return res.ok;
      } catch {
        return false;
      }
    },
  };
}
