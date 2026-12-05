#!/usr/bin/env bash
# 一键端到端：检查容器 → 等健康 → 跑 scripts/e2e.mjs
#
# 用法：bash deploy/compose/e2e.sh
# 依赖：docker CLI、node 20+、能访问 homeserver
# 可选环境变量：MATRIX_HS_URL / MATRIX_AS_TOKEN / MATRIX_SERVER_NAME / E2E_TIMEOUT_MS
set -euo pipefail

cd "$(dirname "$0")/../.."

if [[ -f deploy/compose/.env ]]; then
  # shellcheck disable=SC1091
  set -a; source deploy/compose/.env; set +a
fi

echo "== 容器状态"
docker ps --format '{{.Names}}\t{{.Status}}' \
  | grep -E '^(matrix-synapse|matrix-gateway|im-bridge|dsh-nats|dsh-platform-core)' \
  || { echo "关键容器没起全，先 docker compose up -d"; exit 1; }

echo "== 健康检查"
HS_URL="${MATRIX_HS_URL:-http://127.0.0.1:8008}"
curl -fsS --max-time 5 "$HS_URL/_matrix/client/versions" >/dev/null \
  || { echo "homeserver 不可达：$HS_URL"; exit 1; }
curl -fsS --max-time 5 "${GATEWAY_HEALTH_URL:-http://127.0.0.1:9000/healthz}" >/dev/null 2>&1 \
  || echo "网关没有 /healthz，跳过"

echo "== 端到端"
node scripts/e2e.mjs
