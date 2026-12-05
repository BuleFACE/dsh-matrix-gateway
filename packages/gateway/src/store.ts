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

export interface Store {
  /** 返回 true 表示首次见到；false 表示重复投递。 */
  markProcessed(input: { eventId: string; roomId: string; senderMxid: string }): Promise<boolean>;
  getSession(mapKey: string): Promise<SessionRow | null>;
  putSession(row: SessionRow): Promise<void>;
  getCursor(sessionId: string): Promise<number>;
  setCursor(sessionId: string, cursor: number): Promise<void>;
  close(): Promise<void>;
}

/** 会话键：同一 (agent, room, thread, user) 复用同一个 DSH session。 */
export function sessionMapKey(agentId: string, roomId: string, threadRoot: string, userId: string): string {
  return [agentId, roomId, threadRoot, userId].join('|');
}

const SCHEMA_NAME = /^[a-z_][a-z0-9_]*$/;

export function createMemoryStore(): Store {
  const processed = new Set<string>();
  const sessions = new Map<string, SessionRow>();
  const cursors = new Map<string, number>();
  return {
    async markProcessed({ eventId }) {
      if (processed.has(eventId)) return false;
      processed.add(eventId);
      return true;
    },
    async getSession(mapKey) {
      return sessions.get(mapKey) ?? null;
    },
    async putSession(row) {
      sessions.set(row.mapKey, row);
    },
    async getCursor(sessionId) {
      return cursors.get(sessionId) ?? 0;
    },
    async setCursor(sessionId, cursor) {
      cursors.set(sessionId, cursor);
    },
    async close() {},
  };
}

export async function createPgStore(url: string, schema = 'matrix_gw'): Promise<Store> {
  if (!SCHEMA_NAME.test(schema)) throw new Error(`非法 schema 名：${schema}`);
  const pool = new pg.Pool({ connectionString: url, max: 8 });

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

    async close() {
      await pool.end();
    },
  };
}
