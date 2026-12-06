#!/usr/bin/env bash
# #29 真机验证：文件入站（m.file → 附件提示）+ 出站三分支（附件/链接/降级）
set -uo pipefail
SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
cd "$SCRIPT_DIR/../deploy/compose"

ROOM="${1:?usage: file-test.sh <roomId> <userId>}"
USER_MXID="${2:?usage: file-test.sh <roomId> <userId>}"
HS=$(grep '^MATRIX_HS_TOKEN=' .env | cut -d= -f2-)
EVENT="\$mg-file-$RANDOM$RANDOM"

echo "== 1. 入站 m.file（event=$EVENT）"
curl -s -o /dev/null -w "txn=%{http_code}\n" -X PUT \
  -H "Authorization: Bearer $HS" -H 'Content-Type: application/json' \
  "http://localhost:9000/_matrix/app/v1/transactions/txn-file-${EVENT//[^a-zA-Z0-9]/}" \
  --data-binary "{\"events\":[{\"event_id\":\"$EVENT\",\"room_id\":\"$ROOM\",\"sender\":\"$USER_MXID\",\"type\":\"m.room.message\",\"content\":{\"msgtype\":\"m.file\",\"body\":\"测试报告.pdf\",\"url\":\"mxc://192.168.66.10/fake-media\",\"info\":{\"size\":12345,\"mimetype\":\"application/pdf\"}}}]}"
sleep 4
docker exec dsh-postgres psql -U dsh -d dsh -tAc \
  "select action || ' textLength=' || coalesce(detail->>'textLength','?') from matrix_gw.audit_log where matrix_event='$EVENT' order by id" || true

echo "== 2. 出站三分支（容器内跑网关自己的媒体传输）"
docker cp "$SCRIPT_DIR/../scripts/filecheck.mjs" matrix-gateway:/tmp/filecheck.mjs
docker exec matrix-gateway node /tmp/filecheck.mjs "$ROOM"
