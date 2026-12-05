/**
 * 触发判定：只回答"这条事件要不要交给智能体"，不做语义判断。
 *
 * 顺序短路（docs/02-行为契约-v3.md §6 与 docs/01-架构.md §4）：
 * 1. 必须是 m.room.message；
 * 2. sender 不在 @dsh-* 命名空间（防自激）；
 * 3. event_id 未处理过（幂等）；
 * 4. 编辑 / 撤回 / redaction 忽略；
 * 5. 私聊房间 → 命中；
 * 6. 群房间：m.mentions.user_ids 含本智能体，或 body 含 @localpart；
 * 7. 房间在 ACL 内或智能体已加入；
 * 8. 启动前历史不处理。
 */
export interface TriggerInput {
  readonly eventId: string;
  readonly roomId: string;
  readonly senderMxid: string;
  readonly type: string;
  readonly content: Record<string, unknown>;
  readonly isDirect: boolean;
  readonly agentMxid: string;
  readonly agentLocalpart: string;
  readonly allowedRooms: readonly string[];
  readonly alreadyProcessed: boolean;
  readonly isRoomMember: boolean;
}

export type TriggerDecision =
  | { readonly hit: true; readonly reason: 'dm' | 'mention' }
  | { readonly hit: false; readonly reason: string };

/** TODO(MG-02): 实现并覆盖 7 条规则的单元测试。 */
export function evaluateTrigger(_input: TriggerInput): TriggerDecision {
  throw new Error('TODO(MG-02): evaluateTrigger');
}

/**
 * 会话键规则（sessionId 必须匹配 ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$）。
 *
 * - 私聊：im-dm-<sha256(senderMxid + '|' + agentId) 前 32 位>
 * - 线程：im-th-<sha256(threadRoot + '|' + agentId) 前 32 位>
 * - 群内首次 @（无线程）：以触发 event_id 作 threadRoot
 *
 * TODO(MG-02): 实现。
 */
export function buildSessionKey(_kind: 'dm' | 'thread', _raw: string, _agentId: string): string {
  throw new Error('TODO(MG-02): buildSessionKey');
}
