/**
 * 入站信封：网关 → NATS ORG_EVENTS。
 *
 * subject: `${DSH_EVENT_PREFIX}.<orgId>.business.im-inbound`
 * headers: Nats-Msg-Id = matrix.eventId（幂等）、Nats-TTL = inboundTtlSeconds
 */
export interface InboundEnvelope {
  readonly schemaVersion: '1.0';
  readonly kind: 'im.inbound';
  readonly eventId: string;
  readonly traceId: string;
  readonly orgId: string;
  /** agent 维度只在这里，不进 subject。 */
  readonly subjectRef: `agent:${string}`;
  readonly matrix: {
    readonly eventId: string;
    readonly roomId: string;
    readonly threadRoot: string;
    readonly senderMxid: string;
  };
  readonly sessionId: string;
  readonly userId: string;
  readonly text: string;
  readonly occurredAt: string;
  readonly deadline: string;
  readonly attachments?: readonly {
    readonly mxc: string;
    readonly name?: string;
    readonly size?: number;
    readonly mime?: string;
  }[];
}

/** 规范：subject 与信封必须由同一处构造，避免前缀漂移。 */
export function inboundSubject(prefix: string, orgId: string): string {
  return `${prefix}.${orgId}.business.im-inbound`;
}
