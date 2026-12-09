// Adapted from OpenMausBot server/setup-import.ts (Apache-2.0, Copyright Milind Soni and OpenMausBot contributors)
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { McpServerConfig, TEAMBOT_MCP } from "@teambot/contracts";
import { fingerprint } from "./config-store.ts";
import { IMPORT_SOURCES, type ImportCandidate, type ImportOptions, type McpImportSource } from "./types.ts";

/** ~/.claude.json also holds every project's history, so it can be large; only its mcpServers member is used. */
const MAX_CONFIG_BYTES = 64 * 1024 * 1024;

/** The only files the import reads ("bring what you already use"). Credentials and history files are never opened. */
export function importPaths(opts: ImportOptions = {}): Record<McpImportSource, string> {
  const home = opts.home ?? homedir();
  const platform = opts.platform ?? process.platform;
  const desktopDir =
    platform === "win32" ? join(opts.appData ?? process.env.APPDATA ?? join(home, "AppData", "Roaming"), "Claude")
    : platform === "darwin" ? join(home, "Library", "Application Support", "Claude")
    : join(home, ".config", "Claude");
  return {
    "claude-code": join(home, ".claude.json"),
    "claude-desktop": join(desktopDir, "claude_desktop_config.json"),
    cursor: join(home, ".cursor", "mcp.json"),
  };
}

/** Reads the MCP server definitions of other AI tools on this PC. Everything found is offered switched off. */
export function detectImports(existing: McpServerConfig[], opts: ImportOptions = {}): ImportCandidate[] {
  const paths = importPaths(opts);
  const out: ImportCandidate[] = [];
  const known = new Map(existing.map((s) => [fingerprint(s), s.id]));
  const ids = new Set<string>([TEAMBOT_MCP.serverId, ...existing.map((s) => s.id)]);
  for (const source of opts.sources ?? IMPORT_SOURCES) {
    const path = paths[source];
    const servers = readServers(path);
    if (!servers) continue;
    for (const [name, raw] of Object.entries(servers)) {
      const parsed = toSettings(source, name, raw);
      if ("reason" in parsed) {
        out.push({ source, name, path, status: "invalid", reason: parsed.reason });
        continue;
      }
      const fp = fingerprint(parsed);
      const same = known.get(fp);
      if (same) {
        out.push({ source, name, path, settings: { ...parsed, id: same }, status: "exists", reason: `same server as "${same}"` });
        continue;
      }
      let id = parsed.id;
      for (let n = 2; ids.has(id); n++) id = `${parsed.id.slice(0, 44)}-${n}`;
      const settings = { ...parsed, id };
      ids.add(id);
      known.set(fp, id);
      out.push({ source, name, path, settings, status: "new" });
    }
  }
  return out;
}

function readServers(path: string): Record<string, unknown> | undefined {
  try {
    const st = statSync(path);
    if (!st.isFile() || st.size > MAX_CONFIG_BYTES) return undefined;
    const json = parseJsonc(readFileSync(path, "utf8")) as { mcpServers?: unknown } | null;
    const servers = json?.mcpServers;
    return servers && typeof servers === "object" && !Array.isArray(servers) ? (servers as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function toSettings(source: McpImportSource, name: string, raw: unknown): McpServerConfig | { reason: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { reason: "not an object" };
  const r = raw as Record<string, unknown>;
  const type = typeof r.type === "string" ? r.type.toLowerCase() : typeof r.transport === "string" ? r.transport.toLowerCase() : undefined;
  const strings = (v: unknown): Record<string, string> | undefined => {
    if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
    const entries = Object.entries(v as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string");
    return entries.length ? Object.fromEntries(entries) : undefined;
  };
  const base = { id: slug(name), label: name.slice(0, 120) || "MCP server", enabled: false, source } as const;
  let candidate: unknown;
  if (typeof r.command === "string" && r.command.trim()) {
    const args = Array.isArray(r.args) ? r.args.filter((a): a is string => typeof a === "string") : undefined;
    const env = strings(r.env);
    candidate = {
      ...base,
      transport: { kind: "stdio", command: r.command.trim(), ...(args?.length ? { args } : {}), ...(env ? { env } : {}) },
      ...(typeof r.cwd === "string" && r.cwd ? { cwd: r.cwd } : {}),
    };
  } else {
    const url = typeof r.url === "string" ? r.url : typeof r.serverUrl === "string" ? r.serverUrl : undefined;
    if (!url) return { reason: "no command or url" };
    const headers = strings(r.headers);
    const httpTransport = type === "sse" ? "sse" : type === "http" || type === "streamable-http" || type === "streamable_http" ? "streamable" : "auto";
    candidate = { ...base, transport: { kind: "http", url, ...(headers ? { headers } : {}) }, httpTransport };
  }
  const parsed = McpServerConfig.safeParse(candidate);
  if (!parsed.success) return { reason: parsed.error.issues[0]?.message ?? "invalid definition" };
  if (parsed.data.transport.kind === "http" && !isHttpUrl(parsed.data.transport.url)) return { reason: "not an http(s) URL" };
  return parsed.data;
}

function isHttpUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url.replace(/\$\{[^}]*\}/g, "x"));
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

export function slug(name: string): string {
  const s = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 40);
  return s || "server";
}

/** JSON with // and /* comments and trailing commas (Cursor and Claude Desktop files are sometimes hand-edited). */
export function parseJsonc(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    let out = "";
    let inString = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i]!;
      if (inString) {
        out += c;
        if (c === "\\") out += text[++i] ?? "";
        else if (c === '"') inString = false;
      } else if (c === '"') {
        inString = true;
        out += c;
      } else if (c === "/" && text[i + 1] === "/") {
        while (i < text.length && text[i] !== "\n") i++;
        out += "\n";
      } else if (c === "/" && text[i + 1] === "*") {
        i += 2;
        while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
        i++;
      } else {
        out += c;
      }
    }
    return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
  }
}
