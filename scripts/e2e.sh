#!/usr/bin/env bash
# 一键端到端验收：容器齐不齐 → 健康检查 → 真发一条消息等回复。
#
# 用法（在测试机仓库根目录）：
#   bash scripts/e2e.sh
#
# 依赖：docker CLI、node 20+、能访问 homeserver 与网关。
# 环境变量（缺省从 deploy/compose/.env 读）：
#   MATRIX_HS_URL / MATRIX_AS_TOKEN / MATRIX_SERVER_NAME / E2E_TIMEOUT_MS
set -euo pipefail

cd "$(dirname "$0")/.."

if [[ -f deploy/compose/.env ]]; then
  # shellcheck disable=SC1091
  set -a; source deploy/compose/.env; set +a
fi

: "${MATRIX_AS_TOKEN:?缺少 MATRIX_AS_TOKEN（deploy/compose/.env 或环境变量）}"
: "${MATRIX_SERVER_NAME:?缺少 MATRIX_SERVER_NAME}"

echo "== 容器状态"
docker ps --format '{{.Names}}\t{{.Status}}' \
  | grep -E '^(matrix-synapse|matrix-gateway|im-bridge|dsh-nats|dsh-platform-core)' \
  || { echo "关键容器没起全，先 docker compose up -d"; exit 1; }

echo "== 健康检查"
HS_URL="${MATRIX_HS_URL:-http://127.0.0.1:8008}"
curl -fsS --max-time 5 "$HS_URL/_matrix/client/versions" >/dev/null \
  || { echo "homeserver 不可达：$HS_URL"; exit 1; }
curl -fsS --max-time 5 "${GATEWAY_HEALTH_URL:-http://127.0.0.1:9000/healthz}" >/dev/null \
  || { echo "网关 /healthz 不通"; exit 1; }

echo "== 端到端"
node scripts/e2e.mjs
