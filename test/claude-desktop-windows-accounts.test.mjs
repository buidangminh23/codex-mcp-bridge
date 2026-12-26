import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { handshakeText, openClaudeDesktop } from "../src/claude-desktop-open.mjs";
import { windowsPowerShell } from "../src/platform.mjs";

const script = fileURLToPath(new URL("../src/claude-desktop-handshake.ps1", import.meta.url));
const nonce = "52bb6b69-23a9-4e4a-89a6-ef8ebcb0fbb0";
const projectCwd = "C:\\Projects\\Workspace One";
const msixBinary = "C:\\Program Files\\WindowsApps\\Claude_1.0.0.0_x64__pzs8sxrjxfjjc\\app\\Claude.exe";

const endToEndHarness = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$spec = $env:BRIDGE_TEST_SPEC | ConvertFrom-Json
$roaming = [Environment]::GetFolderPath('ApplicationData')
$local = [Environment]::GetFolderPath('LocalApplicationData')
$expand = {
  param([string]$text)
  if ($null -eq $text) { return $null }
  return $text.Replace('__ROAMING__', $roaming).Replace('__LOCAL__', $local).Replace('__BIN__', $spec.binary)
}
$forms = @()
$fakeProcesses = @()
$cmdByPid = @{}
$failCmdPids = @{}
try {
  foreach ($win in @($spec.windows)) {
    $form = New-Object System.Windows.Forms.Form
    $forms += $form
    $handle = $form.Handle
    $proc = [PSCustomObject]@{ Id = [int]$win.pid; MainWindowHandle = $handle; Path = (& $expand $win.path) }
    $proc | Add-Member ScriptMethod Refresh {}
    $fakeProcesses += $proc
    if ($win.cmdError) {
      $failCmdPids[[int]$win.pid] = $true
    } else {
      $cmdByPid[[int]$win.pid] = (& $expand $win.cmd)
    }
  }
  $launched = [System.Collections.ArrayList]::new()
  function Get-Process {
    param([string]$Name, [string]$ErrorAction)
    return $fakeProcesses
  }
  function Get-Item {
    param([string]$LiteralPath)
    if ($LiteralPath -ieq $spec.binary) {
      return [PSCustomObject]@{
        FullName = $LiteralPath
        VersionInfo = [PSCustomObject]@{ CompanyName = 'Anthropic'; ProductName = 'Claude' }
      }
    }
    return Microsoft.PowerShell.Management\\Get-Item -LiteralPath $LiteralPath
  }
  function Get-CimInstance {
    param([string]$ClassName, [string]$Filter, [string]$ErrorAction)
    if ($ClassName -eq 'Win32_Process' -and $Filter -match 'ProcessId\\s*=\\s*(\\d+)') {
      $targetPid = [int]$Matches[1]
      if ($failCmdPids.ContainsKey($targetPid)) { throw 'Access denied' }
      if ($cmdByPid.ContainsKey($targetPid)) {
        return [PSCustomObject]@{ ProcessId = $targetPid; CommandLine = $cmdByPid[$targetPid] }
      }
      return $null
    }
    return $null
  }
  function Get-AppxPackage { param([string]$Name) return @() }
  function Start-Process {
    param([string]$FilePath, $ArgumentList, [string]$WindowStyle, [string]$ErrorAction)
    [void]$launched.Add([PSCustomObject]@{ FilePath = $FilePath; ArgumentList = @($ArgumentList) })
  }
  $directory64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($spec.directory))
  $invokeArgs = @{
    Action = $spec.action
    Nonce = $spec.nonce
    Directory64 = $directory64
  }
  if ($spec.windowId) { $invokeArgs.WindowId = [long]$spec.windowId }
  elseif ($spec.windowIdFromPid) {
    $matchProc = @($fakeProcesses | Where-Object { $_.Id -eq [int]$spec.windowIdFromPid })
    if ($matchProc.Count -ne 1) { throw 'windowIdFromPid not found' }
    $invokeArgs.WindowId = $matchProc[0].MainWindowHandle.ToInt64()
  }
  if ($null -ne $spec.root) {
    $expandedRoot = & $expand $spec.root
    $invokeArgs.UserDataRoot64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($expandedRoot))
  }
  $stdout = & $env:BRIDGE_TEST_SCRIPT @invokeArgs
  $handles = @{}
  for ($i = 0; $i -lt $fakeProcesses.Count; $i++) {
    $handles[[string]$fakeProcesses[$i].Id] = $fakeProcesses[$i].MainWindowHandle.ToInt64()
  }
  @{
    result = ($stdout | ConvertFrom-Json)
    handles = $handles
    launched = @($launched)
    roaming = $roaming
    local = $local
  } | ConvertTo-Json -Depth 6 -Compress
} finally {
  foreach ($f in $forms) { $f.Dispose() }
}
`;

function runHandshake(spec) {
  const output = execFileSync(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", endToEndHarness], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 60000,
    env: { ...process.env, BRIDGE_TEST_SCRIPT: script, BRIDGE_TEST_SPEC: JSON.stringify(spec) },
  });
  return JSON.parse(output);
}

test("openClaudeDesktop passes UTF-8 base64 UserDataRoot64 on Windows for both Open and Submit and validates root", async () => {
  const calls = [];
  const root = "C:\\Users\\User Name\\AppData\\Local\\Packages\\Claude_pzs8sxrjxfjjc\\LocalCache\\Roaming\\Claude Acc 2";
  const run = async (file, args) => {
    calls.push({ file, args });
    const reply = calls.length === 1
      ? { status: "opened", reason: "new_code_draft_requested", windowId: 777 }
      : { status: "submitted", reason: "handshake_invoked", windowId: 777 };
    return { stdout: JSON.stringify(reply) + "\r\n" };
  };
  const result = await openClaudeDesktop({ cwd: projectCwd, nonce, root, verify: async () => {} }, { platform: "win32", run });
  assert.equal(result.status, "submitted");
  assert.equal(calls.length, 2);
  const encodedRoot = Buffer.from(root, "utf8").toString("base64");
  for (const call of calls) {
    const idx = call.args.indexOf("-UserDataRoot64");
    assert.ok(idx > 0);
    assert.equal(call.args[idx + 1], encodedRoot);
  }
  await assert.rejects(
    openClaudeDesktop({ cwd: projectCwd, nonce, root: "relative\\Claude-Acc2", verify: async () => {} }, { platform: "win32", run }),
    /data directory/
  );
  await assert.rejects(
    openClaudeDesktop({ cwd: projectCwd, nonce, root: root + "\nnext", verify: async () => {} }, { platform: "win32", run }),
    /data directory/
  );
});

test("openClaudeDesktop propagates account_window_closed and app_ambiguous on Windows without submitting", async () => {
  for (const reason of ["account_window_closed", "app_ambiguous"]) {
    const calls = [];
    const run = async (file, args) => {
      calls.push({ file, args });
      return { stdout: JSON.stringify({ status: "blocked", reason, windowId: 0 }) + "\r\n" };
    };
    const root = "C:\\Users\\User Name\\AppData\\Roaming\\Claude-Acc2";
    const result = await openClaudeDesktop({ cwd: projectCwd, nonce, root, verify: async () => {} }, { platform: "win32", run });
    assert.deepEqual(result, { status: "blocked", reason, windowId: 0 });
    assert.equal(calls.length, 1);
  }
});

test("PowerShell helper parses cleanly in Windows PowerShell 5.1", { skip: process.platform !== "win32" }, () => {
  const check = `
