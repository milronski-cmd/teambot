import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/**
 * Command that downloads playwright's Chromium (for PCs without Chrome or Edge). Run it from an
 * explicit user action (setup / installer), never on its own: it is a large download.
 */
export function installChromiumCommand(): { command: string; args: string[] } {
  const require = createRequire(import.meta.url);
  const cli = join(dirname(require.resolve("playwright-core/package.json")), "cli.js");
  return { command: process.execPath, args: [cli, "install", "chromium"] };
}
