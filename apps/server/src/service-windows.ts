// Design ported from Hermes Agent hermes_cli/gateway_windows.py (MIT License, Copyright (c) 2025 Nous Research):
// per-user logon Scheduled Task from XML (InteractiveToken + LeastPrivilege, no admin), a wscript.exe .vbs
// launcher that runs the engine with a hidden window and waits for it so RestartOnFailure sees real exits,
// always delete + create instead of /Change, a fatal-config exit code that is not restarted, and the Startup-folder
// fallback when schtasks is denied (one autostart mechanism at a time).
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ENGINE_TASK_NAME } from "@teambot/contracts";

export const TASK_NAME = ENGINE_TASK_NAME;
const TASK_DESCRIPTION = "TeamBot engine: local AI agent platform (starts at logon, runs in the background)";
const LOGON_DELAY = "PT30S";
const RESTART_INTERVAL = "PT1M";
const RESTART_COUNT = 999;
/** Engine exit code for "cannot start because of configuration"; the launcher reports it as 0 so the task does not restart every minute. */
export const EXIT_FATAL_CONFIG = 78;
const SCHTASKS_TIMEOUT_MS = 15_000;

export type ExecFn = (cmd: string, args: string[], opts?: { timeoutMs?: number }) => Promise<{ code: number; stdout: string; stderr: string }>;

/** spawn without a shell and without a console window; stdout decoded leniently (schtasks uses the OEM code page). */
export const execFile: ExecFn = (cmd, args, opts = {}) =>
  new Promise((resolve) => {
    const child = spawn(cmd, args, { shell: false, windowsHide: true });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      resolve({ code: 124, stdout, stderr: `${cmd} timed out` });
    }, opts.timeoutMs ?? SCHTASKS_TIMEOUT_MS);
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString("latin1")));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString("latin1")));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });

const xmlEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

/** VBScript string literal; newlines are refused because they cannot be represented safely. */
export function quoteVbs(value: string): string {
  if (/[\r\n]/.test(value)) throw new Error("refusing to quote a VBScript value containing a newline");
  return `"${value.replace(/"/g, '""')}"`;
}

/** One argument quoted for CreateProcess / CommandLineToArgvW (same rules as Python's list2cmdline). */
export function quoteArg(arg: string): string {
  if (arg !== "" && !/[\s"]/.test(arg)) return arg;
  let out = '"';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === "\\") {
      backslashes++;
    } else if (ch === '"') {
      out += "\\".repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      out += "\\".repeat(backslashes) + ch;
      backslashes = 0;
    }
  }
  return out + "\\".repeat(backslashes * 2) + '"';
}

export function commandLine(args: string[]): string {
  return args.map(quoteArg).join(" ");
}

export interface LaunchSpec {
  nodePath: string;
  entry: string;
  args: string[];
  workingDir: string;
  env: Record<string, string>;
}

/**
 * wscript.exe has no console, so it gets no console close events at logon (a cmd.exe-hosted engine is
 * killed by CTRL_CLOSE and Task Scheduler then treats it as a user cancel). Window style 0 hides node's
 * console; waiting (True) keeps the task alive as long as the engine runs.
 */
export function buildLauncherVbs(spec: LaunchSpec): string {
  const lines = [
    `' ${TASK_DESCRIPTION}`,
    "Option Explicit",
    "Dim sh, env, code",
    'Set sh = CreateObject("WScript.Shell")',
    'Set env = sh.Environment("PROCESS")',
    ...Object.entries(spec.env).map(([k, v]) => `env.Item(${quoteVbs(k)}) = ${quoteVbs(v)}`),
    `sh.CurrentDirectory = ${quoteVbs(spec.workingDir)}`,
    `code = sh.Run(${quoteVbs(commandLine([spec.nodePath, spec.entry, ...spec.args]))}, 0, True)`,
    `If code = ${EXIT_FATAL_CONFIG} Then code = 0`,
    "WScript.Quit code",
  ];
  return lines.join("\r\n") + "\r\n";
}

