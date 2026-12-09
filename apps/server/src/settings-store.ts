import { ServiceError, Settings, nowIso, systemClock, type Clock } from "@teambot/contracts";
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
export function createSettingsStore(deps: { db: Db; defaults?: Settings; now?: Clock }): SettingsStore {
  const { db } = deps;
  const now = deps.now ?? systemClock;
  db.migrate("server", ["CREATE TABLE server_settings (key TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at TEXT NOT NULL)"]);
  const defaults = deps.defaults ?? DEFAULT_SETTINGS;
  let cached: Settings | undefined;
  return {
    get() {
      if (!cached) {
        const row = db.get<{ json: string }>("SELECT json FROM server_settings WHERE key = 'settings'");
        const parsed = row ? Settings.safeParse(JSON.parse(row.json)) : undefined;
        cached = parsed?.success ? parsed.data : structuredClone(defaults);
      }
      // Callers get a copy: the models and the gate read settings through getters on every call.
      return structuredClone(cached);
    },
    save(s) {
      const valid = Settings.parse(s);
      for (const id of Object.keys(valid.providers)) if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(id)) throw new ServiceError("invalid-provider-id", 400, `invalid provider id "${id}"`);
      db.run(
        "INSERT INTO server_settings (key, json, updated_at) VALUES ('settings', ?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at",
        [JSON.stringify(valid), nowIso(now)],
      );
      cached = valid;
      return structuredClone(valid);
    },
  };
}
