# Local entrypoint on Windows.
# Uses cloud daily MySQL + cloud daily Keycloak; builds/starts app + Nginx gateway.
# Browser stays on http://127.0.0.1:3000; /auth is proxied to daily Keycloak.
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
  # Prefer Node (always present for this repo). Python is optional; the
  # Windows Store python stub often returns exit 9009 without a real interpreter.
  & node (Join-Path $PSScriptRoot "assert-mysql-url.mjs") $url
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

function New-HexSecret([int]$ByteCount) {
  $bytes = New-Object byte[] $ByteCount
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  return [BitConverter]::ToString($bytes).Replace("-", "").ToLowerInvariant()
}

function Ensure-OpencodeRuntimeEnv([string]$PreviousPassword, [string]$PreviousRelayKey) {
  $map = Read-EnvMap $EnvFile
  $runtime = [string]$map["AGENT_RUNTIME"]
  if ([string]::IsNullOrWhiteSpace($runtime)) {
    throw "AGENT_RUNTIME is missing after materialize. Set it in config/secrets/docker.local.env (acceptance expects opencode)."
  }
  if ($runtime -ne "legacy" -and $runtime -ne "opencode") {
    throw "AGENT_RUNTIME must be legacy|opencode (got '$runtime'). Refusing to start."
  }

  $password = [string]$map["OPENCODE_PASSWORD"]
  if ([string]::IsNullOrWhiteSpace($password)) {
    $password = if (-not [string]::IsNullOrWhiteSpace($PreviousPassword)) { $PreviousPassword } else { New-HexSecret 24 }
    Set-EnvValue $EnvFile "OPENCODE_PASSWORD" $password
    Write-Host "[ok] OPENCODE_PASSWORD -> generated/preserved for local sidecar"
  }

  $relayKey = [string]$map["RELAY_KEY"]
  if ([string]::IsNullOrWhiteSpace($relayKey)) {
    $relayKey = if (-not [string]::IsNullOrWhiteSpace($PreviousRelayKey)) { $PreviousRelayKey } else { New-HexSecret 32 }
    Set-EnvValue $EnvFile "RELAY_KEY" $relayKey
    Write-Host "[ok] RELAY_KEY -> generated/preserved for model relay"
  }

  if (-not $map.ContainsKey("OPENCODE_FORCE_DENY")) {
    Set-EnvValue $EnvFile "OPENCODE_FORCE_DENY" ""
  }

  Write-Host "[ok] AGENT_RUNTIME=$runtime"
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
  } catch {
    throw "Cloud Keycloak is not reachable at $discovery. Local startup no longer starts Keycloak."
  }
  throw "Cloud Keycloak is not reachable at $discovery. Local startup no longer starts Keycloak."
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

# Preserve sidecar secrets across SSM materialize (sealed file does not own them).
$previousEnv = Read-EnvMap $EnvFile
$previousOpencodePassword = [string]$previousEnv["OPENCODE_PASSWORD"]
$previousRelayKey = [string]$previousEnv["RELAY_KEY"]

if ((Test-Path $SealedFile) -and $env:INNOSCALE_LOCAL_ENV_ONLY -ne "true") {
  & (Join-Path $PSScriptRoot "ssm-env.ps1") materialize $SealedFile $EnvFile
}

if (-not (Test-Path $SealedFile) -and -not (Test-Path $EnvFile)) {
  $bytes = New-Object byte[] 32
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $secret = [Convert]::ToBase64String($bytes)
  $opencodePassword = New-HexSecret 24
  $relayKey = New-HexSecret 32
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
BILLING_ENFORCEMENT_ENABLED=true
BILLING_FREE_GRANT_ENABLED=true
BILLING_FREE_GRANT_UNTIL=2027-01-01T23:59:59+08:00
BILLING_PERIOD_FREE_CREDITS=5000
COS_BUCKET=
COS_REGION=ap-shanghai
COS_KEY_PREFIX=agent
COS_SECRET_ID=
COS_SECRET_KEY=
# Agent 运行时：legacy = Next 进程内的 AI SDK 循环；opencode = 经控制面 apps/api 的 OpenCode 2.1.4（见 docs/开发说明.md）。
AGENT_RUNTIME=opencode
# 仅 opencode 需要：sidecar 密码与模型中转密钥。两处都要有值才能启动 opencode 运行时。
OPENCODE_PASSWORD=$opencodePassword
RELAY_KEY=$relayKey
# 可选：逗号分隔的工具动作名，Gateway 在每个 OpenCode 会话里拒绝它们。留空不拒绝。
OPENCODE_FORCE_DENY=
"@
  $utf8 = New-Object System.Text.UTF8Encoding $false
  [System.IO.File]::WriteAllText($EnvFile, $text.Trim() + "`n", $utf8)
  Write-Host "Created .env.docker.local"
}

