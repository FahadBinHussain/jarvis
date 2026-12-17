@echo off
REM ---------------------------------------------------------------------------
REM the monitor api, started DETACHED.
REM
REM run this through explorer, not from an agent's shell:
REM
REM   explorer.exe "%~dp0start-monitor-api.cmd"
REM
REM why: started from an agent's shell, the api is a child of that agent's
REM process tree, and when the tree is torn down (the agent's task ends, an
REM api restart) the api dies with it -- and the panel goes down with it.
REM started through explorer, the api is a child of the shell, and it stays up.
REM
REM the log goes to %MONITOR_API_LOG%, or %TEMP%\monitor-api.log.
REM ---------------------------------------------------------------------------
setlocal

if not defined MONITOR_API_LOG set "MONITOR_API_LOG=%TEMP%\monitor-api.log"

cd /d "%~dp0"

REM pwsh and pnpm are scoop installs on this machine; the shims directory is
REM not always on PATH for a process started by explorer.
if not exist "%LOCALAPPDATA%\Microsoft\WindowsApps" (
    if exist "%USERPROFILE%\scoop\shims" set "PATH=%PATH%;%USERPROFILE%\scoop\shims"
)

where pwsh >nul 2>&1
if errorlevel 1 (
    echo pwsh is not on PATH -- the monitor api cannot start 1>&2
    exit /b 1
)

REM hide the console window. this launcher is started through explorer so the
REM api outlives the agent's shell, but a visible console would sit on the
REM desktop for the whole life of the api. the api keeps running IN this
REM console, so the redirection below keeps working.
pwsh -NoProfile -ExecutionPolicy Bypass -File "%~dp0..\tools\hide-console.ps1" 1>&2

echo starting the monitor api, log: %MONITOR_API_LOG% 1>&2
pwsh -NoProfile -ExecutionPolicy Bypass -Command "pnpm --filter @monitor/api start" >> "%MONITOR_API_LOG%" 2>&1
