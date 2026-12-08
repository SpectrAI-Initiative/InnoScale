# Prepare / tear down zero-balance billing for dialogue-lifecycle acceptance.
# Uses the running innoscale-api-1 container + BILLING_DATABASE_URL.
param(
  [Parameter(Mandatory = $true)][string]$UserId,
  [ValidateSet("show", "zero", "restore")][string]$Action = "show",
  [int]$RestoreBalance = -1
)

$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$script = Join-Path $here "zero-balance.cjs"

docker cp $script "innoscale-api-1:/tmp/zero-balance.cjs" | Out-Null

$argsList = @("/tmp/zero-balance.cjs", "--user", $UserId)
switch ($Action) {
  "show" { $argsList += "--show" }
  "zero" { $argsList += "--zero" }
  "restore" {
    if ($RestoreBalance -lt 0) { throw "restore requires -RestoreBalance <n>" }
    $argsList += @("--restore", "$RestoreBalance")
  }
}

docker exec innoscale-api-1 node @argsList
