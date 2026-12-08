# TeamBot stop hotkey helper (Windows). Registers global hotkeys with RegisterHotKey for keys Electron's
# globalShortcut cannot express (Pause/Break) and reports them on stdout, one line each:
#   registered <id> | failed <id> <win32-error> | ready | hotkey <id>
# Exits when the parent process (the TeamBot shell) exits.
param(
  [Parameter(Mandatory = $true)][int]$ParentPid,
  [Parameter(Mandatory = $true)][string]$Bindings
)
$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class TeamBotStopHotkey {
  [StructLayout(LayoutKind.Sequential)]
  public struct MSG { public IntPtr hwnd; public uint message; public UIntPtr wParam; public IntPtr lParam; public uint time; public int x; public int y; }
  [DllImport("user32.dll", SetLastError = true)] public static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);
  [DllImport("user32.dll")] public static extern bool UnregisterHotKey(IntPtr hWnd, int id);
  [DllImport("user32.dll")] public static extern bool PeekMessage(out MSG msg, IntPtr hWnd, uint filterMin, uint filterMax, uint remove);
  [DllImport("user32.dll")] public static extern uint MsgWaitForMultipleObjects(uint count, IntPtr[] handles, bool waitAll, uint milliseconds, uint wakeMask);
  [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
}
'@

function Say([string]$line) {
  [Console]::Out.WriteLine($line)
  [Console]::Out.Flush()
}

$registered = @()
$id = 0
foreach ($binding in $Bindings.Split(',')) {
  $id++
  $parts = $binding.Split(':')
  $ok = [TeamBotStopHotkey]::RegisterHotKey([IntPtr]::Zero, $id, [uint32]$parts[0], [uint32]$parts[1])
  if ($ok) { $registered += $id; Say "registered $id" }
  else { Say ("failed $id " + [Runtime.InteropServices.Marshal]::GetLastWin32Error()) }
}
Say 'ready'

$SYNCHRONIZE = 0x00100000
$QS_ALLINPUT = 0x04FF
$WM_HOTKEY = 0x0312
$parent = [TeamBotStopHotkey]::OpenProcess($SYNCHRONIZE, $false, $ParentPid)
if ($parent -eq [IntPtr]::Zero) { Say 'parent-missing'; exit 3 }
$handles = [IntPtr[]]@($parent)
$msg = New-Object TeamBotStopHotkey+MSG
try {
  while ($true) {
    $wait = [TeamBotStopHotkey]::MsgWaitForMultipleObjects(1, $handles, $false, [uint32]::MaxValue, $QS_ALLINPUT)
    if ($wait -eq 0) { break }
    while ([TeamBotStopHotkey]::PeekMessage([ref]$msg, [IntPtr]::Zero, 0, 0, 1)) {
      if ($msg.message -eq $WM_HOTKEY) { Say ("hotkey " + $msg.wParam.ToUInt32()) }
    }
  }
}
finally {
  foreach ($r in $registered) { [void][TeamBotStopHotkey]::UnregisterHotKey([IntPtr]::Zero, $r) }
}
