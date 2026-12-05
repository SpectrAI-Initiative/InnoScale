# Build innoscale-deps (base + node_modules) for app image builds and docker-check.
$ErrorActionPreference = "Stop"
$Root = Resolve-Path (Join-Path $PSScriptRoot "..")
Set-Location $Root

$Base = if ($env:INNOSCALE_BASE_IMAGE) { $env:INNOSCALE_BASE_IMAGE } else { "innoscale-base:24.04-node24.22.3" }
$Tag = if ($env:INNOSCALE_DEPS_IMAGE) { $env:INNOSCALE_DEPS_IMAGE } else { "innoscale-deps:24.04-node24.22.3" }
$Registry = if ($env:NPM_REGISTRY) { $env:NPM_REGISTRY } else { "https://registry.npmmirror.com" }

if (-not (docker image inspect $Base 2>$null)) {
  Write-Host "==> base missing, building $Base"
  & (Join-Path $PSScriptRoot "docker-build-base.ps1")
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

Write-Host "==> building deps image $Tag from $Base"
docker build `
  -f Dockerfile.deps `
  -t $Tag `
  --provenance=false `
  --sbom=false `
  --build-arg "BASE_IMAGE=$Base" `
  --build-arg "NPM_REGISTRY=$Registry" `
  --build-arg "CANVAS_BINARY_HOST=https://registry.npmmirror.com/-/binary/canvas" `
  .

if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Write-Host "[ok] $Tag"
docker image inspect $Tag --format "{{.Id}} {{.Size}}"
