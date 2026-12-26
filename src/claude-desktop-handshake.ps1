param(
    [Parameter(Mandatory = $true)][ValidateSet('Open', 'Submit', 'Inspect')][string]$Action,
    [Parameter(Mandatory = $true)][ValidatePattern('^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')][string]$Nonce,
    [Parameter(Mandatory = $true)][string]$Directory64,
    [string]$UserDataRoot64 = '',
    [string]$PromptFile64 = '',
    [long]$WindowId = 0,
    [switch]$TrustWorkspace,
    [switch]$ResumeDraft
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$invoked = $false
$confirmed = $false
$handle = 0

function Complete-Handshake([string]$Status, [string]$Reason) {
    @{ status = $Status; reason = $Reason; windowId = $handle; trustConfirmed = $confirmed } | ConvertTo-Json -Compress
    exit 0
}

function Test-ClaudeDesktop($Candidate) {
    try {
        $file = Get-Item -LiteralPath $Candidate.Path
        if ($file.VersionInfo.CompanyName -ne 'Anthropic' -or $file.VersionInfo.ProductName -ne 'Claude') { return $false }
        if ($file.FullName -match '^[A-Z]:\\Program Files\\WindowsApps\\Claude_[0-9.]+_(?:x64|arm64)__pzs8sxrjxfjjc\\app\\Claude\.exe$') { return $true }
        $local = [Environment]::GetFolderPath('LocalApplicationData')
        $prefix = [Regex]::Escape((Join-Path $local 'AnthropicClaude'))
        return ($file.FullName -match ('^' + $prefix + '\\app-\d+(?:\.\d+)+\\claude\.exe$'))
    } catch { return $false }
}

function Get-DesktopWindows {
    Get-Process -Name Claude -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and (Test-ClaudeDesktop $_) }
}

