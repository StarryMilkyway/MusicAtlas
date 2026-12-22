@echo off
chcp 65001 >nul
setlocal
rem Music Atlas: run the bridge in the background (no window) and start it at login.
set "DIR=%~dp0"
set "DIR=%DIR:~0,-1%"
set "LNK=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\Music Atlas.lnk"
call :findpy || (pause & exit /b 1)
set "PYW="
for /f "delims=" %%i in ('%PY% -c "import os,sys;print(os.path.join(os.path.dirname(sys.executable),'pythonw.exe'))"') do set "PYW=%%i"
if not exist "%PYW%" (
  echo 找不到 pythonw.exe，无法在后台运行。
  pause & exit /b 1
)
set "DATA=%APPDATA%\MusicAtlas"
if not exist "%DATA%" mkdir "%DATA%"
rem where the copy installed before runs from: its data may still be in there
set "OLD="
if exist "%LNK%" for /f "usebackq delims=" %%i in (`powershell -NoProfile -Command "[Console]::OutputEncoding=[Text.Encoding]::UTF8; (New-Object -ComObject WScript.Shell).CreateShortcut($env:LNK).WorkingDirectory"`) do set "OLD=%%i"
%PY% "%DIR%\musicatlas.py" --migrate-only --old-dir "%OLD%"
set "ARGS="%DIR%\musicatlas.py" --wait --log "%DATA%\bridge.log""
powershell -NoProfile -Command "$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:LNK); $s.TargetPath=$env:PYW; $s.Arguments=$env:ARGS; $s.WorkingDirectory=$env:DIR; $s.Description='Music Atlas'; $s.Save()"
if not exist "%LNK%" (
  echo 创建开机启动项失败。
  pause & exit /b 1
)
rem the new copy stops any other running copy by itself
start "" "%LNK%"
timeout /t 4 /nobreak >nul
echo 已安装：Music Atlas 将在后台运行，并随登录自动启动。
echo 以后更新文件后会自动用新版本。日志：%DATA%\bridge.log
echo 如果网易云开着但还没接上，它会被自动重开一次。
echo 卸载：双击 uninstall-autostart.bat
echo.
powershell -NoProfile -Command "Get-Content -Tail 5 -Encoding UTF8 (Join-Path $env:APPDATA 'MusicAtlas\bridge.log')" 2>nul
pause
exit /b 0

:findpy
set "PY=py -3"
%PY% -c "import sys" >nul 2>nul && exit /b 0
set "PY=python"
%PY% -c "import sys" >nul 2>nul && exit /b 0
echo 找不到 Python。请从 python.org 安装 Python 3，安装时勾选 "Add python.exe to PATH"。
exit /b 1
