// Adapted from OpenMausBot server/vault/mcp-keys.ts (Apache-2.0, Copyright Milind Soni and OpenMausBot contributors)
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { McpServerConfig, nowIso, ServiceError, TEAMBOT_MCP, type Clock } from "@teambot/contracts";
import type { Db } from "@teambot/store";
import {
  expand,
  hasPlaceholder,
  inlineRef,
  isConfigField,
  isSecretEntry,
  Locks,
  loginIdFor,
  looksSecretName,
  looksSecretValue,
  parsePointer,
  pointer,
  vaultRefs,
  type Expansion,
  type ServerSecrets,
} from "./secrets.ts";

export function migrate(db: Db): void {
  db.migrate("mcp", [
    `CREATE TABLE mcp_servers (id TEXT PRIMARY KEY, json TEXT NOT NULL, secrets_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
     CREATE TABLE mcp_tool_cache (server_id TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at TEXT NOT NULL);`,
    `ALTER TABLE mcp_servers DROP COLUMN secrets_json;
     CREATE TABLE mcp_tool_pins (server_id TEXT NOT NULL, tool TEXT NOT NULL, hash TEXT NOT NULL, pending_hash TEXT,
       pinned_at TEXT NOT NULL, PRIMARY KEY (server_id, tool));`,
  ]);
}

export interface ResolvedServer {
  /** The definition as it is started: vault references swapped for their secrets, allowed variables expanded. */
  settings: McpServerConfig;
  /** Every secret value in use, to mask them in diagnostics. */
  secretValues: string[];
  /** Placeholders that expanded to nothing (variables not on the allow-list, unusable references). */
  unresolved: string[];
}

export interface ToolPin {
  hash: string;
  /** Set while the server offers a definition other than the pinned one (held out of the gate). */
  pendingHash?: string;
}

const OAUTH_STATE_PREFIX = "oauth.";
const CLIENT_SECRET_FIELD = "oauth.clientSecret";

/**
 * Server definitions in the DB. Secret values (keys, tokens, auth headers, secret args and URL query values) go to
 * the vault; the config keeps "vault:<loginId>#<field>" pointers or inline "${vault:...}" references. Saves of one
 * server are serialized.
 */
export class ConfigStore {
  private db: Db;
  private secrets: ServerSecrets;
  private now: Clock;
  private locks = new Locks();

  constructor(db: Db, secrets: ServerSecrets, now: Clock) {
    this.db = db;
    this.secrets = secrets;
    this.now = now;
    migrate(db);
  }

  list(): McpServerConfig[] {
    return this.db
      .all<{ json: string }>("SELECT json FROM mcp_servers ORDER BY created_at, id")
      .flatMap((r) => {
        const parsed = McpServerConfig.safeParse(JSON.parse(r.json));
        return parsed.success ? [parsed.data] : [];
      });
  }

  get(id: string): McpServerConfig | undefined {
    const row = this.db.get<{ json: string }>("SELECT json FROM mcp_servers WHERE id = ?", [id]);
    if (!row) return undefined;
    const parsed = McpServerConfig.safeParse(JSON.parse(row.json));
    return parsed.success ? parsed.data : undefined;
  }

  /**
   * Validates and stores. Secret literals move to the vault; references the dashboard sends back keep their stored
   * secret. Expected failures throw ServiceError 400.
   */
  save(input: unknown): Promise<{ settings: McpServerConfig; secretsChanged: boolean }> {
    const next = validate(input);
    return this.locks.run(next.id, () => this.saveLocked(next));
  }

