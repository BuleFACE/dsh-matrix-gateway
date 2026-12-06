#!/usr/bin/env bash
# 离线包通用函数：输出、前置检查、确认。
# 被 install.sh / verify.sh / uninstall.sh source，不单独执行。

if [[ -t 1 ]]; then
  C_RESET=$'\033[0m'
  C_INFO=$'\033[36m'
  C_OK=$'\033[32m'
  C_WARN=$'\033[33m'
  C_ERR=$'\033[31m'
else
  C_RESET=''
  C_INFO=''
  C_OK=''
  C_WARN=''
  C_ERR=''
fi

info() { printf '%s==>%s %s\n' "$C_INFO" "$C_RESET" "$*"; }
ok() { printf '%s ok %s %s\n' "$C_OK" "$C_RESET" "$*"; }
warn() { printf '%s[警告]%s %s\n' "$C_WARN" "$C_RESET" "$*" >&2; }
die() { printf '%s[失败]%s %s\n' "$C_ERR" "$C_RESET" "$*" >&2; exit 1; }

need() {
  command -v "$1" >/dev/null 2>&1 || die "缺少命令：$1"
}

confirm() {
  local prompt="${1:-继续？}"
  if [[ "${ASSUME_YES:-0}" == "1" ]]; then
    return 0
  fi
  local answer
  read -r -p "$prompt [y/N] " answer || true
  [[ "$answer" == "y" || "$answer" == "Y" ]]
}

# 从 MANIFEST.yaml 里取一个顶级标量，避免依赖 yq。
manifest_value() {
  local key="$1" file="${2:-$PKG_ROOT/MANIFEST.yaml}"
  awk -F': ' -v key="$key" '$1 == key { gsub(/"/, "", $2); print $2; exit }' "$file"
}
