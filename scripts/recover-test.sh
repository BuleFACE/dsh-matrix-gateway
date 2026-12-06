#!/usr/bin/env bash
# #24 真机验证：事务重投幂等 + 网关重启后不重复执行 + 撤回（缓冲内 / 已 flush）
set -uo pipefail
SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
cd "$SCRIPT_DIR/../deploy/compose"

ROOM="${1:?usage: recover-test.sh <roomId> <userId>}"
USER_MXID="${2:?usage: recover-test.sh <roomId> <userId>}"
HS=$(grep '^MATRIX_HS_TOKEN=' .env | cut -d= -f2-)

txn() { # $1=txnId, stdin=body
  curl -s -o /dev/null -w "%{http_code}\n" -X PUT \
    -H "Authorization: Bearer $HS" -H "Content-Type: application/json" \
    "http://localhost:9000/_matrix/app/v1/transactions/$1" --data-binary @-
}

send_msg() { # $1=eventId $2=txnId $3=body
  printf '{"events":[{"event_id":"%s","room_id":"%s","sender":"%s","type":"m.room.message","content":{"msgtype":"m.text","body":"%s"}}]}' \
    "$1" "$ROOM" "$USER_MXID" "$3" | txn "$2"
}

send_redact() { # $1=eventId $2=txnId $3=target
  printf '{"events":[{"event_id":"%s","room_id":"%s","sender":"%s","type":"m.room.redaction","content":{"redacts":"%s"}}]}' \
    "$1" "$ROOM" "$USER_MXID" "$3" | txn "$2"
}

q() { docker exec dsh-postgres psql -U dsh -d dsh -tAc "$1" | tr -d ' '; }

echo "== 1. 首次投递"
send_msg '$mg-recover-1' txn-recover-1 '幂等测试A'
sleep 3
echo -n "processed="; q "select count(*) from matrix_gw.processed_events where event_id='\$mg-recover-1'"
echo -n "published="; q "select count(*) from matrix_gw.audit_log where matrix_event='\$mg-recover-1' and action='turn.published'"

echo "== 2. 同一事务重投"
send_msg '$mg-recover-1' txn-recover-1 '幂等测试A'
sleep 2
echo -n "processed="; q "select count(*) from matrix_gw.processed_events where event_id='\$mg-recover-1'"
echo -n "published="; q "select count(*) from matrix_gw.audit_log where matrix_event='\$mg-recover-1' and action='turn.published'"

echo "== 3. 重启网关"
docker restart matrix-gateway >/dev/null
for _ in $(seq 1 20); do
  sleep 2
  curl -sf http://localhost:9000/healthz >/dev/null 2>&1 && break
done
echo "healthz ok"

echo "== 4. 重启后重投"
send_msg '$mg-recover-1' txn-recover-1 '幂等测试A'
sleep 2
echo -n "processed="; q "select count(*) from matrix_gw.processed_events where event_id='\$mg-recover-1'"
echo -n "published="; q "select count(*) from matrix_gw.audit_log where matrix_event='\$mg-recover-1' and action='turn.published'"

echo "== 5. 缓冲内撤回（发完立刻撤）"
send_msg '$mg-recalled-1' txn-recalled-1 '这条马上撤回'
sleep 0.15
send_redact '$mg-redact-1' txn-redact-1 '$mg-recalled-1'
sleep 2
echo -n "recall_audit="; q "select count(*) from matrix_gw.audit_log where action='message.recalled' and detail->>'redactedEventId'='\$mg-recalled-1'"
echo -n "recalled_published(应为0)="; q "select count(*) from matrix_gw.audit_log where matrix_event='\$mg-recalled-1' and action='turn.published'"

echo "== 6. 已 flush 再撤回（已发的不动）"
send_msg '$mg-sent-1' txn-sent-1 '这条已经发出'
sleep 3
send_redact '$mg-redact-2' txn-redact-2 '$mg-sent-1'
sleep 2
echo -n "sent_published(应为1)="; q "select count(*) from matrix_gw.audit_log where matrix_event='\$mg-sent-1' and action='turn.published'"
echo -n "missed_audit="; q "select count(*) from matrix_gw.audit_log where action='message.recall_missed' and detail->>'redactedEventId'='\$mg-sent-1'"

echo "== 7. 收据（run:）"
echo -n "run_receipts="; q "select count(*) from matrix_gw.processed_events where event_id like 'run:%'"
