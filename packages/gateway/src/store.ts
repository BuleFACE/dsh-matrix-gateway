import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

/** 会话映射行；mapKey = agentId|roomId|threadRoot|userId。 */
export interface SessionRow {
  readonly mapKey: string;
  readonly sessionId: string;
  readonly agentId: string;
  readonly roomId: string;
  readonly threadRoot: string;
  readonly userId: string;
}

export interface AuditEntry {
  readonly traceId: string;
  readonly matrixEvent?: string;
  readonly sessionId?: string;
  readonly agentId: string;
  readonly roomId: string;
  readonly senderMxid: string;
  readonly action: string;
  readonly detail?: Record<string, unknown>;
}

/** identity_map 行：agentId ↔ mxid ↔ 平台 userId。 */
export interface IdentityRow {
  readonly mxid: string;
  readonly agentId: string;
  readonly dshUserId: string;
  readonly displayName?: string;
  readonly enabled?: boolean;
}

/** dm_room_map 行：(agent, target mxid) → DM room_id。 */
export interface DmRoomRow {
  readonly agentId: string;
  readonly targetMxid: string;
  readonly roomId: string;
}

export interface Store {
  /** 返回 true 表示首次见到；false 表示重复投递。 */
  markProcessed(input: { eventId: string; roomId: string; senderMxid: string }): Promise<boolean>;
  /** 只查不写，用于"先检查后执行"的幂等（例如 im-bridge 的 run 收据）。 */
  hasProcessed(eventId: string): Promise<boolean>;
  getSession(mapKey: string): Promise<SessionRow | null>;
  putSession(row: SessionRow): Promise<void>;
  /** 启动供给与重启幂等：mxid 主键，agentId 唯一。 */
  putIdentity(row: IdentityRow): Promise<void>;
  getIdentity(mxid: string): Promise<IdentityRow | null>;
  /** 仅内存实现提供，测试与本地排查用。 */
  listIdentities?(): Promise<readonly IdentityRow[]>;
  /** DM 房间映射：(agent, target mxid) 未命中返回 null。 */
  getDmRoom(agentId: string, targetMxid: string): Promise<DmRoomRow | null>;
  /** 同键重复写覆盖 room_id，并刷新 updated_at。 */
  putDmRoom(row: DmRoomRow): Promise<void>;
  /** 仅内存实现提供，测试与本地排查用。 */
  listDmRooms?(): Promise<readonly DmRoomRow[]>;
  getCursor(sessionId: string): Promise<number>;
  setCursor(sessionId: string, cursor: number): Promise<void>;
  writeAudit(entry: AuditEntry): Promise<void>;
  /** 仅内存实现提供，测试与本地排查用。 */
  listAudit?(): Promise<readonly AuditEntry[]>;
  close(): Promise<void>;
}

/** 会话键：同一 (agent, room, thread, user) 复用同一个 DSH session。 */
export function sessionMapKey(agentId: string, roomId: string, threadRoot: string, userId: string): string {
  return [agentId, roomId, threadRoot, userId].join('|');
}

const SCHEMA_NAME = /^[a-z_][a-z0-9_]*$/;

/** 读 schema.sql 并把默认 schema 名换成目标值（schema 已过白名单校验，可安全替换）。 */
export function buildSchemaSql(schema: string): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return readFileSync(join(here, 'schema.sql'), 'utf8').replaceAll('matrix_gw', schema);
}

export function createMemoryStore(): Store {
  const processed = new Set<string>();
  const sessions = new Map<string, SessionRow>();
  const identities = new Map<string, IdentityRow>();
  const dmRooms = new Map<string, DmRoomRow>();
  const cursors = new Map<string, number>();
  const audit: AuditEntry[] = [];
  const dmKey = (agentId: string, targetMxid: string) => `${agentId}|${targetMxid}`;
  return {
    async markProcessed({ eventId }) {
      if (processed.has(eventId)) return false;
      processed.add(eventId);
      return true;
    },
    async hasProcessed(eventId) {
      return processed.has(eventId);
    },
    async getSession(mapKey) {
      return sessions.get(mapKey) ?? null;
    },
    async putSession(row) {
      sessions.set(row.mapKey, row);
    },
    async putIdentity(row) {
      identities.set(row.mxid, row);
    },
    async getIdentity(mxid) {
      return identities.get(mxid) ?? null;
    },
    async listIdentities() {
      return [...identities.values()];
    },
    async getDmRoom(agentId, targetMxid) {
      return dmRooms.get(dmKey(agentId, targetMxid)) ?? null;
    },
    async putDmRoom(row) {
      dmRooms.set(dmKey(row.agentId, row.targetMxid), row);
    },
    async listDmRooms() {
      return [...dmRooms.values()];
    },
    async getCursor(sessionId) {
      return cursors.get(sessionId) ?? 0;
    },
    async setCursor(sessionId, cursor) {
      cursors.set(sessionId, cursor);
    },
    async writeAudit(entry) {
      audit.push(entry);
    },
    async listAudit() {
      return audit;
    },
    async close() {},
  };
}

