/**
 * 出站 DSL 解析。
 *
 * 语法（docs/02-行为契约-v3.md §4）：
 *   :: 正文内容            一条独立消息
 *   ::(2s)                 停顿，中位数 2 秒，实际 ±30% 抖动
 *   ::(1.5s-2.5s)          显式区间
 *   ::(wait 75s)           进入等待：本条之后的正文延后投递
 *   ::😊                    单独一条表情
 *
 * 解析只做结构判断，不做语义判断。
 */
export type Segment =
  | { readonly kind: 'message'; readonly text: string }
  | { readonly kind: 'pause'; readonly minMs: number; readonly maxMs: number }
  | { readonly kind: 'wait'; readonly minMs: number; readonly maxMs: number }
  | { readonly kind: 'react'; readonly emoji: string };

export interface ParseResult {
  readonly segments: readonly Segment[];
  /** 是否出现 ::(wait)；出现则其后的 message 段属于追问。 */
  readonly hasWait: boolean;
  readonly warnings: readonly string[];
}

/**
 * TODO(MG-01): 实现解析器。
 *
 * 约束：
 * - 整段没有 `::` → 单个 message 段，内容完整保留（含换行）；
 * - 空段落跳过，不产生空消息；
 * - `::(wait)` 不带时长 → 用缺省对数正态（中位数 80s，截断 45–150s）；
 * - 未知记号不抛错，按普通文本处理并记 warning。
 */
export function parseDsl(_input: string): ParseResult {
  throw new Error('TODO(MG-01): parseDsl');
}

/** TODO(MG-01): 把 `2s` / `1.5s-2.5s` / `750ms` 解析成区间，非法返回 null。 */
export function parseDuration(_raw: string): { readonly minMs: number; readonly maxMs: number } | null {
  throw new Error('TODO(MG-01): parseDuration');
}
