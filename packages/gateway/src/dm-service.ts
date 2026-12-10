/**
 * DM 服务编排层：把「白名单 + 同域 + 非同 agent + 长度 + 复用 + 审计」串起来。
 *
 * 契约见 docs/09-MG-09-IM-DM主动消息壳批次.md §3.2 / §3.4 / §3.5：
 * - agent 身份只来自 `deps.agents`，绝不从正文或目标 mxid 推断；
 * - 全部校验先于任何建房/发送动作；
 * - 复用命中时补发 invite（吞掉「已在房/已邀请」类错误）；
 * - 新建时先落库再 invite，invite 失败不影响重试走复用分支；
 * - 三类审计：`im.dm.ensure` / `im.dm.proactive` / `im.dm.denied`，detail 不含正文。
 */
import { assertAsLocalpart } from './mxid.js';
import type { DmRoomPrimitives } from './dm-room.js';
import type { MatrixSender } from './matrix.js';
import type { Store } from './store.js';

/** 完整 mxid 形态：`@<localpart>:<server>`，两段都不含冒号与空白。 */
export const DM_MXID_RE = /^@[^:\s]+:[^:\s]+$/;

export interface DmAgentSpecLike {
  readonly id: string;
  readonly localpart: string;
}

export interface DmServiceDeps {
  store: Pick<Store, 'getDmRoom' | 'putDmRoom' | 'writeAudit'>;
  rooms: DmRoomPrimitives;
  sender: Pick<MatrixSender, 'sendMessage'>;
  /** 已解析；空数组 = 全拒。 */
  allowlist: readonly string[];
  serverName: string;
  agents: readonly DmAgentSpecLike[];
  /** 正文码点上限，缺省 4000。 */
  maxChars?: number;
  newTraceId?: () => string;
  log?: (msg: string, meta?: Record<string, unknown>) => void;
}

/**
 * 结构上满足 `InternalApiError`：有 string code 与 number status。
 * message 不含 token 与正文。
 */
export class DmError extends Error {
  readonly code: string;
  readonly status: number;
  readonly detail?: Record<string, unknown> | undefined;

