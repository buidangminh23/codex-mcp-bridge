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
    $control = [PSCustomObject]@{ Selected = $item.selected; Current = [PSCustomObject]@{
      ControlType = [System.Windows.Automation.ControlType]::($item.type); Name = $item.name
      IsOffscreen = [bool]$item.offscreen; IsEnabled = -not $item.disabled } }
    $control | Add-Member ScriptMethod GetCurrentPattern { [PSCustomObject]@{ Current = [PSCustomObject]@{ IsSelected = [bool]$this.Selected } } }
    $control
  }
  [bool](Test-CodeMode @($controls))
}
ConvertTo-Json -Compress @($results)
`;

it("verifies Code mode on Windows with the sidebar open or collapsed", { skip: process.platform !== "win32" }, () => {
  const code = { type: "RadioButton", name: "Code", selected: true };
  const claude = { type: "RadioButton", name: "Claude" };
  const show = { type: "Button", name: "Show sidebar" };
  const hide = { type: "Button", name: "Hide sidebar" };
  const cases = [
    [[hide, claude, code], true],
    [[show], true],
    [[show, { ...claude, offscreen: true }, { ...code, offscreen: true }], true],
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
