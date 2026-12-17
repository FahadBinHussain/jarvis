<#
Install-ProtonSyncTask.ps1 - install (or remove) the scheduled task that runs
Sync-ProtonMail.ps1 every 10 minutes.

run from an ELEVATED PowerShell (Run as administrator). the task runs as the
current user, only while logged on, because the proton-cli sessions live in
this user's profile. invoke with an ABSOLUTE path under windows powershell
5.1 — a relative -File path leaves $PSScriptRoot empty there and the
ConfigPath default breaks. engine pick is printed LOUDLY: PowerShell 7 (pwsh) when
present, else Windows PowerShell 5.1 (powershell). no silent fallback.
#>
[CmdletBinding()]
param(
    [string]$ConfigPath = (Join-Path $PSScriptRoot 'config.json'),
    [string]$TaskName = 'Monitor Proton Mail Sync',
    [int]$IntervalMinutes = 10,
    [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'

if ($Uninstall) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction Stop
    Write-Host "scheduled task '$TaskName' removed."
    exit 0
}

$isAdmin = ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Host '!!! LOUD FAILURE: this installer needs an ELEVATED PowerShell (Run as administrator).' -ForegroundColor Red
    Write-Host 'fix: right-click PowerShell -> Run as administrator, then re-run this script.'
    exit 1
}

if (-not (Test-Path -LiteralPath $ConfigPath)) {
    Write-Host "!!! LOUD FAILURE: config not found: $ConfigPath" -ForegroundColor Red
    Write-Host 'fix: copy config.example.json to config.json and fill it in, then re-run this script.'
    exit 1
}
$scriptPath = Join-Path $PSScriptRoot 'Sync-ProtonMail.ps1'
if (-not (Test-Path -LiteralPath $scriptPath)) {
    Write-Host "!!! LOUD FAILURE: sync script not found: $scriptPath" -ForegroundColor Red
    exit 1
}

# use the FULL resolved path as the action exe: a bare 'pwsh.exe' fails with
# 0x80070002 when the task runs, because the scoop shims dir is not on the
# scheduled task's PATH even though it is on the interactive user's PATH.
$pwshCmd = Get-Command pwsh -ErrorAction SilentlyContinue
$psCmd = Get-Command powershell -ErrorAction SilentlyContinue
if ($pwshCmd) {
    $psExe = $pwshCmd.Source
    $psLabel = 'PowerShell 7 (pwsh)'
} elseif ($psCmd) {
    $psExe = $psCmd.Source
    $psLabel = 'Windows PowerShell 5.1 (powershell)'
} else {
    Write-Host '!!! LOUD FAILURE: neither pwsh nor powershell was found on PATH.' -ForegroundColor Red
    exit 1
}
Write-Host "scheduled task engine: $psLabel"

$action = New-ScheduledTaskAction -Execute $psExe `
    -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$scriptPath`" -ConfigPath `"$ConfigPath`"" `
    -WorkingDirectory $PSScriptRoot
$trigger = New-ScheduledTaskTrigger -Daily -At '00:00'
# this windows build exposes repetition as a nested MSFT_TaskRepetitionPattern
# object ($trigger.Repetition, null on a fresh trigger), not flat
# RepetitionInterval/RepetitionDuration properties — the flat assignment throws.
$repetition = New-CimInstance -ClassName MSFT_TaskRepetitionPattern `
    -Namespace Root/Microsoft/Windows/TaskScheduler -ClientOnly -Property @{
        Interval = "PT$($IntervalMinutes)M"
        Duration = 'P1D'
        StopAtDurationEnd = $false
    }
$trigger.Repetition = $repetition
# $env:USERDOMAIN is the workgroup name (WORKGROUP), not the computer name —
# 'WORKGROUP\admin' resolves to no SID (0x80070534). use the real identity.
$principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 15) -MultipleInstances IgnoreNew
$task = New-ScheduledTask -Action $action -Trigger $trigger -Principal $principal -Settings $settings `
    -Description 'Poll proton-cli inboxes and POST new mail to the monitor engine (mchk).'
Register-ScheduledTask -TaskName $TaskName -InputObject $task -Force | Out-Null

Write-Host "task '$TaskName' installed: every $IntervalMinutes minutes, engine $psLabel."
Write-Host "verify: Get-ScheduledTask -TaskName '$TaskName' | Format-List State, LastRunTime, LastTaskResult"
Write-Host 'first run: Start-ScheduledTask -TaskName "'"$TaskName"'"  (then read the log under logs\)'
