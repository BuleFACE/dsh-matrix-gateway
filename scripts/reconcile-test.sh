#!/usr/bin/env bash
# #30 真机验证：C7 游标续传（断线对账），三次进程 = 一次首次 + 一次重启 + 一次新事件。
set -uo pipefail
SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
cd "$SCRIPT_DIR/../deploy/compose"

docker cp "$SCRIPT_DIR/../scripts/reconcile-test.mjs" matrix-gateway:/tmp/reconcile-test.mjs
docker exec matrix-gateway sh -c 'rm -f /tmp/recon-state.json'

echo "== 1. 首轮：建会话 + 跑一轮 + 从 0 对账"
docker exec matrix-gateway node /tmp/reconcile-test.mjs run

echo "== 2. 模拟重启：新进程从已提交游标续接（应 0 新事件）"
docker exec matrix-gateway node /tmp/reconcile-test.mjs run

echo "== 3. 再跑一轮，只对账新产生的事件"
docker exec matrix-gateway node /tmp/reconcile-test.mjs turn "断线对账第二轮：再回一段文本"
sleep 2
docker exec matrix-gateway node /tmp/reconcile-test.mjs run
