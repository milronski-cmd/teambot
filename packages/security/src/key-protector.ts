import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Wraps the vault master key for storage on disk. The raw key never goes to a config file. */
export interface KeyProtector {
  readonly kind: "dpapi" | "file";
  protect(key: Buffer): Promise<string>;
  unprotect(blob: string): Promise<Buffer>;
}

/**
 * Windows DPAPI (CurrentUser scope) through the .NET ProtectedData class in Windows PowerShell.
 * Security: key material travels over stdin only (never argv, which other processes can read), the script is
 * passed as -EncodedCommand, and powershell.exe is resolved under %SystemRoot% so PATH cannot substitute it.
 */
export function dpapiProtector(opts: { entropy?: string; timeoutMs?: number } = {}): KeyProtector {
  const entropy = Buffer.from(opts.entropy ?? "teambot5-vault-master-key", "utf8").toString("base64");
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    "Add-Type -AssemblyName System.Security",
    "$mode = $args[0]",
    "$bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())",
    `$entropy = [Convert]::FromBase64String('${entropy}')`,
    "$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser",
    "if ($mode -eq 'protect') { $out = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $entropy, $scope) }",
    "else { $out = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $entropy, $scope) }",
    "[Console]::Out.Write([Convert]::ToBase64String($out))",
  ].join("\n");

  const run = (mode: "protect" | "unprotect", input: string): Promise<string> =>
    new Promise((resolve, reject) => {
      const exe = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      const encoded = Buffer.from(`& {\n${script}\n} ${mode}`, "utf16le").toString("base64");
      const child = spawn(exe, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], {
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      const timer = setTimeout(() => child.kill(), opts.timeoutMs ?? 30_000);
      child.stdout.on("data", (d: Buffer) => (out += d.toString("utf8")));
      child.stderr.on("data", (d: Buffer) => (err += d.toString("utf8")));
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(new Error(`DPAPI helper could not start: ${e.message}`));
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        const text = out.trim();
        if (code === 0 && /^[A-Za-z0-9+/=]+$/.test(text)) resolve(text);
        else reject(new Error(`DPAPI ${mode} failed (exit ${code}): ${err.replace(/#< CLIXML[\s\S]*$/, "").trim().slice(0, 200) || "no output"}`));
      });
      child.stdin.on("error", () => undefined);
      child.stdin.end(input);
    });

  return {
    kind: "dpapi",
    protect: async (key) => run("protect", key.toString("base64")),
    unprotect: async (blob) => Buffer.from(await run("unprotect", blob), "base64"),
  };
}

/** Non-Windows fallback: the key file itself is the secret; it is written with mode 0600 inside a 0700 folder. */
export function fileProtector(): KeyProtector {
  return {
    kind: "file",
    protect: async (key) => key.toString("base64"),
    unprotect: async (blob) => Buffer.from(blob, "base64"),
  };
}

export const defaultProtector = (): KeyProtector => (process.platform === "win32" ? dpapiProtector() : fileProtector());

export interface KeyFile { v: 1; kind: KeyProtector["kind"]; blob: string; createdAt: string }

export function readKeyFile(path: string): KeyFile | undefined {
  if (!existsSync(path)) return undefined;
  const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<KeyFile>;
  if (parsed.v !== 1 || (parsed.kind !== "dpapi" && parsed.kind !== "file") || typeof parsed.blob !== "string") {
    throw new Error(`vault key file ${path} is not readable`);
  }
  return parsed as KeyFile;
}

const errCode = (err: unknown): string | undefined => (err as NodeJS.ErrnoException | undefined)?.code;

/**
 * Creates the key file only if none exists; returns false when another process (or vault instance) got there
 * first, in which case the caller must use that key. Security invariant: an existing key file is never replaced,
 * because secrets encrypted under it would become unreadable. The file is written in full under a temporary name
 * and then hard-linked into place, which fails atomically when the target exists; where hard links are not
 * supported it falls back to exclusive creation (`wx`) of the target itself.
 */
export function createKeyFile(path: string, file: KeyFile): boolean {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(dirname(path), 0o700);
  const text = JSON.stringify(file);
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
  try {
    linkSync(tmp, path);
  } catch (err) {
    if (errCode(err) === "EEXIST") return false;
    try {
      writeFileSync(path, text, { mode: 0o600, flag: "wx" });
    } catch (inner) {
      if (errCode(inner) === "EEXIST") return false;
      throw inner;
    }
  } finally {
    rmSync(tmp, { force: true });
  }
  if (process.platform !== "win32") chmodSync(path, 0o600);
  return true;
}
