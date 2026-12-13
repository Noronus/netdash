[CmdletBinding()]
param(
    [string]$Notes = (Join-Path $PSScriptRoot 'local'),
    [string]$Base = (Join-Path $env:LOCALAPPDATA 'netdash-home'),
    [int]$Port = 8098,
    [switch]$Setup,
    [switch]$SkipBuild
)
$ErrorActionPreference = 'Stop'
$project = $PSScriptRoot
$python = Join-Path $project '.venv\Scripts\python.exe'
if (-not (Test-Path -LiteralPath $python)) {
    py -3 -m venv (Join-Path $project '.venv')
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
}
if ($Setup -or -not (Test-Path -LiteralPath (Join-Path $Base 'secrets.json'))) {
    & $python -m pip install -r (Join-Path $project 'backend\requirements-home.txt')
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
    & $python (Join-Path $project 'tools\home_setup.py') --base $Base --notes $Notes --import-adguard --login
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
}
if (-not $SkipBuild) {
    Push-Location (Join-Path $project 'frontend')
    try {
        if (-not (Test-Path -LiteralPath 'node_modules\.bin\tsc.cmd')) {
            npm.cmd ci
            if ($LASTEXITCODE) { exit $LASTEXITCODE }
        }
        npm.cmd run build
        if ($LASTEXITCODE) { exit $LASTEXITCODE }
    } finally { Pop-Location }
}
$env:NETDASH_PLATFORM = 'home'
$env:NETDASH_BASE = $Base
$env:NETDASH_DATA = Join-Path $Base 'data'
$env:NETDASH_WWW = Join-Path $project 'frontend\dist'
$env:NETDASH_CONF = Join-Path $Base 'netdash.conf'
$env:NETDASH_PORT = "$Port"
$env:NETDASH_WRITE = '0'
& $python (Join-Path $project 'backend\main.py')
