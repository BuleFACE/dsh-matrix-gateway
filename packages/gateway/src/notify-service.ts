/**
 * 通知回执闭环：批量发送、入站打标、按 batch 查询状态。
 *
 * 边界：
 * - 批量发送复用 DmService 的 ensureDm / sendMessage，不另写 Matrix 调用；
 * - 每个目标独立，单点失败不回滚整批；
 * - 回执只在 DM 房按 (room_id, target_mxid) 命中最新 sent 行，不按 agentForRoom 猜身份；
 * - 过期只在查询时用 SQL now() 计算，不把 expired 落库。
 */
import { randomBytes } from 'node:crypto';
import type { DmService } from './dm-service.js';
import type { NotifyTaskRow, Store } from './store.js';

export const NOTIFY_MAX_TARGETS = 20;
export const NOTIFY_DEFAULT_TTL_HOURS = 24;
export const NOTIFY_MAX_TTL_HOURS = 168;
export const NOTIFY_REPLY_TEXT_LIMIT = 500;

export type NotifyItemStatus = 'sent' | 'failed';
export type NotifyStatusValue = 'sent' | 'replied' | 'failed' | 'expired';

export interface NotifyBatchInput {
  readonly agentId: string;
  readonly targets: readonly string[];
  readonly text: string;
  readonly ttlHours?: number;
  readonly tag?: string;
}

export interface NotifyBatchItem {
  readonly targetMxid: string;
  readonly status: NotifyItemStatus;
  readonly eventId?: string;
  readonly code?: string;
  readonly message?: string;
}

export interface NotifyBatchResult {
  readonly batchId: string;
  readonly expiresAt: string;
  readonly items: readonly NotifyBatchItem[];
}

export interface NotifyStatusItem {
  readonly targetMxid: string;
  readonly status: NotifyStatusValue;
  readonly eventId?: string;
  readonly failCode?: string;
  readonly replyText?: string;
  readonly repliedAt?: string;
  readonly expiresAt: string;
}

export interface NotifyStatusResult {
  readonly batchId: string;
  readonly items: readonly NotifyStatusItem[];
}

export interface NotifyRepliedResult {
  readonly batchId: string;
  readonly targetMxid: string;
  readonly replyEventId: string;
}

export interface NotifyService {
  notifyBatch(input: NotifyBatchInput): Promise<NotifyBatchResult>;
  getStatus(input: { agentId: string; batchId: string }): Promise<NotifyStatusResult>;
  markReplied(input: {
    roomId: string;
    targetMxid: string;
    replyText: string;
    replyEventId: string;
  }): Promise<NotifyRepliedResult | null>;
}

export interface NotifyServiceDeps {
  readonly store: Pick<
    Store,
    | 'createNotifyTask'
    | 'markNotifyTaskSent'
    | 'markNotifyTaskFailed'
    | 'listNotifyTasksByBatch'
    | 'markNotifyReplied'
    | 'writeAudit'
  >;
  readonly dm: Pick<DmService, 'ensureDm' | 'sendMessage'>;
  readonly agents: readonly { readonly id: string; readonly localpart: string }[];
  readonly maxChars: number;
  readonly log?: (msg: string, meta?: Record<string, unknown>) => void;
  readonly newBatchId?: () => string;
}

/** 结构上满足 internal-http 的 InternalApiError 鸭子判定。 */
export class NotifyError extends Error {
  readonly code: string;
  readonly status: number;
  readonly detail?: Record<string, unknown> | undefined;

