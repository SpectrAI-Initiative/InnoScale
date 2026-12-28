# Dialogue lifecycle Selenium acceptance against local Daily stack.
# Spec: docs/acceptance/对话生命周期验收.md §3
#
# Usage:
#   cd accept/dialogue-lifecycle-selenium
#   .\run.ps1
#   .\run.ps1 -Marker happy
#   $env:ACCEPT_EMAIL='you@example.com'; $env:ACCEPT_PASSWORD='***'; .\run.ps1

param(
  [string]$Marker = "",
  [switch]$Install
)

$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

if (-not (Test-Path .\.venv\Scripts\python.exe) -or $Install) {
  Write-Host "Creating/updating .venv ..."
  py -3 -m venv .venv
  .\.venv\Scripts\python.exe -m pip install --upgrade pip
  .\.venv\Scripts\python.exe -m pip install -r requirements.txt `
    -i https://pypi.tuna.tsinghua.edu.cn/simple `
    --trusted-host pypi.tuna.tsinghua.edu.cn
}

if (-not $env:ACCEPT_BASE_URL) { $env:ACCEPT_BASE_URL = "http://127.0.0.1:3000" }
if (-not $env:ACCEPT_HEADLESS) { $env:ACCEPT_HEADLESS = "1" }
if (-not $env:ACCEPT_BROWSER) { $env:ACCEPT_BROWSER = "edge" }

$argsList = @("-m", "pytest")
if ($Marker) { $argsList += @("-m", $Marker) }
$argsList += @(
  "--html=reports/report.html",
  "--self-contained-html",
  "-q"
)

Write-Host "ACCEPT_BASE_URL=$($env:ACCEPT_BASE_URL) HEADLESS=$($env:ACCEPT_HEADLESS) BROWSER=$($env:ACCEPT_BROWSER)"
& .\.venv\Scripts\python.exe @argsList
exit $LASTEXITCODE