  constructor(code: string, status: number, message?: string, detail?: Record<string, unknown> | undefined) {
    super(message ?? code);
    this.name = 'DmError';
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

export interface DmEnsureResult {
  agentId: string;
  targetMxid: string;
  roomId: string;
  created: boolean;
}

export interface DmSendResult {
  agentId: string;
  targetMxid: string;
  roomId: string;
  eventId: string;
  created: boolean;
  textLength: number;
  txnId: string;
}

export interface DmService {
  ensureDm(input: { agentId: string; targetMxid: string }): Promise<DmEnsureResult>;
  sendMessage(input: {
    agentId: string;
    targetMxid: string;
    text: string;
    txnId?: string;
  }): Promise<DmSendResult>;
}

const DEFAULT_MAX_CHARS = 4000;

/**
 * 解析白名单环境变量：逗号或空白分隔、trim、去空；
 * 每项必须是完整 mxid，否则抛 `Error('IM_DM_ALLOWLIST 非法项：<原文>')`；
 * `undefined` / 空串 → `[]`。
 */
export function parseDmAllowlist(raw: string | undefined): readonly string[] {
  if (raw === undefined || raw.trim().length === 0) return [];
  const items = raw
    .split(/[,\s]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  for (const item of items) {
    if (!DM_MXID_RE.test(item)) throw new Error(`IM_DM_ALLOWLIST 非法项：${item}`);
  }
  return items;
}

interface ResolvedAgent {
  readonly agent: DmAgentSpecLike;
  readonly agentMxid: string;
}

export function createDmService(deps: DmServiceDeps): DmService {
  const maxChars = deps.maxChars ?? DEFAULT_MAX_CHARS;
  const traceId = deps.newTraceId ?? (() => crypto.randomUUID());
  const log = deps.log ?? ((msg: string, meta?: Record<string, unknown>) => console.error('[dm-service]', msg, meta ?? {}));

  function upstreamStatus(err: unknown): number | undefined {
    const msg = err instanceof Error ? err.message : String(err ?? '');
    const match = msg.match(/(\d{3})/);
    return match ? Number(match[1]) : undefined;
  }

  function upstreamError(err: unknown): DmError {
    const msg = err instanceof Error ? err.message : String(err ?? '');
    const status = upstreamStatus(err);
    return new DmError(
      'MATRIX_UPSTREAM_FAILED',
      502,
      msg,
      status === undefined ? undefined : { upstreamStatus: status },
    );
  }

  async function writeAudit(
    action: string,
    agentId: string,
    agentMxid: string,
    roomId: string,
    detail: Record<string, unknown>,
  ): Promise<void> {
    try {
      await deps.store.writeAudit({ traceId: traceId(), agentId, roomId, senderMxid: agentMxid, action, detail });
    } catch (err) {
      log('dm-service.audit-failed', { action, error: (err as Error).message });
    }
  }

  /** 校验拒绝：先写 `im.dm.denied` 审计，写失败只记日志，不影响抛出。 */
  async function deny(agentId: string, agentMxid: string, targetMxid: string, code: string, status: number, detail?: Record<string, unknown>): Promise<never> {
    await writeAudit('im.dm.denied', agentId, agentMxid, '', { targetMxid, reason: code, ...(detail ?? {}) });
    throw new DmError(code, status, code, detail);
  }

  /** 固定校验顺序：agent → mxid 形态 → 非同 agent → 同域 → 白名单。 */
  async function resolveAgent(agentId: string, targetMxid: string): Promise<ResolvedAgent> {
    const agent = deps.agents.find((item) => item.id === agentId);
    if (!agent) {
      await deny('', '', targetMxid, 'UNKNOWN_AGENT', 404);
    }
    // 上一行必抛，此处收窄类型。
    const resolved = agent as DmAgentSpecLike | undefined;
    if (!resolved) throw new DmError('UNKNOWN_AGENT', 404, 'UNKNOWN_AGENT');

    assertAsLocalpart(resolved.localpart);
    const agentMxid = `@${resolved.localpart}:${deps.serverName}`;

    if (!DM_MXID_RE.test(targetMxid)) {
      await deny(resolved.id, agentMxid, targetMxid, 'INVALID_INPUT', 400);
    }
    const colon = targetMxid.indexOf(':');
    const localpart = targetMxid.slice(1, colon);
    const server = targetMxid.slice(colon + 1);

    if (localpart.startsWith('dsh-')) {
      await deny(resolved.id, agentMxid, targetMxid, 'TARGET_IS_AGENT', 403);
    }
    if (server !== deps.serverName) {
      await deny(resolved.id, agentMxid, targetMxid, 'CROSS_DOMAIN_TARGET', 403);
    }
    if (!deps.allowlist.includes(targetMxid)) {
      await deny(resolved.id, agentMxid, targetMxid, 'TARGET_NOT_ALLOWED', 403);
    }
    return { agent: resolved, agentMxid };
  }

  /** 取房间/建房复用逻辑：ensureDm 与 sendMessage 共用一套。 */
  async function ensureRoom(
    agent: DmAgentSpecLike,
    agentMxid: string,
    targetMxid: string,
  ): Promise<{ roomId: string; created: boolean }> {
    const existing = await deps.store.getDmRoom(agent.id, targetMxid);
    if (existing) {
      try {
        await deps.rooms.invite({ roomId: existing.roomId, senderMxid: agentMxid, targetMxid });
      } catch (err) {
        // 目标可能已 join/已邀请，复用分支吞掉错误只 warn。
        log('dm-service.invite-warn', { roomId: existing.roomId, error: (err as Error).message });
      }
      return { roomId: existing.roomId, created: false };
    }

    let roomId: string;
    try {
      const created = await deps.rooms.createDirect({ creatorMxid: agentMxid, inviteMxid: targetMxid });
      roomId = created.roomId;
    } catch (err) {
      throw upstreamError(err);
    }

    // 立即落库：invite 失败后调用方可安全重试，重试走复用分支，不重复建房。
    await deps.store.putDmRoom({ agentId: agent.id, targetMxid, roomId });

    try {
      await deps.rooms.invite({ roomId, senderMxid: agentMxid, targetMxid });
    } catch (err) {
      throw upstreamError(err);
    }
    return { roomId, created: true };
  }

  return {
    async ensureDm({ agentId, targetMxid }) {
      const { agent, agentMxid } = await resolveAgent(agentId, targetMxid);
      const { roomId, created } = await ensureRoom(agent, agentMxid, targetMxid);
      await writeAudit('im.dm.ensure', agent.id, agentMxid, roomId, { targetMxid, created });
      return { agentId: agent.id, targetMxid, roomId, created };
    },

    async sendMessage({ agentId, targetMxid, text, txnId }) {
      const { agent, agentMxid } = await resolveAgent(agentId, targetMxid);

      if (text.trim().length === 0) {
        await deny(agent.id, agentMxid, targetMxid, 'TEXT_EMPTY', 400);
      }
      const textLength = [...text].length;
      if (textLength > maxChars) {
        await deny(agent.id, agentMxid, targetMxid, 'TEXT_TOO_LONG', 400, { limit: maxChars, length: textLength });
      }

      const { roomId, created } = await ensureRoom(agent, agentMxid, targetMxid);
      const finalTxnId = txnId ?? `im-${crypto.randomUUID()}`;

      let eventId: string;
      try {
        const sent = await deps.sender.sendMessage({
          roomId,
          text,
          sender: agentMxid,
          txnId: finalTxnId,
        });
        eventId = sent.eventId;
      } catch (err) {
        throw upstreamError(err);
      }

      // 消息已发出：审计写失败只记日志，不影响成功返回；重试靠 txnId 幂等。
      await writeAudit('im.dm.proactive', agent.id, agentMxid, roomId, {
        targetMxid,
        created,
        eventId,
        textLength,
      });
      return { agentId: agent.id, targetMxid, roomId, eventId, created, textLength, txnId: finalTxnId };
    },
  };
}
