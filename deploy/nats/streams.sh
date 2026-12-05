#!/usr/bin/env bash
# 建 / 校验 ORG_EVENTS 流。
# 关键：新建流必须显式 allow_msg_ttl: true，否则 Nats-TTL 头不生效且消息永不过期。
set -euo pipefail

NATS_URL="${NATS_URL:-nats://nats:4222}"
NETWORK="${NETWORK:-dsh-b30_dsh-net}"
STREAM="${STREAM:-ORG_EVENTS}"
PREFIX="${DSH_EVENT_PREFIX:-dsh.org}"
MAX_BYTES="${MAX_BYTES:-1073741824}"     # 1 GiB
MAX_AGE_NS="${MAX_AGE_NS:-604800000000000}" # 7d

BOX="docker run --rm --network ${NETWORK} natsio/nats-box:latest nats"

cfg="$(mktemp)"
trap 'rm -f "$cfg"' EXIT

cat > "$cfg" <<JSON
{
  "name": "${STREAM}",
  "description": "DSH org events (im inbound included)",
  "subjects": ["${PREFIX}.>"],
  "retention": "limits",
  "max_age": ${MAX_AGE_NS},
  "max_bytes": ${MAX_BYTES},
  "discard": "old",
  "storage": "file",
  "replicas": 1,
  "allow_msg_ttl": true
}
JSON

echo "==> 检查 ${STREAM} 是否存在"
if ${BOX} stream info "${STREAM}" --server "${NATS_URL}" >/dev/null 2>&1; then
  echo "    已存在，按配置更新（不会删除消息）"
  ${BOX} stream edit "${STREAM}" --config "$cfg" --server "${NATS_URL}"
else
  echo "    不存在，新建"
  ${BOX} stream add --config "$cfg" --server "${NATS_URL}"
fi

echo "==> 校验"
${BOX} stream info "${STREAM}" --server "${NATS_URL}" | sed -n '1,40p'
echo
echo "必须看到 Allow Msg TTL: true；若为 false，TTL 头会被忽略。"
