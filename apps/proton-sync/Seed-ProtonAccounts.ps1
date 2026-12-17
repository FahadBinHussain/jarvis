<#
Seed-ProtonAccounts.ps1 - enroll the configured Proton accounts with the monitor engine.

POSTs { "emails": [...] } to {engineBaseUrl}/api/proton/seed with the same
bearer token the sync uses. run once after the accounts are logged in and
before the first real sync. safe to re-run: enrolling an already-known
account changes nothing.
#>
[CmdletBinding()]
param(
    [string]$ConfigPath = (Join-Path $PSScriptRoot 'config.json'),
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $ConfigPath)) {
    Write-Host "!!! CONFIG MISSING: $ConfigPath does not exist. copy config.example.json to config.json and fill it in." -ForegroundColor Red
    exit 1
}
try {
    $config = Get-Content -LiteralPath $ConfigPath -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
} catch {
    Write-Host "!!! CONFIG UNREADABLE: $ConfigPath is not valid JSON: $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
if (-not $config.engineBaseUrl -or $config.engineBaseUrl -notmatch '^https://') {
    Write-Host '!!! CONFIG BAD: engineBaseUrl must be an https URL.' -ForegroundColor Red
    exit 1
}
if (-not $config.engineSharedSecret -or $config.engineSharedSecret -eq 'PASTE-TOKEN-HERE') {
    Write-Host '!!! CONFIG BAD: engineSharedSecret is empty or still the template placeholder.' -ForegroundColor Red
    exit 1
}
if (-not $config.accounts -or $config.accounts.Count -eq 0) {
    Write-Host '!!! CONFIG BAD: no accounts configured.' -ForegroundColor Red
    exit 1
}
$emails = @($config.accounts | ForEach-Object { $_.email })
if ($DryRun) {
    Write-Host "DRY RUN: would seed $($emails.Count) accounts: $($emails -join ', ')"
    exit 0
}
$engineBase = $config.engineBaseUrl.TrimEnd('/')
$body = (@{ emails = $emails } | ConvertTo-Json)
try {
    $resp = Invoke-RestMethod -Uri "$engineBase/api/proton/seed" -Method Post `
        -Headers @{ Authorization = "Bearer $($config.engineSharedSecret)" } `
        -Body $body -ContentType 'application/json' -TimeoutSec 60
    Write-Host "seed ok: $($resp | ConvertTo-Json -Compress)"
} catch {
    $status = ''
    if ($_.Exception.Response) { $status = "HTTP $([int]$_.Exception.Response.StatusCode) " }
    Write-Host "!!! SEED FAILED ${status}: $($_.Exception.Message)" -ForegroundColor Red
    Write-Host 'check that the engine is up and the token in config.json matches the engine secret, then re-run.'
    exit 1
}
