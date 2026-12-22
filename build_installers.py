#!/usr/bin/env python3
"""Build the double-click installers into dist/:  python3 build_installers.py

  dist/MusicAtlas-<v>-macOS.zip    → 安装 Music Atlas.app (program files inside the app)
  dist/MusicAtlas-<v>-Windows.zip  → MusicAtlas-<v>/安装 Music Atlas.bat + 程序文件/
"""
import os
import re
import stat
import sys
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
VERSION = re.search(r'VERSION = "([^"]+)"', open(os.path.join(HERE, "musicatlas.py"), encoding="utf-8").read()).group(1)
FILES = ["musicatlas.py", "db.py", "cdp.py", "panel.js", "install.py", "README.md", "CHANGELOG.md", "LICENSE",
         "Start Music Atlas.command", "install-autostart.sh", "uninstall-autostart.sh",
         "Start Music Atlas.bat", "install-autostart.bat", "uninstall-autostart.bat"]
DIST = os.path.join(HERE, "dist")
APP = "安装 Music Atlas.app"

MAC_LAUNCHER = r"""#!/bin/bash
# 安装 Music Atlas: find a Python 3 and run the installer, which opens its progress page in the browser.
R="$(cd "$(dirname "$0")/../Resources/MusicAtlas" && pwd)"
export PYTHONDONTWRITEBYTECODE=1
say() { osascript -e "display dialog \"$1\" with title \"安装 Music Atlas\" buttons {\"好\"} default button 1 with icon note" >/dev/null 2>&1; }
PY=""
for p in /Library/Frameworks/Python.framework/Versions/Current/bin/python3 /opt/homebrew/bin/python3 /usr/local/bin/python3 /usr/bin/python3; do
  if [ -x "$p" ] && "$p" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)' >/dev/null 2>&1; then PY="$p"; break; fi
done
if [ -z "$PY" ]; then
  say "Music Atlas 需要 Python 3。\n\n如果系统刚刚弹出了「安装命令行开发者工具」，点「安装」，等它装完再双击一次「安装 Music Atlas」。\n\n没有弹出的话，可以去 python.org 下载 Python 3 安装。"
  exit 0
fi
if [ ! -f "$R/install.py" ]; then say "安装包不完整，请重新下载。"; exit 1; fi
exec "$PY" "$R/install.py"
"""

INFO_PLIST = f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>安装 Music Atlas</string>
  <key>CFBundleDisplayName</key><string>安装 Music Atlas</string>
  <key>CFBundleIdentifier</key><string>io.github.starrymilkyway.musicatlas.installer</string>
  <key>CFBundleVersion</key><string>{VERSION}</string>
  <key>CFBundleShortVersionString</key><string>{VERSION}</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleExecutable</key><string>install</string>
  <key>LSMinimumSystemVersion</key><string>10.15</string>
  <key>LSUIElement</key><true/>
</dict>
</plist>
"""

WIN_LAUNCHER = r"""@echo off
chcp 65001 >nul
rem 安装 Music Atlas: find Python 3 and start the installer without a console window.
if not "%~1"=="min" ( start "" /min cmd /c ""%~f0" min" & exit /b )
set "R=%~dp0程序文件"
if not exist "%R%\install.py" (
  powershell -NoProfile -Command "Add-Type -AssemblyName PresentationFramework; [System.Windows.MessageBox]::Show('请先把压缩包整个解压出来，再双击里面的「安装 Music Atlas」。','安装 Music Atlas') | Out-Null"
  exit /b 1
)
set "PYW="
for %%c in ("pyw -3" "pythonw") do (
  if not defined PYW ( %%~c -c "import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)" >nul 2>nul && set "PYW=%%~c" )
)
if not defined PYW (
  powershell -NoProfile -Command "Add-Type -AssemblyName PresentationFramework; $r=[System.Windows.MessageBox]::Show('Music Atlas 需要 Python 3。' + [char]10 + [char]10 + '点「确定」打开 Python 官网下载。安装时，第一页记得勾上 Add python.exe to PATH，装好后再双击一次「安装 Music Atlas」。','安装 Music Atlas','OKCancel'); if($r -eq 'OK'){ Start-Process 'https://www.python.org/downloads/' }"
  exit /b 1
)
set PYTHONDONTWRITEBYTECODE=1
start "" %PYW% "%R%\install.py"
exit /b 0
"""


def add(z, arc, data=None, path=None, exe=False):
    info = zipfile.ZipInfo(arc, date_time=(2026, 12, 22, 0, 0, 0))
    info.compress_type = zipfile.ZIP_DEFLATED
    mode = 0o755 if exe or arc.endswith((".sh", ".command")) else 0o644
    info.external_attr = (stat.S_IFREG | mode) << 16
    if path:
        with open(path, "rb") as f:
            data = f.read()
    z.writestr(info, data if isinstance(data, bytes) else data.encode("utf-8"))


def build_mac():
    out = os.path.join(DIST, f"MusicAtlas-{VERSION}-macOS.zip")
    with zipfile.ZipFile(out, "w") as z:
        add(z, f"{APP}/Contents/Info.plist", INFO_PLIST)
        add(z, f"{APP}/Contents/MacOS/install", MAC_LAUNCHER, exe=True)
        for n in FILES:
            p = os.path.join(HERE, n)
            if os.path.exists(p):
                add(z, f"{APP}/Contents/Resources/MusicAtlas/{n}", path=p)
    return out


def build_win():
    out = os.path.join(DIST, f"MusicAtlas-{VERSION}-Windows.zip")
    root = f"MusicAtlas-{VERSION}"
    with zipfile.ZipFile(out, "w") as z:
        add(z, f"{root}/安装 Music Atlas.bat", WIN_LAUNCHER.replace("\n", "\r\n"))
        for n in FILES:
            p = os.path.join(HERE, n)
            if os.path.exists(p):
                add(z, f"{root}/程序文件/{n}", path=p)
    return out


if __name__ == "__main__":
    os.makedirs(DIST, exist_ok=True)
    for f in (build_mac(), build_win()):
        print(f, os.path.getsize(f), "bytes")
