param(
    [Parameter(Mandatory)][ValidateSet('USTEC','XAUUSD','XAGUSD','BTCUSDT','ETHUSDT')][string]$Symbol,
    [Parameter(Mandatory)][string]$Origin
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class KlineEdgeActivation {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int command);
}
"@
$element = [System.Windows.Automation.AutomationElement]
$scope = [System.Windows.Automation.TreeScope]::Descendants
$types = [System.Windows.Automation.ControlType]
$selectionPattern = [System.Windows.Automation.SelectionItemPattern]::Pattern
$invokePattern = [System.Windows.Automation.InvokePattern]::Pattern
$expandPattern = [System.Windows.Automation.ExpandCollapsePattern]::Pattern
function Find-Type($root, $type) {
    $condition = [System.Windows.Automation.PropertyCondition]::new($element::ControlTypeProperty, $type)
    $root.FindAll($scope, $condition)
}
function Chart-Document($window) {
    $docs = Find-Type $window $types::Document
    foreach ($doc in $docs) {
        if ($doc.Current.Name.Replace([string][char]0x200b, '') -notmatch '^K线工坊(?:\s*·|$)') { continue }
        $value = $null
        if (!$doc.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$value)) { continue }
        $url = $null
        if ([uri]::TryCreate($value.Current.Value, [UriKind]::Absolute, [ref]$url) -and
            $url.GetLeftPart([UriPartial]::Authority) -eq $Origin -and $url.AbsolutePath -eq '/') { return $doc }
    }
}
function Activate-Control($control) {
    $pattern = $null
    if ($control.TryGetCurrentPattern($invokePattern, [ref]$pattern)) { $pattern.Invoke(); return }
    $pattern = $null
    if ($control.TryGetCurrentPattern($expandPattern, [ref]$pattern)) {
        if ($pattern.Current.ExpandCollapseState -eq [System.Windows.Automation.ExpandCollapseState]::Collapsed) { $pattern.Expand() }
        return
    }
    throw 'Chart control has no supported activation pattern'
}
try {
    $foreground = [KlineEdgeActivation]::GetForegroundWindow()
    $windows = @(Get-Process -Name msedge -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } |
        Sort-Object -Descending -Property @{ Expression = { $_.MainWindowHandle -eq $foreground } }, @{ Expression = { $_.MainWindowTitle -match '^K线工坊' } })
    $targetWindow = $null
    $candidateFound = $false
    foreach ($process in $windows) {
        $window = $element::FromHandle($process.MainWindowHandle)
        $tabs = @(Find-Type $window $types::TabItem | Where-Object { $_.Current.ClassName -eq 'EdgeTab' -and $_.Current.Name -match '^K线工坊(?:\s*·|\s+-|$)' })
        $tabPairs = foreach ($tab in $tabs) {
            $pattern = $null
            if ($tab.TryGetCurrentPattern($selectionPattern, [ref]$pattern)) {
                [pscustomobject]@{ Tab = $tab; Pattern = $pattern; Active = $pattern.Current.IsSelected }
            }
        }
        foreach ($pair in @($tabPairs | Sort-Object Active -Descending)) {
            $candidateFound = $true
            if (!$pair.Active) { $pair.Pattern.Select() }
            $doc = $null
            for ($i = 0; $i -lt 12 -and !$doc; $i++) {
                $doc = Chart-Document $window
                if (!$doc) { Start-Sleep -Milliseconds 90 }
            }
            if ($doc) { $targetWindow = $process.MainWindowHandle; break }
        }
        if ($targetWindow) { break }
    }
    if (!$targetWindow) { if ($candidateFound) { exit 2 }; exit 3 }
    if ([KlineEdgeActivation]::IsIconic($targetWindow)) {
        [void][KlineEdgeActivation]::ShowWindowAsync($targetWindow, 9)
    }
    [void][KlineEdgeActivation]::SetForegroundWindow($targetWindow)
    if ($doc.Current.Name -match ('^K线工坊\s*·\s*' + $Symbol + '\s*·\s*实时行情')) { exit 0 }

    $buttons = Find-Type $doc $types::Button
    $picker = $buttons | Where-Object { $_.Current.Name -eq '选择交易品种' } | Select-Object -First 1
    if (!$picker) { exit 2 }
    Activate-Control $picker
    $patterns = @{
        USTEC = '\bUSTEC\b.*IC MARKETS'
        XAUUSD = '\bXAUUSD\b.*IC MARKETS'
        XAGUSD = '\bXAGUSD\b.*IC MARKETS'
        BTCUSDT = '\bBTCUSDT(?:\.P)?\b.*BYBIT'
        ETHUSDT = '\bETH(?:USD|USDT)(?:\.P)?\b.*BYBIT'
    }
    $item = $null
    for ($i = 0; $i -lt 15 -and !$item; $i++) {
        $item = Find-Type $doc $types::Button | Where-Object { $_.Current.Name -match $patterns[$Symbol] } | Select-Object -First 1
        if (!$item) { Start-Sleep -Milliseconds 80 }
    }
    if (!$item) {
        if ($picker.GetCurrentPattern($expandPattern).Current.ExpandCollapseState -eq [System.Windows.Automation.ExpandCollapseState]::Expanded) {
            $picker.GetCurrentPattern($expandPattern).Collapse()
        }
        # Edge can omit clipped picker rows from UI Automation. Only use the
        # chart's own market hotkeys after checking the focused live document.
        $liveTitle = '^K线工坊\s*·\s*(USTEC|XAUUSD|XAGUSD|BTCUSDT|ETHUSDT)\s*·\s*实时行情'
        $doc = Chart-Document $window
        if (!$doc -or $doc.Current.Name -notmatch $liveTitle -or [KlineEdgeActivation]::GetForegroundWindow() -ne $targetWindow) { [Console]::Error.WriteLine('Live chart activation could not be confirmed'); exit 2 }
        $doc.SetFocus()
        $focused = $element::FocusedElement
        if (!$focused -or $focused.Current.ControlType -ne $types::Document -or $focused.Current.Name -notmatch $liveTitle) { [Console]::Error.WriteLine('Live chart focus could not be confirmed '+$focused.Current.ControlType.ProgrammaticName); exit 2 }
        $keys = @{ USTEC='1'; XAUUSD='2'; XAGUSD='3'; BTCUSDT='4'; ETHUSDT='5' }
        [System.Windows.Forms.SendKeys]::SendWait($keys[$Symbol])
    } else {
        Activate-Control $item
    }
    for ($i = 0; $i -lt 18; $i++) {
        if ($doc.Current.Name -match ('^K线工坊\s*·\s*' + $Symbol + '\s*·\s*实时行情')) { exit 0 }
        # A successful symbol switch can restore that symbol's saved replay.
        $selected = Find-Type $doc $types::Button | Where-Object { $_.Current.Name -eq '选择交易品种' } | Select-Object -First 1
        if ($selected) {
            $label = $selected.FindFirst($scope, [System.Windows.Automation.PropertyCondition]::new($element::ClassNameProperty, 'symbol-code'))
            if ($label -and $label.Current.Name -match ('^(?:' + $Symbol + '|'+ $Symbol.Replace('USDT','USD') + ')(?:\.MT5|\.P)?$')) { exit 0 }
        }
        Start-Sleep -Milliseconds 85
    }
    exit 2
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 2
}
