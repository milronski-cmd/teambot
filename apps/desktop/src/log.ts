import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { dirname } from "node:path";

export interface Log {
  info(message: string): void;
  warn(message: string): void;
  error(message: string, err?: unknown): void;
}

export interface FileLog extends Log {
  /** Engine stdout/stderr, as it comes. */
  raw(text: string): void;
  /** Writes what is buffered; resolves when it is on disk. */
  flush(): Promise<void>;
  /** Last resort at process exit (no event loop left for flush()). */
  flushSync(): void;
}

const SECRET = /(bearer\s+|access_token=|token["':=\s]+|tb_session=)[A-Za-z0-9._~+/=-]{8,}/gi;

/** Removes token values so a log line can never carry the local session token. */
export function redact(text: string): string {
  return text.replace(SECRET, "$1[redacted]");
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export interface FileLogDeps {
  file: string;
  /** Rotates file -> file.1 when a write would pass this size. */
  maxBytes?: number;
  now?: () => Date;
  echo?: boolean;
  /** Buffered text is written at most this often (one async append per batch, off the main thread's hot path). */
  flushMs?: number;
  /** Above this much unwritten text the oldest is dropped (a flood never grows memory without bound). */
  maxPendingBytes?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
}

/**
 * Append-only text log with one rotation (file -> file.1). Writes are batched: lines collect in memory and go to
 * disk in one async append per `flushMs`, with the file size tracked in memory instead of a stat per write
 * (engine output arrives in many small chunks on Electron's main thread). Never throws.
 */
export function createFileLog(deps: FileLogDeps): FileLog {
  const maxBytes = deps.maxBytes ?? 5 * 1024 * 1024;
  const flushMs = deps.flushMs ?? 250;
  const maxPending = deps.maxPendingBytes ?? 4 * 1024 * 1024;
  const now = deps.now ?? (() => new Date());
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms).unref());
  let pending: string[] = [];
  let pendingBytes = 0;
  let dropped = 0;
  let timer: unknown;
  let size: number | undefined;
  let chain: Promise<void> = Promise.resolve();

  const take = (): string => {
    let text = pending.join("");
    if (dropped > 0) text = `${now().toISOString()} warn [${dropped} bytes of log output dropped]\n${text}`;
    pending = [];
    pendingBytes = 0;
    dropped = 0;
    return redact(text);
  };

  const writeAsync = async (text: string) => {
    if (!text) return;
    const bytes = Buffer.byteLength(text);
    try {
      if (size === undefined) {
        await mkdir(dirname(deps.file), { recursive: true });
        size = await stat(deps.file).then((s) => s.size, () => 0);
      }
      if (size > 0 && size + bytes > maxBytes) {
        await rename(deps.file, `${deps.file}.1`).catch(() => {});
        size = 0;
      }
      await appendFile(deps.file, text);
      size += bytes;
    } catch {
      // logging must never take the shell down
    }
  };

  const flush = (): Promise<void> => {
    timer = undefined;
    const text = take();
    chain = chain.then(() => writeAsync(text));
    return chain;
  };

  const enqueue = (text: string) => {
    if (deps.echo) process.stdout.write(redact(text));
    pending.push(text);
    pendingBytes += text.length;
    while (pendingBytes > maxPending && pending.length > 1) {
      const old = pending.shift()!;
      pendingBytes -= old.length;
      dropped += Buffer.byteLength(old);
    }
    timer ??= setTimer(() => void flush(), flushMs);
  };

  const line = (level: string, message: string) => enqueue(`${now().toISOString()} ${level} ${message}\n`);
  return {
    info: (m) => line("info", m),
    warn: (m) => line("warn", m),
    error: (m, err) => line("error", err === undefined ? m : `${m}: ${errorText(err)}`),
    raw: (text) => enqueue(text),
    flush,
    flushSync() {
      const text = take();
      if (!text) return;
      try {
        mkdirSync(dirname(deps.file), { recursive: true });
        if (size === undefined) {
          try {
            size = statSync(deps.file).size;
          } catch {
            size = 0;
          }
        }
        const bytes = Buffer.byteLength(text);
        if (size > 0 && size + bytes > maxBytes) {
          try {
            renameSync(deps.file, `${deps.file}.1`);
          } catch {
            // keep appending to the current file
          }
          size = 0;
        }
        appendFileSync(deps.file, text);
        size += bytes;
      } catch {
        // see writeAsync
      }
    },
  };
}

export const silentLog: Log = { info: () => {}, warn: () => {}, error: () => {} };
