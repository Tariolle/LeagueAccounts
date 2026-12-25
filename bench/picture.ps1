<#
.SYNOPSIS
  Opens one build of League Accounts with made-up accounts and reports what its window shows.

.DESCRIPTION
  For a machine whose files can't be fetched: the picture is written as text in the workflow's
  notes, in parts, by the steps after this one. -Panel shows the switch panel under a stand-in for
  the League client's "Quit?" dialog (quit-dialog.ps1). Uses a throwaway APPDATA and LOCALAPPDATA, like bench.ps1.
#>
param([Parameter(Mandatory)] [string] $Exe, [int] $WaitSeconds = 8, [switch] $Panel)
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
[IO.File]::WriteAllText((Join-Path $roaming 'settings.json'), '{"autoRefresh":false,"autoUpdate":false,"clientButtonDeclined":true,"uiLanguage":"en","switchOnQuit":true}')
$saved = $env:APPDATA, $env:LOCALAPPDATA
$env:APPDATA = Join-Path $data 'Roaming'; $env:LOCALAPPDATA = Join-Path $data 'Local'
$app = Start-Process -FilePath $Exe -PassThru
$env:APPDATA, $env:LOCALAPPDATA = $saved
$null = $app.Handle
try {
    Start-Sleep -Seconds $WaitSeconds
    Add-Type -Namespace Win -Name Mouse -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
[DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint x, uint y, uint data, System.UIntPtr extra);
[DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr window, out uint process);
'@
    if ($Panel) {
        $click = { param($x, $y) $null = [Win.Mouse]::SetCursorPos($x, $y); Start-Sleep -Milliseconds 300; [Win.Mouse]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero); [Win.Mouse]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero) }
        $standIn = Join-Path $data 'LeagueClientUx.exe'
        Copy-Item "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" $standIn
        $client = Start-Process $standIn -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', "$PSScriptRoot\quit-dialog.ps1" -PassThru
        Start-Sleep -Seconds 6
        & $click 600 60
        Start-Sleep -Seconds 1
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
    $codec = [Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object MimeType -eq 'image/jpeg'
    $quality = [Drawing.Imaging.EncoderParameters]::new(1)
    $quality.Param[0] = [Drawing.Imaging.EncoderParameter]::new([Drawing.Imaging.Encoder]::Quality, [long] 60)
    $memory = [IO.MemoryStream]::new()
    $bitmap.Save($memory, $codec, $quality)
    [IO.File]::WriteAllText("$PWD/picture.txt", [Convert]::ToBase64String($memory.ToArray()))
} finally {
    if ($client -and -not $client.HasExited) { Stop-Process -Id $client.Id -Force }
    if (-not $app.HasExited) { Stop-Process -Id $app.Id -Force }
}
