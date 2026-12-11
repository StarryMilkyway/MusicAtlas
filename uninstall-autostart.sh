#!/bin/bash
# Stop the background Music Atlas and don't start it at login any more.
LABEL="com.musicnotion.bridge"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
echo "已卸载后台运行。之后需要时可在终端运行：cd ~/MusicAtlas && python3 musicatlas.py"