  constructor(code: string, status: number, message?: string, detail?: Record<string, unknown> | undefined) {
    super(message ?? code);
    this.name = 'NotifyError';
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

export function truncateCodePoints(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : chars.slice(0, max).join('');
}

function newBatchId(now = new Date()): string {
  const p = (value: number): string => String(value).padStart(2, '0');
  const stamp =
    `${now.getUTCFullYear()}${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}` +
    `${p(now.getUTCHours())}${p(now.getUTCMinutes())}${p(now.getUTCSeconds())}`;
  return `ntf-${stamp}-${randomBytes(4).toString('hex')}`;
}

function errorInfo(err: unknown): { code: string; message: string } {
  const code =
    typeof err === 'object' && err !== null && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : 'INTERNAL_ERROR';
  const raw = err instanceof Error ? err.message : '';
  return { code, message: (raw || code).slice(0, 300) };
}

export function createNotifyService(deps: NotifyServiceDeps): NotifyService {
  const log = deps.log ?? ((msg: string, meta?: Record<string, unknown>) => console.error('[notify]', msg, meta ?? {}));
  const maxChars = deps.maxChars;

  function validateBatch(input: NotifyBatchInput): {
    targets: string[];
    text: string;
    ttlHours: number;
    tag: string | undefined;
  } {
    if (!deps.agents.some((agent) => agent.id === input.agentId)) {
      throw new NotifyError('UNKNOWN_AGENT', 404);
    }

    if (!Array.isArray(input.targets)) {
      throw new NotifyError('INVALID_INPUT', 400, 'targets must be an array');
    }
    const cleaned: string[] = [];
    for (const raw of input.targets) {
      if (typeof raw !== 'string' || raw.trim().length === 0) {
        throw new NotifyError('INVALID_INPUT', 400, 'each target must be a non-empty string');
      }
      cleaned.push(raw.trim());
    }
    const targets = [...new Set(cleaned)];
    if (targets.length === 0 || targets.length > NOTIFY_MAX_TARGETS) {
      throw new NotifyError('INVALID_INPUT', 400, `targets must contain 1-${NOTIFY_MAX_TARGETS} unique items`);
    }

    if (typeof input.text !== 'string' || input.text.trim().length === 0) {
      throw new NotifyError('TEXT_EMPTY', 400, 'text must be non-empty');
    }
    const textLength = [...input.text].length;
    if (textLength > maxChars) {
      throw new NotifyError('TEXT_TOO_LONG', 400, `text exceeds ${maxChars} characters`, {
        limit: maxChars,
        length: textLength,
      });
    }

    const ttlHours = input.ttlHours ?? NOTIFY_DEFAULT_TTL_HOURS;
    if (!Number.isInteger(ttlHours) || ttlHours < 1 || ttlHours > NOTIFY_MAX_TTL_HOURS) {
      throw new NotifyError('INVALID_INPUT', 400, `ttlHours must be an integer in 1-${NOTIFY_MAX_TTL_HOURS}`);
    }

    if (input.tag !== undefined && typeof input.tag !== 'string') {
      throw new NotifyError('INVALID_INPUT', 400, 'tag must be a string');
    }
    const tag = input.tag?.trim() || undefined;
    return { targets, text: input.text, ttlHours, tag };
  }

  async function sendOne(
    batchId: string,
    agentId: string,
    targetMxid: string,
    text: string,
    ttlHours: number,
  ): Promise<{ item: NotifyBatchItem; expiresAt?: string }> {
    let roomId: string;
    try {
      const room = await deps.dm.ensureDm({ agentId, targetMxid });
      roomId = room.roomId;
    } catch (err) {
      return {
        item: { targetMxid, status: 'failed', ...errorInfo(err) },
      };
    }

    let row: NotifyTaskRow;
    try {
      row = await deps.store.createNotifyTask({
        batchId,
        agentId,
        targetMxid,
        roomId,
        requestText: text,
        ttlHours,
      });
    } catch (err) {
      log('notify.task.insert-failed', { batchId, targetMxid, error: errorInfo(err).code });
      return {
        item: { targetMxid, status: 'failed', ...errorInfo(err) },
      };
    }

    let eventId: string;
    try {
      const sent = await deps.dm.sendMessage({ agentId, targetMxid, text });
      eventId = sent.eventId;
    } catch (err) {
      const info = errorInfo(err);
      try {
        await deps.store.markNotifyTaskFailed({ id: row.id, failCode: info.code });
      } catch (markErr) {
        log('notify.task.mark-failed-error', {
          batchId,
          targetMxid,
          error: errorInfo(markErr).code,
        });
      }
      return {
        item: { targetMxid, status: 'failed', ...info },
        expiresAt: row.expiresAt,
      };
    }

    try {
      await deps.store.markNotifyTaskSent({ id: row.id, eventId });
    } catch (err) {
      // 消息已经发出；event_id 落库失败不能反过来把结果标成 failed。
      log('notify.task.mark-sent-failed', { batchId, targetMxid, error: errorInfo(err).code });
    }
    return {
      item: { targetMxid, status: 'sent', eventId },
      expiresAt: row.expiresAt,
    };
  }

  return {
    async notifyBatch(input) {
      const { targets, text, ttlHours, tag } = validateBatch(input);
      const batchId = deps.newBatchId?.() ?? newBatchId();
      if (tag !== undefined) log('notify.batch', { batchId, agentId: input.agentId, tag, targets: targets.length });

      const results = await Promise.all(
        targets.map((target) => sendOne(batchId, input.agentId, target, text, ttlHours)),
      );
      const expiresAt =
        results.find((result) => result.expiresAt !== undefined)?.expiresAt ??
        new Date(Date.now() + ttlHours * 3_600_000).toISOString();

      return {
        batchId,
        expiresAt,
        items: results.map((result) => result.item),
      };
    },

    async getStatus({ agentId, batchId }) {
      if (typeof agentId !== 'string' || agentId.trim().length === 0) {
        throw new NotifyError('INVALID_INPUT', 400, 'agentId is required');
      }
      if (typeof batchId !== 'string' || batchId.trim().length === 0) {
        throw new NotifyError('INVALID_INPUT', 400, 'batchId is required');
      }
      const rows = await deps.store.listNotifyTasksByBatch(batchId);
      // B40-G08：im_send 的出站 batch 也落这张表，但它们是 outreach，不属于通知状态接口。
      // 只认 kind='notify'（G08 之前的行没有该列，缺省即 notify）。
      const own = rows.filter((row) => row.agentId === agentId && (row.kind ?? 'notify') === 'notify');
      if (own.length === 0) throw new NotifyError('NOT_FOUND', 404);

      return {
        batchId,
        items: own.map((row) => ({
          targetMxid: row.targetMxid,
          status: row.status,
          ...(row.eventId !== undefined ? { eventId: row.eventId } : {}),
          ...(row.failCode !== undefined ? { failCode: row.failCode } : {}),
          ...(row.replyText !== undefined
            ? { replyText: truncateCodePoints(row.replyText, NOTIFY_REPLY_TEXT_LIMIT) }
            : {}),
          ...(row.repliedAt !== undefined ? { repliedAt: row.repliedAt } : {}),
          expiresAt: row.expiresAt,
        })),
      };
    },

    async markReplied({ roomId, targetMxid, replyText, replyEventId }) {
      const row = await deps.store.markNotifyReplied({
        roomId,
        targetMxid,
        replyText: truncateCodePoints(replyText, NOTIFY_REPLY_TEXT_LIMIT),
        replyEventId,
      });
      if (!row) return null;

      try {
        await deps.store.writeAudit({
          traceId: replyEventId,
          matrixEvent: replyEventId,
          agentId: row.agentId,
          roomId,
          senderMxid: targetMxid,
          action: 'im.notify.replied',
          detail: {
            batchId: row.batchId,
            replyEventId,
            replyLength: [...replyText].length,
          },
        });
      } catch (err) {
        log('notify.reply.audit-failed', { batchId: row.batchId, error: errorInfo(err).code });
      }

      return { batchId: row.batchId, targetMxid, replyEventId };
    },
  };
}
