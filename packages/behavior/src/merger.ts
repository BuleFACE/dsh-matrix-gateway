import type { Rng } from './rng.js';

/** 入站消息：网关从 Matrix 事件里抽出的事实，不含任何语义判断。 */
export interface InboundMessage {
  readonly orgId: string;
  /** Matrix MXID；跨设备同一个人要保持同一个值。 */
  readonly senderId: string;
  /** Matrix event_id；IM 重投时用它幂等。 */
  readonly messageId: string;
  readonly text: string;
  readonly receivedAt: number;
  readonly attachments?: readonly AttachmentRef[];
}

export interface AttachmentRef {
  readonly kind: 'image' | 'file';
  /** Matrix mxc:// 或平台产物链接。 */
  readonly uri: string;
  readonly name?: string;
  readonly sizeBytes?: number;
  readonly mime?: string;
}

/** 合并后的一个 turn：只传事实，不传"是否说完"的判断。 */
export interface MergedTurn {
  readonly orgId: string;
  readonly senderId: string;
  readonly sessionKey: string;
  readonly text: string;
  readonly messageIds: readonly string[];
  readonly mergedCount: number;
  /** 最后一条消息到本 turn 发出的静默时长。 */
  readonly silenceMs: number;
  readonly charCount: number;
  readonly attachments: readonly AttachmentRef[];
}

export interface MergerOptions {
  readonly rng: Rng;
  /** 短窗 T1；缺省三角分布 600 / 750 / 1200 ms。 */
  readonly shortWindow?: { readonly min: number; readonly mode: number; readonly max: number };
  /** 硬顶；缺省 12000–18000 ms 均匀采样。 */
  readonly hardCap?: { readonly min: number; readonly max: number };
  /** 单桶上限；缺省 20，超出丢最旧并告警。 */
  readonly maxPerBucket?: number;
  /** 由上层决定 session_key 的拼法，merger 不猜。 */
  readonly resolveSessionKey: (orgId: string, senderId: string) => string;
  readonly onFlush: (turn: MergedTurn) => void | Promise<void>;
  readonly onDrop?: (info: { readonly messageId: string; readonly reason: 'bucket_overflow' }) => void;
}

/**
 * 按 (org_id, sender_id) 分桶的短窗合并器。
 *
 * 行为契约（docs/02-行为契约-v3.md §2）：
 * - 每来一条消息重置短窗；
 * - 窗口到期即 flush，不做完整性检查；
 * - 同桶连续发送超过硬顶强制 flush；
 * - 单桶最多 20 条，超出丢最旧；
 * - 同桶严格保序，跨桶不保证。
 *
 * TODO(MG-01): 实现 push / flush / dispose。
 */
export class Merger {
  constructor(_options: MergerOptions) {
    throw new Error('TODO(MG-01): Merger');
  }

  /** 入队一条消息；返回是否触发了同步 flush。 */
  push(_message: InboundMessage): boolean {
    throw new Error('TODO(MG-01): Merger.push');
  }

  /** 立即冲刷所有桶（停机、取消等待时用）。 */
  async flushAll(): Promise<void> {
    throw new Error('TODO(MG-01): Merger.flushAll');
  }

  /** 用户在该 sender 的桶里发了新消息时，通知等待控制器取消追问。 */
  hasPending(_orgId: string, _senderId: string): boolean {
    throw new Error('TODO(MG-01): Merger.hasPending');
  }

  dispose(): void {
    throw new Error('TODO(MG-01): Merger.dispose');
  }
}
