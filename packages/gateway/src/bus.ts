/**
 * 入站信封：网关 → NATS ORG_EVENTS。
 *
 * subject: `${DSH_EVENT_PREFIX}.<orgId>.business.im-inbound`
 * headers: Nats-Msg-Id = matrix.eventId（幂等）、Nats-TTL = inboundTtlSeconds
 *
 * 注意：JetStream 不允许 subject 重叠，`dsh.org.>` 只有 ORG_EVENTS 一条流。
 * 新建流必须显式 allow_msg_ttl，否则 TTL 头被忽略。
 */

/**
 * B40-G08：这条入站消息是对「哪一批 im_send 出站」的回复。
 *
 * 只在命中「未回执、未过期、且记了发起人」的 outreach batch 时出现；
 * 未命中 ⇒ 信封不带 `replyContext` 键（与 G08 之前的行为逐字一致）。
 */
export interface InboundReplyContext {
  readonly batchId: string;
  readonly fromMxid: string;
  /** 该批出站的落库时间（ISO8601）。 */
  readonly sentAt: string;
}

export interface InboundEnvelope {
  readonly schemaVersion: '1.0';
  readonly kind: 'im.inbound';
  readonly eventId: string;
  readonly traceId: string;
  readonly orgId: string;
  /** agent 维度只在这里，不进 subject。 */
  readonly subjectRef: `agent:${string}`;
  /** 智能体的 Matrix localpart：出站代发要用它，不能用 AS 自己的 sender。 */
  readonly agentLocalpart?: string;
  /**
   * 该 agent 绑定的平台预设 id（MG-11 契约位）。
   *
   * 网关从 `GW_AGENTS[].preset` 带出，桥侧原样转给 `POST /internal/sessions`
   * 的 `metadata.agentPreset`；缺省/空串＝不带预设（与既有行为逐字一致）。
   */
  readonly agentPreset?: string;
  readonly matrix: {
    readonly eventId: string;
    readonly roomId: string;
    readonly threadRoot: string;
    readonly senderMxid: string;
    /**
     * B37.5-G09：发送者的显示名（Matrix profile 的 `displayname`）。
     *
     * **取不到就省略该键**：不写空串、不写 mxid、不写 localpart 兜底——
     * 平台侧据此判断「有没有可展示的人名」，有名字就用人名，没有就自己决定怎么显示。
     * `senderMxid` 语义不变（仍是完整 mxid）。
     */
    readonly senderDisplayName?: string;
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
  /**
   * B40-G08：回执上下文——「这条是对 A 的哪批出站的回复」。
   *
   * 与 `speaker` / `attachments` 是**同一个信封扩展对象上的并列可选键**：
   * `speaker`/`attachments` 将由 `B40-G07` 在本对象上同形状追加，
   * 不得另开字段路径（不要新增 `reply`、`context` 之类的第二个入口）。
   */
  readonly replyContext?: InboundReplyContext;
}

/** 规范：subject 与信封必须由同一处构造，避免前缀漂移。 */
export function inboundSubject(prefix: string, orgId: string): string {
  return `${prefix}.${orgId}.business.im-inbound`;
}

export interface BuildEnvelopeInput {
  readonly orgId: string;
  readonly eventId: string;
  readonly traceId: string;
  readonly sessionId: string;
  readonly userId: string;
  readonly agentId: string;
  readonly agentLocalpart?: string;
  /** 该 agent 绑定的平台预设 id；空/缺省＝不带预设。 */
  readonly agentPreset?: string;
  readonly roomId: string;
  readonly threadRoot: string;
  readonly senderMxid: string;
  /**
   * B37.5-G09：发送者显示名。缺省/空串＝信封不带 `matrix.senderDisplayName` 键。
   */
  readonly senderDisplayName?: string;
  readonly text: string;
  readonly occurredAt: number;
  readonly ttlSeconds: number;
  readonly attachments?: readonly {
    readonly mxc: string;
    readonly name?: string;
    readonly size?: number;
    readonly mime?: string;
  }[];
  /** B40-G08：命中未回执的 outreach batch 时才带；缺省＝信封不带该键。 */
  readonly replyContext?: InboundReplyContext;
}

/** 纯函数：把一次触发拼成信封。时间一律 ISO8601。 */
export function buildInboundEnvelope(input: BuildEnvelopeInput): InboundEnvelope {
  const occurredAt = new Date(input.occurredAt);
  const deadline = new Date(input.occurredAt + input.ttlSeconds * 1000);
  return {
    schemaVersion: '1.0',
    kind: 'im.inbound',
    eventId: input.eventId,
    traceId: input.traceId,
    orgId: input.orgId,
    subjectRef: `agent:${input.agentId}`,
    ...(input.agentLocalpart ? { agentLocalpart: input.agentLocalpart } : {}),
    ...(input.agentPreset ? { agentPreset: input.agentPreset } : {}),
    matrix: {
      eventId: input.eventId,
      roomId: input.roomId,
      threadRoot: input.threadRoot,
      senderMxid: input.senderMxid,
      // 取不到显示名就省略该键（不是空串）：平台侧据此判断有没有人名可用。
      ...(input.senderDisplayName ? { senderDisplayName: input.senderDisplayName } : {}),
    },
    sessionId: input.sessionId,
    userId: input.userId,
    text: input.text,
    occurredAt: occurredAt.toISOString(),
    deadline: deadline.toISOString(),
    ...(input.attachments && input.attachments.length > 0 ? { attachments: input.attachments } : {}),
    ...(input.replyContext ? { replyContext: input.replyContext } : {}),
  };
}

export interface PublishOptions {
  readonly msgId: string;
  readonly ttlSeconds: number;
}

/** JetStream 发布的最小接口，便于测试注入。 */
export interface Publisher {
  publish(subject: string, data: Uint8Array, options: PublishOptions): Promise<void>;
  close(): Promise<void>;
}

/** NATS 头：msg id 幂等 + 单条 TTL（秒）。 */
export function publishHeaders(options: PublishOptions): Record<string, string> {
  return {
    'Nats-Msg-Id': options.msgId,
    'Nats-TTL': `${Math.max(1, Math.round(options.ttlSeconds))}s`,
  };
}