# Materialize overwrites the runtime env file; re-assert cloud OIDC + OpenCode keys afterwards.
Ensure-CloudOidc
Ensure-OpencodeRuntimeEnv $previousOpencodePassword $previousRelayKey

$hostPath = "./workspace"
$map = Read-EnvMap $EnvFile
if ($map.ContainsKey("HOST_WORKSPACE_PATH") -and $map["HOST_WORKSPACE_PATH"]) {
  $hostPath = $map["HOST_WORKSPACE_PATH"]
}
if (-not [System.IO.Path]::IsPathRooted($hostPath)) {
  $hostPath = Join-Path $Root $hostPath
}
New-Item -ItemType Directory -Force -Path $hostPath | Out-Null

Write-Host "==> checking dependencies"
Assert-DatabaseReady
Write-Host "==> checking cloud daily Keycloak"
Assert-OidcIssuerReady
$PublishPort = Get-PublishPort

# Prefer not leaving a Compose MySQL running for this project.
docker compose --env-file $EnvFile -f docker-compose.yml -f docker-compose.local.yml stop mysql 2>$null | Out-Null

$BaseImage = if ($env:BASE_IMAGE) { $env:BASE_IMAGE } elseif ($env:INNOSCALE_BASE_IMAGE) { $env:INNOSCALE_BASE_IMAGE } else { "innoscale-base:24.04-node24.22.3" }
$env:BASE_IMAGE = $BaseImage
$DepsImage = if ($env:DEPS_IMAGE) { $env:DEPS_IMAGE } elseif ($env:INNOSCALE_DEPS_IMAGE) { $env:INNOSCALE_DEPS_IMAGE } else { "innoscale-deps:24.04-node24.22.3" }
$env:DEPS_IMAGE = $DepsImage
# Windows PowerShell treats native stderr as terminating when ErrorActionPreference=Stop;
# probe with Continue so a missing image falls through to the build path.
function Test-DockerImage([string]$Name) {
  $prev = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    docker image inspect $Name 1>$null 2>$null
    return ($LASTEXITCODE -eq 0)
  } finally {
    $ErrorActionPreference = $prev
  }
}
if (-not (Test-DockerImage $BaseImage)) {
  Write-Host "==> base image missing, building $BaseImage"
  & (Join-Path $PSScriptRoot "docker-build-base.ps1")
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
if (-not (Test-DockerImage $DepsImage)) {
  Write-Host "==> deps image missing, building $DepsImage (skips npm ci in app build)"
  & (Join-Path $PSScriptRoot "docker-build-deps.ps1")
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

# AGENT_RUNTIME=opencode needs the "opencode" Compose profile (api + opencode services).
$agentRuntime = Read-EnvMap $EnvFile
if ($agentRuntime["AGENT_RUNTIME"] -eq "opencode") {
  $profiles = @($env:COMPOSE_PROFILES -split "," | Where-Object { $_ }) + @("opencode")
  $env:COMPOSE_PROFILES = ($profiles | Select-Object -Unique) -join ","
  Write-Host "Agent runtime: opencode (starting api + opencode sidecar)"
}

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

Write-Host "==> building and starting app + gateway (cloud daily MySQL, same-origin /auth)"
docker compose --env-file $EnvFile @composeFiles up -d --build @args
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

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
Write-Host "http://127.0.0.1:$PublishPort"
