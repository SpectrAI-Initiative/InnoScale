# Ensure the shared innoscale-base image exists locally.
# Order: local tag → pull from CCR → build from Dockerfile.base.
# Always publishes localhost/<short> so web/api BuildKit args resolve locally.
# Returns the localhost/ alias via stdout (last line for callers).
$ErrorActionPreference = "Stop"
# docker image inspect / pull return non-zero when the tag is missing; do not
# treat that as a terminating PowerShell error.
if (Get-Variable -Name PSNativeCommandUseErrorActionPreference -ErrorAction SilentlyContinue) {
  $PSNativeCommandUseErrorActionPreference = $false
}
$Root = Resolve-Path (Join-Path $PSScriptRoot "..")
Set-Location $Root

$TagSuffix = "24.04-node24.22.3"
$ShortImage = if ($env:INNOSCALE_BASE_IMAGE) { $env:INNOSCALE_BASE_IMAGE } else { "innoscale-base:$TagSuffix" }
if ($env:BASE_IMAGE -and -not $env:BASE_IMAGE.StartsWith("localhost/") -and $env:BASE_IMAGE -notmatch "/") {
  $ShortImage = $env:BASE_IMAGE
}
$RemoteImage = if ($env:INNOSCALE_BASE_REMOTE) { $env:INNOSCALE_BASE_REMOTE } else { "ccr.ccs.tencentyun.com/innoscale/innoscale-base:$TagSuffix" }

if ($env:INNOSCALE_BASE_IMAGE -and $env:INNOSCALE_BASE_IMAGE.StartsWith("ccr.ccs.tencentyun.com/")) {
  $RemoteImage = $env:INNOSCALE_BASE_IMAGE
  $ShortImage = "innoscale-base:$TagSuffix"
}
if ($env:BASE_IMAGE -and $env:BASE_IMAGE.StartsWith("ccr.ccs.tencentyun.com/")) {
  $RemoteImage = $env:BASE_IMAGE
  $ShortImage = "innoscale-base:$TagSuffix"
}
if ($ShortImage.StartsWith("localhost/")) {
  $ShortImage = $ShortImage.Substring("localhost/".Length)
}

$LocalAlias = "localhost/$ShortImage"

function Test-DockerImage([string]$Name) {
  $prev = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  docker image inspect $Name 1>$null 2>$null
  $ok = ($LASTEXITCODE -eq 0)
  $ErrorActionPreference = $prev
  return $ok
}

function Publish-LocalAlias([string]$Source) {
  if ($Source -ne $ShortImage) {
    docker tag $Source $ShortImage | Out-Null
  }
  docker tag $Source $LocalAlias | Out-Null
  Write-Host "==> base image ready: $LocalAlias"
  Write-Output $LocalAlias
}

if (Test-DockerImage $LocalAlias) {
  Publish-LocalAlias $LocalAlias
  exit 0
}

if (Test-DockerImage $ShortImage) {
  Publish-LocalAlias $ShortImage
  exit 0
}

if (Test-DockerImage $RemoteImage) {
  Write-Host "==> tagging local from $RemoteImage"
  Publish-LocalAlias $RemoteImage
  exit 0
}

function Try-CcrLogin {
  $login = Join-Path $PSScriptRoot "docker-ccr-login.ps1"
  if (-not (Test-Path $login)) { return }
  $prev = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  & $login | Out-Host
  $ErrorActionPreference = $prev
}

Write-Host "==> base image missing locally; trying CCR pull: $RemoteImage"
Try-CcrLogin
$prevEap = $ErrorActionPreference
$ErrorActionPreference = "Continue"
docker pull $RemoteImage | Out-Host
$pullOk = ($LASTEXITCODE -eq 0)
$ErrorActionPreference = $prevEap
if ($pullOk) {
  Publish-LocalAlias $RemoteImage
  exit 0
}

Write-Host "==> CCR pull failed; building $ShortImage from Dockerfile.base"
$env:INNOSCALE_BASE_IMAGE = $ShortImage
& (Join-Path $PSScriptRoot "docker-build-base.ps1")
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Publish-LocalAlias $ShortImage
