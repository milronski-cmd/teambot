import { startEngine as startFake } from "./fake-engine.ts";

/** TEAMBOT_ENGINE_MODULE for a manual smoke run of the shell: the fake engine on the shell's port, with demo events. */
export function startEngine(opts: { port: number; host: string }) {
  return startFake({ port: opts.port, host: opts.host, demo: true });
}
