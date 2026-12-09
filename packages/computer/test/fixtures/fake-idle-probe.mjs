// Fake idle probe: prints "ready", then answers every input line with FAKE_IDLE_MS (or a counter).
// FAKE_IDLE_SILENT=1 never answers (to test the timeout); FAKE_IDLE_NO_READY=1 exits before it is ready.
import { createInterface } from "node:readline";

if (process.env.FAKE_IDLE_NO_READY) process.exit(2);
process.stdout.write("starting\nready\n");
let n = 0;
createInterface({ input: process.stdin }).on("line", () => {
  if (process.env.FAKE_IDLE_SILENT) return;
  process.stdout.write(`${process.env.FAKE_IDLE_MS ?? String(++n)}\n`);
});
