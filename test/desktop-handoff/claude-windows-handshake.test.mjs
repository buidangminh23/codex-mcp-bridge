import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { windowsPowerShell } from "../../src/platform.mjs";

const script = fileURLToPath(new URL("../../src/claude-desktop-handshake.ps1", import.meta.url));
const probe = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$ast = [Management.Automation.Language.Parser]::ParseFile($env:BRIDGE_TEST_SCRIPT, [ref]$null, [ref]$null)
$ast.FindAll({ $args[0] -is [Management.Automation.Language.FunctionDefinitionAst] }, $false) | ForEach-Object { Invoke-Expression $_.Extent.Text }
$cases = $env:BRIDGE_TEST_CASES | ConvertFrom-Json
$results = foreach ($case in $cases) {
  $controls = foreach ($item in $case.controls) {
    $rect = if ($null -ne $item.width -and $null -ne $item.height) {
      [PSCustomObject]@{ Width = [double]$item.width; Height = [double]$item.height }
    } else { $null }
    $control = [PSCustomObject]@{ Selected = $item.selected; Unreadable = [bool]$item.unreadable; Current = [PSCustomObject]@{
      ControlType = [System.Windows.Automation.ControlType]::($item.type); Name = $item.name
      IsOffscreen = [bool]$item.offscreen; IsEnabled = -not $item.disabled; BoundingRectangle = $rect } }
    $control | Add-Member ScriptMethod GetCurrentPattern { if ($this.Unreadable) { throw 'pattern unavailable' }; [PSCustomObject]@{ Current = [PSCustomObject]@{ IsSelected = [bool]$this.Selected } } }
    $control
  }
  if ($case.localCheck) {
    $leaf = 'codex-mcp-bridge'
    [bool](Test-LocalDraft @($controls))
  } else {
    [bool](Test-CodeMode @($controls))
  }
}
ConvertTo-Json -Compress @($results)
`;

it("verifies Code mode and Local environment on Windows with the sidebar open or collapsed", { skip: process.platform !== "win32" }, () => {
  const code = { type: "RadioButton", name: "Code", selected: true };
  const claude = { type: "RadioButton", name: "Claude" };
  const show = { type: "Button", name: "Show sidebar" };
  const hide = { type: "Button", name: "Hide sidebar" };
  const cases = [
    [[hide, claude, code], true],
    [[show], true],
    [[show, { ...claude, offscreen: true }, { ...code, offscreen: true }], true],
    [[show, { ...claude, offscreen: true, selected: true }, { ...code, offscreen: true, selected: false }], false],
    [[show, { ...claude, offscreen: true, width: 80, height: 20, selected: true }], false],
    [[hide, code, { ...claude, offscreen: true, selected: true }], false],
    [[show, { ...claude, offscreen: true, width: 80, height: 20, unreadable: true }, { ...code, offscreen: true, width: 80, height: 20, unreadable: true }], true],
    [[show, { ...claude, width: 0, height: 0 }, { ...code, width: 0, height: 0 }], true],
    [[show, { ...claude, width: 0, height: 20, unreadable: true }, { ...code, width: 0, height: 20, unreadable: true }], true],
    [[show, { ...claude, width: 0, height: 20, selected: true }, { ...code, width: 0, height: 20, selected: false }], false],
    [[show, { ...claude, width: 0, height: 20 }, { ...code, width: 0, height: 20, selected: false }], false],
    [[show, { ...claude, width: 0, height: 20, selected: true }, { ...code, width: 0, height: 20, unreadable: true }], false],
    [[{ type: "Button", name: "Open sidebar" }], true],
    [[{ type: "Button", name: "Show sidebar (Ctrl+B)" }], true],
    [[hide, { ...claude, selected: true }, { ...code, selected: false }], false],
    [[hide, claude, code, code], false],
    [[show, claude], false],
    [[show, show], false],
    [[show, hide], false],
    [[{ ...show, disabled: true }], false],
    [[{ ...show, offscreen: true }], false],
    [[{ type: "Button", name: "Other" }], false],
  ];
  const output = execFileSync(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", probe], {
    encoding: "utf8", windowsHide: true, timeout: 60000,
    env: { ...process.env, BRIDGE_TEST_SCRIPT: script, BRIDGE_TEST_CASES: JSON.stringify(cases.map(([controls]) => ({ controls }))) },
  });
  assert.deepEqual(JSON.parse(output), cases.map(([, expected]) => expected));

  const localCases = [
    [[{ type: "Button", name: "Environment: Local" }, { type: "Button", name: "Folder: codex-mcp-bridge" }], true],
    [[{ type: "Button", name: "Runs on: Local" }, { type: "Button", name: "Folder: codex-mcp-bridge" }], true],
    [[{ type: "Button", name: "Environment: Cloud" }, { type: "Button", name: "Folder: codex-mcp-bridge" }], false],
    [[{ type: "Button", name: "Environment: Local" }, { type: "Button", name: "Runs on: Local" }, { type: "Button", name: "Folder: codex-mcp-bridge" }], false],
  ];
  const localOutput = execFileSync(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", probe], {
    encoding: "utf8", windowsHide: true, timeout: 60000,
    env: { ...process.env, BRIDGE_TEST_SCRIPT: script, BRIDGE_TEST_CASES: JSON.stringify(localCases.map(([controls]) => ({ controls, localCheck: true }))) },
  });
  assert.deepEqual(JSON.parse(localOutput), localCases.map(([, expected]) => expected));
});

const goneProbe = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$ast = [Management.Automation.Language.Parser]::ParseFile($env:BRIDGE_TEST_SCRIPT, [ref]$null, [ref]$null)
$ast.FindAll({ $args[0] -is [Management.Automation.Language.FunctionDefinitionAst] }, $false) | ForEach-Object { Invoke-Expression $_.Extent.Text }
$gone = [System.Windows.Automation.ElementNotAvailableException]::new('gone')
$method = [PSCustomObject]@{} | Add-Member -PassThru ScriptMethod Read { throw $gone }
$results = foreach ($read in @({ $method.Read() }, { throw $gone }, { throw 'other' }, { [IO.File]::ReadAllText('') })) {
  try { & $read; $false } catch { [bool](Test-ElementGone $_.Exception) }
}
ConvertTo-Json -Compress @($results)
`;

