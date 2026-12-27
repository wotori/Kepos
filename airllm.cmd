@echo off
setlocal
cd /d "%~dp0" || exit /b 1
where uv.exe >nul 2>nul
if errorlevel 1 (
  echo Install uv with winget install --id=astral-sh.uv -e and reopen PowerShell.
  exit /b 1
)
if /i "%~1"=="web" (
  call npm.cmd --prefix tools/qwen-runner/web run build
  if errorlevel 1 exit /b 1
  uv.exe run --locked --python 3.11 tools/air-runner/run.py serve
) else (
  uv.exe run --locked --python 3.11 tools/air-runner/run.py %*
)
exit /b %errorlevel%
