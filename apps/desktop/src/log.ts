import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";

export interface Log {
  info(message: string): void;
  warn(message: string): void;
  error(message: string, err?: unknown): void;
}

const SECRET = /(bearer\s+|access_token=|token["':=\s]+|tb_session=)[A-Za-z0-9._~+/=-]{8,}/gi;

/** Removes token values so a log line can never carry the local session token. */
export function redact(text: string): string {
  return text.replace(SECRET, "$1[redacted]");
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Append-only text log with one rotation (file -> file.1) at maxBytes. Never throws. */
export function createFileLog(deps: { file: string; maxBytes?: number; now?: () => Date; echo?: boolean }): Log & { raw(text: string): void } {
  const maxBytes = deps.maxBytes ?? 5 * 1024 * 1024;
  const now = deps.now ?? (() => new Date());
  let ready = false;
  const write = (line: string) => {
    try {
      if (!ready) {
        mkdirSync(dirname(deps.file), { recursive: true });
        ready = true;
      }
      try {
        if (statSync(deps.file).size > maxBytes) renameSync(deps.file, `${deps.file}.1`);
      } catch {
        // missing file: nothing to rotate
      }
      appendFileSync(deps.file, line);
    } catch {
      // logging must never take the shell down
    }
    if (deps.echo) process.stdout.write(line);
  };
  const line = (level: string, message: string) => write(`${now().toISOString()} ${level} ${redact(message)}\n`);
  return {
    info: (m) => line("info", m),
    warn: (m) => line("warn", m),
    error: (m, err) => line("error", err === undefined ? m : `${m}: ${errorText(err)}`),
    raw: (text) => write(redact(text)),
  };
}

export const silentLog: Log = { info: () => {}, warn: () => {}, error: () => {} };
