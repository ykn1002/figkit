@echo off
chcp 65001 >nul
setlocal
set "SCRIPT_DIR=%~dp0"
set "APP=%SCRIPT_DIR%..\.local\Figma Plugin Experiment\Figma.exe"

if not exist "%APP%" (
  echo 实验副本不存在，请先运行 python scripts\patch-figma.py。 1>&2
  exit /b 1
)

powershell -NoProfile -Command "Get-Process -Name Figma -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path -notlike '*Figma Plugin Experiment*' } | Select-Object -First 1 | ForEach-Object { exit 1 }"
if errorlevel 1 (
  echo 请先通过 Figma 菜单退出原版，再运行此脚本。副本默认使用现有 Figma 本地配置。 1>&2
  exit /b 1
)

start "" "%APP%" %*
