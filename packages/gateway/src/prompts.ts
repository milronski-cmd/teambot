import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_PROMPTS_DIR = fileURLToPath(new URL("../../../prompts/gateway/", import.meta.url));

/** "## <key>" sections of a Markdown file under prompts/gateway/ (model-facing text is never in code). */
export function promptSections(name: string, dir: string = DEFAULT_PROMPTS_DIR): Record<string, string> {
  const text = readFileSync(join(dir, `${name}.md`), "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const out: Record<string, string> = {};
  let key: string | undefined;
  let buf: string[] = [];
  const flush = () => {
    if (key) out[key] = buf.join("\n").trim();
  };
  for (const line of text.split("\n")) {
    const m = /^##\s+(\S+)\s*$/.exec(line);
    if (m) {
      flush();
      key = m[1];
      buf = [];
    } else if (key) buf.push(line);
  }
  flush();
  return out;
}
