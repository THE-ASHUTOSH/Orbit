@echo off
title Orbit
if not exist "%~dp0scripts\start-windows.ps1" (
  echo Orbit is still inside its zip file. Right-click the zip, choose "Extract All", and start it from there.
  pause
  exit /b 1
)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start-windows.ps1"
if errorlevel 1 pause
