@echo off
chcp 65001 >nul
rem Stop the background Music Atlas and don't start it at login any more.
del "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\Music Atlas.lnk" 2>nul
powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { ($_.CommandLine -like '*musicatlas.py*' -or $_.CommandLine -like '*musicnotion.py*') -and $_.ProcessId -ne $PID } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
echo 已卸载后台运行。之后需要时，双击 "Start Music Atlas.bat" 即可。
pause
