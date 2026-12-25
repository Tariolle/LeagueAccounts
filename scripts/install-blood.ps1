# Downloads the Blood release the app is built with, checks it, and puts it on PATH (GitHub Actions).
$ErrorActionPreference = 'Stop'
$version = '0.0.22'
$sha256 = '52292dd17861f8f33edab7b8f395e52487d184c5da01c6e2392d2cb2132cfbff'
$zip = Join-Path $env:RUNNER_TEMP "blood-$version-windows-x86_64.zip"
Invoke-WebRequest "https://github.com/anomalyco/blood/releases/download/v$version/$(Split-Path $zip -Leaf)" -OutFile $zip
if ((Get-FileHash $zip).Hash -ne $sha256) { throw 'Not the expected Blood release.' }
Expand-Archive $zip "$env:RUNNER_TEMP/blood"
(Get-ChildItem "$env:RUNNER_TEMP/blood" -Recurse -Filter blood.exe | Select-Object -First 1).DirectoryName >> $env:GITHUB_PATH