function Normalize-WindowsPath([string]$Value) {
    if ([string]::IsNullOrWhiteSpace($Value) -or $Value -match '[\x00-\x1f]') { return $null }
    $trimmed = $Value.Trim()
    if ($trimmed -notmatch '^[a-zA-Z]:[\\/]') { return $null }
    try { $full = [IO.Path]::GetFullPath($trimmed) } catch { return $null }
    if ($full.Length -gt 3) { $full = $full.TrimEnd('\') }
    return $full
}

function Get-CanonicalDataRootKey([string]$Path, [string]$Roaming, [string]$Local) {
    if ([string]::IsNullOrEmpty($Path)) { return 'PRIMARY' }
    $normalized = Normalize-WindowsPath $Path
    if ($null -eq $normalized) { return $null }
    $roamingNorm = Normalize-WindowsPath $Roaming
    $localNorm = Normalize-WindowsPath $Local
    $lower = $normalized.ToLowerInvariant()
    if ($null -ne $roamingNorm) {
        $primaryRoaming = (Join-Path $roamingNorm 'Claude').ToLowerInvariant()
        if ($lower -eq $primaryRoaming) { return 'PRIMARY' }
    }
    if ($null -ne $localNorm) {
        $localEsc = [Regex]::Escape($localNorm)
        if ($normalized -imatch ('^' + $localEsc + '\\Claude-Data\\Claude_[a-z0-9._-]+$')) { return 'PRIMARY' }
        if ($normalized -imatch ('^' + $localEsc + '\\Packages\\Claude_[a-z0-9._-]+\\LocalCache\\Roaming\\(.+)$')) {
            $rel = $Matches[1].TrimEnd('\')
            if ($rel -ieq 'Claude') { return 'PRIMARY' }
            if ($null -ne $roamingNorm) { return (Join-Path $roamingNorm $rel).ToLowerInvariant() }
        }
        if ($normalized -imatch ('^' + $localEsc + '\\Packages\\Claude_[a-z0-9._-]+\\LocalCache\\Local\\(.+)$')) {
            $rel = $Matches[1].TrimEnd('\')
            return (Join-Path $localNorm $rel).ToLowerInvariant()
        }
    }
    return $lower
}

function Split-WindowsCommandLine([string]$CommandLine) {
    $args = New-Object 'System.Collections.Generic.List[string]'
    if ([string]::IsNullOrWhiteSpace($CommandLine)) { return @() }
    $len = $CommandLine.Length
    $i = 0
    while ($i -lt $len) {
        while ($i -lt $len -and ($CommandLine[$i] -eq ' ' -or $CommandLine[$i] -eq "`t")) { $i++ }
        if ($i -ge $len) { break }
        $sb = New-Object System.Text.StringBuilder
        $inQuotes = $false
        while ($i -lt $len) {
            $c = $CommandLine[$i]
            if (-not $inQuotes -and ($c -eq ' ' -or $c -eq "`t")) { break }
            if ($c -eq '\') {
                $bs = 0
                while ($i -lt $len -and $CommandLine[$i] -eq '\') { $bs++; $i++ }
                if ($i -lt $len -and $CommandLine[$i] -eq '"') {
                    if ($bs -gt 1) { [void]$sb.Append('\', [int][Math]::Floor($bs / 2)) }
                    if (($bs % 2) -eq 1) { [void]$sb.Append('"'); $i++ }
                    else { $inQuotes = -not $inQuotes; $i++ }
                } else {
                    [void]$sb.Append('\', $bs)
                }
            } elseif ($c -eq '"') {
                if ($inQuotes -and ($i + 1) -lt $len -and $CommandLine[$i + 1] -eq '"') {
                    [void]$sb.Append('"')
                    $i += 2
                } else {
                    $inQuotes = -not $inQuotes
                    $i++
                }
            } else {
                [void]$sb.Append($c)
                $i++
            }
        }
        $args.Add($sb.ToString())
    }
    return @($args.ToArray())
}

function Get-ProcessCommandLine([int]$ProcessId) {
    try {
        $procs = @(Get-CimInstance -ClassName Win32_Process -Filter ('ProcessId = ' + $ProcessId) -ErrorAction Stop)
        if ($procs.Count -ne 1 -or $null -eq $procs[0] -or [string]::IsNullOrWhiteSpace($procs[0].CommandLine)) { return $null }
        return [string]$procs[0].CommandLine
    } catch { return $null }
}

function Get-ProcessUserDataDir([string]$CommandLine) {
    if ([string]::IsNullOrWhiteSpace($CommandLine)) { return @{ ok = $false; userDataDir = $null } }
    $argv = @(Split-WindowsCommandLine $CommandLine)
    if ($argv.Count -lt 1 -or [string]::IsNullOrWhiteSpace($argv[0])) { return @{ ok = $false; userDataDir = $null } }
    $found = $null
    for ($i = 1; $i -lt $argv.Count; $i++) {
        $arg = $argv[$i]
        if ($arg -eq '--') { break }
        if ($arg -imatch '^--user-data-dir=(.*)$') {
            $value = Normalize-WindowsPath $Matches[1]
            if ($null -eq $value) { return @{ ok = $false; userDataDir = $null } }
            if ($null -ne $found -and $found -ine $value) { return @{ ok = $false; userDataDir = $null } }
            $found = $value
        } elseif ($arg -ieq '--user-data-dir') {
            return @{ ok = $false; userDataDir = $null }
        }
    }
    return @{ ok = $true; userDataDir = $found }
}

function Select-DesktopWindow($Windows, [string]$RequestedRoot, [string]$Roaming, [string]$Local) {
    if ([string]::IsNullOrEmpty($RequestedRoot)) { return @{ status = 'blocked'; reason = 'invalid_user_data_root'; app = $null; userDataDir = $null } }
    $wantedKey = Get-CanonicalDataRootKey $RequestedRoot $Roaming $Local
    if ($null -eq $wantedKey) { return @{ status = 'blocked'; reason = 'invalid_user_data_root'; app = $null; userDataDir = $null } }
    $matches = @()
    foreach ($candidate in @($Windows)) {
        if ($null -eq $candidate) { continue }
        $cmdLine = Get-ProcessCommandLine ([int]$candidate.Id)
        $parsed = Get-ProcessUserDataDir $cmdLine
        if (-not $parsed.ok) { return @{ status = 'blocked'; reason = 'app_ambiguous'; app = $null; userDataDir = $null } }
        $candidateKey = Get-CanonicalDataRootKey $parsed.userDataDir $Roaming $Local
        if ($null -eq $candidateKey) { return @{ status = 'blocked'; reason = 'app_ambiguous'; app = $null; userDataDir = $null } }
        if ($candidateKey -ceq $wantedKey) {
            $matches += [PSCustomObject]@{ App = $candidate; UserDataDir = $parsed.userDataDir }
        }
    }
    if ($matches.Count -eq 0) { return @{ status = 'blocked'; reason = 'account_window_closed'; app = $null; userDataDir = $null } }
    if ($matches.Count -gt 1) { return @{ status = 'blocked'; reason = 'app_ambiguous'; app = $null; userDataDir = $null } }
    return @{ status = 'matched'; reason = $null; app = $matches[0].App; userDataDir = $matches[0].UserDataDir }
}

function Format-WindowsArgument([string]$Value) {
    $sb = New-Object System.Text.StringBuilder
    [void]$sb.Append('"')
    $bs = 0
    for ($i = 0; $i -lt $Value.Length; $i++) {
        $c = $Value[$i]
        if ($c -eq '\') {
            $bs++
        } elseif ($c -eq '"') {
            [void]$sb.Append('\', ($bs * 2) + 1)
            [void]$sb.Append('"')
            $bs = 0
        } else {
            if ($bs -gt 0) { [void]$sb.Append('\', $bs); $bs = 0 }
            [void]$sb.Append($c)
        }
    }
    if ($bs -gt 0) { [void]$sb.Append('\', $bs * 2) }
    [void]$sb.Append('"')
    return $sb.ToString()
}

function Test-ClaudeDesktopAlias([string]$AliasPath, [string]$TargetPath) {
    if ([string]::IsNullOrEmpty($AliasPath) -or [string]::IsNullOrEmpty($TargetPath) -or -not [IO.File]::Exists($AliasPath)) { return $false }
    try {
        if (-not ('ClaudeBridgeAppExecLink' -as [type])) {
            Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class ClaudeBridgeAppExecLink {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sec, uint disp, uint flags, IntPtr tmpl);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool DeviceIoControl(IntPtr h, uint code, IntPtr inBuf, uint inSize, byte[] outBuf, uint outSize, out uint ret, IntPtr ovl);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr h);
    public static string[] Read(string path) {
        IntPtr h = CreateFileW(path, 0, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
        if (h == new IntPtr(-1)) return null;
        try {
            byte[] buf = new byte[16384];
            uint ret = 0;
            if (!DeviceIoControl(h, 0x000900A8, IntPtr.Zero, 0, buf, (uint)buf.Length, out ret, IntPtr.Zero)) return null;
            if (ret < 12 || BitConverter.ToUInt32(buf, 0) != 0x8000001Bu || BitConverter.ToUInt32(buf, 8) != 3u) return null;
            int len = BitConverter.ToUInt16(buf, 4);
            if (len < 4 || 8 + len > ret) return null;
            return Encoding.Unicode.GetString(buf, 12, len - 4).Split(new char[] { (char)0 });
        } finally { CloseHandle(h); }
    }
}
"@
        }
        $parts = [ClaudeBridgeAppExecLink]::Read($AliasPath)
        if ($null -eq $parts -or $parts.Length -lt 3) { return $false }
        return $parts[0] -ceq 'Claude_pzs8sxrjxfjjc' -and $parts[1] -ceq 'Claude_pzs8sxrjxfjjc!Claude' -and $parts[2] -ieq $TargetPath
    } catch { return $false }
}

function Get-ClaudeLaunchRequest([string]$AppPath, [string]$UserDataDir, [string]$Url, [string]$Local) {
    $filePath = $AppPath
    if (-not [string]::IsNullOrEmpty($UserDataDir)) {
        if ($AppPath -match '^[A-Z]:\\Program Files\\WindowsApps\\Claude_[0-9.]+_(?:x64|arm64)__pzs8sxrjxfjjc\\app\\Claude\.exe$' -and -not [string]::IsNullOrEmpty($Local)) {
            $alias = Join-Path $Local 'Microsoft\WindowsApps\claude-desktop.exe'
            if (Test-ClaudeDesktopAlias $alias $AppPath) { $filePath = $alias }
        }
        return @{
            FilePath = $filePath
            ArgumentList = @((Format-WindowsArgument ('--user-data-dir=' + $UserDataDir)), (Format-WindowsArgument $Url))
        }
    }
    return @{ FilePath = $filePath; ArgumentList = $Url }
}

function Start-InstalledDesktop {
    $packages = @(Get-AppxPackage -Name Claude | Where-Object { $_.PublisherId -ceq 'pzs8sxrjxfjjc' -and $_.Status -eq 'Ok' })
    if ($packages.Count -ne 1) { return @{ reason = 'desktop_install_unavailable'; windows = @() } }
    $file = Join-Path $packages[0].InstallLocation 'app\Claude.exe'
    if (-not (Test-ClaudeDesktop ([PSCustomObject]@{ Path = $file }))) { return @{ reason = 'desktop_install_unverified'; windows = @() } }
    Start-Process -FilePath $file -WindowStyle Hidden -ErrorAction Stop
    $until = [DateTime]::UtcNow.AddSeconds(10)
    do {
        Start-Sleep -Milliseconds 250
        $windows = @(Get-DesktopWindows)
    } while (-not $windows.Count -and [DateTime]::UtcNow -lt $until)
    return @{ reason = $null; windows = $windows }
}

function Test-ElementGone($Exception) {
    while ($null -ne $Exception) {
        if ($Exception -is [System.Windows.Automation.ElementNotAvailableException]) { return $true }
        $Exception = $Exception.InnerException
    }
    return $false
}

function Get-AllControls($Element) {
    $Element.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
}

function Get-Controls($Element) {
    $conditions = @('Window', 'Edit', 'Button', 'RadioButton', 'CheckBox' | ForEach-Object {
        [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::$_)
    })
    if ($null -ne $dialogProperty) { $conditions += [System.Windows.Automation.PropertyCondition]::new($dialogProperty, $true) }
    $Element.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.OrCondition]::new([System.Windows.Automation.Condition[]]$conditions))
}

function Get-DraftText($Element) {
    $pattern = $null
    if ($Element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) { return $pattern.Current.Value }
    if ($Element.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$pattern)) { return $pattern.DocumentRange.GetText(40000) }
    return ''
}

function Get-PromptKey([string]$Text) {
    return ($Text -replace '\s+', '')
}

function Get-MatchingDraft($Controls) {
    $wanted = Get-PromptKey $handshake
    $Controls | Where-Object {
        $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Edit -and $_.Current.Name -ceq 'Prompt' -and
        -not $_.Current.IsOffscreen -and (Get-PromptKey (Get-DraftText $_)) -ceq $wanted
    }
}

function Test-ControlSized($Control) {
    $rect = $Control.Current.BoundingRectangle
    if ($null -eq $rect) { return $true }
    return $rect.Width -gt 0 -and $rect.Height -gt 0
}

function Get-VisibleButtons($Controls, $Label) {
    $Controls | Where-Object {
        $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button -and $_.Current.Name -ceq $Label -and
        -not $_.Current.IsOffscreen -and $_.Current.IsEnabled -and (Test-ControlSized $_)
    }
}

function Get-SidebarToggles($Controls, $Pattern) {
    $Controls | Where-Object {
        $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button -and $_.Current.Name -cmatch $Pattern -and
        -not $_.Current.IsOffscreen -and $_.Current.IsEnabled -and (Test-ControlSized $_)
    }
}

function Get-ModeButtons($Controls, $Labels) {
    $Controls | Where-Object {
        $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::RadioButton -and $_.Current.Name -cin $Labels
    }
}

function Get-ModeSelected($Control) {
    try { return [bool]$Control.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Current.IsSelected }
    catch {
        if (-not $Control.Current.IsOffscreen -and (Test-ControlSized $Control)) { throw }
        return $null
    }
}

function Test-CodeMode($Controls) {
    $claudeButtons = @(Get-ModeButtons $Controls 'Claude')
    foreach ($button in $claudeButtons) { if ((Get-ModeSelected $button) -eq $true) { return $false } }
    $code = @(Get-ModeButtons $Controls 'Code' | Where-Object { -not $_.Current.IsOffscreen })
    $claude = @($claudeButtons | Where-Object { -not $_.Current.IsOffscreen })
    if ($code.Count -gt 1 -or $claude.Count -gt 1) { return $false }
    $codeSelected = if ($code.Count) { Get-ModeSelected $code[0] } else { $null }
    $claudeSelected = if ($claude.Count) { Get-ModeSelected $claude[0] } else { $null }
    if ($null -ne $codeSelected) { return $codeSelected }
    if ($null -ne $claudeSelected) { return $false }
    return -not @(Get-SidebarToggles $Controls '^(?:Hide|Close|Collapse) sidebar(?:\s*\([^)]*\))?$').Count -and
        @(Get-SidebarToggles $Controls '^(?:Show|Open|Expand) sidebar(?:\s*\([^)]*\))?$').Count -eq 1
}

function Get-BlockingDialogs($Controls) {
    $Controls | Where-Object {
        -not $_.Current.IsOffscreen -and (($_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Window -and $_.Current.ProcessId -eq $app.Id) -or
        ($null -ne $dialogProperty -and $_.GetCurrentPropertyValue($dialogProperty) -eq $true))
    }
}

function Initialize-FolderPanel {
    if ('BridgeFolderPanel' -as [type]) { return }
    Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class BridgeFolderPanel {
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string name, string title);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr window, uint command);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
    [DllImport("user32.dll")] static extern IntPtr GetDlgItem(IntPtr window, int id);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder name, int length);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessageTimeout(IntPtr window, uint message, IntPtr count, string text, uint flags, uint wait, out IntPtr result);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessageTimeout(IntPtr window, uint message, IntPtr count, StringBuilder text, uint flags, uint wait, out IntPtr result);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr window, uint message, IntPtr first, IntPtr second);
    public static long[] Find(long owner, int process) {
        List<long> found = new List<long>();
        IntPtr window = IntPtr.Zero;
        while ((window = FindWindowEx(IntPtr.Zero, window, "#32770", null)) != IntPtr.Zero) {
            uint current;
            GetWindowThreadProcessId(window, out current);
            if (current == process && GetWindow(window, 4).ToInt64() == owner && IsWindowVisible(window)) found.Add(window.ToInt64());
        }
        return found.ToArray();
    }
    static IntPtr Control(long panel, int id, string kind) {
        IntPtr control = GetDlgItem(new IntPtr(panel), id);
        StringBuilder name = new StringBuilder(64);
        return control != IntPtr.Zero && GetClassName(control, name, 64) > 0 && name.ToString() == kind ? control : IntPtr.Zero;
    }
    public static bool Ready(long panel) {
        return Control(panel, 1152, "Edit") != IntPtr.Zero && Control(panel, 1, "Button") != IntPtr.Zero && Control(panel, 2, "Button") != IntPtr.Zero;
    }
    public static bool SetFolder(long panel, string folder) {
        IntPtr edit = Control(panel, 1152, "Edit"), result;
        StringBuilder text = new StringBuilder(32768);
        return edit != IntPtr.Zero && SendMessageTimeout(edit, 12, IntPtr.Zero, folder, 2, 3000, out result) != IntPtr.Zero
            && SendMessageTimeout(edit, 13, new IntPtr(text.Capacity), text, 2, 3000, out result) != IntPtr.Zero && text.ToString() == folder;
    }
    public static bool Press(long panel, int id) {
        IntPtr button = Control(panel, id, "Button");
        return button != IntPtr.Zero && PostMessage(button, 245, IntPtr.Zero, IntPtr.Zero);
    }
}
"@
}

function Get-FolderPanels {
    @([BridgeFolderPanel]::Find($handle, $app.Id))
}

function Select-LocalFolder($Pane) {
    Initialize-FolderPanel
    if (@(Get-FolderPanels).Count) { return 'desktop_dialog_open' }
    $pickers = @(Get-Controls $Pane | Where-Object {
        $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button -and -not $_.Current.IsOffscreen -and $_.Current.IsEnabled -and
        $_.Current.Name -cmatch '^(?:Folder: .+|Folder|Select folder|No folder)$'
    })
    if ($pickers.Count -ne 1) { return 'folder_button_unavailable' }
    $menu = $pickers[0].GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern)
    $choice = [System.Windows.Automation.AndCondition]::new(
        [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::MenuItem),
        [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty, 'Open a folder'))
    $until = [DateTime]::UtcNow.AddSeconds(8)
    do {
        if ($menu.Current.ExpandCollapseState -eq [System.Windows.Automation.ExpandCollapseState]::Collapsed) {
            try { $menu.Expand() } catch { if (Test-ElementGone $_.Exception) { throw } }
        }
        Start-Sleep -Milliseconds 250
        $items = @($root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $choice))
    } while ($items.Count -ne 1 -and [DateTime]::UtcNow -lt $until)
    if ($items.Count -ne 1) { return 'folder_menu_unavailable' }
    $items[0].GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
    $until = [DateTime]::UtcNow.AddSeconds(8)
    do {
        Start-Sleep -Milliseconds 150
        $panels = @(Get-FolderPanels)
    } while (-not ($panels.Count -eq 1 -and [BridgeFolderPanel]::Ready($panels[0])) -and [DateTime]::UtcNow -lt $until)
    if ($panels.Count -ne 1 -or -not [BridgeFolderPanel]::Ready($panels[0])) { return 'folder_panel_unavailable' }
    if (-not [BridgeFolderPanel]::SetFolder($panels[0], $directory)) { return 'folder_panel_changed' }
    if (-not [BridgeFolderPanel]::Press($panels[0], 1)) { return 'folder_panel_changed' }
    $until = [DateTime]::UtcNow.AddSeconds(5)
    while (@(Get-FolderPanels).Count) {
        if ([DateTime]::UtcNow -ge $until) { return 'folder_panel_still_open' }
        Start-Sleep -Milliseconds 150
    }
    return ''
}

function Close-FolderPanel {
    try { foreach ($panel in @(Get-FolderPanels)) { [void][BridgeFolderPanel]::Press($panel, 2) } } catch { }
}

function Test-LocalDraft($Controls) {
    $localButtons = @(@(Get-VisibleButtons $Controls 'Runs on: Local') + @(Get-VisibleButtons $Controls 'Environment: Local'))
    $current = $localButtons.Count -eq 1 -and @(Get-VisibleButtons $Controls ('Folder: ' + $leaf)).Count -eq 1
    $classic = @(Get-VisibleButtons $Controls 'Local').Count -eq 1 -and @(Get-VisibleButtons $Controls $leaf).Count -eq 1
    if (-not ($current -or $classic)) { return $false }
    $worktrees = @($Controls | Where-Object { $_.Current.Name -eq 'Worktree' -and $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::CheckBox })
    if ($worktrees.Count -gt 1) { return $false }
    if ($worktrees.Count -eq 1 -and $worktrees[0].GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern).Current.ToggleState -ne [System.Windows.Automation.ToggleState]::Off) { return $false }
    return $true
}

function Confirm-ExactWorkspace($Dialogs) {
    if ($Dialogs.Count -ne 1 -or $Dialogs[0].Current.Name -cne 'Trust this workspace?') { return $false }
    $until = [DateTime]::UtcNow.AddSeconds(5)
    do {
        $contents = @(Get-AllControls $Dialogs[0])
        $paths = @($contents | Where-Object { $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Text -and $_.Current.Name -match '^[a-z]:[\\/]' })
        $buttons = @(Get-VisibleButtons $contents 'Trust workspace')
        if ($paths.Count -gt 1 -or $buttons.Count -gt 1 -or ($paths.Count -and $paths[0].Current.Name -ine $directory)) { return $false }
        if ($paths.Count -and $buttons.Count -and -not $paths[0].Current.IsOffscreen) { break }
        Start-Sleep -Milliseconds 150
    } while ([DateTime]::UtcNow -lt $until)
    if ($paths.Count -ne 1 -or $buttons.Count -ne 1 -or $paths[0].Current.IsOffscreen -or $paths[0].Current.Name -ine $directory) { return $false }
    $app.Refresh()
    if ($app.MainWindowHandle.ToInt64() -ne $handle -or $Dialogs[0].Current.IsOffscreen -or $paths[0].Current.Name -ine $directory -or
        $buttons[0].Current.Name -cne 'Trust workspace' -or -not $buttons[0].Current.IsEnabled) { return $false }
    $buttons[0].GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
    return $true
}

try {
    $directory = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Directory64))
    if ($directory -notmatch '^[a-z]:\\[^\\]' -or [IO.Path]::GetFullPath($directory) -cne $directory -or -not [IO.Directory]::Exists($directory)) {
        Complete-Handshake 'blocked' 'invalid_local_directory'
    }
    $roaming = [Environment]::GetFolderPath('ApplicationData')
    $local = [Environment]::GetFolderPath('LocalApplicationData')
    $hasRequestedRoot = -not [string]::IsNullOrEmpty($UserDataRoot64)
    $requestedRoot = ''
    $wantedKey = $null
    if ($hasRequestedRoot) {
        try { $requestedRoot = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($UserDataRoot64)) }
        catch { Complete-Handshake 'blocked' 'invalid_user_data_root' }
        if ($null -eq (Normalize-WindowsPath $requestedRoot)) { Complete-Handshake 'blocked' 'invalid_user_data_root' }
        $wantedKey = Get-CanonicalDataRootKey $requestedRoot $roaming $local
        if ($null -eq $wantedKey) { Complete-Handshake 'blocked' 'invalid_user_data_root' }
    }
    $leaf = [IO.Path]::GetFileName($directory)
    $handshake = "[Codex Bridge $Nonce] Reply only READY. Do not use tools or change files."
    if ($PromptFile64) {
        try { $handshake = [IO.File]::ReadAllText([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($PromptFile64)), [Text.Encoding]::UTF8) }
        catch { Complete-Handshake 'blocked' 'prompt_unavailable' }
        if (-not $handshake.TrimEnd().EndsWith("Bridge request $Nonce]")) { Complete-Handshake 'blocked' 'prompt_unverified' }
    }
    $apps = @(Get-DesktopWindows)
    if (-not $apps.Count -and $Action -eq 'Open' -and -not $WindowId -and (-not $hasRequestedRoot -or $wantedKey -ceq 'PRIMARY')) {
        $started = Start-InstalledDesktop
        if ($started.reason) { Complete-Handshake 'blocked' $started.reason }
        $apps = @($started.windows)
    }
    $selectedUserDataDir = $null
    if ($hasRequestedRoot) {
        $selected = Select-DesktopWindow $apps $requestedRoot $roaming $local
        if ($selected.status -ne 'matched') { Complete-Handshake 'blocked' $selected.reason }
        $app = $selected.app
        $selectedUserDataDir = $selected.userDataDir
    } else {
        if ($WindowId -ne 0 -and $apps.Count -gt 1) {
            $matchedWindow = @($apps | Where-Object { $_.MainWindowHandle.ToInt64() -eq $WindowId })
            if ($matchedWindow.Count -eq 1) { $apps = $matchedWindow }
        }
        if ($apps.Count -ne 1) { Complete-Handshake 'blocked' 'desktop_window_unavailable' }
        $app = $apps[0]
        $parsed = Get-ProcessUserDataDir (Get-ProcessCommandLine ([int]$app.Id))
        if (-not $parsed.ok) { Complete-Handshake 'blocked' 'app_ambiguous' }
        $selectedUserDataDir = $parsed.userDataDir
    }
    $handle = $app.MainWindowHandle.ToInt64()
    if ($WindowId -ne 0 -and $WindowId -ne $handle) { Complete-Handshake 'blocked' 'desktop_window_changed' }
    Add-Type -AssemblyName UIAutomationClient
    Add-Type -AssemblyName UIAutomationTypes
    $dialogProperty = [System.Windows.Automation.AutomationElement]::IsDialogProperty
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($app.MainWindowHandle)
    if ($Action -eq 'Open') {
        $deadline = [DateTime]::UtcNow.AddSeconds(4)
        while ($true) {
            try {
                $initial = @(Get-Controls $root)
                $pending = @(Get-BlockingDialogs $initial)
                if ($ResumeDraft -and (($pending.Count -eq 1 -and $pending[0].Current.Name -ceq 'Trust this workspace?') -or
                    (-not $pending.Count -and @(Get-MatchingDraft $initial).Count -eq 1))) { Complete-Handshake 'opened' 'existing_handshake' }
                if ($pending.Count) { Complete-Handshake 'blocked' 'desktop_dialog_open' }
                foreach ($edit in $initial) {
                    if ($edit.Current.ControlType -eq [System.Windows.Automation.ControlType]::Edit -and $edit.Current.Name -ceq 'Prompt' -and
                        -not $edit.Current.IsOffscreen -and ([string](Get-DraftText $edit)).Trim()) { Complete-Handshake 'blocked' 'existing_unsent_draft' }
                }
                break
            } catch {
                if (-not (Test-ElementGone $_.Exception) -or [DateTime]::UtcNow -ge $deadline) { throw }
                Start-Sleep -Milliseconds 200
            }
        }
        $url = 'claude://code/new?q=' + [Uri]::EscapeDataString($handshake)
        $launch = Get-ClaudeLaunchRequest $app.Path $selectedUserDataDir $url $local
        Start-Process -FilePath $launch.FilePath -ArgumentList $launch.ArgumentList -WindowStyle Hidden -ErrorAction Stop
        Complete-Handshake 'opened' 'new_code_draft_requested'
    }
    if ($WindowId -eq 0) { Complete-Handshake 'blocked' 'expected_window_required' }
    $deadline = [DateTime]::UtcNow.AddSeconds(50)
    $folderChosen = $false
    $dialogGrace = [DateTime]::UtcNow.AddSeconds(3)
    while ($true) {
        try {
            $drafts = @()
            do {
                $all = @(Get-Controls $root)
                $dialogs = @(Get-BlockingDialogs $all)
                if ($dialogs.Count) {
                    if ($Action -ne 'Submit' -or -not $TrustWorkspace) { Complete-Handshake 'blocked' 'desktop_dialog_open' }
                    if (-not $confirmed) {
                        if (($dialogs.Count -ne 1 -or $dialogs[0].Current.Name -cne 'Trust this workspace?') -and [DateTime]::UtcNow -lt $dialogGrace) {
                            Start-Sleep -Milliseconds 180
                            continue
                        }
                        if (-not (Confirm-ExactWorkspace $dialogs)) { Complete-Handshake 'blocked' 'trust_directory_unverified' }
                        $confirmed = $true
                    }
                    Start-Sleep -Milliseconds 180
                    continue
                }
                $drafts = @(Get-MatchingDraft $all)
                if ($drafts.Count -gt 1) { Complete-Handshake 'blocked' 'ambiguous_draft' }
                if ($drafts.Count -eq 1) { break }
                Start-Sleep -Milliseconds 200
            } while ([DateTime]::UtcNow -lt $deadline)
            if ($drafts.Count -ne 1) { Complete-Handshake 'blocked' 'handshake_draft_not_found' }
            $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
            $pane = $drafts[0]
            for ($level = 0; $level -lt 12; $level++) {
                $pane = $walker.GetParent($pane)
                if ($null -eq $pane -or $pane.Current.ClassName -match '(?:^|\s)dframe-pane-primary(?:\s|$)') { break }
            }
            if ($null -eq $pane -or $pane.Current.ClassName -notmatch '(?:^|\s)dframe-pane-primary(?:\s|$)') { Complete-Handshake 'blocked' 'code_pane_unverified' }
            if (-not $folderChosen) {
                $problem = Select-LocalFolder $pane
                if ($problem) {
                    Close-FolderPanel
                    Complete-Handshake 'blocked' $problem
                }
                $folderChosen = $true
                $deadline = [DateTime]::UtcNow.AddSeconds(20)
                $dialogGrace = [DateTime]::UtcNow.AddSeconds(3)
                Start-Sleep -Milliseconds 300
                continue
            }
            $localControls = @(Get-Controls $pane)
            $unverified = if (-not (Test-CodeMode $all)) { 'code_mode_unverified' } elseif (-not (Test-LocalDraft $localControls)) { 'local_folder_unverified' }
            if ($unverified) {
                if ([DateTime]::UtcNow -ge $deadline) { Complete-Handshake 'blocked' $unverified }
                Start-Sleep -Milliseconds 200
                continue
            }
            $dialogs = @(Get-BlockingDialogs $all)
            if ($dialogs.Count) { Complete-Handshake 'blocked' 'desktop_dialog_open' }
            $sends = @(Get-VisibleButtons $localControls 'Send')
            if ($sends.Count -ne 1) { Complete-Handshake 'blocked' 'send_button_unavailable' }
            $invoke = $sends[0].GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
            if ($Action -eq 'Inspect') { Complete-Handshake 'ready' 'handshake_verified' }
            $app.Refresh()
            $latest = @(Get-Controls $root)
            if ($app.MainWindowHandle.ToInt64() -ne $handle -or -not (Test-CodeMode $latest) -or
                @(Get-BlockingDialogs $latest).Count -or -not (Test-LocalDraft (Get-Controls $pane)) -or
                (Get-PromptKey (Get-DraftText $drafts[0])) -cne (Get-PromptKey $handshake) -or $sends[0].Current.Name -cne 'Send' -or -not $sends[0].Current.IsEnabled -or $sends[0].Current.IsOffscreen) {
                Complete-Handshake 'blocked' 'handshake_draft_changed'
            }
            break
        } catch {
            if (-not (Test-ElementGone $_.Exception) -or [DateTime]::UtcNow -ge $deadline) { throw }
            Start-Sleep -Milliseconds 200
        }
    }
    $invoked = $true
    $invoke.Invoke()
    if ($TrustWorkspace -and -not $confirmed) {
        $until = [DateTime]::UtcNow.AddSeconds(2)
        do {
            Start-Sleep -Milliseconds 180
            try { $dialogs = @(Get-BlockingDialogs (Get-Controls $root)) }
            catch {
                if (-not (Test-ElementGone $_.Exception)) { throw }
                continue
            }
            if ($dialogs.Count) {
                if (-not (Confirm-ExactWorkspace $dialogs)) { Complete-Handshake 'uncertain' 'trust_directory_unverified' }
                $confirmed = $true
                break
            }
        } while ([DateTime]::UtcNow -lt $until)
    }
    Complete-Handshake 'submitted' 'handshake_invoked'
} catch {
    if ($invoked) { Complete-Handshake 'uncertain' 'handshake_result_unavailable' }
    Complete-Handshake 'blocked' 'desktop_accessibility_unavailable'
}
