/**
 * B40-G08：`im_send` 出站的 batch 记录 + 目标回话时的「回执认领」。
 *
 * 要解决的问题：A 让智能体发消息给 B（`im_send`），B 回一句话时，网关原来
 * 只把 B 的正文塞进信封 —— 管家不知道「这条是针对 A 的哪批出站」，回执无处可转。
 *
 * 三件事（口径见 issue #85 评论 7683336525 的项目负责人裁决）：
 * 1. **发起人校验**：`fromMxid` 由模型传（它从会话【对话者】段知道当前是谁），
 *    但模型能传任意 mxid。网关只放行「该 agent 真的聊过的人」——查 `dm_room_map`
 *    有无 `(agentId, fromMxid)` 的 DM 记录，没有就审计 + 拒 `FROM_NOT_ALLOWED`，
 *    并且**在发送前**拦住（batch 记错发起人比不记更糟）。
 * 2. **落 batch**：与 notify 共用 `notify_task`（已有 batch_id/agent_id/target_mxid/
 *    status/expires_at），用 `kind='outreach'` 与通知区分，`from_mxid` 记发起人。
 *    不落内存态：Pod 重启丢 batch ⇒ B 的回话永远配不上。
 * 3. **认领回执**：B 发消息时命中「同 DM 房 + 同回话人 + 未回执 + 未过期 + 有发起人」
 *    的最新 outreach 行，置 replied 并返回 `replyContext`；一条 SQL 事务内完成，
 *    避免「先查后标」两次查询命中不同行（与 notify-service 的既有口径同源）。
 *
 * 不做：不按时间窗推断发起人（并发同 agent 多会话必串号）；不改 im-mcp 工具面。
 */
import { randomBytes } from 'node:crypto';
import type { InboundReplyContext } from './bus.js';
import { NOTIFY_DEFAULT_TTL_HOURS, truncateCodePoints, NOTIFY_REPLY_TEXT_LIMIT } from './notify-service.js';
import type { Store } from './store.js';

/** 出站 batch 的 body 上限（沿用 im_send 的正文上限由调用方判定，这里只截断落库）。 */
const REQUEST_TEXT_LIMIT = 4000;

export interface OutreachRecordInput {
  readonly batchId: string;
  readonly agentId: string;
  readonly targetMxid: string;
  readonly roomId: string;
  readonly requestText: string;
  readonly eventId?: string;
  /** 缺省＝没有发起人（不落该列，回话时不产生 `replyContext`）。 */
  readonly fromMxid?: string;
  readonly ttlHours?: number;
}

export interface OutreachBatchService {
  /**
   * `fromMxid` 必须是该 agent 的已知对话者。
   * 返回 false 表示拒绝（已写审计）；调用方负责阻断本次发送。
   */
  assertFrom(input: { agentId: string; fromMxid: string }): Promise<boolean>;
  /** 发送成功后落一行 `kind='outreach'`；内部吞错，绝不让已发出的消息变成失败。 */
  record(input: OutreachRecordInput): Promise<void>;
  /** 入站回执认领：命中最新未回执、未过期的 outreach 行则置 replied 并返回上下文。 */
  claimReply(input: {
    roomId: string;
    targetMxid: string;
    replyText: string;
    replyEventId: string;
  }): Promise<InboundReplyContext | null>;
}

export interface OutreachBatchDeps {
  readonly store: Pick<Store, 'getDmRoom' | 'createNotifyTask' | 'markNotifyTaskSent' | 'claimOutreachReply' | 'writeAudit'>;
  readonly log?: (msg: string, meta?: Record<string, unknown>) => void;
  readonly newBatchId?: () => string;
}

/** `otr-<UTC 时间戳>-<4 字节 hex>`：与 notifyService 的 `ntf-` 前缀区分，便于日志分诊。 */
export function newOutreachBatchId(now = new Date()): string {
  const p = (value: number): string => String(value).padStart(2, '0');
  const stamp =
    `${now.getUTCFullYear()}${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}` +
    `${p(now.getUTCHours())}${p(now.getUTCMinutes())}${p(now.getUTCSeconds())}`;
  return `otr-${stamp}-${randomBytes(4).toString('hex')}`;
}

export function createOutreachBatchService(deps: OutreachBatchDeps): OutreachBatchService {
  const log =
    deps.log ?? ((msg: string, meta?: Record<string, unknown>) => console.error('[outreach-batch]', msg, meta ?? {}));
  const batchId = deps.newBatchId ?? (() => newOutreachBatchId());

  async function auditDenied(agentId: string, fromMxid: string): Promise<void> {
    try {
      await deps.store.writeAudit({
        traceId: `im-send-from-denied:${Date.now()}`,
        agentId,
        // 拒绝发生在发送前，还没有房间；audit_log.room_id 是 NOT NULL。
        roomId: '',
        senderMxid: fromMxid,
        action: 'im.send.from_not_allowed',
        detail: { fromMxid, reason: 'FROM_NOT_ALLOWED' },
      });
    } catch (err) {
      log('outreach.audit-failed', { fromMxid, error: (err as Error).message });
    }
  }

  return {
    async assertFrom({ agentId, fromMxid }) {
      let known = false;
      try {
        known = (await deps.store.getDmRoom(agentId, fromMxid)) !== null;
      } catch (err) {
        // 查询失败不便宜放行：宁可拒，也不记一个可能是假的发起人。
        log('outreach.from-lookup-failed', { agentId, error: (err as Error).message });
        known = false;
      }
      if (known) return true;
      await auditDenied(agentId, fromMxid);
      return false;
    },

    async record(input) {
      const kind = 'outreach' as const;
      const ttlHours = input.ttlHours ?? NOTIFY_DEFAULT_TTL_HOURS;
      let id: number;
      try {
        const row = await deps.store.createNotifyTask({
          batchId: input.batchId || batchId(),
          agentId: input.agentId,
          targetMxid: input.targetMxid,
          roomId: input.roomId,
          requestText: truncateCodePoints(input.requestText, REQUEST_TEXT_LIMIT),
          ttlHours,
          kind,
          ...(input.fromMxid === undefined ? {} : { fromMxid: input.fromMxid }),
        });
        id = row.id;
      } catch (err) {
        // 消息已经发出去了：落库失败只能记日志，不能反过来报发送失败。
        log('outreach.record-failed', { batchId: input.batchId, targetMxid: input.targetMxid, error: (err as Error).message });
        return;
      }
      if (input.eventId === undefined) return;
      try {
        await deps.store.markNotifyTaskSent({ id, eventId: input.eventId });
      } catch (err) {
        log('outreach.mark-sent-failed', { batchId: input.batchId, error: (err as Error).message });
      }
    },

    async claimReply({ roomId, targetMxid, replyText, replyEventId }) {
      const row = await deps.store.claimOutreachReply({
        roomId,
        targetMxid,
        replyText: truncateCodePoints(replyText, NOTIFY_REPLY_TEXT_LIMIT),
        replyEventId,
      });
      if (!row || row.fromMxid === undefined) return null;
      return { batchId: row.batchId, fromMxid: row.fromMxid, sentAt: row.createdAt };
    },
  };
}
