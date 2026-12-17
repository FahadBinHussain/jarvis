<#
.SYNOPSIS
  Start the ecosystem monitor and open it.

.DESCRIPTION
  Launches the monitor api (serves the built shell + every section proxy) on
  its configured port, waits until it actually answers, then opens a browser
  tab. Reuses an already-running instance instead of starting a second one.

  This does NOT start the backends. youtube is owned by
  keep-youtube-automation-alive.ps1, the mail inbox by its own launcher, and
  the quiz servers by the youtube dashboard itself. If one of them is down
  the monitor says so loudly rather than starting it.

.EXAMPLE
  pwsh .\open-monitor.ps1
  pwsh .\open-monitor.ps1 -Rebuild     # rebuild the shell first
  pwsh .\open-monitor.ps1 -NoOpen      # start only, no browser tab
#>
[CmdletBinding()]
param(
    [switch]$Rebuild,
    [switch]$NoOpen,
    [int]$WaitSeconds = 40
)

$ErrorActionPreference = 'Stop'
$monitorDir = $PSScriptRoot
$envFile = Join-Path $monitorDir 'apps\api\.env'

if (-not (Test-Path $envFile)) {
    throw "missing $envFile -- copy .env.example to apps\api\.env and set MONITOR_PORT + SECTION_*_BASE."
}

$port = 8200
$portLine = Select-String -Path $envFile -Pattern '^MONITOR_PORT=(\d+)$' | Select-Object -First 1
if ($portLine) { $port = [int]$portLine.Matches[0].Groups[1].Value }

$root = 'http://127.0.0.1:' + $port

function Get-Listener([int]$p) {
    Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
}

$alreadyRunning = [bool](Get-Listener $port)

if (-not $alreadyRunning -and $Rebuild) {
    Write-Host 'building the shell...' -ForegroundColor Cyan
    Push-Location $monitorDir
    try { pnpm build }
    finally { Pop-Location }
    if ($LASTEXITCODE -ne 0) { throw "pnpm build failed (exit $LASTEXITCODE) -- nothing was started." }
}

if (-not $alreadyRunning) {
    $log = 'C:\tmp\monitor-api.log'
    Remove-Item $log -ErrorAction SilentlyContinue
    $cmd = "Set-Location '$monitorDir\apps\api'; pnpm tsx src/server.ts *> '$log'"
    Start-Process pwsh -WindowStyle Hidden -ArgumentList @('-NoProfile', '-Command', $cmd) | Out-Null

    $deadline = (Get-Date).AddSeconds($WaitSeconds)
    while ((Get-Date) -lt $deadline) {
        if (Get-Listener $port) { $alreadyRunning = $true; break }
        Start-Sleep -Milliseconds 500
    }

    if (-not $alreadyRunning) {
        Write-Host "monitor api did not start on port $port within ${WaitSeconds}s. log ($log):" -ForegroundColor Red
        if (Test-Path $log) { Get-Content $log | Write-Host -ForegroundColor Red }
        throw 'monitor api failed to start'
    }
    Write-Host "monitor api up on $root" -ForegroundColor Green
}
else {
    Write-Host "monitor api already running on $root; reusing it." -ForegroundColor Yellow
}

# prove it answers before opening anything -- a tab on a dead port is noise
try {
    $null = Invoke-WebRequest ($root + '/api/health') -UseBasicParsing -TimeoutSec 10
}
catch {
    throw "port $port is listening but /api/health failed: $($_.Exception.Message)"
}

if (-not $NoOpen) { Start-Process $root }