export function buildTaskXml(opts: { launcherPath: string; user?: string }): string {
  // The same user on the trigger and the principal: a non-admin may only register logon triggers for itself.
  const userId = opts.user ? `\n      <UserId>${xmlEscape(opts.user)}</UserId>` : "";
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>${xmlEscape(TASK_DESCRIPTION)}</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <Delay>${LOGON_DELAY}</Delay>${userId}
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">${userId}
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
    <RestartOnFailure>
      <Interval>${RESTART_INTERVAL}</Interval>
      <Count>${RESTART_COUNT}</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>wscript.exe</Command>
      <Arguments>//B //Nologo ${xmlEscape(quoteArg(opts.launcherPath))}</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

/** Task Scheduler and wscript both read UTF-16LE with a BOM, which keeps non-ASCII user paths intact. */
export function utf16le(text: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
}

export interface ServiceDeps {
  home: string;
  launch: LaunchSpec;
  exec?: ExecFn;
  /** DOMAIN\user for the task principal; defaults to USERDOMAIN\USERNAME. */
  user?: string;
  taskName?: string;
  spawnDetached?: (cmd: string, args: string[]) => void;
  /** The user's Startup folder (startupFolder(env)); without it there is no fallback when schtasks is denied. */
  startupDir?: string;
}

/** schtasks output that means "use the Startup folder instead": access denied (localized), timeouts, no output. */
const FALLBACK_PATTERN =
  /access is denied|toegang geweigerd|zugriff verweigert|accès refusé|acceso denegado|accesso negato|acesso negado|schtasks timed out|timed out/i;

export function shouldFallBack(res: { code: number; stdout: string; stderr: string }): boolean {
  const detail = `${res.stderr}\n${res.stdout}`;
  return res.code === 124 || FALLBACK_PATTERN.test(detail) || (res.code !== 0 && detail.trim() === "");
}

/** %APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup of the given environment, if it can be resolved. */
export function startupFolder(env: Record<string, string | undefined>): string | undefined {
  if (env.APPDATA) return join(env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs", "Startup");
  if (env.USERPROFILE) return join(env.USERPROFILE, "AppData", "Roaming", "Microsoft", "Windows", "Start Menu", "Programs", "Startup");
  return undefined;
}

export const startupEntryPath = (startupDir: string) => join(startupDir, "TeamBot Engine.vbs");

/** The Startup-folder chainer: starts the hidden launcher without waiting; quits quietly when TeamBot is gone. */
export function buildStartupLauncher(launcher: string): string {
  return [
    `' ${TASK_DESCRIPTION}`,
    "Option Explicit",
    "Dim fso, sh, target",
    `target = ${quoteVbs(launcher)}`,
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    "If Not fso.FileExists(target) Then WScript.Quit 0",
    'Set sh = CreateObject("WScript.Shell")',
    `sh.Run ${quoteVbs(commandLine(["wscript.exe", "//B", "//Nologo", launcher]))}, 0, False`,
  ].join("\r\n") + "\r\n";
}

/**
 * Windows opens every file in the Startup folder at logon, so the staging file must never be left behind there
 * (a stray .tmp would pop up in Notepad after each sign-in).
 */
function writeStartupEntry(startupDir: string, launcher: string): string {
  const entry = startupEntryPath(startupDir);
  const staging = `${entry}.tmp`;
  mkdirSync(startupDir, { recursive: true });
  try {
    writeFileSync(staging, utf16le(buildStartupLauncher(launcher)));
    renameSync(staging, entry);
  } finally {
    rmSync(staging, { force: true });
  }
  return entry;
}

function removeStartupEntry(startupDir: string | undefined): void {
  if (startupDir) rmSync(startupEntryPath(startupDir), { force: true });
}

export const launcherPath = (home: string) => join(home, "service", "teambot-engine.vbs");

export function currentUser(env: Record<string, string | undefined>): string | undefined {
  const name = env.USERNAME;
  if (!name) return undefined;
  if (name.includes("\\")) return name;
  return env.USERDOMAIN ? `${env.USERDOMAIN}\\${name}` : name;
}

export async function installService(deps: ServiceDeps): Promise<{ ok: boolean; detail: string; launcher: string; mode?: "task" | "startup-folder" }> {
  const exec = deps.exec ?? execFile;
  const name = deps.taskName ?? TASK_NAME;
  const launcher = launcherPath(deps.home);
  mkdirSync(dirname(launcher), { recursive: true });
  writeFileSync(launcher, utf16le(buildLauncherVbs(deps.launch)));
  const xmlPath = join(dirname(launcher), "teambot-engine.task.xml");
  writeFileSync(xmlPath, utf16le(buildTaskXml({ launcherPath: launcher, ...(deps.user ? { user: deps.user } : {}) })));
  try {
    await exec("schtasks", ["/Delete", "/F", "/TN", name]);
    const res = await exec("schtasks", ["/Create", "/F", "/TN", name, "/XML", xmlPath]);
    if (res.code === 0) {
      removeStartupEntry(deps.startupDir);
      return { ok: true, detail: name, launcher, mode: "task" };
    }
    if (deps.startupDir && shouldFallBack(res)) return { ok: true, detail: writeStartupEntry(deps.startupDir, launcher), launcher, mode: "startup-folder" };
    return { ok: false, detail: (res.stderr || res.stdout).trim() || `schtasks exit ${res.code}`, launcher };
  } finally {
    rmSync(xmlPath, { force: true });
  }
}

export async function uninstallService(deps: Pick<ServiceDeps, "home" | "exec" | "taskName" | "startupDir">): Promise<{ ok: boolean; detail: string }> {
  const exec = deps.exec ?? execFile;
  const name = deps.taskName ?? TASK_NAME;
  const res = await exec("schtasks", ["/Delete", "/F", "/TN", name]);
  removeStartupEntry(deps.startupDir);
  rmSync(launcherPath(deps.home), { force: true });
  const missing = !(await isRegistered({ ...deps, exec }));
  return res.code === 0 || missing ? { ok: true, detail: name } : { ok: false, detail: (res.stderr || res.stdout).trim() };
}

/** Starts at logon through the Scheduled Task or the Startup-folder fallback. */
export async function isRegistered(deps: Pick<ServiceDeps, "exec" | "taskName" | "startupDir">): Promise<boolean> {
  if (deps.startupDir && existsSync(startupEntryPath(deps.startupDir))) return true;
  const exec = deps.exec ?? execFile;
  return (await exec("schtasks", ["/Query", "/TN", deps.taskName ?? TASK_NAME])).code === 0;
}

/** Starts the launcher directly (hidden, detached) instead of schtasks /Run, as Hermes does for manual starts. */
export function startDetached(deps: Pick<ServiceDeps, "home" | "spawnDetached">): void {
  const run = deps.spawnDetached ?? ((cmd: string, args: string[]) => spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true, shell: false }).unref());
  run("wscript.exe", ["//B", "//Nologo", launcherPath(deps.home)]);
}
