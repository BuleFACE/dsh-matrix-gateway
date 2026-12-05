import type { InboundEnvelope } from '@dsh-matrix/gateway';
import { PlatformClient, SessionBusyError, sessionMapKey, type Store } from '@dsh-matrix/gateway';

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
    if (!envelope.text.trim()) return 'skipped';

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

    const events: Record<string, unknown>[] = [];
    try {
      await this.deps.platform.turn(sessionId, envelope.text, (ev) => events.push(ev));
    } catch (err) {
      if (err instanceof SessionBusyError) return 'busy';
      await this.deps.onError?.(envelope, err instanceof Error ? err : new Error(String(err)));
      throw err;
    }

    await this.deps.onRun?.(envelope, events);
    return 'ok';
  }
}

export function isExpired(envelope: InboundEnvelope, now: number): boolean {
  const deadline = Date.parse(envelope.deadline);
  if (Number.isNaN(deadline)) return false;
  return deadline <= now;
}