  private async saveLocked(next: McpServerConfig): Promise<{ settings: McpServerConfig; secretsChanged: boolean }> {
    const loginId = loginIdFor(next.id);
    const prev = this.get(next.id);
    const current = await this.secrets.get(next.id);
    const keep = new Set<string>();
    for (const value of configStrings(next)) {
      for (const ref of vaultRefs(value)) {
        if (ref.loginId !== loginId) throw new ServiceError("invalid-config", 400, `vault:${ref.loginId}#${ref.field} refers to another vault login; only ${loginId} can be used here`);
        if (!isConfigField(ref.field)) throw new ServiceError("invalid-config", 400, `"${ref.field}" cannot be referenced from a server definition`);
        if (current[ref.field] === undefined) throw new ServiceError("invalid-config", 400, `no stored secret for "${ref.field}"`);
        keep.add(ref.field);
      }
    }
    const changes: Record<string, string | undefined> = {};
    const setField = (field: string, value: string): string => {
      keep.add(field);
      changes[field] = value;
      return field;
    };
    const alloc = (base: string, value: string): string => {
      let field = base;
      for (let n = 2; keep.has(field); n++) field = `${base}-${n}`;
      return setField(field, value);
    };
    const stored = extractSecrets(next, loginId, alloc, setField);

    for (const key of Object.keys(current)) {
      if (isConfigField(key) && !keep.has(key)) changes[key] = undefined;
    }
    const prevUrl = prev?.transport.kind === "http" ? prev.transport.url : undefined;
    const nextUrl = stored.transport.kind === "http" ? stored.transport.url : undefined;
    if (prev && prevUrl !== nextUrl) {
      for (const key of Object.keys(current)) if (key.startsWith(OAUTH_STATE_PREFIX) && key !== CLIENT_SECRET_FIELD) changes[key] = undefined;
    }

    const prevRow = this.db.get<{ json: string; updated_at: string }>("SELECT json, updated_at FROM mcp_servers WHERE id = ?", [stored.id]);
    const at = nowIso(this.now);
    this.db.run(
      `INSERT INTO mcp_servers (id, json, created_at, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`,
      [stored.id, JSON.stringify(stored), at, at],
    );
    const secretsChanged = Object.entries(changes).some(([k, v]) => current[k] !== v);
    try {
      if (secretsChanged) await this.secrets.patch(stored.id, changes);
    } catch (err) {
      // A config whose references have no stored secret would start the server without its key: undo the row.
      if (prevRow) this.db.run("UPDATE mcp_servers SET json = ?, updated_at = ? WHERE id = ?", [prevRow.json, prevRow.updated_at, stored.id]);
      else this.db.run("DELETE FROM mcp_servers WHERE id = ?", [stored.id]);
      throw err;
    }
    return { settings: stored, secretsChanged };
  }

  remove(id: string): Promise<boolean> {
    return this.locks.run(id, async () => {
      await this.secrets.remove(id);
      this.db.run("DELETE FROM mcp_tool_cache WHERE server_id = ?", [id]);
      this.db.run("DELETE FROM mcp_tool_pins WHERE server_id = ?", [id]);
      return this.db.run("DELETE FROM mcp_servers WHERE id = ?", [id]).changes > 0;
    });
  }

  /** The definition as it is started: references swapped for secrets, "${NAME}" expanded from the allow-list only. */
  async resolve(id: string, env: NodeJS.ProcessEnv = process.env): Promise<ResolvedServer | undefined> {
    const s = this.get(id);
    if (!s) return undefined;
    const secrets = await this.secrets.get(id);
    const own = loginIdFor(id);
    const x: Expansion = {
      env,
      secret: (loginId, field) => (loginId === own && isConfigField(field) ? secrets[field] : undefined),
      used: [],
      unresolved: new Set<string>(),
    };
    const value = (v: string): string => {
      const ref = parsePointer(v);
      if (!ref) return expand(v, x);
      const secret = x.secret(ref.loginId, ref.field);
      if (secret === undefined) {
        x.unresolved.add(v);
        return "";
      }
      if (secret) x.used.push(secret);
      return secret;
    };
    const map = (m?: Record<string, string>) => (m ? Object.fromEntries(Object.entries(m).map(([k, v]) => [k, value(v)])) : undefined);
    let settings: McpServerConfig;
    if (s.transport.kind === "stdio") {
      const env2 = map(s.transport.env);
      const args = s.transport.args?.map((a) => expand(a, x));
      settings = { ...s, transport: { kind: "stdio", command: expand(s.transport.command, x), ...(args ? { args } : {}), ...(env2 ? { env: env2 } : {}) } };
    } else {
      const headers = map(s.transport.headers);
      settings = { ...s, transport: { kind: "http", url: expand(s.transport.url, x, encodeURIComponent), ...(headers ? { headers } : {}) } };
    }
    if (settings.cwd) settings = { ...settings, cwd: expand(settings.cwd, x) };
    if (settings.oauth && settings.oauth.clientSecret) settings = { ...settings, oauth: { ...settings.oauth, clientSecret: value(settings.oauth.clientSecret) } };
    return { settings, secretValues: x.used, unresolved: [...x.unresolved] };
  }

