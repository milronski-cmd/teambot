import { createRequire } from "node:module";
import { dirname, join } from "node:path";

export interface ChromiumInstallCommand {
  command: string;
  args: string[];
  /** Extra environment for the command, on top of the engine's own. */
  env?: Record<string, string>;
}

/** The runtime that runs playwright's CLI: this process's own executable, which is TeamBot.exe inside Electron. */
export interface NodeRuntime {
  execPath: string;
  /** process.versions.electron: set inside Electron, also in its utilityProcess. */
  electron?: string | undefined;
}

const currentRuntime = (): NodeRuntime => ({ execPath: process.execPath, electron: process.versions.electron });

/**
 * Command that downloads playwright's Chromium (for PCs without Chrome or Edge). Run it from an
 * explicit user action (setup / installer), never on its own: it is a large download.
 */
export function installChromiumCommand(runtime: NodeRuntime = currentRuntime()): ChromiumInstallCommand {
  const require = createRequire(import.meta.url);
  const cli = join(dirname(require.resolve("playwright-core/package.json")), "cli.js");
  const args = [cli, "install", "chromium"];
  // Inside Electron the executable is the app itself; only this flag makes it run the script as Node.
  return runtime.electron ? { command: runtime.execPath, args, env: { ELECTRON_RUN_AS_NODE: "1" } } : { command: runtime.execPath, args };
}
