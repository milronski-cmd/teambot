import type { EngineStartOptions, EngineStartResult } from "@teambot/contracts";
import { startEngine as startFake } from "./fake-engine.ts";

/** TEAMBOT_ENGINE_MODULE for a manual smoke run of the shell: the fake engine on the shell's port, with demo events. */
export async function startEngine(opts: EngineStartOptions): Promise<EngineStartResult> {
  const engine = await startFake({ ...(opts.port !== undefined ? { port: opts.port } : {}), ...(opts.host ? { host: opts.host } : {}), demo: true });
  return { ok: true, engine: { url: engine.url, port: engine.port, stop: () => engine.close() } };
}
