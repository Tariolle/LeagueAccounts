<#
.SYNOPSIS
  Measures one build of League Accounts: size, start time, CPU and memory.

.DESCRIPTION
  Starts the executable several times with a throwaway APPDATA and LOCALAPPDATA
  holding synthetic accounts, so that no real account, setting or password is
  read or changed. No rank refresh is due and update checks are off, so nothing is
  downloaded. Processes the app starts (WebView2) are counted with it.

  Windows counts a process's CPU time in steps of about 16 ms and can miss work
  shorter than that, so idle work is also given in processor cycles, which are exact.

  Run it once per build, on the same PC, with the same power plan and no other
  copy of League Accounts open. It never closes a copy it did not start.

.EXAMPLE
  pwsh -File bench/bench.ps1 -Exe .\LeagueAccounts.exe -Label rust -Out rust.json
#>
param(
    [Parameter(Mandatory)] [string] $Exe,
    [Parameter(Mandatory)] [string] $Label,
    [Parameter(Mandatory)] [string] $Out,
    [int] $Runs = 5,
    [int] $Accounts = 25,
    [int] $SettleSeconds = 10,
    [int] $IdleSeconds = 20,
    # Shows the countdown to the next automatic refresh, which changes every second. Its first
    # refresh is an hour away, so nothing is downloaded either.
    [switch] $Countdown
)
$ErrorActionPreference = 'Stop'
$Exe = (Resolve-Path $Exe).Path
if (Get-Process -Name LeagueAccounts -ErrorAction SilentlyContinue) {
    throw 'League Accounts is already open. Close it first: a second copy would only wake the first.'
}

Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class Win {
    [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
    delegate bool Each(IntPtr window, IntPtr param);
    [DllImport("user32.dll")] static extern bool EnumWindows(Each each, IntPtr param);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window, out Rect rect);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, uint message, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] static extern bool QueryProcessCycleTime(IntPtr process, out ulong cycles);
    public static ulong Cycles(uint pid) {
        IntPtr process = OpenProcess(0x1000, false, pid);
        if (process == IntPtr.Zero) return 0;
        ulong cycles; QueryProcessCycleTime(process, out cycles);
        CloseHandle(process);
        return cycles;
    }
    // The app's large visible window; zero until it is on screen.
    public static IntPtr FindMain(uint owner) {
        IntPtr found = IntPtr.Zero;
        EnumWindows((window, _) => {
            uint pid; GetWindowThreadProcessId(window, out pid);
            Rect r;
            if (pid == owner && IsWindowVisible(window) && GetWindowRect(window, out r)
                && r.Right - r.Left > 600 && r.Bottom - r.Top > 400) { found = window; return false; }
            return true;
        }, IntPtr.Zero);
        return found;
    }
}
'@
[void][Win]::SetProcessDpiAwarenessContext([IntPtr](-4))

# Every process of the tree. A child must be younger than its parent: Windows
# reuses process ids.
function Get-Tree([int] $Root) {
    $all = Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, CreationDate
    $byParent = $all | Group-Object ParentProcessId -AsHashTable -AsString
    $queue = [Collections.Generic.Queue[object]]::new()
    $first = $all | Where-Object ProcessId -eq $Root
    if ($first) { $queue.Enqueue($first) }
    while ($queue.Count) {
        $item = $queue.Dequeue()
        $item.ProcessId
        foreach ($child in @($byParent["$($item.ProcessId)"])) {
            if ($child -and $child.CreationDate -ge $item.CreationDate) { $queue.Enqueue($child) }
        }
    }
}

function Get-Usage([int] $Root) {
    $ids = @(Get-Tree $Root)
    $cpu = 0.0; $cycles = 0.0
    foreach ($id in $ids) {
        $process = Get-Process -Id $id -ErrorAction SilentlyContinue
        $cycles += [Win]::Cycles([uint32] $id)
        if ($process) { $cpu += $process.TotalProcessorTime.TotalMilliseconds }
    }
    # The private working set is what Task Manager's Memory column shows.
    $filter = ($ids | ForEach-Object { "IDProcess=$_" }) -join ' OR '
    $rows = @(Get-CimInstance Win32_PerfRawData_PerfProc_Process -Filter $filter)
    [pscustomobject]@{
        processes = $ids.Count
        cpuMs = $cpu
        cycles = $cycles
        privateWorkingSetMb = ($rows | Measure-Object WorkingSetPrivate -Sum).Sum / 1MB
        committedMb = ($rows | Measure-Object PrivateBytes -Sum).Sum / 1MB
    }
}

