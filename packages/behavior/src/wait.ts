import type { Segment } from './dsl.js';
import type { Rng } from './rng.js';

export interface WaitOptions {
  readonly rng: Rng;
  /** 缺省对数正态：中位数 80s，σ 0.45，截断 45–150s。 */
  readonly defaultWait?: { readonly medianMs: number; readonly sigma: number; readonly clampMinMs: number; readonly clampMaxMs: number };
  /** 等到期后投递追问；只投一次。 */
  readonly onExpire: (state: WaitState) => void | Promise<void>;
  /** 被用户新消息取消时回调，用于清理 typing 等。 */
  readonly onCancel?: (state: WaitState) => void;
}

export interface WaitState {
  readonly sessionKey: string;
  readonly orgId: string;
  readonly senderId: string;
  /** 触发等待的那条 run。 */
  readonly runId: string;
  readonly dueAt: number;
  /** 追问内容（`::(wait)` 之后的正文）。 */
  readonly followUp: readonly Segment[];
}

/**
 * 等待控制器：管家说"先别回"，就等到期再发追问。
 *
 * 契约（§4 / §6）：
 * - 等待期间同 sender 发来任何消息 → 取消等待，追问作废，新消息走短窗合并；
 * - 到期投递一次，之后不再重复；
 * - `::(wait)` 后没有正文 → 只等不问，到期静默丢弃；
 * - 管家不输出 `::(wait)` → 零干预。
 *
 * TODO(MG-02): 实现 arm / cancel / dispose。
 */
export class WaitController {
  constructor(_options: WaitOptions) {
    throw new Error('TODO(MG-02): WaitController');
  }

  arm(_state: Omit<WaitState, 'dueAt'> & { readonly delayMs: number }): void {
    throw new Error('TODO(MG-02): WaitController.arm');
  }

  /** 用户发了新消息：取消该 sender 的等待。返回是否真的取消了一个等待。 */
  cancelBySender(_orgId: string, _senderId: string): boolean {
    throw new Error('TODO(MG-02): WaitController.cancelBySender');
  }

  dispose(): void {
    throw new Error('TODO(MG-02): WaitController.dispose');
  }
}
