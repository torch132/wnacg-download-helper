#!/bin/sh
set -eu

HOST_NAME="com.torch132.wnacg_helper"
DEFAULT_DIR="/Volumes/media/comic/R18+/韩漫"
EXTENSION_ID=""
TARGET_DIR=""
DIR_EXPLICIT=0
NODE_BIN=""

usage() {
  cat >&2 <<'EOF'
用法:
  bash native-host/install.sh --extension-id <32位扩展ID> [--dir "/Volumes/media/comic/R18+/韩漫"] [--node "/opt/homebrew/bin/node"]
EOF
  exit 1
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --extension-id)
      [ "$#" -ge 2 ] || usage
      EXTENSION_ID="$2"
      shift 2
      ;;
    --dir)
      [ "$#" -ge 2 ] || usage
      TARGET_DIR="$2"
      DIR_EXPLICIT=1
      shift 2
      ;;
    --node)
      [ "$#" -ge 2 ] || usage
      NODE_BIN="$2"
      shift 2
      ;;
    -h|--help)
      usage
      ;;
    *)
      echo "未知参数: $1" >&2
      usage
      ;;
  esac
done

# 严格校验 Chrome 扩展 ID（32 位小写 a-p 字母）
if ! printf '%s' "$EXTENSION_ID" | grep -Eq '^[a-p]{32}$'; then
  echo "错误：--extension-id 必须是 32 位 a-p 字符组成的 Chrome 扩展 ID。" >&2
  exit 1
fi

if [ -z "$NODE_BIN" ]; then
  NODE_BIN="$(command -v node || true)"
fi
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  echo "错误：未找到可执行的 node，请先安装 Node.js >= 18 或通过 --node 指定绝对路径。" >&2
  exit 1
fi
case "$NODE_BIN" in
  /*) ;;
  *)
    echo "错误：node 路径必须为绝对路径：$NODE_BIN" >&2
    exit 1
    ;;
esac

if ! "$NODE_BIN" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 18 ? 0 : 1)'; then
  echo "错误：Node.js 版本必须 >= 18（当前：$("$NODE_BIN" -v)）。" >&2
  exit 1
fi

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
REPO_DIR="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"

INSTALL_DIR="$HOME/.local/share/wnacg-helper"
CONFIG_DIR="$HOME/.config/wnacg-helper"
CONFIG_FILE="$CONFIG_DIR/config.json"
MANIFEST_DIR="$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
MANIFEST_FILE="$MANIFEST_DIR/$HOST_NAME.json"
WRAPPER_FILE="$INSTALL_DIR/run-host.sh"
LOCK_FILE="$INSTALL_DIR/host.lock"

mkdir -p "$INSTALL_DIR/native-host" "$CONFIG_DIR" "$MANIFEST_DIR"
chmod 0700 "$INSTALL_DIR" "$INSTALL_DIR/native-host" "$CONFIG_DIR"

cp "$REPO_DIR/core.js" "$INSTALL_DIR/core.js"
cp "$REPO_DIR/native-host/host.mjs" "$INSTALL_DIR/native-host/host.mjs"
printf '{\n  "type": "module"\n}\n' > "$INSTALL_DIR/package.json"
chmod 0600 "$INSTALL_DIR/core.js" "$INSTALL_DIR/native-host/host.mjs" "$INSTALL_DIR/package.json"

# 写入使用单引号安全转义并受 macOS lockf 互斥保护的包装脚本
"$NODE_BIN" - "$WRAPPER_FILE" "$LOCK_FILE" "$NODE_BIN" "$INSTALL_DIR/native-host/host.mjs" <<'EOF'
const fs = require("node:fs");
const [wrapperFile, lockFile, nodeBin, hostMjs] = process.argv.slice(2);
const shQuote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;
const script = [
  "#!/bin/sh",
  "set -eu",
  `exec /usr/bin/lockf -k -s -t 0 ${shQuote(lockFile)} ${shQuote(nodeBin)} ${shQuote(hostMjs)} "$@"`
].join("\n") + "\n";
fs.writeFileSync(wrapperFile, script, { mode: 0o700 });
fs.chmodSync(wrapperFile, 0o700);
EOF

# 生成或更新 0600 配置（未显式传 --dir 时保留已有合法目录设置）
"$NODE_BIN" - "$CONFIG_FILE" "$EXTENSION_ID" "$TARGET_DIR" "$DEFAULT_DIR" "$DIR_EXPLICIT" <<'EOF'
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const [configFile, extensionId, explicitDir, defaultDir, dirExplicitFlag] = process.argv.slice(2);

let existing = {};
try {
  existing = JSON.parse(fs.readFileSync(configFile, "utf8"));
} catch {}

const useExistingDir = dirExplicitFlag !== "1" &&
  typeof existing.libraryDir === "string" && path.isAbsolute(existing.libraryDir);
const libraryDir = useExistingDir ? existing.libraryDir : (explicitDir || defaultDir);
const saveDir = useExistingDir && typeof existing.saveDir === "string" && path.isAbsolute(existing.saveDir)
  ? existing.saveDir
  : libraryDir;

let mountPoint = existing.mountPoint || null;
let fsType = existing.fsType || null;
let mountSource = existing.mountSource || null;

const volMatch = libraryDir.match(/^(\/Volumes\/[^/]+)(?:\/|$)/);
if (volMatch) {
  mountPoint = volMatch[1];
  try {
    const out = execFileSync("/sbin/mount", [], { encoding: "utf8", timeout: 5000 });
    for (const raw of out.split(/\r?\n/)) {
      const m = raw.trim().match(/^(.+) on (\/.*) \(([^)]+)\)$/);
      if (m && m[2] === mountPoint) {
        mountSource = m[1].trim();
        fsType = m[3].split(",")[0].trim();
        break;
      }
    }
  } catch {}
} else if (dirExplicitFlag === "1" || !mountPoint) {
  mountPoint = "/";
  fsType = null;
  mountSource = null;
}

const config = {
  version: 1,
  libraryDir,
  saveDir,
  mountPoint,
  ...(fsType ? { fsType } : {}),
  ...(mountSource ? { mountSource } : {}),
  allowedOrigin: `chrome-extension://${extensionId}/`
};
fs.writeFileSync(configFile, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
fs.chmodSync(configFile, 0o600);
EOF

# 写入 Chrome Native Messaging Host 清单（仅允许精确扩展 ID）
"$NODE_BIN" - "$MANIFEST_FILE" "$HOST_NAME" "$WRAPPER_FILE" "$EXTENSION_ID" <<'EOF'
const fs = require("node:fs");
const [manifestFile, hostName, wrapperFile, extensionId] = process.argv.slice(2);
const manifest = {
  name: hostName,
  description: "wnACG 更新助手本机文件读写服务",
  path: wrapperFile,
  type: "stdio",
  allowed_origins: [`chrome-extension://${extensionId}/`]
};
fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + "\n", { mode: 0o644 });
EOF

# 在模拟 Chrome 极简 PATH 环境下验证部署后的脚本语法有效
env -i HOME="$HOME" PATH="/usr/bin:/bin" "$NODE_BIN" --check "$INSTALL_DIR/native-host/host.mjs"

echo "已安装 wnACG 本机写入助手："
echo "  Host 清单: $MANIFEST_FILE"
echo "  配置文件 : $CONFIG_FILE"
echo "  包装脚本 : $WRAPPER_FILE"
echo "  允许扩展 : chrome-extension://$EXTENSION_ID/"
