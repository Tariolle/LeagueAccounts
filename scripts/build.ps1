<#
.SYNOPSIS
  Builds LeagueAccounts.exe with Blood, and runs the tests with -Test. With -Dev, builds
  LeagueAccounts-dev.exe instead: the same window with made-up accounts, to look at it.

.DESCRIPTION
  Needs the pinned Blood (`blood` on PATH), Python 3 and Git. The work folder is made again each
  time. Dependencies are fetched from app/package.lock without modifying it.

.EXAMPLE
  pwsh -File scripts/build.ps1 -Test
#>
param(
    [switch] $Dev,
    [string] $Out = (Join-Path (Split-Path $PSScriptRoot) $(if ($Dev) { 'LeagueAccounts-dev.exe' } else { 'LeagueAccounts.exe' })),
    [string] $Work = (Join-Path ([IO.Path]::GetTempPath()) 'leagueaccounts-build'),
    [switch] $Test,
    [switch] $TestOnly
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$Out = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Out)

# Runs a command and stops at a failure. On GitHub, the end of its output becomes a note.
function Invoke-Step([string] $name, [scriptblock] $command) {
    $PSNativeCommandUseErrorActionPreference = $false
    $log = & $command 2>&1 | Out-String
    $failed = $LASTEXITCODE -ne 0
    Write-Host $log
    if ($env:GITHUB_ACTIONS -and ($failed -or $name -eq 'tests')) {
        $end = $log.Substring([Math]::Max(0, $log.Length - 3000)) -replace '%', '%25' -replace "`r?`n", '%0A'
        Write-Host "::$(if ($failed) { 'error' } else { 'notice' }) title=${name}::$end"
    }
    if ($failed) { throw "Failed: $name" }
}

# Pair adjacent language files so the two Chinese locales share their fonts.
function Invoke-Cuts([string] $exe, [string] $assets) {
    $codes = @(Get-ChildItem "$assets/lang" -Filter '*.json' -File | Sort-Object Name | Select-Object -ExpandProperty BaseName)
    if (!$codes.Count) { throw 'No languages to check' }
    $workers = for ($i = 0; $i -lt $codes.Count; $i += 2) {
        $langs = $codes[$i..([Math]::Min($i + 1, $codes.Count - 1))] -join ' '
        $info = [Diagnostics.ProcessStartInfo]::new($exe, "`"$assets`" $langs")
        $info.UseShellExecute = $false
        $info.RedirectStandardError = $true
        $proc = [Diagnostics.Process]::Start($info)
        [pscustomobject]@{ Languages = $langs; Process = $proc; Log = $proc.StandardError.ReadToEndAsync() }
    }
    $failed = foreach ($worker in $workers) {
        $worker.Process.WaitForExit()
        Write-Host "[$($worker.Languages)] $($worker.Log.GetAwaiter().GetResult().Trim())"
        if ($worker.Process.ExitCode) { $worker.Languages }
        $worker.Process.Dispose()
    }
    if ($failed) { throw "Cut texts check failed for $($failed -join ', ')" }
}

# Blood builds for processors with AVX2 unless told otherwise, and the program then doesn't start on
# any other. This is every 64-bit processor.
$env:BLOOD_CPU = 'x86-64'

if (Test-Path $Work) { Remove-Item $Work -Recurse -Force }
$null = New-Item $Work -ItemType Directory
Push-Location "$root/app"
try { Invoke-Step 'packages' { blood pkg fetch } } finally { Pop-Location }
Invoke-Step 'workspace' { python "$root/scripts/blood-workspace.py" "$Work/ws" }
Push-Location "$Work/ws"
try {
    if (-not $TestOnly) {
        $entry = if ($Dev) { 'la.tools.dev.main' } else { 'la.main' }
        Invoke-Step 'build' { blood build $entry -o $Out }
        Invoke-Step 'pack tool' { blood build la.tools.pack.main -o "$Work/pack.exe" }
        Invoke-Step 'pack' { & "$Work/pack.exe" $Out "$root/app/assets" "$root/app/icon.ico" }
    }
    if ($Test -or $TestOnly) {
        Invoke-Step 'tests' { blood test la --skip-tag generated --skip-tag clicks }
        # The tests that draw their input run on 2,000 inputs each.
        Invoke-Step 'generated tests' { blood test la --tag generated --fuzz 2000 }
        # Clicks and keys at random across 100 seeds.
        Invoke-Step 'random clicks' { blood test la --tag clicks --seeds 100 }
        # Every screen in every language, for texts that don't fit.
        Invoke-Step 'cut texts tool' { blood build la.tools.cuts.main -o "$Work/cuts.exe" }
        Invoke-Cuts "$Work/cuts.exe" "$root/app/assets"
    }
} finally { Pop-Location }
