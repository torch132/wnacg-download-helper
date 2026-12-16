#!/bin/sh
set -eu

HOST_NAME="com.torch132.wnacg_helper"
INSTALL_DIR="$HOME/.local/share/wnacg-helper"
CONFIG_DIR="$HOME/.config/wnacg-helper"
CONFIG_FILE="$CONFIG_DIR/config.json"
MANIFEST_FILE="$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts/$HOST_NAME.json"

# 仅精准移除本机助手托管文件，绝不触碰任何漫画目录。
rm -f "$MANIFEST_FILE"
rm -f "$CONFIG_FILE"
rmdir "$CONFIG_DIR" 2>/dev/null || true
rm -rf "$INSTALL_DIR"

echo "已卸载 wnACG 本机写入助手（未触碰任何漫画目录）。"
