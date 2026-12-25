<#
.SYNOPSIS
  Opens one build of League Accounts with made-up accounts and reports what its window shows.

.DESCRIPTION
  For a machine whose files can't be fetched: the picture is written as text in the workflow's
  notes, in parts. Uses a throwaway APPDATA and LOCALAPPDATA, like bench.ps1.
#>
param([Parameter(Mandatory)] [string] $Exe, [int] $WaitSeconds = 8)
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
    $text = [Convert]::ToBase64String($memory.ToArray())
    for ($i = 0; $i * 60000 -lt $text.Length; $i++) {
        Write-Output "::notice title=picture $i::$($text.Substring($i * 60000, [Math]::Min(60000, $text.Length - $i * 60000)))"
    }
} finally {
    if (-not $app.HasExited) { Stop-Process -Id $app.Id -Force }
}