  cachedTools(id: string): Tool[] {
    const row = this.db.get<{ json: string }>("SELECT json FROM mcp_tool_cache WHERE server_id = ?", [id]);
    if (!row) return [];
    try {
      return JSON.parse(row.json) as Tool[];
    } catch {
      return [];
    }
  }

  cacheTools(id: string, tools: Tool[]): void {
    this.db.run(
      `INSERT INTO mcp_tool_cache (server_id, json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(server_id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`,
      [id, JSON.stringify(tools), nowIso(this.now)],
    );
  }

  pins(id: string): Map<string, ToolPin> {
    const rows = this.db.all<{ tool: string; hash: string; pending_hash: string | null }>("SELECT tool, hash, pending_hash FROM mcp_tool_pins WHERE server_id = ?", [id]);
    return new Map(rows.map((r) => [r.tool, r.pending_hash ? { hash: r.hash, pendingHash: r.pending_hash } : { hash: r.hash }]));
  }

  pin(id: string, tool: string, hash: string): void {
    this.db.run(
      `INSERT INTO mcp_tool_pins (server_id, tool, hash, pending_hash, pinned_at) VALUES (?, ?, ?, NULL, ?)
       ON CONFLICT(server_id, tool) DO UPDATE SET hash = excluded.hash, pending_hash = NULL, pinned_at = excluded.pinned_at`,
      [id, tool, hash, nowIso(this.now)],
    );
  }

  setPending(id: string, tool: string, pendingHash: string | undefined): void {
    this.db.run("UPDATE mcp_tool_pins SET pending_hash = ? WHERE server_id = ? AND tool = ?", [pendingHash ?? null, id, tool]);
  }

  /** Forgets the pinned tool definitions: the next listing is trusted as it is (the person saved the server). */
  clearPins(id: string): void {
    this.db.run("DELETE FROM mcp_tool_pins WHERE server_id = ?", [id]);
  }
}

function validate(input: unknown): McpServerConfig {
  const parsed = McpServerConfig.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ServiceError("invalid-config", 400, issue ? `${issue.path.join(".") || "config"}: ${issue.message}` : "invalid MCP server definition");
  }
  const cfg = parsed.data;
  if (cfg.id === TEAMBOT_MCP.serverId) throw new ServiceError("reserved-id", 400, `"${TEAMBOT_MCP.serverId}" is reserved for TeamBot's own MCP server`);
  if (cfg.transport.kind === "http") {
    let protocol = "";
    try {
      protocol = new URL(cfg.transport.url.replace(/\$\{[^}]*\}/g, "x")).protocol;
    } catch {
      // Reported below.
    }
    if (protocol !== "http:" && protocol !== "https:") throw new ServiceError("invalid-config", 400, "transport.url: must be an http(s) URL");
  }
  return cfg;
}

/** Every config string that may hold a vault reference. */
function configStrings(cfg: McpServerConfig): string[] {
  const t = cfg.transport;
  const out = t.kind === "stdio" ? [t.command, ...(t.args ?? []), ...Object.values(t.env ?? {})] : [t.url, ...Object.values(t.headers ?? {})];
  if (cfg.cwd) out.push(cfg.cwd);
  if (cfg.oauth && cfg.oauth.clientSecret) out.push(cfg.oauth.clientSecret);
  return out;
}

/**
 * Same server, whatever its name or secrets: command + args or URL, with secret values (literal or already moved to
 * the vault) blanked, so a server imported before is recognised again.
 */
export function fingerprint(cfg: McpServerConfig): string {
  const redacted = extractSecrets(cfg, "x", (field) => field, (field) => field);
  const norm = (v: string): string => v.replace(/\$\{vault:[^}]*\}/g, "${vault}");
  const t = redacted.transport;
  return t.kind === "stdio" ? `stdio ${t.command} ${JSON.stringify((t.args ?? []).map(norm))}` : `http ${norm(t.url).replace(/\/+$/, "")}`;
}

