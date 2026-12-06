#!/usr/bin/env bash
# MG-06-I7：c7 模式真机验收脚本。
#
# 链路：健康检查 → 游标基线 → C7 snapshot 基线 → 发消息等回复 → 游标对账 → 模式提示。
# 令牌 / 地址从 deploy/compose/.env 读取；探针在网关容器内执行，连接串不回显。
#
# 用法（测试机仓库根目录）：
#   bash scripts/c7-e2e.sh
# 可选覆盖：
#   HS_URL=http://127.0.0.1:8008   宿主侧访问 homeserver 的地址
#   E2E_PROMPT='...'               发给智能体的消息
#   E2E_TIMEOUT_MS=180000         等回复超时（毫秒）
#
# 退出码：0 收到回复；1 未收到回复（含外部阻塞：平台引擎不向 DSH_SESSIONS 出 C7 事件）；2 前置配置缺失。
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
cd "$SCRIPT_DIR/.."

ENV_FILE="deploy/compose/.env"
if [[ -f "$ENV_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
fi

: "${MATRIX_AS_TOKEN:?缺少 MATRIX_AS_TOKEN（见 deploy/compose/.env）}"
: "${MATRIX_SERVER_NAME:?缺少 MATRIX_SERVER_NAME（见 deploy/compose/.env）}"
: "${C7_INTERNAL_TOKEN:?缺少 C7_INTERNAL_TOKEN（见 deploy/compose/.env）}"

# 宿主侧跑 e2e 时，.env 里的 MATRIX_HS_URL 常是容器内 DNS（matrix-synapse），
# 宿主不可解析；默认回落到 127.0.0.1:8008，可用 HS_URL 覆盖。
HS_URL="${HS_URL:-${MATRIX_HS_URL:-http://127.0.0.1:8008}}"
PLATFORM_URL="${PLATFORM_URL:-http://platform-core:3100}"
GATEWAY_HEALTH_URL="${GATEWAY_HEALTH_URL:-http://127.0.0.1:9000/healthz}"

echo "== 出站模式（容器环境）"
docker exec matrix-gateway sh -c 'echo "gateway OUTBOUND_MODE=${OUTBOUND_MODE:-<未设置，默认 ndjson>}"'
docker exec im-bridge sh -c 'echo "bridge  OUTBOUND_MODE=${OUTBOUND_MODE:-<未设置，默认 ndjson>}"'

echo "== 容器状态"
docker ps --filter name=matrix-gateway --filter name=im-bridge --format '{{.Names}}\t{{.Status}}\t{{.Image}}'

echo "== 健康检查"
curl -fsS --max-time 5 "$HS_URL/_matrix/client/versions" >/dev/null || { echo "homeserver 不可达：$HS_URL"; exit 1; }
curl -fsS --max-time 5 "$GATEWAY_HEALTH_URL" >/dev/null || { echo "网关健康检查失败：$GATEWAY_HEALTH_URL"; exit 1; }

# 探针在网关容器内跑：游标 / 会话映射走 PG，snapshot / events 走平台 C7 接口。
WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"; docker exec matrix-gateway rm -f /app/c7-e2e-probe.mjs 2>/dev/null || true' EXIT
cat >"$WORK_DIR/probe.mjs" <<'MJS'
import pg from 'pg';

const SCHEMA = process.env.GW_PG_SCHEMA ?? 'matrix_gw';
const pool = new pg.Pool({ connectionString: process.env.GW_PG_URL, max: 2 });
const cmd = process.argv[2];

async function cursor() {
  const r = await pool.query(
    `SELECT session_id, cursor, updated_at FROM ${SCHEMA}.outbound_cursor ORDER BY session_id`,
  );
  if (r.rows.length === 0) {
    console.log('outbound_cursor: 0 rows');
    return;
  }
  for (const x of r.rows) {
    console.log(`${x.session_id}\tcursor=${x.cursor}\tupdated_at=${new Date(x.updated_at).toISOString()}`);
  }
}

async function latestSession() {
  const r = await pool.query(
    `SELECT session_id FROM ${SCHEMA}.session_map ORDER BY created_at DESC LIMIT 1`,
  );
  if (r.rows[0]) console.log(r.rows[0].session_id);
}

async function snapshot(sid) {
  const base = (process.env.PLATFORM_URL || 'http://platform-core:3100').replace(/\/$/, '');
  const res = await fetch(`${base}/v1/sessions/${encodeURIComponent(sid)}/agui/snapshot`, {
    headers: { 'X-Internal-Token': process.env.C7_INTERNAL_TOKEN, Accept: 'application/json' },
  });
  const text = await res.text();
  let body = {};
  try { body = JSON.parse(text); } catch { /* 保留原文 */ }
  console.log(`session=${sid} status=${res.status} cursor=${body.cursor ?? '-'} canonicalSequence=${body.canonicalSequence ?? '-'} runStatus=${body.state?.runStatus ?? '-'} resyncRequired=${body.resyncRequired ?? '-'}`);
  if (!res.ok) console.log(`body=${text.slice(0, 200)}`);
}

async function events(sid) {
  const base = (process.env.PLATFORM_URL || 'http://platform-core:3100').replace(/\/$/, '');
  const res = await fetch(`${base}/v1/sessions/${encodeURIComponent(sid)}/agui/events?afterCursor=0&limit=50`, {
    headers: { 'X-Internal-Token': process.env.C7_INTERNAL_TOKEN, Accept: 'application/json' },
  });
  const body = await res.json().catch(() => ({ events: [] }));
  console.log(`session=${sid} events status=${res.status} count=${body.events?.length ?? 0}`);
  for (const e of body.events ?? []) {
    const payload = e.delta ?? e.content ?? e.message ?? e.reason ?? '';
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
    console.log(`- ${e.type}${e.role ? ' role=' + e.role : ''} ${text}`);
  }
}

try {
  if (cmd === 'cursor') await cursor();
  else if (cmd === 'latest-session') await latestSession();
  else if (cmd === 'snapshot') await snapshot(process.argv[3]);
  else if (cmd === 'events') await events(process.argv[3]);
  else { console.error(`未知探针命令：${cmd}`); process.exit(2); }
} finally {
  await pool.end();
}
MJS
docker cp "$WORK_DIR/probe.mjs" matrix-gateway:/app/c7-e2e-probe.mjs

echo "== 游标基线（e2e 前）"
docker exec -w /app matrix-gateway node c7-e2e-probe.mjs cursor

SID="$(docker exec -w /app matrix-gateway node c7-e2e-probe.mjs latest-session || true)"
if [[ -n "$SID" ]]; then
  echo "== C7 snapshot 基线（最近会话 $SID）"
  docker exec -w /app matrix-gateway node c7-e2e-probe.mjs snapshot "$SID"
  docker exec -w /app matrix-gateway node c7-e2e-probe.mjs events "$SID"
else
  echo "== C7 snapshot 基线：尚无会话映射，跳过"
fi

echo "== 端到端：发消息并等回复（$HS_URL）"
export MATRIX_HS_URL="$HS_URL"
set +e
node scripts/e2e.mjs
E2E_RC=$?
set -e

echo "== 游标对账（e2e 后）"
docker exec -w /app matrix-gateway node c7-e2e-probe.mjs cursor

SID_AFTER="$(docker exec -w /app matrix-gateway node c7-e2e-probe.mjs latest-session || true)"
if [[ -n "$SID_AFTER" ]]; then
  echo "== C7 snapshot 对账（最近会话 $SID_AFTER）"
  docker exec -w /app matrix-gateway node c7-e2e-probe.mjs snapshot "$SID_AFTER"
  docker exec -w /app matrix-gateway node c7-e2e-probe.mjs events "$SID_AFTER"
fi

echo "== 出站模式日志"
docker logs --tail 50 im-bridge 2>&1 | grep '出站模式' || echo "（桥日志未找到模式行）"
docker logs --tail 50 matrix-gateway 2>&1 | grep 'outboundMode' || echo "（网关日志未找到 outboundMode）"

if [[ "$E2E_RC" -eq 0 ]]; then
  echo "== 结论：收到回复，出站链路打通"
  exit 0
fi

echo "== 结论：e2e 未收到回复（退出码 $E2E_RC）"
echo "    判读：snapshot 返回 200 但 events=0 时，多为平台引擎未向 DSH_SESSIONS 出 C7 事件"
echo "          （例如进程内 mock 适配器不经 engine-bridge），属外部阻塞，非网关缺陷；"
echo "          此时网关鉴权 / 入站 / c7 基线 / 会话重开链路已就绪。"
echo "          若 snapshot 非 200，或桥日志出现 c7 出站失败 / 重复出站，再回到网关侧排查。"
exit 1
