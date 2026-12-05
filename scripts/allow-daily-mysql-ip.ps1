# Add this machine's public IPv4 (/32) to the inbound rules of every security
# group bound to daily business + billing MySQL. Does not touch prod.
# Credentials: TENCENTCLOUD_SECRET_ID/KEY or Desktop\SecretKey.csv (same as ssm-env.ps1).
param(
  [string]$Cidr,
  [string]$RegionName = "ap-shanghai",
  [string[]]$InstanceNames = @("innoscale-biz-daily", "innoscale-billing-daily")
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Web.Extensions
$serializer = New-Object System.Web.Script.Serialization.JavaScriptSerializer
$serializer.MaxJsonLength = [int]::MaxValue

function Get-CloudCredentials {
  if ($env:TENCENTCLOUD_SECRET_ID -and $env:TENCENTCLOUD_SECRET_KEY) {
    return @{ SecretId = $env:TENCENTCLOUD_SECRET_ID.Trim(); SecretKey = $env:TENCENTCLOUD_SECRET_KEY.Trim() }
  }
  $csvPath = Join-Path $env:USERPROFILE "Desktop\SecretKey.csv"
  if (-not (Test-Path $csvPath)) {
    throw "Set TENCENTCLOUD_SECRET_ID and TENCENTCLOUD_SECRET_KEY, or place SecretKey.csv on the Desktop."
  }
  $row = Import-Csv $csvPath | Select-Object -First 1
  return @{ SecretId = $row.SecretId.Trim(); SecretKey = $row.SecretKey.Trim() }
}

function Get-TencentCloudSign {
  param([string]$SecretId,[string]$SecretKey,[string]$Service,[string]$HostName,[string]$Action,[string]$Version,[string]$Region,[string]$Payload)
  $timestamp = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  $date = [DateTime]::UtcNow.ToString("yyyy-MM-dd")
  $canonicalHeaders = "content-type:application/json; charset=utf-8`nhost:$HostName`n"
  $signedHeaders = "content-type;host"
  $sha256 = [System.Security.Cryptography.SHA256]::Create()
  $hashedRequestPayload = ([BitConverter]::ToString($sha256.ComputeHash([Text.Encoding]::UTF8.GetBytes($Payload)))).Replace("-","").ToLower()
  $canonicalRequest = "POST`n/`n`n$canonicalHeaders`n$signedHeaders`n$hashedRequestPayload"
  $credentialScope = "$date/$Service/tc3_request"
  $hashedCanonicalRequest = ([BitConverter]::ToString($sha256.ComputeHash([Text.Encoding]::UTF8.GetBytes($canonicalRequest)))).Replace("-","").ToLower()
  $stringToSign = "TC3-HMAC-SHA256`n$timestamp`n$credentialScope`n$hashedCanonicalRequest"
  function HmacSha256Bytes([byte[]]$key,[string]$msg) {
    $h = [System.Security.Cryptography.HMACSHA256]::new($key)
    try { $h.ComputeHash([Text.Encoding]::UTF8.GetBytes($msg)) } finally { $h.Dispose() }
  }
  $secretDate = HmacSha256Bytes ([Text.Encoding]::UTF8.GetBytes("TC3$SecretKey")) $date
  $secretService = HmacSha256Bytes $secretDate $Service
  $secretSigning = HmacSha256Bytes $secretService "tc3_request"
  $signature = ([BitConverter]::ToString((HmacSha256Bytes $secretSigning $stringToSign))).Replace("-","").ToLower()
  return @{
    Authorization = "TC3-HMAC-SHA256 Credential=$SecretId/$credentialScope, SignedHeaders=$signedHeaders, Signature=$signature"
    "Content-Type" = "application/json; charset=utf-8"
    Host = $HostName
    "X-TC-Action" = $Action
    "X-TC-Timestamp" = "$timestamp"
    "X-TC-Version" = $Version
    "X-TC-Region" = $Region
  }
}

function Invoke-TcApi {
  param([hashtable]$Cred,[string]$Service,[string]$HostName,[string]$Action,[string]$Version,[hashtable]$Payload)
  $payloadStr = $serializer.Serialize($Payload)
  $headers = Get-TencentCloudSign $Cred.SecretId $Cred.SecretKey $Service $HostName $Action $Version $RegionName $payloadStr
  try {
    $raw = Invoke-WebRequest -Method POST -Uri "https://$HostName" -Headers $headers -Body ([Text.Encoding]::UTF8.GetBytes($payloadStr)) -UseBasicParsing
    $parsed = $serializer.DeserializeObject($raw.Content)
  } catch {
    $resp = $_.Exception.Response
    if (-not $resp) { throw }
    $parsed = $serializer.DeserializeObject((New-Object IO.StreamReader($resp.GetResponseStream())).ReadToEnd())
  }
  $response = $parsed["Response"]
  if ($response.ContainsKey("Error") -and $response["Error"]) {
    $err = $response["Error"]
    throw "$Action failed: $($err['Code']) $($err['Message'])"
  }
  return $response
}

function Resolve-PublicIpv4 {
  $endpoints = @(
    "https://ipv4.icanhazip.com",
    "https://api.ipify.org",
    "https://ifconfig.me/ip"
  )
  foreach ($url in $endpoints) {
    try {
      $raw = (Invoke-RestMethod -Uri $url -TimeoutSec 10).ToString().Trim()
      if ($raw -match '^\d{1,3}(\.\d{1,3}){3}$') { return $raw }
    } catch {
      continue
    }
  }
  throw "Could not resolve a public IPv4 address."
}

$cred = Get-CloudCredentials
if ([string]::IsNullOrWhiteSpace($Cidr)) {
  $ip = Resolve-PublicIpv4
  $Cidr = "$ip/32"
}
if ($Cidr -notmatch '^\d{1,3}(\.\d{1,3}){3}/\d{1,2}$') {
  throw "Cidr must look like A.B.C.D/32 (got '$Cidr')"
}
Write-Host "Allowing $Cidr on daily MySQL security groups ($RegionName)"

$instances = Invoke-TcApi $cred "cdb" "cdb.tencentcloudapi.com" "DescribeDBInstances" "2017-03-20" @{ Limit = 100 }
$items = @($instances["Items"])
$targets = @()
foreach ($name in $InstanceNames) {
  $match = $items | Where-Object { $_["InstanceName"] -eq $name } | Select-Object -First 1
  if (-not $match) { throw "Daily instance not found: $name" }
  $targets += $match
}

$touched = New-Object "System.Collections.Generic.HashSet[string]"
foreach ($inst in $targets) {
  $instanceId = [string]$inst["InstanceId"]
  $instanceName = [string]$inst["InstanceName"]
  $sgResp = Invoke-TcApi $cred "cdb" "cdb.tencentcloudapi.com" "DescribeDBSecurityGroups" "2017-03-20" @{ InstanceId = $instanceId }
  $groups = @($sgResp["Groups"])
  if ($groups.Count -eq 0) { throw "No security groups bound to $instanceName ($instanceId)" }
  foreach ($group in $groups) {
    $sgId = [string]$group["SecurityGroupId"]
    if (-not $touched.Add($sgId)) { continue }
    $policy = Invoke-TcApi $cred "vpc" "vpc.tencentcloudapi.com" "DescribeSecurityGroupPolicies" "2017-03-12" @{ SecurityGroupId = $sgId }
    $ingress = @($policy["SecurityGroupPolicySet"]["Ingress"])
    $already = $false
    foreach ($rule in $ingress) {
      if ([string]$rule["CidrBlock"] -eq $Cidr -and [string]$rule["Protocol"] -match '^(TCP|ALL)$' -and ([string]$rule["Port"] -eq "3306" -or [string]$rule["Port"] -eq "ALL")) {
        $already = $true
        break
      }
    }
    if ($already) {
      Write-Host "[ok] $sgId already allows $Cidr (via $instanceName)"
      continue
    }
    $null = Invoke-TcApi $cred "vpc" "vpc.tencentcloudapi.com" "CreateSecurityGroupPolicies" "2017-03-12" @{
      SecurityGroupId = $sgId
      SecurityGroupPolicySet = @{
        Ingress = @(
          @{
            Protocol = "TCP"
            Port = "3306"
            CidrBlock = $Cidr
            Action = "ACCEPT"
            PolicyDescription = "innoscale-daily-dev $(Get-Date -Format yyyy-MM-dd)"
          }
        )
      }
    }
    Write-Host "[ok] added $Cidr TCP:3306 to $sgId (via $instanceName)"
  }
}

Write-Host "Done. Re-run docker-up-local to verify MySQL connectivity."
