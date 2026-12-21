@echo off
cd /d "%~dp0"
if exist "dist\NebulaX UI.exe" (
  start "" "dist\NebulaX UI.exe"
) else if exist "dist\win-unpacked\NebulaX UI.exe" (
  start "" "dist\win-unpacked\NebulaX UI.exe"
) else if exist "dist\HandheldFrontend.exe" (
  start "" "dist\HandheldFrontend.exe"
) else if exist "dist\win-unpacked\HandheldFrontend.exe" (
  start "" "dist\win-unpacked\HandheldFrontend.exe"
) else (
  npm start
)
