import { runCommand, type CommandRunner } from "../util/process.ts";

const PS_IDLE = [
  "Add-Type -TypeDefinition @'",
  "using System; using System.Runtime.InteropServices;",
  "public static class TeamBotIdle {",
  "  [StructLayout(LayoutKind.Sequential)] struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }",
  "  [DllImport(\"user32.dll\")] static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);",
  "  public static uint Ms() { var i = new LASTINPUTINFO(); i.cbSize = (uint)Marshal.SizeOf(i); GetLastInputInfo(ref i); return unchecked((uint)Environment.TickCount - i.dwTime); }",
  "}",
  "'@",
  "[TeamBotIdle]::Ms()",
].join("\n");

/**
 * Milliseconds since the user's last mouse/keyboard input (Windows GetLastInputInfo).
 * Undefined when unknown (other platforms, or no interactive session), which callers treat as "not idle".
 */
export function windowsIdleProbe(run: CommandRunner = runCommand): () => Promise<number | undefined> {
  return async () => {
    if (process.platform !== "win32") return undefined;
    const r = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", PS_IDLE], { timeoutMs: 15_000 });
    const n = Number(r.stdout.trim().split(/\s+/).pop());
    return r.code === 0 && Number.isFinite(n) ? n : undefined;
  };
}
