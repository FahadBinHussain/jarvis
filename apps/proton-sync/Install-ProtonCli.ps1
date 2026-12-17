<#
Install-ProtonCli.ps1 - install proton-cli (roman-16/proton-cli) on this laptop.

primary method is winget, package Roman-16.ProtonCLI (verified in the
upstream install doc). there is NO silent fallback: if winget cannot do it,
this script fails LOUDLY and prints the exact manual commands instead.
requires at least version 5.5.0 (the first signed release line; the install
doc notes releases up to 5.4.0 carry no signature).
#>
[CmdletBinding()]
param([string]$MinVersion = '5.5.0')

$ErrorActionPreference = 'Stop'

function Get-ProtonVersion {
    if (-not (Get-Command proton -ErrorAction SilentlyContinue)) { return $null }
    $out = & proton --version 2>$null
    $text = ($out -join ' ')
    if ($text -match '(\d+\.\d+\.\d+)') { return [version]$Matches[1] }
    Write-Host "proton found but its version string was unreadable: $text" -ForegroundColor Yellow
    return 'unknown'
}

$ver = Get-ProtonVersion
if ($ver -is [version] -and $ver -ge [version]$MinVersion) {
    Write-Host "proton-cli $ver already installed (>= $MinVersion). nothing to do."
    exit 0
}

$upgrade = $false
if ($ver -is [version]) {
    Write-Host "proton-cli $ver is older than $MinVersion, upgrading with winget..."
    $upgrade = $true
} elseif ($ver -eq 'unknown') {
    Write-Host 'proton-cli is installed but its version could not be read, upgrading with winget...'
    $upgrade = $true
} else {
    Write-Host 'proton-cli not found, installing with winget (package Roman-16.ProtonCLI)...'
}

if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    Write-Host '!!! LOUD FAILURE: winget is not on this machine, so this script cannot install proton-cli.' -ForegroundColor Red
    Write-Host 'fix: install App Installer from the Microsoft Store (it ships winget), then re-run this script.'
    Write-Host 'manual fallback (run by hand, not by this script):'
    Write-Host '  irm https://raw.githubusercontent.com/roman-16/proton-cli/main/scripts/install.ps1 | iex'
    exit 1
}

# --source winget is pinned on purpose: on this machine the msstore source
# fails to connect (WinHttp 12029) and plain winget aborts even though the
# winget source has the package.
if ($upgrade) {
    & winget upgrade --id Roman-16.ProtonCLI -e --source winget --accept-source-agreements --accept-package-agreements
} else {
    & winget install --id Roman-16.ProtonCLI -e --source winget --accept-source-agreements --accept-package-agreements
}
if ($LASTEXITCODE -ne 0) {
    Write-Host "!!! LOUD FAILURE: winget exited $LASTEXITCODE, proton-cli was not installed." -ForegroundColor Red
    Write-Host 'manual fallback (run by hand, not by this script):'
    Write-Host '  irm https://raw.githubusercontent.com/roman-16/proton-cli/main/scripts/install.ps1 | iex'
    Write-Host 'or download the windows binary from the releases page and put its folder on PATH:'
    Write-Host '  https://github.com/roman-16/proton-cli/releases'
    exit 1
}

# winget may have added a directory to PATH; pick it up in this session.
$env:Path = [System.Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [System.Environment]::GetEnvironmentVariable('Path', 'User')

$ver2 = Get-ProtonVersion
if ($ver2 -is [version] -and $ver2 -ge [version]$MinVersion) {
    Write-Host "proton-cli $ver2 installed and verified."
    exit 0
}
if ($ver2 -is [version]) {
    Write-Host "!!! LOUD FAILURE: winget finished but proton-cli is still $ver2 (< $MinVersion)." -ForegroundColor Red
    Write-Host 'fix: re-run this script, or install the newer release by hand from https://github.com/roman-16/proton-cli/releases'
    exit 1
}
Write-Host '!!! LOUD FAILURE: winget finished but `proton --version` still does not run.' -ForegroundColor Red
Write-Host 'fix: close and re-open the terminal (PATH refresh), then run: proton --version'
exit 1
