# Downloads the pinned Blood release and puts it on PATH (GitHub Actions). Needs GH_TOKEN.
param([string] $Version = 'v0.0.25')
$ErrorActionPreference = 'Stop'
$folder = Join-Path (Join-Path $env:RUNNER_TEMP 'blood') $Version
$program = if (Test-Path $folder) { Get-ChildItem $folder -Recurse -Filter blood.exe | Select-Object -First 1 } else { $null }
if (-not $program) {
    $null = New-Item $folder -ItemType Directory -Force
    gh release download $Version --repo anomalyco/blood --pattern 'blood-*-windows-x86_64.zip' --pattern 'SHA256SUMS.txt' --dir $folder
    if ($LASTEXITCODE) { throw "Could not download Blood $Version." }
    $zip = Get-Item "$folder/blood-*-windows-x86_64.zip"
    if ((Get-Content "$folder/SHA256SUMS.txt" -Raw) -notmatch "(?im)^$((Get-FileHash $zip).Hash)\s+\*?$([regex]::Escape($zip.Name))\s*$") { throw 'The Blood release does not match its checksum.' }
    Expand-Archive $zip $folder
    Remove-Item $zip -Force
    $program = Get-ChildItem $folder -Recurse -Filter blood.exe | Select-Object -First 1
}
& $program.FullName --version
$program.DirectoryName >> $env:GITHUB_PATH
