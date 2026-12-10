# Local entrypoint on Windows.
# Stack (see docs/架构.md): gateway → web (SPA) + api (Fastify) + opencode sidecar.
# Cloud daily MySQL + daily Keycloak. No Next/innoscale app container.
# Browser: http://127.0.0.1:3000  (/ → web, /api → api, /auth → Keycloak).
# Does NOT start host MySQL, Compose MySQL, or local Keycloak.
$ErrorActionPreference = "Stop"
if (Get-Variable -Name PSNativeCommandUseErrorActionPreference -ErrorAction SilentlyContinue) {
  $PSNativeCommandUseErrorActionPreference = $false
}
$Root = Resolve-Path (Join-Path $PSScriptRoot "..")
Set-Location $Root
# Keep container/image names on product brand, not the host folder name.
$env:COMPOSE_PROJECT_NAME = "innoscale"

$EnvFile = Join-Path $Root ".env.docker.local"
$SealedFile = Join-Path $Root "config\secrets\docker.local.env"
$DefaultOidcIssuer = "http://127.0.0.1:3000/auth/realms/innoscale"
$DefaultOidcAuthorizeUrl = "http://127.0.0.1:3000/auth/realms/innoscale/protocol/openid-connect/auth"
$DefaultOidcTokenUrl = "http://101.35.141.189:8280/realms/innoscale/protocol/openid-connect/token"
$DefaultOidcJwksUrl = "http://101.35.141.189:8280/realms/innoscale/protocol/openid-connect/certs"
$DefaultOidcUserinfoUrl = "http://101.35.141.189:8280/realms/innoscale/protocol/openid-connect/userinfo"
$DefaultOidcUpstreamDiscovery = "http://101.35.141.189:8280/realms/innoscale/.well-known/openid-configuration"
$DefaultOidcClientId = "innoscale-daily"
$PublishPort = 3000

function Read-EnvMap([string]$Path) {
  $map = @{}
  if (-not (Test-Path $Path)) { return $map }
  foreach ($line in [System.IO.File]::ReadAllLines($Path)) {
    if ($line -match '^([A-Za-z_][A-Za-z0-9_]*)=(.*)$') {
      $map[$Matches[1]] = $Matches[2]
    }
  }
  return $map
}

function Set-EnvValue([string]$Path, [string]$Name, [string]$Value) {
  $utf8 = New-Object System.Text.UTF8Encoding $false
  $lines = New-Object System.Collections.Generic.List[string]
  if (Test-Path $Path) {
    foreach ($line in [System.IO.File]::ReadAllLines($Path)) { $lines.Add($line) | Out-Null }
  }
  $found = $false
  for ($i = 0; $i -lt $lines.Count; $i++) {
    if ($lines[$i] -match ("^" + [regex]::Escape($Name) + "=")) {
      $lines[$i] = "$Name=$Value"
      $found = $true
      break
    }
  }
  if (-not $found) { $lines.Add("$Name=$Value") | Out-Null }
  [System.IO.File]::WriteAllText($Path, (($lines.ToArray() -join "`n") + "`n"), $utf8)
}

function Test-TcpPort([string]$TargetHost, [int]$Port, [int]$TimeoutMs = 1000) {
  try {
    $client = New-Object System.Net.Sockets.TcpClient
    $ar = $client.BeginConnect($TargetHost, $Port, $null, $null)
    $ok = $ar.AsyncWaitHandle.WaitOne($TimeoutMs, $false)
    if (-not $ok) { $client.Close(); return $false }
    $client.EndConnect($ar)
    $client.Close()
    return $true
  } catch {
    return $false
  }
}

