# Login to Tencent CCR personal edition for innoscale/* private repos.
# Credential order:
#   1) CCR_USERNAME + CCR_PASSWORD env
#   2) Desktop CCR-Login.csv (Username,Password[,Registry])
#   3) INNOSCALE_CCR_LOGIN_CSV path override
$ErrorActionPreference = "Stop"
if (Get-Variable -Name PSNativeCommandUseErrorActionPreference -ErrorAction SilentlyContinue) {
  $PSNativeCommandUseErrorActionPreference = $false
}

$Registry = if ($env:CCR_REGISTRY) { $env:CCR_REGISTRY } else { "ccr.ccs.tencentyun.com" }
$User = $env:CCR_USERNAME
$Pass = $env:CCR_PASSWORD

if (-not $User -or -not $Pass) {
  $csvPath = if ($env:INNOSCALE_CCR_LOGIN_CSV) {
    $env:INNOSCALE_CCR_LOGIN_CSV
  } else {
    Join-Path ([Environment]::GetFolderPath("Desktop")) "CCR-Login.csv"
  }
  if (-not (Test-Path $csvPath)) {
    throw "CCR login missing. Set CCR_USERNAME/CCR_PASSWORD or create $csvPath"
  }
  $row = Import-Csv -Path $csvPath | Select-Object -First 1
  if (-not $row) { throw "Empty CCR login csv: $csvPath" }
  $User = [string]$row.Username
  $Pass = [string]$row.Password
  if ($row.Registry) { $Registry = [string]$row.Registry }
}

if (-not $User -or -not $Pass) {
  throw "CCR Username/Password empty after resolving credentials"
}

Write-Host "==> docker login $Registry as $User"
$Pass | docker login $Registry --username $User --password-stdin | Out-Host
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Write-Host "[ok] logged in to $Registry"
