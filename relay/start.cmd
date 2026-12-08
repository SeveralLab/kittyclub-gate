@echo off
setlocal EnableDelayedExpansion
cd /d "%~dp0.."

if exist "relay\.env.local" (
	for /f "usebackq tokens=1,* delims==" %%A in ("relay\.env.local") do (
		set "%%A=%%B"
	)
)

if "%RELAY_SECRET%"=="" (
	echo Missing RELAY_SECRET. Copy relay\.env.example to relay\.env.local and fill it in.
	exit /b 1
)

if "%CLOUDFLARED%"=="" set "CLOUDFLARED=%~dp0..\tools\cloudflared.exe"
if "%WORKER_URL%"=="" set "WORKER_URL=https://evil.sylvelabs.com"

echo Starting KittyClub relay against %WORKER_URL%
node "%~dp0main.mjs"
