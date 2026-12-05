/**
 * 随机源契约。
 *
 * 生产用 crypto.randomInt 包装；测试注入固定种子，采样序列必须完全可复现。
 * 禁止在业务代码里直接调用 Math.random。
 */
export type Rng = () => number; // [0, 1)

/** 三角分布采样：min ≤ mode ≤ max。 */
export interface TriangularParams {
  readonly min: number;
  readonly mode: number;
  readonly max: number;
}

/** 对数正态采样参数；结果截断到 [clampMin, clampMax]。 */
export interface LogNormalParams {
  readonly median: number;
  readonly sigma: number;
  readonly clampMin: number;
  readonly clampMax: number;
}

/** 均匀分布采样。 */
export interface UniformParams {
  readonly min: number;
  readonly max: number;
}

/** TODO(MG-01): 三角分布，用于短窗 T1（600 / 750 / 1200 ms）。 */
export function triangular(_params: TriangularParams, _rng: Rng): number {
  throw new Error('TODO(MG-01): triangular');
}

/** TODO(MG-01): 对数正态，用于等待 T_wait（中位数 80s，σ 0.45，截断 45–150s）。 */
export function logNormal(_params: LogNormalParams, _rng: Rng): number {
  throw new Error('TODO(MG-01): logNormal');
}

/** TODO(MG-01): 均匀分布，用于条间 base / perChar / cap。 */
export function uniform(_params: UniformParams, _rng: Rng): number {
  throw new Error('TODO(MG-01): uniform');
}
