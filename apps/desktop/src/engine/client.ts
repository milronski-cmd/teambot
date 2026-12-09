import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { z } from "zod";
import {
  API_PREFIX, Api, SESSION_TOKEN_FILE, type AgentDefinition, type AgentStatus, type Approval, type HostControl, type Presence, type Settings,
  type StopAllResult, type Where,
} from "@teambot/contracts";

type Fetch = typeof globalThis.fetch;

export type EngineHealth = z.infer<typeof Api.health.response>;

export class EngineHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "EngineHttpError";
    this.status = status;
  }
}

export interface EngineClientDeps {
  /** http://127.0.0.1:<port> */
  baseUrl: string;
  /** Data home; <home>/SESSION_TOKEN_FILE is the fallback token source when /session is unavailable. */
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
  /** Kill switch (POST /stop-all). */
  stopAll(timeoutMs?: number): Promise<StopAllResult>;
  /** Lifts the kill switch (POST /resume-all); paused tasks stay paused. */
  resumeAll(timeoutMs?: number): Promise<void>;
  /** Emergency stop of host control (POST /host/stop): the stop hotkey and the indicator's Stop button. */
  hostStop(timeoutMs?: number): Promise<HostControl>;
  /** Who has mouse and keyboard now (GET /host); host.control events only report changes. */
  host(): Promise<HostControl>;
  /** POST /presence: the user-idle signal and proof that indicator and stop hotkey are up. */
  presence(p: Presence): Promise<Where>;
  settings(): Promise<Settings | undefined>;
  agents(): Promise<{ agent: AgentDefinition; status: AgentStatus }[]>;
  approvals(): Promise<Approval[]>;
  /** POST /system/shutdown: the engine shuts down in its documented order. False when refused or unreachable. */
  shutdown(timeoutMs?: number): Promise<boolean>;
}

type Init = RequestInit & { timeout?: number };

export function createEngineClient(deps: EngineClientDeps): EngineClient {
  const doFetch = deps.fetch ?? globalThis.fetch;
  const timeoutMs = deps.timeoutMs ?? 5_000;
  const readTokenFile = deps.readTokenFile ?? ((p: string) => readFile(p, "utf8"));
  const api = (path: string) => `${deps.baseUrl}${API_PREFIX}${path}`;
  let cached: string | undefined;

  const request = async (path: string, init: Init = {}): Promise<Response> => {
    const { timeout, ...rest } = init;
    return doFetch(api(path), { ...rest, signal: AbortSignal.timeout(timeout ?? timeoutMs) });
  };

  const fetchToken = async (): Promise<string | undefined> => {
    try {
      const res = await request(Api.session.path, { headers: { accept: "application/json" } });
      if (res.ok) {
        const parsed = Api.session.response.safeParse(await res.json());
        if (parsed.success && parsed.data.token.length >= 8) return parsed.data.token;
      }
    } catch {
      // fall through to the token file
    }
    if (!deps.home) return undefined;
    try {
      const fromFile = (await readTokenFile(join(deps.home, SESSION_TOKEN_FILE))).trim();
      return fromFile.length >= 8 ? fromFile : undefined;
    } catch {
      return undefined;
    }
  };

  const token = async () => (cached ??= await fetchToken());

  const authed = async (path: string, init: Init = {}): Promise<Response> => {
    for (let attempt = 0; ; attempt++) {
      const t = await token();
      const headers = new Headers(init.headers);
      headers.set("accept", "application/json");
      if (t) headers.set("authorization", `Bearer ${t}`);
      const res = await request(path, { ...init, headers });
      if (res.status !== 401 || attempt === 1) return res;
      await res.body?.cancel();
      cached = undefined;
    }
  };

  const json = async <T>(path: string, schema: z.ZodType<T>, init: Init = {}): Promise<T> => {
    const res = await authed(path, init);
    if (!res.ok) {
      await res.body?.cancel();
      throw new EngineHttpError(res.status, `${init.method ?? "GET"} ${path} -> ${res.status}`);
    }
    return schema.parse(await res.json());
  };

  const post = (body?: unknown, timeout?: number): Init => ({
    method: "POST",
    ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
    ...(timeout === undefined ? {} : { timeout }),
  });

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
    stopAll: (t) => json(Api.stopAll.path, Api.stopAll.response, post(undefined, t ?? 4_000)),
    async resumeAll(t) {
      await json(Api.resumeAll.path, Api.resumeAll.response, post(undefined, t ?? 4_000));
    },
    hostStop: (t) => json(Api.hostStop.path, Api.hostStop.response, post(undefined, t ?? 2_000)),
    host: () => json(Api.host.path, Api.host.response),
    async presence(p) {
      return (await json(Api.presence.path, Api.presence.response, post(p, 3_000))).where;
    },
    async settings() {
      try {
        return await json(Api.settings.path, Api.settings.response);
      } catch {
        return undefined;
      }
    },
    agents: () => json(Api.listAgents.path, Api.listAgents.response),
    approvals: () => json(Api.approvals.path, Api.approvals.response),
    async shutdown(t) {
      try {
        await json(Api.shutdown.path, Api.shutdown.response, post(undefined, t ?? 3_000));
        return true;
      } catch {
        return false;
      }
    },
  };
}
