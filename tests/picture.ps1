<#
.SYNOPSIS
  Opens one build of League Accounts with made-up accounts and reports what its window shows.

.DESCRIPTION
  Saves the screen as picture.png in the current folder. -Panel shows the switch panel under a
  stand-in for the League client's "Quit?" dialog (quit-dialog.ps1), as when the button is
  installed but can't load. -SignIn presses the first
  card's LOG IN and then closes the app, and fails if it stopped on the way. Uses a throwaway
  APPDATA and LOCALAPPDATA.
#>
param([Parameter(Mandatory)] [string] $Exe, [switch] $Panel, [switch] $SignIn)
$ErrorActionPreference = 'Stop'
$Exe = (Resolve-Path $Exe).Path
Add-Type -AssemblyName System.Drawing, System.Windows.Forms
$data = Join-Path ([IO.Path]::GetTempPath()) "leagueaccounts-picture-$PID"
$roaming = Join-Path $data 'Roaming\LeagueAccounts'
New-Item -ItemType Directory -Force $roaming, (Join-Path $data 'Local') | Out-Null
$tiers = 'Challenger', 'Grandmaster', 'Master', 'Diamond', 'Emerald', 'Platinum', 'Gold', 'Silver', 'Bronze', 'Iron', 'Unranked'
$list = foreach ($n in 1..25) {
    $tier = $tiers[$n % $tiers.Count]
    [ordered]@{
        account_id = "example-$n"; name = "Example $n#TEST"; region = 'euw'; region_display = 'EUW'; description = ''
        tier = $tier; division = $(if ($tier -in 'Challenger', 'Grandmaster', 'Master', 'Unranked') { '' } else { 'II' })
        lp = "$($n * 3)"; level = "$(30 + $n)"; reached_last_season = 'Gold II'; finished_last_season = 'Gold IV'
    }
}
[IO.File]::WriteAllText((Join-Path $roaming 'league_accounts.json'), (ConvertTo-Json @($list) -Depth 4))
[IO.File]::WriteAllText((Join-Path $roaming 'settings.json'), '{"autoRefresh":false,"autoUpdate":false,"penguDeclined":true,"uiLanguage":"en","switchOnQuit":' + $(if ($SignIn) { 'false' } else { 'true' }) + $(if ($Panel) { ',"clientPlugin":' + (ConvertTo-Json -Compress @{ plugins = "$roaming\client-button\plugins"; token = 'example'; own = $true }) }) + '}')
$saved = $env:APPDATA, $env:LOCALAPPDATA
$env:APPDATA = Join-Path $data 'Roaming'; $env:LOCALAPPDATA = Join-Path $data 'Local'
$app = Start-Process -FilePath $Exe -PassThru
$env:APPDATA, $env:LOCALAPPDATA = $saved
$null = $app.Handle
# Slow is not broken: only a program that stopped fails here. One that hangs meets the job's time limit.
function Wait-Ready([Diagnostics.Process] $proc, [string] $name, [scriptblock] $ready) {
    while (-not (& $ready)) {
        if ($proc.HasExited) { throw "$name stopped before its window appeared: $($proc.ExitCode)" }
        Start-Sleep -Milliseconds 150
    }
}
try {
    Wait-Ready $app 'The app' { $app.Refresh(); $app.MainWindowHandle -ne [IntPtr]::Zero }
    Start-Sleep -Milliseconds 1500
    Add-Type -Namespace Win -Name Mouse -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
[DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint x, uint y, uint data, System.UIntPtr extra);
[DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr window, out uint process);
'@
    $click = { param($x, $y) $null = [Win.Mouse]::SetCursorPos($x, $y); Start-Sleep -Milliseconds 300; [Win.Mouse]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero); [Win.Mouse]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero) }
    if ($Panel) {
        $standIn = Join-Path $data 'LeagueClientUx.exe'
        Copy-Item "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" $standIn
        $shown = [Threading.EventWaitHandle]::new($false, 'ManualReset', "leagueaccounts-picture-$PID")
        $client = Start-Process $standIn -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', "$PSScriptRoot\quit-dialog.ps1", '-Seconds', '90', '-ShownEvent', "leagueaccounts-picture-$PID" -PassThru
        $null = $client.Handle
        Wait-Ready $client 'The stand-in client' { $shown.WaitOne(0) }
        Start-Sleep -Milliseconds 1000
        & $click 600 60
        # The panel first gives the button inside the client 40 seconds to load.
        Start-Sleep -Seconds 45
        # Over the client's close button, which would open the dialog.
        $null = [Win.Mouse]::SetCursorPos(1010, 10)
        Start-Sleep -Seconds 1
        $null = [Win.Mouse]::SetCursorPos(700, 500)
        Start-Sleep -Seconds 3
        & $click 512 360
        Start-Sleep -Seconds 2
        $front = 0
        $null = [Win.Mouse]::GetWindowThreadProcessId([Win.Mouse]::GetForegroundWindow(), [ref] $front)
        Write-Output "::notice title=front::$((Get-Process -Id $front).ProcessName), stand-in exited: $($client.HasExited)"
    } elseif ($SignIn) {
        # There is no Riot client here, so the sign-in screen soon says that it failed.
        & $click 184 594
        Start-Sleep -Seconds 4
    } else {
        # Only what changes is drawn again: whatever that forgets stays behind the pointer.
        foreach ($at in (200, 240), (500, 300), (820, 260), (500, 600), (200, 560), (520, 200), (640, 100), (300, 420)) { $null = [Win.Mouse]::SetCursorPos($at[0], $at[1]); Start-Sleep -Milliseconds 500 }
    }
    $state = if ($app.HasExited) { "exited with $($app.ExitCode)" } else { "running, window $($app.MainWindowHandle)" }
    $log = (Get-ChildItem (Join-Path $roaming 'logs') -ErrorAction SilentlyContinue | Get-Content) -join '%0A'
    Write-Output "::notice title=state::$state%0A$log"
    $screen = [Windows.Forms.Screen]::PrimaryScreen.Bounds
    $bitmap = [Drawing.Bitmap]::new($screen.Width, $screen.Height)
    $graphics = [Drawing.Graphics]::FromImage($bitmap)
    $graphics.CopyFromScreen(0, 0, 0, 0, $bitmap.Size)
    $bitmap.Save("$PWD/picture.png", [Drawing.Imaging.ImageFormat]::Png)
    if ($SignIn) {
        if ($app.HasExited) { throw "The app stopped while signing in: $($app.ExitCode)" }
        if (-not ($log -match 'event=login_started')) { throw 'The sign-in did not start' }
        $null = $app.CloseMainWindow()
        if (-not $app.WaitForExit(10000)) { throw 'The app did not close' }
        if ($app.ExitCode -ne 0) { throw "The app stopped while closing: $($app.ExitCode)" }
    }
} finally {
    if ($client -and -not $client.HasExited) { Stop-Process -Id $client.Id -Force }
    if (-not $app.HasExited) { Stop-Process -Id $app.Id -Force }
}
