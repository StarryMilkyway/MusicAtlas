#!/bin/bash
# If Music Atlas runs in the background (install-autostart.sh), restart it; otherwise run it here.
cd "$(dirname "$0")" || exit 1
if [ -f "$HOME/Library/LaunchAgents/com.musicnotion.bridge.plist" ]; then
  launchctl kickstart -k "gui/$(id -u)/com.musicnotion.bridge" && echo "已重启 Music Atlas。" && sleep 3 && tail -5 "$HOME/Library/Application Support/MusicAtlas/bridge.log"
  exit 0
fi
exec python3 musicatlas.py "$@"
