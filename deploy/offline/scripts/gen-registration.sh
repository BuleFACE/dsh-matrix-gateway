#!/usr/bin/env bash
# 生成 Synapse AppService 注册文件与对应的 as_token/hs_token。
# 每次运行都会生成新 token；已有注册换成新文件时，记得同步更新 secrets.env 并重装。
#
# 用法：
#   bash scripts/gen-registration.sh \
#     --server-name matrix.example.internal \
#     --url http://matrix-gateway.dsh-mg.svc.cluster.local:9000
set -euo pipefail

PKG_ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
# shellcheck source=./common.sh
source "$PKG_ROOT/scripts/common.sh"

SERVER_NAME=""
URL="http://matrix-gateway.dsh-mg.svc.cluster.local:9000"
SENDER="dsh-gateway"
OUT="$PKG_ROOT/registration.yaml"
TOKENS_OUT="$PKG_ROOT/registration.env"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --server-name) SERVER_NAME="$2"; shift 2 ;;
    --url) URL="$2"; shift 2 ;;
    --sender) SENDER="$2"; shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
    --tokens-out) TOKENS_OUT="$2"; shift 2 ;;
    -h|--help)
      sed -n '2,8p' "$0"
      exit 0
      ;;
    *) die "未知参数：$1" ;;
  esac
done

[[ -n "$SERVER_NAME" ]] || die "必须给 --server-name（与 Synapse 的 server_name 一致）"
need openssl
TEMPLATE="$PKG_ROOT/manifests/matrix/registration.template.yaml"
[[ -f "$TEMPLATE" ]] || die "缺模板：$TEMPLATE"

AS_TOKEN=$(openssl rand -hex 32)
HS_TOKEN=$(openssl rand -hex 32)

# 只转义 hostname/IP 里可能出现的正则元字符（点号为主）
SERVER_NAME_REGEX=$(printf '%s' "$SERVER_NAME" | sed 's/[.[\*^$()+?{}|]/\\&/g')

umask 077
sed \
  -e "s|__AS_TOKEN__|${AS_TOKEN}|g" \
  -e "s|__HS_TOKEN__|${HS_TOKEN}|g" \
  -e "s|__SENDER_LOCALPART__|${SENDER}|g" \
  -e "s|__SERVER_NAME_REGEX__|${SERVER_NAME_REGEX}|g" \
  -e "s|^url: .*|url: ${URL}|" \
  "$TEMPLATE" > "$OUT"

{
  echo "# 由 gen-registration.sh 生成，勿入仓；对应 $OUT"
  echo "MATRIX_AS_TOKEN=${AS_TOKEN}"
  echo "MATRIX_HS_TOKEN=${HS_TOKEN}"
} > "$TOKENS_OUT"

info "已生成：$OUT"
info "token 文件：$TOKENS_OUT"
echo
echo "下一步："
echo "  1) 把 $OUT 拷到 Synapse 数据目录，并确保 homeserver.yaml 的 app_service_config_files 指向它；"
echo "  2) 把 $TOKENS_OUT 里的两项并入 secrets.env；"
echo "  3) 重载 Synapse 后执行 bash scripts/install.sh。"
