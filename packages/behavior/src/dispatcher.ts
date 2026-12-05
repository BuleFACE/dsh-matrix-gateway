import type { Segment } from './dsl.js';
import type { Rng } from './rng.js';

export interface DispatchOptions {
  readonly rng: Rng;
  readonly typingThresholdMs?: number; // 缺省 800
  readonly retry?: { readonly maxAttempts: number; readonly baseMs: number; readonly capMs: number };
  readonly send: (payload: DispatchPayload) => Promise<void>;
  readonly typing?: (sessionKey: string, on: boolean) => void;
  readonly sleep?: (ms: number) => Promise<void>;
}

export type DispatchPayload =
  | { readonly kind: 'message'; readonly sessionKey: string; readonly text: string }
  | { readonly kind: 'react'; readonly sessionKey: string; readonly emoji: string };

export interface DelayParams {
  readonly base: { readonly min: number; readonly max: number }; // 250–550
  readonly perChar: { readonly min: number; readonly max: number }; // 60–110
  readonly cap: { readonly min: number; readonly max: number }; // 3500–4500
}

/**
 * 单条延迟：base + char_count × perChar，封顶 cap；每次独立采样。
 * TODO(MG-02): 实现。
 */
export function computeDelay(_charCount: number, _params: DelayParams, _rng: Rng): number {
  throw new Error('TODO(MG-02): computeDelay');
}

/**
 * 投递调度器：把解析后的 Segment 序列按延迟逐条发出去。
 *
 * 契约（§4）：
 * - 遇到 wait 段立即停止后续投递，交给 WaitController；
 * - 空消息跳过；
 * - 发送失败重试 2 次，间隔 1–3s 随机，仍失败记日志继续下一条；
 * - 延迟 > 800ms 时先推 typing，发完撤回。
 *
 * TODO(MG-02): 实现 run。
 */
export class Dispatcher {
  constructor(_options: DispatchOptions) {
    throw new Error('TODO(MG-02): Dispatcher');
  }

  async run(_sessionKey: string, _segments: readonly Segment[]): Promise<{ readonly sent: number; readonly stoppedAtWait: boolean }> {
    throw new Error('TODO(MG-02): Dispatcher.run');
  }
}
