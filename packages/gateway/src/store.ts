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

/**
 * dm_room_map 行：(agent, target mxid) → 房间里最近一次**真正交互**的那间。
 *
 * B37.5-G12 语义变更（表名/结构不变，改的是含义）：
 * **这张表现在是「该用户最近一次与智能体交互的房间」，不保证是 DM。**
 * 用户删了会话（Element 本地隐藏、人还在房里）之后，回执要回他最后说话的那间；
 * 群聊里 @ 智能体说话同样算一次交互，也会被记录成一行。
 *
 * 注意：群聊房间也会被记录。因此 im_send 主动发给某人时，若该人最近是在群里
 * 与智能体交互，消息会发进群——群内可见。主动通知类消息的隐私边界由调用方保证。
 *
 * 只在入站**触发**（`decision.hit`）且智能体在房里时写入；群里闲聊（未 @）不写。
 * 缓解路径（不在 B37.5-G12 实施）：拆 `dm_room`（真私聊）+ `last_active_room` 两列，
 * 主动发送优先 `dm_room`。改动前请看 `known-limitation-group-leak` 用例。
 */
export interface DmRoomRow {
  readonly agentId: string;
  readonly targetMxid: string;
  readonly roomId: string;
}

/** notify_task 行；expired 只在查询时按 expires_at 计算，不落库。 */
export type NotifyTaskStatus = 'sent' | 'replied' | 'failed' | 'expired';

/**
 * notify_task 行的用途（B40-G08）。
 *
 * - `notify`：`im_notify_batch` 的待确认通知，`getStatus` 只认这一类；
 * - `outreach`：`im_send` 的一次出站，用来给目标的回话挂 `replyContext`。
 */
export type NotifyTaskKind = 'notify' | 'outreach';

export interface NotifyTaskRow {
  readonly id: number;
  readonly batchId: string;
  readonly agentId: string;
  readonly targetMxid: string;
  readonly roomId: string;
  readonly eventId?: string;
  readonly requestText: string;
  readonly status: NotifyTaskStatus;
  /** 缺省视为 `notify`（B40-G08 之前的行都是通知）。 */
  readonly kind?: NotifyTaskKind;
  /** 出站发起人：仅 `outreach` 行有（B40-G08）。 */
  readonly fromMxid?: string;
  readonly failCode?: string;
  readonly replyText?: string;
  readonly replyEventId?: string;
  readonly repliedAt?: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}