export async function createPgStore(url: string, schema = 'matrix_gw'): Promise<Store> {
  if (!SCHEMA_NAME.test(schema)) throw new Error(`非法 schema 名：${schema}`);
  const pool = new pg.Pool({ connectionString: url, max: 8 });

  // 建表是幂等 DDL（IF NOT EXISTS），启动即自检，避免首条消息才发现缺表。
  try {
    await pool.query(buildSchemaSql(schema));
  } catch (err) {
    await pool.end();
    throw err;
  }

  return {
    async markProcessed({ eventId, roomId, senderMxid }) {
      const res = await pool.query(
        `INSERT INTO ${schema}.processed_events (event_id, room_id, sender_mxid)
         VALUES ($1, $2, $3)
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id`,
        [eventId, roomId, senderMxid],
      );
      return (res.rowCount ?? 0) > 0;
    },

    async hasProcessed(eventId) {
      const res = await pool.query(`SELECT 1 FROM ${schema}.processed_events WHERE event_id = $1`, [eventId]);
      return (res.rowCount ?? 0) > 0;
    },

    async getSession(mapKey) {
      const res = await pool.query(
        `SELECT map_key, session_id, agent_id, room_id, thread_root, user_id
           FROM ${schema}.session_map WHERE map_key = $1`,
        [mapKey],
      );
      const row = res.rows[0];
      if (!row) return null;
      return {
        mapKey: row.map_key,
        sessionId: row.session_id,
        agentId: row.agent_id,
        roomId: row.room_id,
        threadRoot: row.thread_root,
        userId: row.user_id,
      };
    },

    async putSession(row) {
      await pool.query(
        `INSERT INTO ${schema}.session_map (map_key, session_id, agent_id, room_id, thread_root, user_id)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (map_key) DO UPDATE
           SET session_id = EXCLUDED.session_id, updated_at = now()`,
        [row.mapKey, row.sessionId, row.agentId, row.roomId, row.threadRoot, row.userId],
      );
    },

    async putIdentity(row) {
      await pool.query(
        `INSERT INTO ${schema}.identity_map (mxid, agent_id, dsh_user_id, display_name, enabled)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (mxid) DO UPDATE
           SET agent_id = EXCLUDED.agent_id,
               dsh_user_id = EXCLUDED.dsh_user_id,
               display_name = EXCLUDED.display_name,
               enabled = EXCLUDED.enabled`,
        [row.mxid, row.agentId, row.dshUserId, row.displayName ?? null, row.enabled ?? true],
      );
    },

    async getIdentity(mxid) {
      const res = await pool.query(
        `SELECT mxid, agent_id, dsh_user_id, display_name, enabled
           FROM ${schema}.identity_map WHERE mxid = $1`,
        [mxid],
      );
      const row = res.rows[0];
      if (!row) return null;
      return {
        mxid: row.mxid,
        agentId: row.agent_id,
        dshUserId: row.dsh_user_id,
        ...(row.display_name !== null ? { displayName: row.display_name } : {}),
        enabled: row.enabled,
      };
    },

    async getDmRoom(agentId, targetMxid) {
      const res = await pool.query(
        `SELECT agent_id, target_mxid, room_id
           FROM ${schema}.dm_room_map
          WHERE agent_id = $1 AND target_mxid = $2`,
        [agentId, targetMxid],
      );
      const row = res.rows[0];
      if (!row) return null;
      return {
        agentId: row.agent_id,
        targetMxid: row.target_mxid,
        roomId: row.room_id,
      };
    },

    async putDmRoom(row) {
      await pool.query(
        `INSERT INTO ${schema}.dm_room_map (agent_id, target_mxid, room_id)
         VALUES ($1, $2, $3)
         ON CONFLICT (agent_id, target_mxid) DO UPDATE
           SET room_id = EXCLUDED.room_id, updated_at = now()`,
        [row.agentId, row.targetMxid, row.roomId],
      );
    },

    async getCursor(sessionId) {
      const res = await pool.query(`SELECT cursor FROM ${schema}.outbound_cursor WHERE session_id = $1`, [sessionId]);
      return Number(res.rows[0]?.cursor ?? 0);
    },

    async setCursor(sessionId, cursor) {
      await pool.query(
        `INSERT INTO ${schema}.outbound_cursor (session_id, cursor, updated_at)
         VALUES ($1, $2, now())
         ON CONFLICT (session_id) DO UPDATE SET cursor = EXCLUDED.cursor, updated_at = now()`,
        [sessionId, cursor],
      );
    },

    async writeAudit(entry) {
      await pool.query(
        `INSERT INTO ${schema}.audit_log
           (trace_id, matrix_event, session_id, agent_id, room_id, sender_mxid, action, detail)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
        [
          entry.traceId,
          entry.matrixEvent ?? null,
          entry.sessionId ?? null,
          entry.agentId,
          entry.roomId,
          entry.senderMxid,
          entry.action,
          JSON.stringify(entry.detail ?? {}),
        ],
      );
    },

    async close() {
      await pool.end();
    },
  };
}
