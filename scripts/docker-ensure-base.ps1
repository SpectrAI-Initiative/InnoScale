# Ensure the shared innoscale-base image exists locally.
# Order: local tag → pull from CCR → build from Dockerfile.base.
# Returns the canonical short tag via stdout (last non-banner line for callers).
$ErrorActionPreference = "Stop"
$Root = Resolve-Path (Join-Path $PSScriptRoot "..")
Set-Location $Root

$TagSuffix = "24.04-node24.22.3"
$LocalImage = if ($env:INNOSCALE_BASE_IMAGE) { $env:INNOSCALE_BASE_IMAGE } else { "innoscale-base:$TagSuffix" }
if ($env:BASE_IMAGE -and -not $env:BASE_IMAGE.StartsWith("localhost/") -and $env:BASE_IMAGE -notmatch "/") {
  $LocalImage = $env:BASE_IMAGE
}
$RemoteImage = if ($env:INNOSCALE_BASE_REMOTE) { $env:INNOSCALE_BASE_REMOTE } else { "ccr.ccs.tencentyun.com/innoscale/innoscale-base:$TagSuffix" }

if ($env:INNOSCALE_BASE_IMAGE -and $env:INNOSCALE_BASE_IMAGE.StartsWith("ccr.ccs.tencentyun.com/")) {
  $RemoteImage = $env:INNOSCALE_BASE_IMAGE
  $LocalImage = "innoscale-base:$TagSuffix"
}
if ($env:BASE_IMAGE -and $env:BASE_IMAGE.StartsWith("ccr.ccs.tencentyun.com/")) {
  $RemoteImage = $env:BASE_IMAGE
  $LocalImage = "innoscale-base:$TagSuffix"
}

function Test-DockerImage([string]$Name) {
  docker image inspect $Name 2>$null | Out-Null
  return ($LASTEXITCODE -eq 0)
}

if (Test-DockerImage $LocalImage) {
  Write-Host "==> base image ready: $LocalImage"
  Write-Output $LocalImage
  exit 0
}

if (Test-DockerImage $RemoteImage) {
  Write-Host "==> tagging local $LocalImage from $RemoteImage"
  docker tag $RemoteImage $LocalImage | Out-Null
  Write-Output $LocalImage
  exit 0
}

Write-Host "==> base image missing locally; trying CCR pull: $RemoteImage"
$prevEap = $ErrorActionPreference
$ErrorActionPreference = "Continue"
docker pull $RemoteImage | Out-Host
$pullOk = ($LASTEXITCODE -eq 0)
$ErrorActionPreference = $prevEap
if ($pullOk) {
  docker tag $RemoteImage $LocalImage | Out-Null
  Write-Host "==> base image ready from CCR: $LocalImage"
  Write-Output $LocalImage
  exit 0
}

Write-Host "==> CCR pull failed; building $LocalImage from Dockerfile.base"
$env:INNOSCALE_BASE_IMAGE = $LocalImage
& (Join-Path $PSScriptRoot "docker-build-base.ps1")
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Write-Output $LocalImage
