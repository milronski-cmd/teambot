// Adapted from OpenMausBot server/vault/mcp-keys.ts (Apache-2.0, Copyright Milind Soni and OpenMausBot contributors)
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Db } from "@teambot/store";
import { expandEnvRefs, isSecretEntry, pointer, type SecretStore } from "./secrets.ts";
import { McpServerSettings, type McpServerInput } from "./types.ts";

export function migrate(db: Db): void {
  db.migrate("mcp", [
    `CREATE TABLE mcp_servers (id TEXT PRIMARY KEY, json TEXT NOT NULL, secrets_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
     CREATE TABLE mcp_tool_cache (server_id TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at TEXT NOT NULL);`,
  ]);
}

export interface ResolvedServer {
  settings: McpServerSettings;
  /** Every secret value in use, to mask them in diagnostics. */
  secretValues: string[];
}

/** Server definitions in the DB; secret values (keys, tokens, auth headers) go to the SecretStore as "vault:<key>" pointers. */
export class ConfigStore {
  private db: Db;
  private secrets: SecretStore;

  constructor(db: Db, secrets: SecretStore) {
    this.db = db;
    this.secrets = secrets;
    migrate(db);
  }

  list(): McpServerSettings[] {
    return this.db
      .all<{ json: string }>("SELECT json FROM mcp_servers ORDER BY created_at, id")
      .flatMap((r) => {
        const parsed = McpServerSettings.safeParse(JSON.parse(r.json));
        return parsed.success ? [parsed.data] : [];
      });
  }

  get(id: string): McpServerSettings | undefined {
    const row = this.db.get<{ json: string }>("SELECT json FROM mcp_servers WHERE id = ?", [id]);
    if (!row) return undefined;
    const parsed = McpServerSettings.safeParse(JSON.parse(row.json));
    return parsed.success ? parsed.data : undefined;
  }

  /** Validates and stores; a value equal to its own pointer ("vault:env.X") keeps the stored secret. */
  async save(input: McpServerInput): Promise<{ settings: McpServerSettings; secretsChanged: boolean }> {
    const next = McpServerSettings.parse(input);
    const prev = this.get(next.id);
    const changes: Record<string, string | undefined> = {};
    const keep = new Set<string>();

    const split = (prefix: string, entries: Record<string, string> | undefined): Record<string, string> | undefined => {
      if (!entries) return undefined;
      const out: Record<string, string> = {};
      for (const [name, value] of Object.entries(entries)) {
        const key = `${prefix}.${name}`;
        if (value === pointer(key)) {
          keep.add(key);
          out[name] = value;
        } else if (isSecretEntry(name, value)) {
          changes[key] = value;
          keep.add(key);
          out[name] = pointer(key);
        } else {
          out[name] = value;
        }
      }
      return out;
    };

    let stored: McpServerSettings;
    if (next.transport.kind === "stdio") {
      const env = split("env", next.transport.env);
      stored = { ...next, transport: { ...next.transport, ...(env ? { env } : {}) } };
    } else {
      const headers = split("header", next.transport.headers);
      stored = { ...next, transport: { ...next.transport, ...(headers ? { headers } : {}) } };
    }
    if (stored.oauth && stored.oauth.clientSecret !== undefined) {
      const key = "oauth.clientSecret";
      if (stored.oauth.clientSecret !== pointer(key)) changes[key] = stored.oauth.clientSecret;
      keep.add(key);
      stored = { ...stored, oauth: { ...stored.oauth, clientSecret: pointer(key) } };
    }

    const prevRow = this.db.get<{ json: string; updated_at: string }>("SELECT json, updated_at FROM mcp_servers WHERE id = ?", [stored.id]);
    const now = new Date().toISOString();
    this.db.run(
      `INSERT INTO mcp_servers (id, json, created_at, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`,
      [stored.id, JSON.stringify(stored), now, now],
    );
    try {
      return await this.saveSecrets(stored, prev, changes, keep);
    } catch (err) {
      // A config whose pointers have no stored secret would start the server without its key: undo the row.
      if (prevRow) this.db.run("UPDATE mcp_servers SET json = ?, updated_at = ? WHERE id = ?", [prevRow.json, prevRow.updated_at, stored.id]);
      else this.db.run("DELETE FROM mcp_servers WHERE id = ?", [stored.id]);
      throw err;
    }
  }

  private async saveSecrets(
    stored: McpServerSettings,
    prev: McpServerSettings | undefined,
    changes: Record<string, string | undefined>,
    keep: Set<string>,
  ): Promise<{ settings: McpServerSettings; secretsChanged: boolean }> {
    const current = await this.secrets.get(stored.id);
    for (const key of Object.keys(current)) {
      const configKey = key.startsWith("env.") || key.startsWith("header.") || key === "oauth.clientSecret";
      if (configKey && !keep.has(key)) changes[key] = undefined;
    }
    const prevUrl = prev?.transport.kind === "http" ? prev.transport.url : undefined;
    const nextUrl = stored.transport.kind === "http" ? stored.transport.url : undefined;
    if (prev && prevUrl !== nextUrl) {
      for (const key of Object.keys(current)) if (key.startsWith("oauth.") && key !== "oauth.clientSecret") changes[key] = undefined;
    }
    const secretsChanged = Object.entries(changes).some(([k, v]) => current[k] !== v);
    if (Object.keys(changes).length > 0) await this.secrets.patch(stored.id, changes);
    return { settings: stored, secretsChanged };
  }

  async remove(id: string): Promise<boolean> {
    await this.secrets.remove(id);
    this.db.run("DELETE FROM mcp_tool_cache WHERE server_id = ?", [id]);
    return this.db.run("DELETE FROM mcp_servers WHERE id = ?", [id]).changes > 0;
  }

  /** The definition as it is started: pointers swapped for their secret values, "${VAR}" expanded from the environment. */
  async resolve(id: string): Promise<ResolvedServer | undefined> {
    const s = this.get(id);
    if (!s) return undefined;
    const secrets = await this.secrets.get(id);
    const used: string[] = [];
    // Only a value's own pointer is swapped in, so a config entry cannot pull another key (e.g. the OAuth tokens).
    const value = (v: string, key: string): string => {
      if (v === pointer(key)) {
        const secret = secrets[key] ?? "";
        if (secret) used.push(secret);
        return expandEnvRefs(secret);
      }
      return expandEnvRefs(v);
    };
    const map = (prefix: string, m?: Record<string, string>) => (m ? Object.fromEntries(Object.entries(m).map(([k, v]) => [k, value(v, `${prefix}.${k}`)])) : undefined);
    let settings: McpServerSettings;
    if (s.transport.kind === "stdio") {
      const env = map("env", s.transport.env);
      settings = { ...s, transport: { ...s.transport, args: s.transport.args?.map((a) => expandEnvRefs(a)), ...(env ? { env } : {}) } };
    } else {
      const headers = map("header", s.transport.headers);
      settings = { ...s, transport: { ...s.transport, ...(headers ? { headers } : {}) } };
    }
    if (settings.oauth && settings.oauth.clientSecret) settings = { ...settings, oauth: { ...settings.oauth, clientSecret: value(settings.oauth.clientSecret, "oauth.clientSecret") } };
    return { settings, secretValues: used };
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
      [id, JSON.stringify(tools), new Date().toISOString()],
    );
  }
}