$errors = $null
[void][Management.Automation.Language.Parser]::ParseFile($env:BRIDGE_TEST_SCRIPT, [ref]$null, [ref]$errors)
ConvertTo-Json -Compress @($errors | ForEach-Object { $_.Message })
`;
  const output = execFileSync(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", check], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 30000,
    env: { ...process.env, BRIDGE_TEST_SCRIPT: script },
  });
  assert.deepEqual(JSON.parse(output), []);
});

test("PowerShell path, command-line, and launch helpers cover MSIX aliases, quoting, and malformed arguments", { skip: process.platform !== "win32" }, () => {
  const probe = `
$ErrorActionPreference = 'Stop'
$ast = [Management.Automation.Language.Parser]::ParseFile($env:BRIDGE_TEST_SCRIPT, [ref]$null, [ref]$null)
$ast.FindAll({ $args[0] -is [Management.Automation.Language.FunctionDefinitionAst] }, $false) | ForEach-Object { Invoke-Expression $_.Extent.Text }
$roaming = 'C:\\Users\\First Last\\AppData\\Roaming'
$local = 'C:\\Users\\First Last\\AppData\\Local'
$bin = 'C:\\Program Files\\WindowsApps\\Claude_20.1.0.0_x64__pzs8sxrjxfjjc\\app\\Claude.exe'
$url = 'claude://code/new?q=test&folder=C%3A%5CProjects'
$aliasResult = & {
  function Test-ClaudeDesktopAlias([string]$AliasPath, [string]$TargetPath) { return $true }
  Get-ClaudeLaunchRequest $bin 'C:\\Users\\First Last\\AppData\\Roaming\\Claude Acc 2' $url $local
}
$fallbackResult = & {
  function Test-ClaudeDesktopAlias([string]$AliasPath, [string]$TargetPath) { return $false }
  Get-ClaudeLaunchRequest $bin 'C:\\Users\\First Last\\AppData\\Roaming\\Claude Acc 2' $url $local
}
$primaryResult = Get-ClaudeLaunchRequest $bin $null $url $local
$roundTrip = @(Split-WindowsCommandLine ('"' + $bin + '" ' + ($fallbackResult.ArgumentList -join ' ')))
@{
  primaryKeys = @(
    (Get-CanonicalDataRootKey '' $roaming $local),
    (Get-CanonicalDataRootKey 'C:\\Users\\First Last\\AppData\\Roaming\\Claude' $roaming $local),
    (Get-CanonicalDataRootKey 'C:\\Users\\First Last\\AppData\\Local\\Claude-Data\\claude_pzs8sxrjxfjjc' $roaming $local),
    (Get-CanonicalDataRootKey 'C:\\Users\\First Last\\AppData\\Local\\Packages\\Claude_pzs8sxrjxfjjc\\LocalCache\\Roaming\\Claude' $roaming $local)
  )
  msixAcc2Equiv = (
    (Get-CanonicalDataRootKey 'C:\\Users\\First Last\\AppData\\Local\\Packages\\Claude_pzs8sxrjxfjjc\\LocalCache\\Roaming\\Claude Acc 2' $roaming $local) -ceq
    (Get-CanonicalDataRootKey 'C:\\Users\\First Last\\AppData\\Roaming\\Claude Acc 2\\' $roaming $local)
  )
  afterDashDash = (Get-ProcessUserDataDir '"C:\\app\\Claude.exe" -- --user-data-dir=C:\\Fake')
  bareFlag = (Get-ProcessUserDataDir '"C:\\app\\Claude.exe" --user-data-dir C:\\Data\\Acc2')
  relativeFlag = (Get-ProcessUserDataDir '"C:\\app\\Claude.exe" --user-data-dir=relative\\path')
  emptyFlag = (Get-ProcessUserDataDir '"C:\\app\\Claude.exe" --user-data-dir=')
  conflictingFlags = (Get-ProcessUserDataDir '"C:\\app\\Claude.exe" --user-data-dir=C:\\A --user-data-dir=C:\\B')
  aliasPath = $aliasResult.FilePath
  fallbackPath = $fallbackResult.FilePath
  primaryPath = $primaryResult.FilePath
  primaryArgs = $primaryResult.ArgumentList
  roundTrip = $roundTrip
} | ConvertTo-Json -Depth 5 -Compress
`;
  const output = execFileSync(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", probe], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 30000,
    env: { ...process.env, BRIDGE_TEST_SCRIPT: script },
  });
  const data = JSON.parse(output);
  assert.deepEqual(data.primaryKeys, ["PRIMARY", "PRIMARY", "PRIMARY", "PRIMARY"]);
  assert.equal(data.msixAcc2Equiv, true);
  assert.deepEqual(data.afterDashDash, { ok: true, userDataDir: null });
  assert.equal(data.bareFlag.ok, false);
  assert.equal(data.relativeFlag.ok, false);
  assert.equal(data.emptyFlag.ok, false);
  assert.equal(data.conflictingFlags.ok, false);
  assert.equal(data.aliasPath, "C:\\Users\\First Last\\AppData\\Local\\Microsoft\\WindowsApps\\claude-desktop.exe");
  assert.equal(data.fallbackPath, "C:\\Program Files\\WindowsApps\\Claude_20.1.0.0_x64__pzs8sxrjxfjjc\\app\\Claude.exe");
  assert.equal(data.primaryPath, "C:\\Program Files\\WindowsApps\\Claude_20.1.0.0_x64__pzs8sxrjxfjjc\\app\\Claude.exe");
  assert.equal(data.primaryArgs, "claude://code/new?q=test&folder=C%3A%5CProjects");
  assert.deepEqual(data.roundTrip, [
    "C:\\Program Files\\WindowsApps\\Claude_20.1.0.0_x64__pzs8sxrjxfjjc\\app\\Claude.exe",
    "--user-data-dir=C:\\Users\\First Last\\AppData\\Roaming\\Claude Acc 2",
    "claude://code/new?q=test&folder=C%3A%5CProjects",
  ]);
});

test("Windows helper selects the matching window for each account when two Claude Desktop windows are open", { skip: process.platform !== "win32" }, (t) => {
  const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "claude-win-two-")));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const windows = [
    { pid: 1001, path: "__BIN__", cmd: '"__BIN__" ' },
    { pid: 2002, path: "__BIN__", cmd: '"__LOCAL__\\Microsoft\\WindowsApps\\claude-desktop.exe" "--user-data-dir=__ROAMING__\\Claude-Acc2"' },
  ];
  const expectedUrl = "claude://code/new?q=" + encodeURIComponent(handshakeText(nonce)) + "&folder=" + encodeURIComponent(directory);

  const missingRootTwoWindows = runHandshake({ action: "Open", nonce, directory, binary: msixBinary, windows, root: null });
  assert.deepEqual(missingRootTwoWindows.result, { status: "blocked", reason: "desktop_window_unavailable", windowId: 0, trustConfirmed: false });
  assert.equal(missingRootTwoWindows.launched.length, 0);

  for (const primaryRoot of ["__LOCAL__\\Claude-Data\\claude_pzs8sxrjxfjjc", "__LOCAL__\\Packages\\Claude_pzs8sxrjxfjjc\\LocalCache\\Roaming\\Claude", "__ROAMING__\\Claude"]) {
    const primary = runHandshake({ action: "Open", nonce, directory, binary: msixBinary, windows, root: primaryRoot });
    assert.equal(primary.result.status, "opened");
    assert.equal(primary.result.windowId, primary.handles["1001"]);
    assert.equal(primary.launched.length, 1);
    assert.equal(primary.launched[0].FilePath, msixBinary);
    assert.deepEqual(primary.launched[0].ArgumentList, [expectedUrl]);
  }

  for (const acc2Root of ["__LOCAL__\\Packages\\Claude_pzs8sxrjxfjjc\\LocalCache\\Roaming\\Claude-Acc2", "__ROAMING__\\Claude-Acc2"]) {
    const second = runHandshake({ action: "Open", nonce, directory, binary: msixBinary, windows, root: acc2Root });
    assert.equal(second.result.status, "opened");
    assert.equal(second.result.windowId, second.handles["2002"]);
    assert.equal(second.launched.length, 1);
    assert.equal(second.launched[0].FilePath, msixBinary);
    assert.deepEqual(second.launched[0].ArgumentList, [
      '"--user-data-dir=' + path.win32.join(second.roaming, "Claude-Acc2") + '"',
      '"' + expectedUrl + '"',
    ]);
  }

  const submitPrimaryWithAcc2Window = runHandshake({
    action: "Submit", nonce, directory, binary: msixBinary, windows,
    root: "__LOCAL__\\Claude-Data\\claude_pzs8sxrjxfjjc",
    windowIdFromPid: 2002,
  });
  assert.equal(submitPrimaryWithAcc2Window.result.status, "blocked");
  assert.equal(submitPrimaryWithAcc2Window.result.reason, "desktop_window_changed");
  assert.equal(submitPrimaryWithAcc2Window.result.trustConfirmed, false);
  assert.equal(submitPrimaryWithAcc2Window.launched.length, 0);

  const submitAcc2WithPrimaryWindow = runHandshake({
    action: "Submit", nonce, directory, binary: msixBinary, windows,
    root: "__LOCAL__\\Packages\\Claude_pzs8sxrjxfjjc\\LocalCache\\Roaming\\Claude-Acc2",
    windowIdFromPid: 1001,
  });
  assert.equal(submitAcc2WithPrimaryWindow.result.status, "blocked");
  assert.equal(submitAcc2WithPrimaryWindow.result.reason, "desktop_window_changed");
  assert.equal(submitAcc2WithPrimaryWindow.result.trustConfirmed, false);
  assert.equal(submitAcc2WithPrimaryWindow.launched.length, 0);
});

test("Windows helper handles one window, closed account window, ambiguous windows, unreadable command lines, and paths with spaces", { skip: process.platform !== "win32" }, (t) => {
  const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "claude-win-edge-")));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const expectedUrl = "claude://code/new?q=" + encodeURIComponent(handshakeText(nonce)) + "&folder=" + encodeURIComponent(directory);

  const singlePrimary = runHandshake({
    action: "Open", nonce, directory, binary: msixBinary,
    windows: [{ pid: 1001, path: "__BIN__", cmd: '"__BIN__"' }],
    root: "__LOCAL__\\Claude-Data\\claude_pzs8sxrjxfjjc",
  });
  assert.equal(singlePrimary.result.status, "opened");
  assert.equal(singlePrimary.result.windowId, singlePrimary.handles["1001"]);
  assert.equal(singlePrimary.launched.length, 1);

  const singleAcc2WithoutRoot = runHandshake({
    action: "Open", nonce, directory, binary: msixBinary,
    windows: [{ pid: 2002, path: "__BIN__", cmd: '"__LOCAL__\\Microsoft\\WindowsApps\\claude-desktop.exe" "--user-data-dir=__ROAMING__\\Claude-Acc2"' }],
    root: null,
  });
  assert.equal(singleAcc2WithoutRoot.result.status, "opened");
  assert.equal(singleAcc2WithoutRoot.result.windowId, singleAcc2WithoutRoot.handles["2002"]);
  assert.equal(singleAcc2WithoutRoot.launched.length, 1);
  assert.deepEqual(singleAcc2WithoutRoot.launched[0].ArgumentList, [
    '"--user-data-dir=' + path.win32.join(singleAcc2WithoutRoot.roaming, "Claude-Acc2") + '"',
    '"' + expectedUrl + '"',
  ]);

  const acc2ClosedWithPrimaryOpen = runHandshake({
    action: "Open", nonce, directory, binary: msixBinary,
    windows: [{ pid: 1001, path: "__BIN__", cmd: '"__BIN__"' }],
    root: "__LOCAL__\\Packages\\Claude_pzs8sxrjxfjjc\\LocalCache\\Roaming\\Claude-Acc2",
  });
  assert.deepEqual(acc2ClosedWithPrimaryOpen.result, { status: "blocked", reason: "account_window_closed", windowId: 0, trustConfirmed: false });
  assert.equal(acc2ClosedWithPrimaryOpen.launched.length, 0);

  const acc2ClosedWithNoWindows = runHandshake({
    action: "Open", nonce, directory, binary: msixBinary,
    windows: [],
    root: "__ROAMING__\\Claude-Acc2",
  });
  assert.deepEqual(acc2ClosedWithNoWindows.result, { status: "blocked", reason: "account_window_closed", windowId: 0, trustConfirmed: false });
  assert.equal(acc2ClosedWithNoWindows.launched.length, 0);

  const primaryClosedWithAcc2Open = runHandshake({
    action: "Open", nonce, directory, binary: msixBinary,
    windows: [{ pid: 2002, path: "__BIN__", cmd: '"__BIN__" "--user-data-dir=__ROAMING__\\Claude-Acc2"' }],
    root: "__LOCAL__\\Claude-Data\\claude_pzs8sxrjxfjjc",
  });
  assert.deepEqual(primaryClosedWithAcc2Open.result, { status: "blocked", reason: "account_window_closed", windowId: 0, trustConfirmed: false });
  assert.equal(primaryClosedWithAcc2Open.launched.length, 0);

  const ambiguousPrimary = runHandshake({
    action: "Open", nonce, directory, binary: msixBinary,
    windows: [
      { pid: 1001, path: "__BIN__", cmd: '"__BIN__"' },
      { pid: 1002, path: "__BIN__", cmd: '"__BIN__" --user-data-dir="__ROAMING__\\Claude"' },
    ],
    root: "__LOCAL__\\Claude-Data\\claude_pzs8sxrjxfjjc",
  });
  assert.deepEqual(ambiguousPrimary.result, { status: "blocked", reason: "app_ambiguous", windowId: 0, trustConfirmed: false });
  assert.equal(ambiguousPrimary.launched.length, 0);

  const ambiguousSecondary = runHandshake({
    action: "Open", nonce, directory, binary: msixBinary,
    windows: [
      { pid: 2001, path: "__BIN__", cmd: '"__BIN__" "--user-data-dir=__ROAMING__\\Claude-Acc2"' },
      { pid: 2002, path: "__BIN__", cmd: '"__BIN__" "--user-data-dir=__LOCAL__\\Packages\\Claude_pzs8sxrjxfjjc\\LocalCache\\Roaming\\Claude-Acc2"' },
    ],
    root: "__ROAMING__\\Claude-Acc2",
  });
  assert.deepEqual(ambiguousSecondary.result, { status: "blocked", reason: "app_ambiguous", windowId: 0, trustConfirmed: false });
  assert.equal(ambiguousSecondary.launched.length, 0);

  for (const unreadable of [
    [{ pid: 1001, path: "__BIN__", cmd: null }],
    [{ pid: 1001, path: "__BIN__", cmdError: true }],
    [
      { pid: 1001, path: "__BIN__", cmd: '"__BIN__"' },
      { pid: 2002, path: "__BIN__", cmd: null },
    ],
    [
      { pid: 1001, path: "__BIN__", cmd: '"__BIN__"' },
      { pid: 2002, path: "__BIN__", cmdError: true },
    ],
  ]) {
    const blocked = runHandshake({
      action: "Open", nonce, directory, binary: msixBinary,
      windows: unreadable,
      root: "__LOCAL__\\Claude-Data\\claude_pzs8sxrjxfjjc",
    });
    assert.deepEqual(blocked.result, { status: "blocked", reason: "app_ambiguous", windowId: 0, trustConfirmed: false });
    assert.equal(blocked.launched.length, 0);
  }

  const spacedDir = "D:\\My Profiles\\Claude Account Two";
  const withSpaces = runHandshake({
    action: "Open", nonce, directory, binary: msixBinary,
    windows: [
      { pid: 1001, path: "__BIN__", cmd: '"__BIN__"' },
      { pid: 2002, path: "__BIN__", cmd: '"__BIN__" --user-data-dir="' + spacedDir + '" --lang=en' },
    ],
    root: spacedDir,
  });
  assert.equal(withSpaces.result.status, "opened");
  assert.equal(withSpaces.result.windowId, withSpaces.handles["2002"]);
  assert.equal(withSpaces.launched.length, 1);
  assert.deepEqual(withSpaces.launched[0].ArgumentList, [
    '"--user-data-dir=' + spacedDir + '"',
    '"' + expectedUrl + '"',
  ]);
});