function Assert-MysqlUrl([string]$Key, [string]$Label, [bool]$Required = $true) {
  $map = Read-EnvMap $EnvFile
  $url = [string]$map[$Key]
  if ([string]::IsNullOrWhiteSpace($url) -or $url.StartsWith("ssm:")) {
    if ($Required) {
      throw "$Key is missing. Materialize config/secrets/docker.local.env from SSM first."
    }
    Write-Host "[ok] $Key unset; $Label stays on business DB fallback"
    return
  }
  if ($url -notmatch '^mysql://') {
    throw "$Key must be a mysql://... cloud daily connection string."
  }
  if ($url -match '@(host\.docker\.internal|127\.0\.0\.1|localhost)[:/]') {
    throw "$Key still points at a local MySQL host. Use the cloud daily instance."
  }
  Write-Host "==> checking cloud daily $Label MySQL"
  # Prefer Node: Windows Store python stubs exit 9009 without a real interpreter.
  $assertJs = Join-Path $PSScriptRoot "assert-mysql-url.mjs"
  $assertPy = Join-Path $PSScriptRoot "assert-mysql-url.py"
  if (Test-Path $assertJs) {
    & node $assertJs $url
  } else {
    & python $assertPy $url
  }
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

function Assert-DatabaseReady {
  Assert-MysqlUrl "DATABASE_URL" "business" $true
  Assert-MysqlUrl "BILLING_DATABASE_URL" "billing" $true
}

function Test-NeedsSameOriginOidc([string]$Issuer) {
  if ([string]::IsNullOrWhiteSpace($Issuer)) { return $true }
  if ($Issuer -match 'localhost:8280|127\.0\.0\.1:8280') { return $true }
  # Legacy direct-to-Keycloak-IP issuer (with or without /auth).
  if ($Issuer -match '101\.35\.141\.189:8280') { return $true }
  return $false
}

function Ensure-CloudOidc {
  $map = Read-EnvMap $EnvFile
  $issuer = [string]$map["AUTH_OIDC_ISSUER"]
  $clientId = [string]$map["AUTH_OIDC_CLIENT_ID"]
  if (Test-NeedsSameOriginOidc $issuer) {
    Set-EnvValue $EnvFile "AUTH_OIDC_ISSUER" $DefaultOidcIssuer
    Set-EnvValue $EnvFile "AUTH_OIDC_AUTHORIZE_URL" $DefaultOidcAuthorizeUrl
    Set-EnvValue $EnvFile "AUTH_OIDC_TOKEN_URL" $DefaultOidcTokenUrl
    Set-EnvValue $EnvFile "AUTH_OIDC_JWKS_URL" $DefaultOidcJwksUrl
    Set-EnvValue $EnvFile "AUTH_OIDC_USERINFO_URL" $DefaultOidcUserinfoUrl
    $issuer = $DefaultOidcIssuer
    Write-Host "[ok] AUTH_OIDC_* -> same-origin /auth + upstream token/jwks"
  } else {
    Write-Host "[ok] AUTH_OIDC_ISSUER kept: $issuer"
  }
  if ([string]::IsNullOrWhiteSpace($clientId) -or $clientId -eq "innoscale-local") {
    Set-EnvValue $EnvFile "AUTH_OIDC_CLIENT_ID" $DefaultOidcClientId
    Write-Host "[ok] AUTH_OIDC_CLIENT_ID -> $DefaultOidcClientId"
  }
  # App no longer runs Keycloak; drop leftover local identity-db keys if present.
  foreach ($key in @("KC_DB", "KC_DB_URL", "KC_DB_USERNAME", "KC_DB_PASSWORD")) {
    if ($map.ContainsKey($key)) {
      Set-EnvValue $EnvFile $key ""
    }
  }
}

function Assert-OidcIssuerReady {
  $map = Read-EnvMap $EnvFile
  $tokenUrl = [string]$map["AUTH_OIDC_TOKEN_URL"]
  # Probe upstream Keycloak directly (gateway is not up yet).
  $discovery = $DefaultOidcUpstreamDiscovery
  if (-not [string]::IsNullOrWhiteSpace($tokenUrl) -and $tokenUrl -match '^(https?://[^/]+/realms/[^/]+)/') {
    $discovery = $Matches[1] + "/.well-known/openid-configuration"
  }
  try {
    $resp = Invoke-WebRequest -Uri $discovery -UseBasicParsing -TimeoutSec 10
    if ($resp.StatusCode -ge 200 -and $resp.StatusCode -lt 300) {
      Write-Host "[ok] cloud Keycloak ready: $discovery"
      return
    }
    Write-Host "[warn] cloud Keycloak HTTP $($resp.StatusCode) at $discovery; continuing app start (login will fail until daily Keycloak recovers)"
  } catch {
    Write-Host "[warn] cloud Keycloak not reachable at $discovery ($($_.Exception.Message)); continuing app start (login will fail until daily Keycloak recovers)"
  }
}

function Get-PublishPort {
  $map = Read-EnvMap $EnvFile
  $raw = [string]$map["PUBLISH_PORT"]
  if ($raw -match '^\d+$') { return [int]$raw }
  return 3000
}

function Assert-HttpReady([int]$Port) {
  $url = "http://127.0.0.1:$Port/login"
  $deadline = (Get-Date).AddSeconds(90)
  while ((Get-Date) -lt $deadline) {
    try {
      $resp = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 5
      if ($resp.StatusCode -ge 200 -and $resp.StatusCode -lt 500) {
        Write-Host "[ok] app ready: $url (HTTP $($resp.StatusCode))"
        return
      }
    } catch {
      Start-Sleep -Seconds 2
      continue
    }
    Start-Sleep -Seconds 2
  }
  throw "App did not become ready at $url"
}

if ($env:INNOSCALE_LOCAL_ENV_ONLY -eq "true" -and -not (Test-Path $EnvFile)) {
  throw "Local env file is required when INNOSCALE_LOCAL_ENV_ONLY=true."
}

if ((Test-Path $SealedFile) -and $env:INNOSCALE_LOCAL_ENV_ONLY -ne "true") {
  $CurrentConfig = Read-EnvMap $EnvFile
  $SealedConfig = Read-EnvMap $SealedFile
  if ($CurrentConfig["BILLING_DATABASE_URL"] -and -not $SealedConfig["BILLING_DATABASE_URL"]) {
    Write-Host "[ok] keeping local Daily configuration after billing cutover"
  } else {
    try {
      & (Join-Path $PSScriptRoot "ssm-env.ps1") materialize $SealedFile $EnvFile
      if ($LASTEXITCODE -ne 0) { throw "ssm-env materialize exited $LASTEXITCODE" }
    } catch {
      if (Test-Path $EnvFile) {
        Write-Host "[warn] SSM materialize failed ($($_.Exception.Message)); reusing existing $EnvFile"
      } else {
        throw
      }
    }
  }
}

if (-not (Test-Path $SealedFile) -and -not (Test-Path $EnvFile)) {
  $bytes = New-Object byte[] 32
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $secret = [Convert]::ToBase64String($bytes)
  $hex24 = New-Object byte[] 24
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($hex24)
  $opencodePassword = [BitConverter]::ToString($hex24).Replace("-", "").ToLowerInvariant()
  $hex32 = New-Object byte[] 32
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($hex32)
  $relayKey = [BitConverter]::ToString($hex32).Replace("-", "").ToLowerInvariant()
  $text = @"
# 本地 Docker。只改这一个文件。
# 启动：.\scripts\docker-up-local.ps1
# 浏览器：http://127.0.0.1:3000
PUBLISH_PORT=3000
HOST_WORKSPACE_PATH=./workspace
WORKSPACE_ROOTS=/research
AUTH_MODE=local
# Keycloak OIDC against the cloud daily IdP. Application client settings only.
AUTH_OIDC_PROVIDER=keycloak
AUTH_OIDC_ENABLED=true
# Billing: free grant on with explicit deadline; enforcement follows sealed env / overrides.
BILLING_ENFORCEMENT_ENABLED=false
BILLING_FREE_GRANT_ENABLED=true
BILLING_FREE_GRANT_UNTIL=2027-01-01T23:59:59+08:00
BILLING_PERIOD_FREE_CREDITS=5000
AUTH_OIDC_ISSUER=$DefaultOidcIssuer
AUTH_OIDC_CLIENT_ID=$DefaultOidcClientId
AUTH_OIDC_CLIENT_SECRET=
AUTH_OIDC_REDIRECT_URI=http://127.0.0.1:3000/api/auth/oidc/callback
AUTH_OIDC_ALLOW_HTTP=true
AUTH_OIDC_AUTHORIZE_URL=$DefaultOidcAuthorizeUrl
AUTH_OIDC_TOKEN_URL=$DefaultOidcTokenUrl
AUTH_OIDC_JWKS_URL=$DefaultOidcJwksUrl
AUTH_OIDC_USERINFO_URL=$DefaultOidcUserinfoUrl
AUTH_OIDC_SCOPE=
AUTH_OIDC_REQUIRE_NONCE=true
AUTH_OIDC_REQUIRE_EMAIL_VERIFIED=true
AUTH_SINGLE_ADMIN=false
AUTH_COOKIE_SECURE=false
AUTH_SECRET=$secret
DEEPSEEK_API_KEY=none
DEEPSEEK_BASE_URL=https://tokenhub.tencentmaas.com/v1
LLM_PROVIDER=deepseek
LLM_MODEL=deepseek-v4.1-flash
# Prefer SSM materialize for DATABASE_URL / BILLING_DATABASE_URL (cloud daily MySQL).
DATABASE_URL=
BILLING_DATABASE_URL=
COS_BUCKET=
COS_REGION=ap-shanghai
COS_KEY_PREFIX=agent
COS_SECRET_ID=
COS_SECRET_KEY=
TOKENHUB_SECRET_ID=
TOKENHUB_SECRET_KEY=
TOKENHUB_REGION=ap-guangzhou
# Agent 运行时：仅 opencode（经控制面 apps/api）。legacy UIMessage 循环已退役。
AGENT_RUNTIME=opencode
# 仅 opencode 需要：sidecar 密码与模型中转密钥。两处都要有值才能启动 opencode 运行时。
OPENCODE_PASSWORD=$opencodePassword
RELAY_KEY=$relayKey
# 可选：逗号分隔的工具动作名，Gateway 在每个 OpenCode 会话里拒绝它们。留空不拒绝。
OPENCODE_FORCE_DENY=
# 后端埋点：off | local | cls（默认 off）
TELEMETRY_MODE=off
TELEMETRY_ENV=daily
TELEMETRY_LOG_DIR=/app/data/telemetry
TELEMETRY_LOCAL_LOG_MAX_MB=512
CLS_REGION=ap-shanghai
CLS_INTERNAL=false
CLS_TOPIC_ID=
CLS_SECRET_ID=
CLS_SECRET_KEY=
"@
  $utf8 = New-Object System.Text.UTF8Encoding $false
  [System.IO.File]::WriteAllText($EnvFile, $text.Trim() + "`n", $utf8)
  Write-Host "Created .env.docker.local"
}

# Materialize overwrites the runtime env file; re-assert cloud OIDC afterwards.
Ensure-CloudOidc

# I7: only OpenCode remains. SSM materialize can drop AGENT_RUNTIME; force opencode.
$wantedRuntime = if ($env:INNOSCALE_AGENT_RUNTIME) { $env:INNOSCALE_AGENT_RUNTIME.Trim() } else { "opencode" }
if ($wantedRuntime -ne "opencode") {
  throw "INNOSCALE_AGENT_RUNTIME must be opencode (legacy was removed in I7)"
}
$runtimeMap = Read-EnvMap $EnvFile
if ($runtimeMap["AGENT_RUNTIME"] -ne $wantedRuntime) {
  $runtimeLines = @([System.IO.File]::ReadAllLines($EnvFile))
  $replaced = $false
  $runtimeLines = $runtimeLines | ForEach-Object {
    if ($_ -match '^AGENT_RUNTIME=') { $replaced = $true; "AGENT_RUNTIME=$wantedRuntime" } else { $_ }
  }
  if (-not $replaced) { $runtimeLines += "AGENT_RUNTIME=$wantedRuntime" }
  if ($wantedRuntime -eq "opencode") {
    if (-not $runtimeMap["OPENCODE_PASSWORD"]) {
      $hex24 = New-Object byte[] 24
      [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($hex24)
      $runtimeLines += "OPENCODE_PASSWORD=" + ([BitConverter]::ToString($hex24).Replace("-", "").ToLowerInvariant())
    }
    if (-not $runtimeMap["RELAY_KEY"]) {
      $hex32 = New-Object byte[] 32
      [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($hex32)
      $runtimeLines += "RELAY_KEY=" + ([BitConverter]::ToString($hex32).Replace("-", "").ToLowerInvariant())
    }
  }
  $utf8Runtime = New-Object System.Text.UTF8Encoding $false
  [System.IO.File]::WriteAllLines((Resolve-Path $EnvFile), $runtimeLines, $utf8Runtime)
  Write-Host "AGENT_RUNTIME set to $wantedRuntime"
}

# Local acceptance uses the docker sandbox provider. Online must not set these.
if ($wantedRuntime -eq "opencode") {
  $sandboxMap = Read-EnvMap $EnvFile
  $workspaceRoot = "./workspace"
  if ($sandboxMap["HOST_WORKSPACE_PATH"]) { $workspaceRoot = $sandboxMap["HOST_WORKSPACE_PATH"] }
  if (-not [System.IO.Path]::IsPathRooted($workspaceRoot)) {
    $workspaceRoot = Join-Path $Root $workspaceRoot
  }
  $workspaceRoot = ((Resolve-Path $workspaceRoot).Path) -replace '\\', '/'
  $sandboxWanted = [ordered]@{
    SANDBOX_MODE = "remote"
    SANDBOX_PROVIDER = "docker"
    SANDBOX_DOCKER_ALLOWED = "true"
    SANDBOX_RUNTIME_IMAGE = "innoscale-opencode:latest"
    SANDBOX_RUNTIME_PIN = "2.1.4"
    SANDBOX_RUNTIME_COMMAND = "serve --hostname 0.0.0.0 --port 4096"
    SANDBOX_DOCKER_NETWORK = "innoscale_default"
    SANDBOX_DOCKER_ENDPOINT = "network"
    SANDBOX_DOCKER_ISOLATION = "off"
    SANDBOX_DOCKER_PATH_MAP = "/research=$workspaceRoot"
    SANDBOX_CHECKPOINTS = "off"
    SANDBOX_RELAY_BASE_URL = "http://api:8787/relay/v1"
  }
  $sandboxLines = @([System.IO.File]::ReadAllLines($EnvFile))
  foreach ($key in @($sandboxWanted.Keys)) {
    $value = $sandboxWanted[$key]
    $pattern = "^$([regex]::Escape($key))="
    $hit = $false
    $next = New-Object System.Collections.Generic.List[string]
    foreach ($line in $sandboxLines) {
      if ($line -match $pattern) { $hit = $true; $next.Add("$key=$value") } else { $next.Add([string]$line) }
    }
    if (-not $hit) { $next.Add("$key=$value") }
    $sandboxLines = @($next)
  }
  $utf8Sandbox = New-Object System.Text.UTF8Encoding $false
  [System.IO.File]::WriteAllLines((Resolve-Path $EnvFile), $sandboxLines, $utf8Sandbox)
  Write-Host "Sandbox provider set to local docker"
}

$hostPath = "./workspace"
$map = Read-EnvMap $EnvFile
if ($map.ContainsKey("HOST_WORKSPACE_PATH") -and $map["HOST_WORKSPACE_PATH"]) {
  $hostPath = $map["HOST_WORKSPACE_PATH"]
}
if (-not [System.IO.Path]::IsPathRooted($hostPath)) {
  $hostPath = Join-Path $Root $hostPath
}
New-Item -ItemType Directory -Force -Path $hostPath | Out-Null
# Per-user workspace dirs are <HOST_WORKSPACE_PATH>/users/<userId>. Create the
# shared prefix on the host so the container app user can mkdir without EACCES.
New-Item -ItemType Directory -Force -Path (Join-Path $hostPath "users") | Out-Null

Write-Host "==> checking dependencies"
Assert-DatabaseReady
Write-Host "==> checking cloud daily Keycloak"
Assert-OidcIssuerReady
$PublishPort = Get-PublishPort

# Prefer not leaving a Compose MySQL running for this project.
docker compose --env-file $EnvFile -f docker-compose.yml -f docker-compose.local.yml stop mysql 2>$null | Out-Null

# docker-compose.local.yml defaults to linux/arm64 (Apple Silicon). Match the
# Docker Engine arch so amd64 Windows/Linux hosts do not fail FROM local images.
if ([string]::IsNullOrWhiteSpace($env:INNOSCALE_PLATFORM)) {
  $engineArch = (docker version --format "{{.Server.Arch}}" 2>$null)
  if ($engineArch -eq "arm64") { $env:INNOSCALE_PLATFORM = "linux/arm64" }
  else { $env:INNOSCALE_PLATFORM = "linux/amd64" }
  Write-Host "==> INNOSCALE_PLATFORM=$($env:INNOSCALE_PLATFORM) (engine arch=$engineArch)"
}

# Short names like innoscale-base resolve to docker.io/library/... and some
# registry mirrors reject them. Keep the canonical local tag, then also publish
# a localhost/ alias so BuildKit uses the local image without a registry lookup.
function Resolve-LocalBuildImage([string]$Canonical) {
  $alias = if ($Canonical.StartsWith("localhost/")) { $Canonical } else { "localhost/$Canonical" }
  $exists = docker image inspect $Canonical 2>$null
  if (-not $exists) {
    $exists = docker image inspect $alias 2>$null
    if ($exists) {
      docker tag $alias $Canonical | Out-Null
    }
  }
  return @{ Canonical = $Canonical; Alias = $alias }
}

$BaseImage = if ($env:BASE_IMAGE) { $env:BASE_IMAGE } elseif ($env:INNOSCALE_BASE_IMAGE) { $env:INNOSCALE_BASE_IMAGE } else { "innoscale-base:24.04-node24.22.3" }
$baseRef = Resolve-LocalBuildImage $BaseImage
$baseExists = docker image inspect $baseRef.Canonical 2>$null
if (-not $baseExists) {
  Write-Host "==> base image missing, building $($baseRef.Canonical)"
  & (Join-Path $PSScriptRoot "docker-build-base.ps1")
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
docker tag $baseRef.Canonical $baseRef.Alias | Out-Null
$env:BASE_IMAGE = $baseRef.Alias
Write-Host "==> using local build image BASE_IMAGE=$($env:BASE_IMAGE)"

$agentRuntime = Read-EnvMap $EnvFile
if ($agentRuntime["AGENT_RUNTIME"] -and $agentRuntime["AGENT_RUNTIME"] -ne "opencode") {
  throw "AGENT_RUNTIME must be opencode (legacy was removed in I7), got: $($agentRuntime['AGENT_RUNTIME'])"
}
Write-Host "Topology: L1 gateway → L2a web + L2b api | L3 opencode | L4 cloud daily (docs/架构.md)"
Write-Host "Agent runtime: opencode only"

$composeFiles = @(
  "-f", "docker-compose.yml",
  "-f", "docker-compose.local.yml",
  "-f", "docker-compose.gateway.local.yml"
)
if ($env:INNOSCALE_LOCAL_HTTPS -eq "true") {
  $tlsCert = Join-Path $Root "deploy\tls-local\fullchain.pem"
  if (-not (Test-Path $tlsCert) -or (Get-Item $tlsCert).Length -eq 0) {
    throw "Run scripts/local-tls.sh before INNOSCALE_LOCAL_HTTPS=true."
  }
  $composeFiles += @("-f", "docker-compose.https.local.yml")
  Write-Host "Local HTTPS enabled: https://localhost:8443 (also http://127.0.0.1:$PublishPort via gateway)"
}

Write-Host "==> building and starting web + api + opencode + gateway (daily MySQL, same-origin /auth)"
docker compose --env-file $EnvFile @composeFiles up -d --build @args
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

# Nginx caches upstream IPs. Reload after compose recreates web/api.
$gateway = docker ps --format "{{.Names}}" | Select-String -Pattern "gateway" | Select-Object -First 1
if ($gateway) {
  docker exec $gateway.Line.Trim() nginx -s reload | Out-Null
  Write-Host "[ok] reloaded gateway upstreams"
}

Write-Host "==> verifying services"
Assert-HttpReady $PublishPort
try {
  $authProbe = Invoke-WebRequest -Uri "http://127.0.0.1:$PublishPort/auth/realms/innoscale/.well-known/openid-configuration" -UseBasicParsing -TimeoutSec 10
  if ($authProbe.StatusCode -ge 200 -and $authProbe.StatusCode -lt 300) {
    Write-Host "[ok] same-origin /auth ready via gateway"
  }
} catch {
  Write-Host "[warn] gateway /auth probe failed; check deploy/nginx/gateway.local.conf and daily Keycloak"
}
Write-Host "Ready: http://127.0.0.1:$PublishPort  (/ → web, /api → api, /auth → Keycloak)"
