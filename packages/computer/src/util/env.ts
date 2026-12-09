const SECRET_ENV = /(^TEAMBOT_|API_?KEY|_KEY$|TOKEN|SECRET|PASSW|CREDENTIAL)/i;

/**
 * Security invariant: the engine's own secrets (provider keys, tokens, TEAMBOT_*) never reach a process this
 * package starts for an agent or a third-party driver. Returns overrides that unset them (for RunOptions.env).
 */
export function secretlessOverrides(env: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const name of Object.keys(env)) if (SECRET_ENV.test(name)) out[name] = undefined;
  return out;
}

/** The full environment without the engine's secrets, plus `extra` (for spawn's env option). */
export function secretlessEnv(extra: Record<string, string> = {}, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) if (value !== undefined && !SECRET_ENV.test(name)) out[name] = value;
  return { ...out, ...extra };
}