# How many different colors a coarse grid of the window shows. An empty window
# has a few; the drawn interface has many.
function Get-Colors([IntPtr] $Window) {
    $r = New-Object Win+Rect
    if (-not [Win]::GetWindowRect($Window, [ref] $r)) { return 0 }
    $width = $r.Right - $r.Left; $height = $r.Bottom - $r.Top
    $bitmap = [Drawing.Bitmap]::new($width, $height)
    $graphics = [Drawing.Graphics]::FromImage($bitmap)
    try {
        $graphics.CopyFromScreen($r.Left, $r.Top, 0, 0, $bitmap.Size)
        $seen = [Collections.Generic.HashSet[int]]::new()
        for ($y = 8; $y -lt $height; $y += 24) {
            for ($x = 8; $x -lt $width; $x += 24) { [void] $seen.Add($bitmap.GetPixel($x, $y).ToArgb()) }
        }
        $seen.Count
    } finally { $graphics.Dispose(); $bitmap.Dispose() }
}

# The top of the window, which holds the countdown, as text to compare.
function Get-Header([IntPtr] $Window) {
    $r = New-Object Win+Rect
    if (-not [Win]::GetWindowRect($Window, [ref] $r)) { return '' }
    $bitmap = [Drawing.Bitmap]::new($r.Right - $r.Left, 200)
    $graphics = [Drawing.Graphics]::FromImage($bitmap)
    $bytes = [IO.MemoryStream]::new()
    try {
        $graphics.CopyFromScreen($r.Left, $r.Top, 0, 0, $bitmap.Size)
        $bitmap.Save($bytes, [Drawing.Imaging.ImageFormat]::Bmp)
        (Get-FileHash -InputStream ([IO.MemoryStream]::new($bytes.ToArray()))).Hash
    } finally { $graphics.Dispose(); $bitmap.Dispose() }
}

function Get-Median($Values) {
    $sorted = @($Values | Where-Object { $null -ne $_ } | Sort-Object)
    if (-not $sorted.Count) { return $null }
    $middle = [math]::Floor($sorted.Count / 2)
    if ($sorted.Count % 2) { $sorted[$middle] } else { ($sorted[$middle - 1] + $sorted[$middle]) / 2 }
}

