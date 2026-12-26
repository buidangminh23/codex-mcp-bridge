param(
    [Parameter(Mandatory = $true)][ValidateSet('Open', 'Submit', 'Inspect')][string]$Action,
    [Parameter(Mandatory = $true)][ValidatePattern('^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')][string]$Nonce,
    [Parameter(Mandatory = $true)][string]$Directory64,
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

function Get-Controls($Element) {
    $Element.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
}

function Get-DraftText($Element) {
    $pattern = $null
    if ($Element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) { return $pattern.Current.Value }
    if ($Element.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$pattern)) { return $pattern.DocumentRange.GetText(256) }
    return ''
}

function Get-MatchingDraft($Controls) {
    $Controls | Where-Object {
        $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Edit -and $_.Current.Name -ceq 'Prompt' -and
        -not $_.Current.IsOffscreen -and ([string](Get-DraftText $_)).Trim() -ceq $handshake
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
        -not $_.Current.IsOffscreen -and ($_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Window -or
        ($null -ne $dialogProperty -and $_.GetCurrentPropertyValue($dialogProperty) -eq $true))
    }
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
        $contents = @(Get-Controls $Dialogs[0])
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
    $leaf = [IO.Path]::GetFileName($directory)
    $handshake = "[Codex Bridge $Nonce] Reply only READY. Do not use tools or change files."
    $apps = @(Get-DesktopWindows)
    if (-not $apps.Count -and $Action -eq 'Open' -and -not $WindowId) {
        $started = Start-InstalledDesktop
        if ($started.reason) { Complete-Handshake 'blocked' $started.reason }
        $apps = @($started.windows)
    }
    if ($WindowId -ne 0 -and $apps.Count -gt 1) {
        $matchedWindow = @($apps | Where-Object { $_.MainWindowHandle.ToInt64() -eq $WindowId })
        if ($matchedWindow.Count -eq 1) { $apps = $matchedWindow }
    }
    if ($apps.Count -ne 1) { Complete-Handshake 'blocked' 'desktop_window_unavailable' }
    $app = $apps[0]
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
        $url = 'claude://code/new?q=' + [Uri]::EscapeDataString($handshake) + '&folder=' + [Uri]::EscapeDataString($directory)
        Start-Process -FilePath $app.Path -ArgumentList $url -WindowStyle Hidden -ErrorAction Stop
        Complete-Handshake 'opened' 'new_code_draft_requested'
    }
    if ($WindowId -eq 0) { Complete-Handshake 'blocked' 'expected_window_required' }
    $deadline = [DateTime]::UtcNow.AddSeconds(9)
    while ($true) {
        try {
            $drafts = @()
            do {
                $all = @(Get-Controls $root)
                $dialogs = @(Get-BlockingDialogs $all)
                if ($dialogs.Count) {
                    if ($Action -ne 'Submit' -or -not $TrustWorkspace) { Complete-Handshake 'blocked' 'desktop_dialog_open' }
                    if (-not $confirmed) {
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
                ([string](Get-DraftText $drafts[0])).Trim() -cne $handshake -or $sends[0].Current.Name -cne 'Send' -or -not $sends[0].Current.IsEnabled -or $sends[0].Current.IsOffscreen) {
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