it("reads the screen again only when an element disappeared", { skip: process.platform !== "win32" }, () => {
  const output = execFileSync(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", goneProbe], {
    encoding: "utf8", windowsHide: true, timeout: 60000, env: { ...process.env, BRIDGE_TEST_SCRIPT: script },
  });
  assert.deepEqual(JSON.parse(output), [true, true, false, false]);
});

const installProbe = `
$ErrorActionPreference = 'Stop'
function Get-Process { }
function Start-Process { throw 'nothing may be started' }
function Get-AppxPackage {
  if ($env:BRIDGE_TEST_PACKAGE) { [PSCustomObject]@{ PublisherId = 'pzs8sxrjxfjjc'; Status = 'Ok'; InstallLocation = $env:BRIDGE_TEST_PACKAGE } }
}
$directory64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($env:BRIDGE_TEST_DIRECTORY))
& $env:BRIDGE_TEST_SCRIPT -Action Open -Nonce '11111111-1111-4111-8111-111111111111' -Directory64 $directory64
`;

it("reports why an installed Claude Desktop cannot be started", { skip: process.platform !== "win32" }, () => {
  const directory = fileURLToPath(new URL(".", import.meta.url)).replace(/^[A-Z]/, (drive) => drive.toLowerCase()).replace(/\\$/, "");
  for (const [install, reason] of [["", "desktop_install_unavailable"], [directory, "desktop_install_unverified"]]) {
    const output = execFileSync(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", installProbe], {
      encoding: "utf8", windowsHide: true, timeout: 60000,
      env: { ...process.env, BRIDGE_TEST_SCRIPT: script, BRIDGE_TEST_DIRECTORY: directory, BRIDGE_TEST_PACKAGE: install },
    });
    assert.deepEqual(JSON.parse(output), { status: "blocked", reason, windowId: 0, trustConfirmed: false });
  }
});

