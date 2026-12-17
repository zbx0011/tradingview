param(
    [Parameter(Mandatory,ParameterSetName='Switch')][ValidateSet('USTEC','US500','XAUUSD','XAGUSD','BTCUSDT','ETHUSDT')][string]$Symbol,
    [Parameter(Mandatory,ParameterSetName='Inspect')][long]$InspectWindow,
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
$liveTitle = '^K线工坊\s*·\s*(USTEC|US500|XAUUSD|XAGUSD|BTCUSDT|ETHUSDT)\s*·\s*实时行情$'

function Get-ChartDocuments($window) {
    $root = $null
    $panes = @()
    foreach ($doc in (Find-Type $window $types::Document)) {
        if ($doc.Current.Name -notmatch '^K线工坊' -or $doc.Current.IsOffscreen -or $doc.Current.BoundingRectangle.IsEmpty) { continue }
        $value = $null
        if (!$doc.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$value)) { continue }
        $url = $null
        if (![uri]::TryCreate($value.Current.Value, [UriKind]::Absolute, [ref]$url)) { continue }
        if ($url.GetLeftPart([UriPartial]::Authority) -ne $Origin -or $url.AbsolutePath -ne '/') { continue }
        if ($url.Query -match '^\?pane=[1-4]$') {
            $panes += $doc
        } elseif (!$root) {
            $root = $doc
        }
    }
    if (!$root) { return }
    if ($panes.Count) { return $panes }
    return $root
}

function Get-LiveSymbol($doc) {
    if ($doc.Current.Name.Replace([string][char]0x200b, '') -match $liveTitle) { return $Matches[1] }
}

function Find-Picker($doc) {
    $condition = [System.Windows.Automation.PropertyCondition]::new($element::NameProperty, '选择交易品种')
    return $doc.FindFirst($scope, $condition)
}

if ($PSCmdlet.ParameterSetName -eq 'Inspect') {
    $window = $element::FromHandle([IntPtr]$InspectWindow)
    if ((Get-Process -Id $window.Current.ProcessId).ProcessName -ne 'msedge') { exit 2 }
    foreach ($view in (Get-ChartDocuments $window)) {
        $name = Get-LiveSymbol $view
        if ($name) { [Console]::WriteLine($name) }
    }
    exit 0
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
                $charts = @(Get-ChartDocuments $window)
                $live = @($charts | Where-Object { Get-LiveSymbol $_ })
                $doc = $live | Where-Object { (Get-LiveSymbol $_) -eq $Symbol } | Select-Object -First 1
                if (!$doc -and $live.Count) { $doc = $live[0] }
                if (!$doc -and $charts.Count -eq 1) { $doc = $charts[0] }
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
    if ((Get-LiveSymbol $doc) -eq $Symbol) { exit 0 }

    $picker = Find-Picker $doc
    if (!$picker) { exit 2 }
    Activate-Control $picker
    $patterns = @{
        USTEC = '\bUSTEC\b.*IC MARKETS'
        US500 = '\bUS500\b.*IC MARKETS'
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
        # Older chart tabs use a different key order. Only enable fallback if
        # this particular tab exposes the new MT5 symbol, not the historical one.
        $us500Row = Find-Type $doc $types::Button | Where-Object { $_.Current.Name -match $patterns.US500 } | Select-Object -First 1
        if ($picker.GetCurrentPattern($expandPattern).Current.ExpandCollapseState -eq [System.Windows.Automation.ExpandCollapseState]::Expanded) {
            $picker.GetCurrentPattern($expandPattern).Collapse()
        }
        if (!$us500Row -and $doc.Current.Name -notmatch '^K线工坊\s*·\s*US500\s*·\s*实时行情') { exit 2 }
        # Edge can omit clipped picker rows from UI Automation. Only use the
        # chart's own market hotkeys after checking the focused live document.
        if (!(Get-ChartDocuments $window | Where-Object { $_.Equals($doc) })) { exit 2 }
        if (!$doc -or $doc.Current.Name -notmatch $liveTitle -or [KlineEdgeActivation]::GetForegroundWindow() -ne $targetWindow) { [Console]::Error.WriteLine('Live chart activation could not be confirmed'); exit 2 }
        $doc.SetFocus()
        $focused = $element::FocusedElement
        if (!$focused -or !$focused.Equals($doc) -or $focused.Current.ControlType -ne $types::Document -or $focused.Current.Name -notmatch $liveTitle -or [KlineEdgeActivation]::GetForegroundWindow() -ne $targetWindow) { [Console]::Error.WriteLine('Live chart focus could not be confirmed '+$focused.Current.ControlType.ProgrammaticName); exit 2 }
        $keys = @{ USTEC='1'; US500='2'; XAUUSD='3'; XAGUSD='4'; BTCUSDT='5'; ETHUSDT='6' }
        [System.Windows.Forms.SendKeys]::SendWait($keys[$Symbol])
    } else {
        Activate-Control $item
    }
    for ($i = 0; $i -lt 18; $i++) {
        if ((Get-LiveSymbol $doc) -eq $Symbol) { exit 0 }
        # A successful symbol switch can restore that symbol's saved replay.
        $selected = Find-Picker $doc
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
