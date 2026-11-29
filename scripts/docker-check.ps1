# Fast tsc/lint/test using innoscale-deps (node_modules stays inside the image).
$ErrorActionPreference = "Stop"
$Root = Resolve-Path (Join-Path $PSScriptRoot "..")
Set-Location $Root

$Tag = if ($env:INNOSCALE_DEPS_IMAGE) { $env:INNOSCALE_DEPS_IMAGE } else { "innoscale-deps:24.04-node24.22.3" }
$ForceRebuild = ($env:FORCE_DEPS_REBUILD -eq "1")

docker image inspect $Tag 2>$null | Out-Null
if ($ForceRebuild -or ($LASTEXITCODE -ne 0)) {
  & (Join-Path $PSScriptRoot "docker-build-deps.ps1")
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

$Cmd = if ($args.Count -gt 0) { ($args -join " ") } else { "npx tsc --noEmit && npm run lint && npm test" }
Write-Host "==> docker check via $Tag"
Write-Host "    $Cmd"

# Mount host repo at /src (read-only). Entrypoint copies source into /app; node_modules stays from image.
docker run --rm `
  -v "${Root}:/src:ro" `
  -w /app `
  -e NEXT_TELEMETRY_DISABLED=1 `
  $Tag `
  $Cmd

exit $LASTEXITCODE
