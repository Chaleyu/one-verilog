const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const { statSync } = require("node:fs");
const path = require("node:path");
const { promisify } = require("node:util");

const execFileAsync = promisify(execFile);

const SAVE_DIALOG_TITLES = Object.freeze({
  generation: Object.freeze([
    "Save generated file (existing files are never overwritten)",
  ]),
  sva: Object.freeze([
    "Export generated SVA (existing files are never overwritten)",
  ]),
  ucfDefault: Object.freeze([
    "Save As",
    "另存为",
  ]),
});

const SUPPORTED_TITLES = new Set(
  Object.values(SAVE_DIALOG_TITLES).flat(),
);

const cancelScript = String.raw`
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class OneVerilogSaveDialog {
  public sealed class WindowMatch {
    public IntPtr Handle;
    public uint ProcessId;
    public string Title;
    public string ClassName;
  }
  private delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] private static extern bool EnumWindows(EnumProc callback, IntPtr lParam);
  [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetClassName(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("user32.dll")] private static extern bool PostMessage(IntPtr hWnd, uint message, IntPtr wParam, IntPtr lParam);
  [DllImport("shell32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  private static extern IntPtr CommandLineToArgvW(string commandLine, out int argumentCount);
  [DllImport("kernel32.dll")]
  private static extern IntPtr LocalFree(IntPtr memory);
  public static string[] ArgumentValues(string commandLine, string option) {
    if (String.IsNullOrWhiteSpace(commandLine)) return Array.Empty<string>();
    var values = new List<string>();
    int count;
    IntPtr argv = CommandLineToArgvW(commandLine, out count);
    if (argv == IntPtr.Zero) return Array.Empty<string>();
    try {
      string prefix = option + "=";
      for (int index = 0; index < count; index++) {
        IntPtr argument = Marshal.ReadIntPtr(argv, index * IntPtr.Size);
        string value = Marshal.PtrToStringUni(argument);
        if (value != null && value.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) {
          values.Add(value.Substring(prefix.Length));
        }
      }
      return values.ToArray();
    } finally {
      LocalFree(argv);
    }
  }
  public static WindowMatch[] FindOwned(string[] titles, uint[] processIds) {
    var allowedProcesses = new HashSet<uint>(processIds);
    var allowedTitles = new HashSet<string>(titles, StringComparer.Ordinal);
    var matches = new List<WindowMatch>();
    EnumWindows((hWnd, _) => {
      if (!IsWindowVisible(hWnd)) return true;
      var titleBuffer = new StringBuilder(512);
      var classBuffer = new StringBuilder(256);
      GetWindowText(hWnd, titleBuffer, titleBuffer.Capacity);
      GetClassName(hWnd, classBuffer, classBuffer.Capacity);
      uint processId;
      GetWindowThreadProcessId(hWnd, out processId);
      string title = titleBuffer.ToString();
      string className = classBuffer.ToString();
      if (allowedProcesses.Contains(processId)
          && className == "#32770"
          && allowedTitles.Contains(title)) {
        matches.Add(new WindowMatch {
          Handle = hWnd,
          ProcessId = processId,
          Title = title,
          ClassName = className
        });
      }
      return true;
    }, IntPtr.Zero);
    return matches.ToArray();
  }
  public static WindowMatch[] FindOwnedDialogs(uint[] processIds) {
    var allowedProcesses = new HashSet<uint>(processIds);
    var matches = new List<WindowMatch>();
    EnumWindows((hWnd, _) => {
      if (!IsWindowVisible(hWnd)) return true;
      var titleBuffer = new StringBuilder(512);
      var classBuffer = new StringBuilder(256);
      GetWindowText(hWnd, titleBuffer, titleBuffer.Capacity);
      GetClassName(hWnd, classBuffer, classBuffer.Capacity);
      uint processId;
      GetWindowThreadProcessId(hWnd, out processId);
      string className = classBuffer.ToString();
      if (allowedProcesses.Contains(processId) && className == "#32770") {
        matches.Add(new WindowMatch {
          Handle = hWnd,
          ProcessId = processId,
          Title = titleBuffer.ToString(),
          ClassName = className
        });
      }
      return true;
    }, IntPtr.Zero);
    return matches.ToArray();
  }
  public static bool Close(IntPtr hWnd) {
    return IsWindow(hWnd)
      && PostMessage(hWnd, 0x0010, IntPtr.Zero, IntPtr.Zero);
  }
}
"@
$ErrorActionPreference = 'Stop'
$expectedTitles = [string[]]@(
  (ConvertFrom-Json -InputObject $env:ONE_VERILOG_SAVE_DIALOG_TITLES) |
    ForEach-Object { [string]$_ }
)
$userData = $env:ONE_VERILOG_SAVE_DIALOG_USER_DATA.Replace('\', '/').TrimEnd('/')
$extensions = $env:ONE_VERILOG_SAVE_DIALOG_EXTENSIONS.Replace('\', '/').TrimEnd('/')
$timeoutMs = [int]$env:ONE_VERILOG_SAVE_DIALOG_TIMEOUT_MS

function Emit-Result {
  param(
    [string]$Status,
    [int]$CandidateCount,
    $Match = $null,
    [long]$CreationTicks = 0
  )
  $result = [ordered]@{
    status = $Status
    candidateCount = $CandidateCount
  }
  if ($null -ne $Match) {
    $result.processId = [uint32]$Match.ProcessId
    $result.hwnd = $Match.Handle.ToInt64()
    $result.title = $Match.Title
    $result.className = $Match.ClassName
    $result.creationTicks = $CreationTicks
  }
  ConvertTo-Json -InputObject $result -Compress
}

function Get-OwnedCodeProcesses {
  @(Get-CimInstance Win32_Process -Filter "Name = 'Code.exe'" | Where-Object {
    if ([string]::IsNullOrWhiteSpace($_.CommandLine)) { return $false }
    $userDataValues = @(
      [OneVerilogSaveDialog]::ArgumentValues($_.CommandLine, '--user-data-dir')
    )
    $extensionsValues = @(
      [OneVerilogSaveDialog]::ArgumentValues($_.CommandLine, '--extensions-dir')
    )
    $userDataValues.Count -eq 1 -and
    $extensionsValues.Count -eq 1 -and
    -not [string]::IsNullOrWhiteSpace($userDataValues[0]) -and
    -not [string]::IsNullOrWhiteSpace($extensionsValues[0]) -and
    [string]::Equals(
      $userDataValues[0].Replace('\', '/').TrimEnd('/'),
      $userData,
      [StringComparison]::OrdinalIgnoreCase
    ) -and
    [string]::Equals(
      $extensionsValues[0].Replace('\', '/').TrimEnd('/'),
      $extensions,
      [StringComparison]::OrdinalIgnoreCase
    )
  })
}

$deadline = [DateTime]::UtcNow.AddMilliseconds($timeoutMs)
while ([DateTime]::UtcNow -lt $deadline) {
  $ownedProcesses = @(Get-OwnedCodeProcesses)
  if ($ownedProcesses.Count -eq 0) {
    Start-Sleep -Milliseconds 100
    continue
  }
  $processIds = [UInt32[]]@(
    $ownedProcesses | ForEach-Object { [uint32]$_.ProcessId }
  )
  $matches = @(
    [OneVerilogSaveDialog]::FindOwned(
      [string[]]$expectedTitles,
      $processIds
    )
  )
  if ($matches.Count -gt 1) {
    Emit-Result -Status 'duplicate-owned-save-dialogs' -CandidateCount $matches.Count
    exit 0
  }
  if ($matches.Count -eq 0) {
    Start-Sleep -Milliseconds 100
    continue
  }

  $candidate = $matches[0]
  $owner = @($ownedProcesses | Where-Object {
    [uint32]$_.ProcessId -eq $candidate.ProcessId
  })
  if ($owner.Count -ne 1) {
    Emit-Result -Status 'owner-not-unique' -CandidateCount 1
    exit 0
  }
  $creationTicks = $owner[0].CreationDate.ToUniversalTime().Ticks
  $recheckedOwner = @(Get-OwnedCodeProcesses | Where-Object {
    [uint32]$_.ProcessId -eq $candidate.ProcessId
  })
  if (
    $recheckedOwner.Count -ne 1 -or
    $recheckedOwner[0].CreationDate.ToUniversalTime().Ticks -ne $creationTicks
  ) {
    Emit-Result -Status 'owner-changed-before-close' -CandidateCount 1
    exit 0
  }
  $recheckedWindow = @(
    [OneVerilogSaveDialog]::FindOwned(
      [string[]]$expectedTitles,
      [UInt32[]]@($candidate.ProcessId)
    )
  )
  if (
    $recheckedWindow.Count -ne 1 -or
    $recheckedWindow[0].Handle -ne $candidate.Handle -or
    $recheckedWindow[0].ProcessId -ne $candidate.ProcessId -or
    $recheckedWindow[0].ClassName -ne '#32770' -or
    $recheckedWindow[0].Title -ne $candidate.Title
  ) {
    Emit-Result -Status 'window-changed-before-close' -CandidateCount $recheckedWindow.Count
    exit 0
  }
  if ([OneVerilogSaveDialog]::Close($candidate.Handle)) {
    Emit-Result -Status 'closed' -CandidateCount 1 -Match $candidate -CreationTicks $creationTicks
    exit 0
  }
  Emit-Result -Status 'close-failed' -CandidateCount 1
  exit 0
}

$ownedProcesses = @(Get-OwnedCodeProcesses)
$processIds = [UInt32[]]@(
  $ownedProcesses | ForEach-Object { [uint32]$_.ProcessId }
)
$ownedDialogs = @(
  [OneVerilogSaveDialog]::FindOwnedDialogs($processIds)
)
if ($ownedDialogs.Count -eq 1) {
  $result = [ordered]@{
    status = 'owned-save-dialog-title-mismatch'
    candidateCount = 0
    observedOwnedTitle = $ownedDialogs[0].Title
    observedOwnedTitleCodePoints = @(
      [char[]]$ownedDialogs[0].Title | ForEach-Object { [int]$_ }
    )
    expectedTitleCodePoints = @(
      $expectedTitles | ForEach-Object {
        @([char[]][string]$_ | ForEach-Object { [int]$_ })
      }
    )
  }
  ConvertTo-Json -InputObject $result -Compress
  exit 0
}
Emit-Result -Status 'owned-save-dialog-not-found' -CandidateCount 0
exit 0
`;

