@echo off
chcp 65001 >nul
cd /d "%~dp0"
rem If Music Atlas runs in the background (install-autostart.bat), restart it; otherwise run it here.
set "LNK=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\Music Atlas.lnk"
if exist "%LNK%" (
  start "" "%LNK%"
  echo 已在后台重启 Music Atlas。
  timeout /t 4 /nobreak >nul
  powershell -NoProfile -Command "Get-Content -Tail 5 -Encoding UTF8 (Join-Path $env:APPDATA 'MusicAtlas\bridge.log')" 2>nul
  timeout /t 4 >nul
  exit /b 0
)
call :findpy || (pause & exit /b 1)
%PY% musicatlas.py %*
pause
exit /b 0

:findpy
set "PY=py -3"
%PY% -c "import sys" >nul 2>nul && exit /b 0
set "PY=python"
%PY% -c "import sys" >nul 2>nul && exit /b 0
echo 找不到 Python。请从 python.org 安装 Python 3，安装时勾选 "Add python.exe to PATH"。
exit /b 1
