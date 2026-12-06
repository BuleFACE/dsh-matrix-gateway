import type { InboundEnvelope } from '@dsh-matrix/gateway';
import { formatBytes, PlatformClient, SessionBusyError, sessionMapKey, type Store } from '@dsh-matrix/gateway';

export interface BridgeOptions {
  readonly natsUrl: string;
  readonly stream: string;
  readonly filterSubject: string;
  readonly durableName: string;
  readonly platformUrl: string;
  readonly platformToken: string;
  /** ack 等待必须大于单轮最长执行时间。 */
  readonly ackWaitMs: number;
  readonly maxDeliver: number;
}

export type HandleResult = 'ok' | 'expired' | 'busy' | 'skipped';

export interface ImBridgeDeps {
  readonly platform: PlatformClient;
  readonly store: Store;
  readonly now?: () => number;
  /** 一轮执行产生的事件，交给网关出站渲染。 */
  readonly onRun?: (envelope: InboundEnvelope, events: readonly Record<string, unknown>[]) => Promise<void>;
  /** 用户新消息到达时撤掉上一轮挂起的追问段。 */
  readonly cancelPending?: (sessionId: string) => void;
  /** 执行失败（含超时）时的回执出口，抛错仍交给重投。 */
  readonly onError?: (envelope: InboundEnvelope, error: Error) => Promise<void>;
  readonly onExpired?: (envelope: InboundEnvelope) => Promise<void>;
  readonly log?: (msg: string, meta?: Record<string, unknown>) => void;
}

/**
 * 入站消费者：把总线上的信封变成一个平台 turn。
 *
 * - deadline 已过 → 不执行，回执"已过期"；
 * - 会话未开 → openSession(resume 语义交给平台)；已开 → 直接 turn；
 * - 409 SESSION_BUSY → 交回调用方 nak 延迟重投；
 * - 消息本身不逐行渲染，渲染由网关走 C7。
 */
export class ImBridge {
  private readonly deps: ImBridgeDeps;

  constructor(deps: ImBridgeDeps) {
    this.deps = deps;
  }

  async handle(envelope: InboundEnvelope): Promise<HandleResult> {
    const now = this.deps.now?.() ?? Date.now();
    if (isExpired(envelope, now)) {
      this.deps.log?.('信封已过期，跳过执行', { eventId: envelope.eventId });
      await this.deps.onExpired?.(envelope);
      return 'expired';
    }

    // 至少一次投递：成功跑完才写收据；重投时先查，避免同一轮执行两次（判据 9）
    const runKey = `run:${envelope.eventId}`;
    if (await this.deps.store.hasProcessed(runKey)) {
      this.deps.log?.('该消息已执行过，跳过重投', { eventId: envelope.eventId });
      return 'skipped';
    }

    const text = envelopeText(envelope);
    if (!text.trim()) return 'skipped';

    const agentId = envelope.subjectRef.replace(/^agent:/, '');
    const { roomId, threadRoot } = envelope.matrix;
    const mapKey = sessionMapKey(agentId, roomId, threadRoot, envelope.userId);
    let sessionId = envelope.sessionId;

    const known = await this.deps.store.getSession(mapKey);
    if (!known) {
      const opened = await this.deps.platform.openSession({
        userId: envelope.userId,
        sessionId: envelope.sessionId,
        resume: true,
        preset: '',
      });
      sessionId = opened.sessionId;
      await this.deps.store.putSession({
        mapKey,
        sessionId,
        agentId,
        roomId,
        threadRoot,
        userId: envelope.userId,
      });
    } else {
      sessionId = known.sessionId;
    }

    this.deps.cancelPending?.(sessionId);

    const runTurn = async (sid: string): Promise<Record<string, unknown>[]> => {
      const collected: Record<string, unknown>[] = [];
      await this.deps.platform.turn(sid, text, (ev) => collected.push(ev));
      return collected;
    };

    let events: Record<string, unknown>[];
    try {
      events = await runTurn(sessionId);

      // 平台重启/会话被回收后，旧 sessionId 只会在 NDJSON 里报"已关闭"——
      // 这不是用户错误，重开一个会话再试一次；重试仍失败才走错误回执。
      if (sessionGone(events)) {
        this.deps.log?.('平台会话已失效，重开重试', { sessionId });
        const reopened = await this.deps.platform.openSession({
          userId: envelope.userId,
          resume: false,
          preset: '',
        });
        sessionId = reopened.sessionId;
        await this.deps.store.putSession({ mapKey, sessionId, agentId, roomId, threadRoot, userId: envelope.userId });
        events = await runTurn(sessionId);
      }
    } catch (err) {
      if (err instanceof SessionBusyError) return 'busy';
      await this.deps.onError?.(envelope, err instanceof Error ? err : new Error(String(err)));
      throw err;
    }

    // 平台执行已成功：落收据，之后 NATS 重投同一信封会直接跳过
    try {
      await this.deps.store.markProcessed({
        eventId: runKey,
        roomId: envelope.matrix.roomId,
        senderMxid: envelope.matrix.senderMxid,
      });
    } catch (err) {
      this.deps.log?.('写 run 收据失败，重投可能重复执行', { eventId: envelope.eventId, error: (err as Error).message });
    }

    await this.deps.onRun?.(envelope, events);
    return 'ok';
  }
}

/** 纯文件消息没有正文时，用附件事实拼一句给引擎（不做语义判断）。 */
function envelopeText(envelope: InboundEnvelope): string {
  if (envelope.text.trim()) return envelope.text;
  const list = envelope.attachments ?? [];
  if (list.length === 0) return '';
  return list
    .map((a) => `[附件] ${a.name ?? a.mxc}${a.size !== undefined ? `（${formatBytes(a.size)}）` : ''}`)
    .join('\n');
}

/** 平台 NDJSON 里 error 事件表示会话已不存在。 */function sessionGone(events: readonly Record<string, unknown>[]): boolean {
  return events.some(
    (ev) =>
      ev['type'] === 'error' &&
      typeof ev['message'] === 'string' &&
      /已关闭|不存在|SESSION_NOT_FOUND/.test(ev['message']),
  );
}

export function isExpired(envelope: InboundEnvelope, now: number): boolean {
  const deadline = Date.parse(envelope.deadline);
  if (Number.isNaN(deadline)) return false;
  return deadline <= now;
}

