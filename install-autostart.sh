#!/bin/bash
# Music Atlas: run the bridge in the background, start it at login, and replace any copy
# that is still running from a Terminal window. Run once:  bash ~/MusicAtlas/install-autostart.sh
set -e
DIR="$(cd "$(dirname "$0")" && pwd)"
LABEL="com.musicnotion.bridge"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
PY="$(command -v python3 || true)"
if [ -z "$PY" ]; then echo "找不到 python3，请先安装（终端运行 xcode-select --install）。"; exit 1; fi
mkdir -p "$HOME/Library/LaunchAgents" "$DIR/data"

# stop the background copy (if installed before) and every other running copy
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
pkill -f "musicatlas.py" 2>/dev/null || true
pkill -f "musicnotion.py" 2>/dev/null || true
sleep 1

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>$PY</string><string>$DIR/musicatlas.py</string><string>--wait</string></array>
  <key>WorkingDirectory</key><string>$DIR</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$DIR/data/bridge.log</string>
  <key>StandardErrorPath</key><string>$DIR/data/bridge.log</string>
  <key>EnvironmentVariables</key><dict><key>PYTHONUNBUFFERED</key><string>1</string></dict>
</dict>
</plist>
EOF

launchctl bootstrap "gui/$(id -u)" "$PLIST"
sleep 3
echo "已安装：Music Atlas 将在后台运行，并随登录自动启动。"
echo "以后更新文件后会自动用新版本。日志：$DIR/data/bridge.log"
echo "如果网易云开着但还没接上，它会被自动重开一次；第一次可能会弹出“允许控制网易云音乐”的提示，点允许即可。"
echo "卸载：bash \"$DIR/uninstall-autostart.sh\""
tail -5 "$DIR/data/bridge.log" 2>/dev/null || true