$root = Join-Path ([IO.Path]::GetTempPath()) "leagueaccounts-bench-$PID"
$results = @()
$saved = $env:APPDATA, $env:LOCALAPPDATA
try {
    foreach ($run in 0..$Runs) {
        $data = Join-Path $root "run$run"
        $roaming = Join-Path $data 'Roaming\LeagueAccounts'
        New-Item -ItemType Directory -Force $roaming, (Join-Path $data 'Local') | Out-Null
        $tiers = 'Challenger', 'Grandmaster', 'Master', 'Diamond', 'Emerald', 'Platinum', 'Gold', 'Silver', 'Bronze', 'Iron', 'Unranked'
        $list = foreach ($n in 1..$Accounts) {
            $tier = $tiers[$n % $tiers.Count]
            $apex = $tier -in 'Challenger', 'Grandmaster', 'Master', 'Unranked'
            [ordered]@{
                account_id = "benchmark-$n"; name = "Benchmark $n#TEST"; region = 'euw'; region_display = 'EUW'
                description = ''; tier = $tier; division = $(if ($apex) { '' } else { 'II' }); lp = "$($n * 3)"; level = "$(30 + $n)"
                reached_last_season = 'Gold II'; finished_last_season = 'Gold IV'
            }
        }
        $utf8 = [Text.UTF8Encoding]::new($false)
        [IO.File]::WriteAllText((Join-Path $roaming 'league_accounts.json'), (ConvertTo-Json @($list) -Depth 4), $utf8)
        [IO.File]::WriteAllText((Join-Path $roaming 'settings.json'), (@{
            autoRefresh = [bool] $Countdown; intervalMinutes = 60; lastFullRefresh = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); autoUpdate = $false; clientButtonDeclined = $true; uiLanguage = 'en'; switchOnQuit = $true
        } | ConvertTo-Json), $utf8)

        $env:APPDATA = Join-Path $data 'Roaming'
        $env:LOCALAPPDATA = Join-Path $data 'Local'
        $clock = [Diagnostics.Stopwatch]::StartNew()
        $app = Start-Process -FilePath $Exe -WorkingDirectory (Split-Path $Exe) -PassThru
        $env:APPDATA, $env:LOCALAPPDATA = $saved
        $null = $app.Handle
        try {
            $window = [IntPtr]::Zero; $shown = $null; $drawn = $null; $previous = 0; $colors = 0
            while ($clock.ElapsedMilliseconds -lt 30000) {
                if ($app.HasExited) { throw "The app exited with code $($app.ExitCode)." }
                if ($window -eq [IntPtr]::Zero) {
                    $window = [Win]::FindMain([uint32] $app.Id)
                    if ($window -eq [IntPtr]::Zero) { Start-Sleep -Milliseconds 5; continue }
                    $shown = $clock.ElapsedMilliseconds
                }
                $at = $clock.ElapsedMilliseconds
                $colors = Get-Colors $window
                # The first of two consecutive captures that show the interface.
                if ($colors -ge 60 -and $previous -ge 60) { break }
                if ($colors -ge 60) { $drawn = $at }
                $previous = $colors
            }
            if ($colors -lt 60) { $drawn = $null }
            Start-Sleep -Seconds $SettleSeconds
            $settled = Get-Usage $app.Id
            Start-Sleep -Seconds $IdleSeconds
            $idle = Get-Usage $app.Id
            # With the countdown, each picture must differ from the one before; without it, none.
            $headers = foreach ($n in 1..5) { Get-Header $window; Start-Sleep -Milliseconds 1200 }
            $changes = @(1..4 | Where-Object { $headers[$_] -ne $headers[$_ - 1] }).Count
            # Closing the window keeps the app in the notification area.
            [void][Win]::PostMessage($window, 0x10, [IntPtr]::Zero, [IntPtr]::Zero)
            Start-Sleep -Seconds $SettleSeconds
            $hiddenStart = Get-Usage $app.Id
            Start-Sleep -Seconds $IdleSeconds
            $hidden = Get-Usage $app.Id
            $result = [pscustomobject]@{
                run = $run; windowMs = $shown; interfaceMs = $drawn; colors = $colors
                startCpuMs = $settled.cpuMs
                openIdleCpuPercent = 100 * ($idle.cpuMs - $settled.cpuMs) / ($IdleSeconds * 1000)
                openIdleMegacyclesPerSecond = ($idle.cycles - $settled.cycles) / $IdleSeconds / 1e6; headerChangesOf4 = $changes
                openPrivateWorkingSetMb = $idle.privateWorkingSetMb; openCommittedMb = $idle.committedMb; openProcesses = $idle.processes
                hiddenIdleCpuPercent = 100 * ($hidden.cpuMs - $hiddenStart.cpuMs) / ($IdleSeconds * 1000)
                hiddenIdleMegacyclesPerSecond = ($hidden.cycles - $hiddenStart.cycles) / $IdleSeconds / 1e6
                hiddenPrivateWorkingSetMb = $hidden.privateWorkingSetMb; hiddenCommittedMb = $hidden.committedMb
                stillRunningWhenHidden = -not $app.HasExited
            }
            Write-Host ($result | ConvertTo-Json -Compress)
            # Run 0 only warms the disk cache.
            if ($run -gt 0) { $results += $result }
        } finally {
            foreach ($id in @(Get-Tree $app.Id)) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }
            Start-Sleep -Seconds 2
        }
    }
} finally {
    $env:APPDATA, $env:LOCALAPPDATA = $saved
    Remove-Item -Recurse -Force $root -ErrorAction SilentlyContinue
}

$names = 'windowMs', 'interfaceMs', 'startCpuMs', 'openIdleCpuPercent', 'openIdleMegacyclesPerSecond', 'headerChangesOf4', 'openPrivateWorkingSetMb', 'openCommittedMb', 'openProcesses',
    'hiddenIdleCpuPercent', 'hiddenIdleMegacyclesPerSecond', 'hiddenPrivateWorkingSetMb', 'hiddenCommittedMb'
$median = [ordered]@{}
foreach ($name in $names) { $median[$name] = Get-Median $results.$name }
$os = Get-CimInstance Win32_OperatingSystem
$report = [ordered]@{
    label = $Label
    sizeBytes = (Get-Item $Exe).Length
    sha256 = (Get-FileHash $Exe -Algorithm SHA256).Hash
    pc = [ordered]@{
        cpu = (Get-CimInstance Win32_Processor | Select-Object -First 1).Name.Trim()
        cpuMhz = (Get-CimInstance Win32_Processor | Select-Object -First 1).MaxClockSpeed
        gpu = @((Get-CimInstance Win32_VideoController).Name)
        memoryGb = [math]::Round($os.TotalVisibleMemorySize / 1MB, 1)
        windows = "$($os.Caption) $($os.BuildNumber)"
    }
    countdown = [bool] $Countdown; accounts = $Accounts; runs = $Runs; settleSeconds = $SettleSeconds; idleSeconds = $IdleSeconds
    median = $median; results = $results
}
[IO.File]::WriteAllText($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Out), ($report | ConvertTo-Json -Depth 5))
$report.median | Format-Table -AutoSize