const retryProbe = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$ast = [Management.Automation.Language.Parser]::ParseFile($env:BRIDGE_TEST_SCRIPT, [ref]$null, [ref]$null)
$loops = @($ast.FindAll({ $args[0] -is [Management.Automation.Language.WhileStatementAst] -and $args[0].Extent.Text.Contains('Test-LocalDraft') }, $true))
if ($loops.Count -ne 1) { throw 'verification loop not found' }
$walkerSource = '[System.Windows.Automation.TreeWalker]::ControlViewWalker'
if (-not $loops[0].Extent.Text.Contains($walkerSource)) { throw 'tree walker not found' }
$loop = [ScriptBlock]::Create($loops[0].Extent.Text.Replace($walkerSource, '$stubWalker'))
$stubWalker = [PSCustomObject]@{} | Add-Member -PassThru ScriptMethod GetParent { [PSCustomObject]@{ Current = [PSCustomObject]@{ ClassName = 'dframe-pane-primary' } } }
$send = [PSCustomObject]@{} | Add-Member -PassThru ScriptMethod GetCurrentPattern { 'invoke' }
function Test-ElementGone { $false }
function Get-Controls { 'control' }
function Get-BlockingDialogs { }
function Get-MatchingDraft { 'draft' }
function Get-VisibleButtons { $send }
function Complete-Handshake($Status, $Reason) { throw ($Status + ':' + $Reason) }
function Select-LocalFolder { $state.folder++; [string]$case.folderProblem }
function Close-FolderPanel { $state.closed = $true }
function Test-CodeMode { $state.code++; $state.code -ge $case.codeReadyAt }
function Test-LocalDraft { $state.local++; $state.local -ge $case.localReadyAt }
$Action = 'Inspect'
$results = foreach ($case in ($env:BRIDGE_TEST_CASES | ConvertFrom-Json)) {
  $state = @{ code = 0; local = 0; folder = 0; closed = $false }
  $folderChosen = $false
  $deadline = [DateTime]::UtcNow.AddMilliseconds($case.limit)
  $outcome = try { . $loop } catch { $_.Exception.Message }
  [PSCustomObject]@{ outcome = $outcome; retried = ($state.code -gt 1); folder = $state.folder; closed = $state.closed }
}
ConvertTo-Json -Compress @($results)
`;

it("waits for Code mode and the local folder until the deadline before blocking", { skip: process.platform !== "win32" }, () => {
  const never = 1000000;
  const cases = [
    [{ codeReadyAt: 3, localReadyAt: 1, limit: 30000 }, "ready:handshake_verified"],
    [{ codeReadyAt: 1, localReadyAt: 3, limit: 30000 }, "ready:handshake_verified"],
    [{ codeReadyAt: never, localReadyAt: 1, limit: 1000 }, "blocked:code_mode_unverified"],
    [{ codeReadyAt: 1, localReadyAt: never, limit: 1000 }, "blocked:local_folder_unverified"],
    [{ codeReadyAt: 1, localReadyAt: 1, limit: 30000, folderProblem: "folder_panel_unavailable" }, "blocked:folder_panel_unavailable"],
  ];
  const output = execFileSync(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", retryProbe], {
    encoding: "utf8", windowsHide: true, timeout: 90000,
    env: { ...process.env, BRIDGE_TEST_SCRIPT: script, BRIDGE_TEST_CASES: JSON.stringify(cases.map(([item]) => item)) },
  });
  assert.deepEqual(JSON.parse(output), cases.map(([item, outcome]) => ({ outcome, retried: !item.folderProblem, folder: 1, closed: Boolean(item.folderProblem) })));
});
