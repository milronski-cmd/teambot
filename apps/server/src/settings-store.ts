import { Settings } from "@teambot/contracts";
import type { Db } from "@teambot/store";
import type { SettingsStore } from "./services.ts";

export const DEFAULT_SETTINGS: Settings = Settings.parse({
  locale: "nl",
  theme: "system",
  providers: {},
  routing: {},
  notifications: { phone: true },
});

/** Settings as one validated JSON document in the server's own table. */
export function createSettingsStore(deps: { db: Db; defaults?: Settings }): SettingsStore {
  const { db } = deps;
  db.migrate("server", ["CREATE TABLE server_settings (key TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at TEXT NOT NULL)"]);
  const defaults = deps.defaults ?? DEFAULT_SETTINGS;
  return {
    get() {
      const row = db.get<{ json: string }>("SELECT json FROM server_settings WHERE key = 'settings'");
      if (!row) return structuredClone(defaults);
      const parsed = Settings.safeParse(JSON.parse(row.json));
      return parsed.success ? parsed.data : structuredClone(defaults);
    },
    save(s) {
      const valid = Settings.parse(s);
      db.run(
        "INSERT INTO server_settings (key, json, updated_at) VALUES ('settings', ?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at",
        [JSON.stringify(valid), new Date().toISOString()],
      );
      return valid;
    },
  };
}