function normalizeTitleValues(title) {
  const values = typeof title === "string" ? [title] : title;
  assert.ok(Array.isArray(values) && values.length > 0, "Save dialog title is required.");
  assert.equal(
    new Set(values).size,
    values.length,
    "Save dialog titles must be unique.",
  );
  for (const value of values) {
    assert.equal(typeof value, "string", "Save dialog titles must be strings.");
    assert.ok(value.trim(), "Save dialog titles cannot be empty.");
    assert.ok(
      SUPPORTED_TITLES.has(value),
      `Unsupported native Save Dialog title: ${value}`,
    );
  }
  return values;
}

function requireOwnedDirectory(value, label) {
  assert.equal(typeof value, "string", `${label} is required.`);
  const resolved = path.resolve(value);
  assert.ok(statSync(resolved).isDirectory(), `${label} must be a directory.`);
  return resolved;
}

async function cancelOwnedWindowsSaveDialog({
  title,
  userDataDir,
  extensionsDir,
  timeoutMs = 10_000,
}) {
  assert.equal(process.platform, "win32", "Native Save Dialog helper supports Windows only.");
  const titles = normalizeTitleValues(title);
  const ownedUserDataDir = requireOwnedDirectory(userDataDir, "userDataDir");
  const ownedExtensionsDir = requireOwnedDirectory(extensionsDir, "extensionsDir");
  assert.notEqual(
    ownedUserDataDir.toLowerCase(),
    ownedExtensionsDir.toLowerCase(),
    "Owned Save Dialog directories must be distinct.",
  );
  assert.ok(
    Number.isSafeInteger(timeoutMs) && timeoutMs > 0,
    "Save dialog timeout must be a positive integer.",
  );

  let execution;
  try {
    execution = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-STA", "-Command", cancelScript],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          ONE_VERILOG_SAVE_DIALOG_TITLES: JSON.stringify(titles),
          ONE_VERILOG_SAVE_DIALOG_USER_DATA: ownedUserDataDir,
          ONE_VERILOG_SAVE_DIALOG_EXTENSIONS: ownedExtensionsDir,
          ONE_VERILOG_SAVE_DIALOG_TIMEOUT_MS: String(timeoutMs),
        },
        maxBuffer: 64 * 1024,
        timeout: timeoutMs + 5_000,
        windowsHide: true,
      },
    );
  } catch (error) {
    throw new Error(
      `Owned native Save Dialog helper failed without closing an unverified window (code=${String(error?.code ?? "unknown")}, signal=${String(error?.signal ?? "none")}).`,
    );
  }

  let result;
  try {
    result = JSON.parse(String(execution.stdout).trim());
  } catch {
    throw new Error("Owned native Save Dialog helper returned invalid evidence.");
  }
  if (result?.status !== "closed") {
    const observedOwnedTitle =
      typeof result?.observedOwnedTitle === "string"
        ? `, observedOwnedTitle=${JSON.stringify(result.observedOwnedTitle)}`
        : "";
    const titleDiagnostics =
      result?.status === "owned-save-dialog-title-mismatch"
        ? `, observedCodePoints=${JSON.stringify(result.observedOwnedTitleCodePoints)}, expectedCodePoints=${JSON.stringify(result.expectedTitleCodePoints)}`
        : "";
    throw new Error(
      `Owned native Save Dialog was not closed (status=${String(result?.status ?? "unknown")}, candidates=${String(result?.candidateCount ?? "unknown")}${observedOwnedTitle}${titleDiagnostics}).`,
    );
  }
  return result;
}

module.exports = {
  SAVE_DIALOG_TITLES,
  cancelOwnedWindowsSaveDialog,
};
