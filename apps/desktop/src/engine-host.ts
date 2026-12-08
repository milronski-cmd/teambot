import { runEngineHost, type HostToShell, type ParentPortLike } from "./engine/host.ts";
import { errorText } from "./log.ts";

/** Entry of the Electron utilityProcess that runs the Engine (see engine/host.ts). */
const port = (process as unknown as { parentPort?: ParentPortLike }).parentPort;
if (!port) {
  console.error("engine-host must run in an Electron utilityProcess");
  process.exit(2);
}

const fail = (err: unknown) => {
  try {
    port.postMessage({ type: "engine.failed", error: errorText(err) } satisfies HostToShell);
  } finally {
    process.exit(1);
  }
};
process.on("uncaughtException", fail);
process.on("unhandledRejection", fail);

void runEngineHost({
  port,
  env: process.env,
  importModule: (spec) => import(spec) as Promise<Record<string, unknown>>,
  exit: (code) => process.exit(code),
});
