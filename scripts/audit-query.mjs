#!/usr/bin/env node
/**
 * 审计查询：按发送者 / 会话 / 时间窗拉 audit_log。
 *
 * 用法：
 *   GW_PG_URL=postgres://... node scripts/audit-query.mjs --sender @alice:192.168.66.10 --limit 20
 *   GW_PG_URL=... node scripts/audit-query.mjs --session im-dm-xxxx --since 2026-12-06
 *   GW_PG_URL=... node scripts/audit-query.mjs --action session.cancelled
 *
 * 输出为表格文本；不依赖 psql。
 */
import pg from 'pg';

const SCHEMA = process.env.GW_PG_SCHEMA ?? 'matrix_gw';
if (!/^[a-z_][a-z0-9_]*$/.test(SCHEMA)) throw new Error(`非法 schema 名：${SCHEMA}`);
const URL = process.env.GW_PG_URL;
if (!URL) {
  console.error('缺少 GW_PG_URL');
  process.exit(2);
}

const args = process.argv.slice(2);
function arg(name, fallback) {
  const idx = args.indexOf(`--${name}`);
  return idx >= 0 ? args[idx + 1] : fallback;
}

const filters = [];
const values = [];
if (arg('sender')) {
  values.push(arg('sender'));
  filters.push(`sender_mxid = $${values.length}`);
}
if (arg('session')) {
  values.push(arg('session'));
  filters.push(`session_id = $${values.length}`);
}
if (arg('action')) {
  values.push(arg('action'));
  filters.push(`action = $${values.length}`);
}
if (arg('since')) {
  values.push(arg('since'));
  filters.push(`at >= $${values.length}::timestamptz`);
}
const limit = Number(arg('limit', '50'));
values.push(limit);

const where = filters.length > 0 ? `WHERE ${filters.join(' AND ')}` : '';
const sql = `SELECT at, action, agent_id, sender_mxid, session_id, matrix_event, detail
               FROM ${SCHEMA}.audit_log
               ${where}
               ORDER BY at DESC
               LIMIT $${values.length}`;

const pool = new pg.Pool({ connectionString: URL, max: 2 });
try {
  const res = await pool.query(sql, values);
  if (res.rows.length === 0) {
    console.log('没有匹配的审计记录');
  } else {
    for (const row of res.rows) {
      const at = new Date(row.at).toISOString().replace('T', ' ').slice(0, 19);
      console.log(
        `${at}  ${String(row.action).padEnd(18)}  ${row.agent_id}  ${row.sender_mxid}  ${row.session_id ?? '-'}  ${JSON.stringify(row.detail)}`,
      );
    }
    console.log(`\n共 ${res.rows.length} 条`);
  }
} finally {
  await pool.end();
}
