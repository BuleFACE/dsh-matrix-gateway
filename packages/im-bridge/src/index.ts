import type { InboundEnvelope } from '@dsh-matrix/gateway';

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

/**
 * 最小消费者：把入站信封变成一个平台 turn。
 *
 * 契约：
 * - deadline 已过 → 不执行，回 im.inbound.expired（网关据此回执"已过期"）；
 * - 调 POST /internal/sessions/:id/turns（NDJSON），读到流结束即 ack；
 * - 409 SESSION_BUSY → nak 延迟重投，最多 maxDeliver 次；
 * - 消息本身不逐行渲染，渲染由网关走 C7。
 *
 * TODO(MG-02): 实现 start / stop。
 */
export class ImBridge {
  constructor(_options: BridgeOptions) {
    throw new Error('TODO(MG-02): ImBridge');
  }

  async start(): Promise<void> {
    throw new Error('TODO(MG-02): ImBridge.start');
  }

  async stop(): Promise<void> {
    throw new Error('TODO(MG-02): ImBridge.stop');
  }
}

export function isExpired(_envelope: InboundEnvelope, _now: number): boolean {
  throw new Error('TODO(MG-02): isExpired');
}