const FLAG = /^-{1,2}([A-Za-z0-9][\w.-]*)$/;
const FLAG_WITH_VALUE = /^(-{1,2}([A-Za-z0-9][\w.-]*)=)(.+)$/;
const fieldName = (s: string): string => s.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 60) || "value";

/** Moves secret literals into vault fields (via alloc) and returns the config with references in their place. */
function extractSecrets(
  cfg: McpServerConfig,
  loginId: string,
  alloc: (field: string, value: string) => string,
  setField: (field: string, value: string) => string,
): McpServerConfig {
  const entries = (prefix: "env" | "header", m: Record<string, string> | undefined): Record<string, string> | undefined => {
    if (!m) return undefined;
    return Object.fromEntries(Object.entries(m).map(([name, value]) => [name, isSecretEntry(name, value) ? pointer(loginId, alloc(`${prefix}.${fieldName(name)}`, value)) : value]));
  };
  let out: McpServerConfig;
  if (cfg.transport.kind === "stdio") {
    const t = cfg.transport;
    const args = t.args?.map((arg, i, all) => {
      if (hasPlaceholder(arg)) return arg;
      const withValue = FLAG_WITH_VALUE.exec(arg);
      if (withValue && (looksSecretName(withValue[2]!) || looksSecretValue(withValue[3]!))) {
        return `${withValue[1]}${inlineRef(loginId, alloc(`arg.${fieldName(withValue[2]!)}`, withValue[3]!))}`;
      }
      const flag = i > 0 ? FLAG.exec(all[i - 1]!) : null;
      if (!arg.startsWith("-") && flag && looksSecretName(flag[1]!)) return inlineRef(loginId, alloc(`arg.${fieldName(flag[1]!)}`, arg));
      if (looksSecretValue(arg)) return inlineRef(loginId, alloc(`arg.${i}`, arg));
      return arg;
    });
    const env = entries("env", t.env);
    out = { ...cfg, transport: { kind: "stdio", command: t.command, ...(args ? { args } : {}), ...(env ? { env } : {}) } };
  } else {
    const headers = entries("header", cfg.transport.headers);
    out = { ...cfg, transport: { kind: "http", url: extractQuerySecrets(cfg.transport.url, loginId, alloc), ...(headers ? { headers } : {}) } };
  }
  if (out.oauth && out.oauth.clientSecret && !parsePointer(out.oauth.clientSecret)) {
    out = { ...out, oauth: { ...out.oauth, clientSecret: pointer(loginId, setField(CLIENT_SECRET_FIELD, out.oauth.clientSecret)) } };
  }
  return out;
}

/** "?api_key=sk-..." -> "?api_key=${vault:...}"; the value is URL-decoded before it is stored. */
function extractQuerySecrets(url: string, loginId: string, alloc: (field: string, value: string) => string): string {
  const q = url.indexOf("?");
  if (q < 0) return url;
  const end = fragmentStart(url, q);
  const parts = url.slice(q + 1, end).split("&").map((part) => {
    const eq = part.indexOf("=");
    if (eq < 0 || hasPlaceholder(part)) return part;
    const rawName = part.slice(0, eq);
    let name: string;
    let value: string;
    try {
      name = decodeURIComponent(rawName.replace(/\+/g, " "));
      value = decodeURIComponent(part.slice(eq + 1).replace(/\+/g, " "));
    } catch {
      return part;
    }
    if (!value || !(looksSecretName(name) || looksSecretValue(value))) return part;
    return `${rawName}=${inlineRef(loginId, alloc(`query.${fieldName(name)}`, value))}`;
  });
  return `${url.slice(0, q)}?${parts.join("&")}${url.slice(end)}`;
}

/** Index of the URL fragment ("#" outside "${...}" placeholders, which contain one), or the length. */
function fragmentStart(url: string, from: number): number {
  let inPlaceholder = false;
  for (let i = from; i < url.length; i++) {
    if (!inPlaceholder && url[i] === "$" && url[i + 1] === "{") inPlaceholder = true;
    else if (inPlaceholder && url[i] === "}") inPlaceholder = false;
    else if (!inPlaceholder && url[i] === "#") return i;
  }
  return url.length;
}