export interface CreateNotifyTaskInput {
  readonly batchId: string;
  readonly agentId: string;
  readonly targetMxid: string;
  readonly roomId: string;
  readonly requestText: string;
  readonly ttlHours: number;
  /** 缺省 `notify`（既有调用方不传即旧语义）。 */
  readonly kind?: NotifyTaskKind;
  /** 仅 `outreach` 带；可空。 */
  readonly fromMxid?: string;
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
  /**
   * 「用户最近一次与智能体交互的房间」映射：(agent, target mxid) 未命中返回 null。
   *
   * B37.5-G12：命中值**可能是群聊房间**（用户在群里 @ 智能体说话），不保证是 DM；
   * 详见 {@link DmRoomRow} 的语义说明与隐私边界。
   */
  getDmRoom(agentId: string, targetMxid: string): Promise<DmRoomRow | null>;
  /**
   * 同键重复写覆盖 room_id，并刷新 updated_at。
   *
   * B37.5-G12：唯一写点是网关入站**触发**后（`app.ts` 的 `room.remember-active`），
   * 无条件覆盖；这里存的是「最近一次交互的房间」，可能是群聊。
   */
  putDmRoom(row: DmRoomRow): Promise<void>;
  /** 仅内存实现提供，测试与本地排查用。 */
  listDmRooms?(): Promise<readonly DmRoomRow[]>;
  /** 新建一条待确认通知；expires_at 由存储层按 now() + ttlHours 计算。 */
  createNotifyTask(input: CreateNotifyTaskInput): Promise<NotifyTaskRow>;
  /** 发送成功后回填 event_id；行仍保持 sent。 */
  markNotifyTaskSent(input: { id: number; eventId: string }): Promise<void>;
  /** 发送失败后置 failed + fail_code；行保留，便于状态查询。 */
  markNotifyTaskFailed(input: { id: number; failCode: string }): Promise<void>;
  /** 按 batch 取全部行；status=sent 且已过期时返回 expired（不落库）。 */
  listNotifyTasksByBatch(batchId: string): Promise<readonly NotifyTaskRow[]>;
  /**
   * 命中房间+人的最新 **notify** sent 行并置 replied；同一 reply_event_id 只成功一次。
   * `kind='outreach'` 的行不参与（它们由 `claimOutreachReply` 认领，B40-G08）。
   */
  markNotifyReplied(input: {
    roomId: string;
    targetMxid: string;
    replyText: string;
    replyEventId: string;
  }): Promise<NotifyTaskRow | null>;
  /**
   * B40-G08：命中房间+人的最新 **outreach** sent 行（未过期、带 from_mxid）并置 replied。
   * 未命中返回 null（信封因此不带 `replyContext`）。
   */
  claimOutreachReply(input: {
    roomId: string;
    targetMxid: string;
    replyText: string;
    replyEventId: string;
  }): Promise<NotifyTaskRow | null>;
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
  const notifyTasks: NotifyTaskRow[] = [];
  let notifySeq = 1;
  const dmKey = (agentId: string, targetMxid: string) => `${agentId}|${targetMxid}`;
  const copyNotify = (row: NotifyTaskRow): NotifyTaskRow => ({ ...row });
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
    async createNotifyTask(input) {
      const now = new Date();
      const row: NotifyTaskRow = {
        id: notifySeq++,
        batchId: input.batchId,
        agentId: input.agentId,
        targetMxid: input.targetMxid,
        roomId: input.roomId,
        requestText: input.requestText,
        status: 'sent',
        kind: input.kind ?? 'notify',
        ...(input.fromMxid === undefined ? {} : { fromMxid: input.fromMxid }),
        createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + input.ttlHours * 3_600_000).toISOString(),
      };
      notifyTasks.push(row);
      return copyNotify(row);
    },
    async markNotifyTaskSent({ id, eventId }) {
      const index = notifyTasks.findIndex((item) => item.id === id);
      if (index >= 0) {
        notifyTasks[index] = { ...notifyTasks[index]!, eventId };
      }
    },
    async markNotifyTaskFailed({ id, failCode }) {
      const index = notifyTasks.findIndex((item) => item.id === id);
      if (index >= 0) {
        const row = notifyTasks[index]!;
        notifyTasks[index] = { ...row, status: 'failed', failCode };
      }
    },
    async listNotifyTasksByBatch(batchId) {
      return notifyTasks
        .filter((row) => row.batchId === batchId)
        .sort((a, b) => a.id - b.id)
        .map((row) =>
          copyNotify({
            ...row,
            status: row.status === 'sent' && Date.parse(row.expiresAt) < Date.now() ? 'expired' : row.status,
          }),
        );
    },
    async markNotifyReplied({ roomId, targetMxid, replyText, replyEventId }) {
      if (notifyTasks.some((row) => row.replyEventId === replyEventId)) return null;
      const candidates = notifyTasks
        .filter(
          (row) =>
            row.roomId === roomId &&
            row.targetMxid === targetMxid &&
            row.status === 'sent' &&
            (row.kind ?? 'notify') === 'notify',
        )
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id - a.id);
      const latest = candidates[0];
      if (!latest) return null;
      const updated: NotifyTaskRow = {
        ...latest,
        status: 'replied',
        replyText,
        replyEventId,
        repliedAt: new Date().toISOString(),
      };
      const index = notifyTasks.findIndex((row) => row.id === latest.id);
      notifyTasks[index] = updated;
      return copyNotify(updated);
    },
    async claimOutreachReply({ roomId, targetMxid, replyText, replyEventId }) {
      if (notifyTasks.some((row) => row.replyEventId === replyEventId)) return null;
      const candidates = notifyTasks
        .filter(
          (row) =>
            row.roomId === roomId &&
            row.targetMxid === targetMxid &&
            row.status === 'sent' &&
            row.kind === 'outreach' &&
            row.fromMxid !== undefined &&
            Date.parse(row.expiresAt) > Date.now(),
        )
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id - a.id);
      const latest = candidates[0];
      if (!latest) return null;
      const updated: NotifyTaskRow = {
        ...latest,
        status: 'replied',
        replyText,
        replyEventId,
        repliedAt: new Date().toISOString(),
      };
      const index = notifyTasks.findIndex((row) => row.id === latest.id);
      notifyTasks[index] = updated;
      return copyNotify(updated);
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

  const toIso = (value: unknown): string =>
    value instanceof Date ? value.toISOString() : String(value ?? '');
  const notifyFromRow = (row: any): NotifyTaskRow => ({
    id: Number(row.id),
    batchId: String(row.batch_id),
    agentId: String(row.agent_id),
    targetMxid: String(row.target_mxid),
    roomId: String(row.room_id),
    ...(row.event_id !== null && row.event_id !== undefined ? { eventId: String(row.event_id) } : {}),
    requestText: String(row.request_text),
    status: row.status as NotifyTaskStatus,
    ...(row.kind !== null && row.kind !== undefined ? { kind: String(row.kind) as NotifyTaskKind } : {}),
    ...(row.from_mxid !== null && row.from_mxid !== undefined ? { fromMxid: String(row.from_mxid) } : {}),
    ...(row.fail_code !== null && row.fail_code !== undefined ? { failCode: String(row.fail_code) } : {}),
    ...(row.reply_text !== null && row.reply_text !== undefined ? { replyText: String(row.reply_text) } : {}),
    ...(row.reply_event_id !== null && row.reply_event_id !== undefined
      ? { replyEventId: String(row.reply_event_id) }
      : {}),
    ...(row.replied_at !== null && row.replied_at !== undefined ? { repliedAt: toIso(row.replied_at) } : {}),
    createdAt: toIso(row.created_at),
    expiresAt: toIso(row.expires_at),
  });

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

    async createNotifyTask(input) {
      const res = await pool.query(
        `INSERT INTO ${schema}.notify_task
           (batch_id, agent_id, target_mxid, room_id, request_text, expires_at, kind, from_mxid)
         VALUES ($1, $2, $3, $4, $5, now() + make_interval(hours => $6::int), $7, $8)
         RETURNING id, batch_id, agent_id, target_mxid, room_id, event_id, request_text, status,
                   kind, from_mxid, fail_code, reply_text, reply_event_id, replied_at, created_at, expires_at`,
        [
          input.batchId,
          input.agentId,
          input.targetMxid,
          input.roomId,
          input.requestText,
          input.ttlHours,
          input.kind ?? 'notify',
          input.fromMxid ?? null,
        ],
      );
      return notifyFromRow(res.rows[0]);
    },

    async markNotifyTaskSent({ id, eventId }) {
      await pool.query(`UPDATE ${schema}.notify_task SET event_id = $2 WHERE id = $1`, [id, eventId]);
    },

    async markNotifyTaskFailed({ id, failCode }) {
      await pool.query(
        `UPDATE ${schema}.notify_task SET status = 'failed', fail_code = $2 WHERE id = $1`,
        [id, failCode],
      );
    },

    async listNotifyTasksByBatch(batchId) {
      const res = await pool.query(
        `SELECT id, batch_id, agent_id, target_mxid, room_id, event_id, request_text,
                CASE WHEN status = 'sent' AND expires_at < now() THEN 'expired' ELSE status END AS status,
                kind, from_mxid, fail_code, reply_text, reply_event_id, replied_at, created_at, expires_at
           FROM ${schema}.notify_task
          WHERE batch_id = $1
          ORDER BY id ASC`,
        [batchId],
      );
      return res.rows.map(notifyFromRow);
    },

    async markNotifyReplied({ roomId, targetMxid, replyText, replyEventId }) {
      try {
        const res = await pool.query(
          `WITH candidate AS (
             SELECT id FROM ${schema}.notify_task
              WHERE room_id = $1 AND target_mxid = $2 AND status = 'sent'
                AND kind = 'notify'
              ORDER BY created_at DESC, id DESC
              LIMIT 1
           )
           UPDATE ${schema}.notify_task n
              SET status = 'replied', reply_text = $3, reply_event_id = $4, replied_at = now()
             FROM candidate c
            WHERE n.id = c.id
              AND NOT EXISTS (
                SELECT 1 FROM ${schema}.notify_task x WHERE x.reply_event_id = $4
              )
           RETURNING n.id, n.batch_id, n.agent_id, n.target_mxid, n.room_id, n.event_id,
                     n.request_text, n.status, n.kind, n.from_mxid, n.fail_code, n.reply_text,
                     n.reply_event_id, n.replied_at, n.created_at, n.expires_at`,
          [roomId, targetMxid, replyText, replyEventId],
        );
        const row = res.rows[0];
        return row ? notifyFromRow(row) : null;
      } catch (err) {
        // 并发下同一 reply_event_id 可能撞唯一索引；视为未命中，不阻断入站。
        if ((err as { code?: string }).code === '23505') return null;
        throw err;
      }
    },

    async claimOutreachReply({ roomId, targetMxid, replyText, replyEventId }) {
      try {
        const res = await pool.query(
          `WITH candidate AS (
             SELECT id FROM ${schema}.notify_task
              WHERE room_id = $1 AND target_mxid = $2 AND status = 'sent'
                AND kind = 'outreach'
                AND from_mxid IS NOT NULL
                AND expires_at > now()
              ORDER BY created_at DESC, id DESC
              LIMIT 1
           )
           UPDATE ${schema}.notify_task n
              SET status = 'replied', reply_text = $3, reply_event_id = $4, replied_at = now()
             FROM candidate c
            WHERE n.id = c.id
              AND NOT EXISTS (
                SELECT 1 FROM ${schema}.notify_task x WHERE x.reply_event_id = $4
              )
           RETURNING n.id, n.batch_id, n.agent_id, n.target_mxid, n.room_id, n.event_id,
                     n.request_text, n.status, n.kind, n.from_mxid, n.fail_code, n.reply_text,
                     n.reply_event_id, n.replied_at, n.created_at, n.expires_at`,
          [roomId, targetMxid, replyText, replyEventId],
        );
        const row = res.rows[0];
        return row ? notifyFromRow(row) : null;
      } catch (err) {
        if ((err as { code?: string }).code === '23505') return null;
        throw err;
      }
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
