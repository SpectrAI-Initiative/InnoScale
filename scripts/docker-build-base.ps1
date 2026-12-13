# Build the reusable InnoScale Docker base image (Ubuntu + Node + build tools + api apt).
# Optional: -Push / INNOSCALE_BASE_PUSH=1 tags and pushes to CCR after build.
param(
  [switch]$Push
)
$ErrorActionPreference = "Stop"
if (Get-Variable -Name PSNativeCommandUseErrorActionPreference -ErrorAction SilentlyContinue) {
  $PSNativeCommandUseErrorActionPreference = $false
}
$Root = Resolve-Path (Join-Path $PSScriptRoot "..")
Set-Location $Root

if ($env:INNOSCALE_BASE_PUSH -eq "1" -or $env:INNOSCALE_BASE_PUSH -eq "true") {
  $Push = $true
}

$TagSuffix = "24.04-node24.22.3"
$Tag = if ($env:INNOSCALE_BASE_IMAGE) { $env:INNOSCALE_BASE_IMAGE } else { "innoscale-base:$TagSuffix" }
$Remote = if ($env:INNOSCALE_BASE_REMOTE) { $env:INNOSCALE_BASE_REMOTE } else { "ccr.ccs.tencentyun.com/innoscale/innoscale-base:$TagSuffix" }
$UbuntuImage = if ($env:UBUNTU_IMAGE) { $env:UBUNTU_IMAGE } else { "docker.1ms.run/library/ubuntu:24.04" }
$AptMirror = if ($env:APT_MIRROR) { $env:APT_MIRROR } else { "mirrors.aliyun.com" }
$NpmRegistry = if ($env:NPM_REGISTRY) { $env:NPM_REGISTRY } else { "https://registry.npmmirror.com" }
$NodeDistUrl = if ($env:NODE_DIST_URL) { $env:NODE_DIST_URL } else { "https://cdn.npmmirror.com/binaries/node" }

Write-Host "==> building base image $Tag"
Write-Host "    UBUNTU_IMAGE=$UbuntuImage"
Write-Host "    APT_MIRROR=$AptMirror"

# Prefer buildx when the CLI plugin is present; otherwise fall back to classic
# `docker build` with BuildKit (DOCKER_BUILDKIT=1 requires buildx on Docker 29+).
$env:DOCKER_BUILDKIT = "1"
$buildArgs = @(
  "--progress=plain",
  "-f", "Dockerfile.base",
  "-t", $Tag,
  "--build-arg", "UBUNTU_IMAGE=$UbuntuImage",
  "--build-arg", "NODE_VERSION=24.22.3",
  "--build-arg", "NODE_DIST_URL=$NodeDistUrl",
  "--build-arg", "APT_MIRROR=$AptMirror",
  "--build-arg", "NPM_REGISTRY=$NpmRegistry",
  "."
)
docker buildx version 2>$null | Out-Null
if ($LASTEXITCODE -eq 0) {
  docker buildx build --load @buildArgs
} else {
  docker build @buildArgs
}

if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Write-Host "[ok] $Tag"
docker image inspect $Tag --format "{{.Id}} {{.Size}}"

if ($Push) {
  $login = Join-Path $PSScriptRoot "docker-ccr-login.ps1"
  if (Test-Path $login) {
    Write-Host "==> ensuring CCR login before push"
    & $login
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  }
  Write-Host "==> tagging and pushing $Remote"
  docker tag $Tag $Remote
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  docker push $Remote
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  # Keep BuildKit-friendly local alias in sync with the short tag.
  $short = $Tag
  if ($short.StartsWith("localhost/")) { $short = $short.Substring("localhost/".Length) }
  docker tag $Tag "localhost/$short" | Out-Null
  Write-Host "[ok] pushed $Remote"
}
