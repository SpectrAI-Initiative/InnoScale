# Build the dedicated env for previously-SKIPPED §3 scenarios and print how to verify.
# Billing: temporarily zeros Credit for the given user (restores afterward).
# Drift: requires local SANDBOX_PROVIDER=docker (already set by docker-up-local).
param(
  [Parameter(Mandatory = $true)][string]$UserId,
  [switch]$BillingOnly,
  [switch]$DriftOnly
)

$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location (Split-Path -Parent $here)

Write-Host "== optional env: user=$UserId =="

if (-not $DriftOnly) {
  Write-Host "-- billing zero --"
  $show = & "$here\setup-billing-zero.ps1" -UserId $UserId -Action show | Out-String
  Write-Host $show.Trim()
  $parsed = $show | ConvertFrom-Json
  if (-not $parsed.ok) { throw "cannot read balance: $show" }
  $before = [int]$parsed.balanceCredits
  & "$here\setup-billing-zero.ps1" -UserId $UserId -Action zero | Write-Host
  Write-Host "Balance is 0. Run billing scenario now (continue → 402)."
  Write-Host "Then restore with:"
  Write-Host "  .\env\setup-billing-zero.ps1 -UserId $UserId -Action restore -RestoreBalance $before"
  if (-not $BillingOnly) {
    Write-Host "(This script does NOT auto-run the browser test; restore after you finish.)"
  }
}

if (-not $BillingOnly) {
  Write-Host "-- drift readiness --"
  $boxes = docker ps --filter "label=innoscale.sandbox=1" --format "{{.ID}} {{.Names}}"
  if ($boxes) {
    Write-Host "Live sandboxes:"
    $boxes | ForEach-Object { Write-Host "  $_" }
  } else {
    Write-Host "No live sandbox yet. continue a session first, then:"
    Write-Host '  docker ps --filter "label=innoscale.sandbox=1"'
    Write-Host "  docker rm -f <id>"
  }
  Write-Host "Set ACCEPT_ENABLE_DRIFT=1 for pytest, or use the logged-in browser runner."
}
