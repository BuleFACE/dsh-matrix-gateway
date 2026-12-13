import { describe, expect, it } from 'vitest';
import { createFakeClock } from '../src/clock.js';
import { type InboundMessage, Merger, type MergedTurn } from '../src/merger.js';
import { createSeededRng, triangular, uniform } from '../src/rng.js';

function setup(overrides: Partial<ConstructorParameters<typeof Merger>[0]> = {}) {
  const clock = createFakeClock(0);
  const turns: MergedTurn[] = [];
  const drops: string[] = [];
  const merger = new Merger({
    rng: createSeededRng(99),
    clock,
    resolveSessionKey: (orgId, senderId) => `butler:${orgId}#${senderId}`,
    onFlush: (turn) => {
      turns.push(turn);
    },
    onDrop: (info) => {
      drops.push(info.messageId);
    },
    ...overrides,
  });
  return { clock, turns, drops, merger };
}

const msg = (id: string, text: string, at = 0): InboundMessage => ({
  orgId: 'org-a',
  senderId: 'u-1',
  messageId: id,
  text,
  receivedAt: at,
});

describe('判据 1：三条消息间隔 500ms', () => {
  it('合成一个 turn，merged_count=3，保序', () => {
    const { clock, turns, merger } = setup();
    merger.push(msg('m1', '那个报告我看了，但是', 0));
    clock.advance(500);
    merger.push(msg('m2', '数据好像不对', 500));
    clock.advance(500);
    merger.push(msg('m3', '你看下第三页', 1000));
    clock.advance(3200); // 未升窗：第三条按 T1（1800–2200）收口

    expect(turns).toHaveLength(1);
    const turn = turns[0];
    expect(turn?.mergedCount).toBe(3);
    expect(turn?.messageIds).toEqual(['m1', 'm2', 'm3']);
    expect(turn?.text).toBe('那个报告我看了，但是\n数据好像不对\n你看下第三页');
    expect(turn?.charCount).toBe(turn?.text.length ?? 0);
    expect(turn?.sessionKey).toBe('butler:org-a#u-1');
    expect(turn?.silenceMs).toBeGreaterThanOrEqual(1800);
    expect(turn?.silenceMs).toBeLessThanOrEqual(2200);
  });
});

describe('判据 9：重复投递', () => {
  it('同 message_id 只处理一次', () => {
    const { clock, turns, merger } = setup();
    merger.push(msg('m1', '在吗', 0));
    merger.push(msg('m1', '在吗', 0));
    clock.advance(2400);
    expect(turns).toHaveLength(1);
    expect(turns[0]?.mergedCount).toBe(1);
  });
});

describe('判据 10：撤回', () => {
  it('缓冲内撤回后不再出现在 turn 里', () => {
    const { clock, turns, merger } = setup();
    merger.push(msg('m1', '说错了', 0));
    merger.push(msg('m2', '算了重说', 0));
    expect(merger.remove('org-a', 'u-1', 'm1')).toBe(true);
    clock.advance(3200); // 同桶多条：按"升窗后窗口"留余量
    expect(turns[0]?.mergedCount).toBe(1);
    expect(turns[0]?.text).toBe('算了重说');
  });

  it('撤回不存在的消息返回 false', () => {
    const { merger } = setup();
    expect(merger.remove('org-a', 'u-1', 'nope')).toBe(false);
  });
});

describe('单桶上限', () => {
  it('超过 20 条丢最旧并告警', () => {
    const { clock, turns, drops, merger } = setup();
    for (let i = 0; i < 25; i += 1) merger.push(msg(`m${i}`, `第${i}条`, 0));
    clock.advance(3200); // 同桶多条：按"升窗后窗口"留余量

    expect(drops).toHaveLength(5);
    expect(drops).toEqual(['m0', 'm1', 'm2', 'm3', 'm4']);
    expect(turns[0]?.mergedCount).toBe(20);
    expect(turns[0]?.messageIds[0]).toBe('m5');
  });
});

describe('硬顶', () => {
  it('持续刷屏超过 12–18s 强制 flush，不等短窗', () => {
    const { clock, turns, merger } = setup();
    for (let i = 0; i < 100; i += 1) {
      merger.push(msg(`h${i}`, '刷屏', clock.now()));
      clock.advance(200);
    }
    expect(turns.length).toBeGreaterThanOrEqual(1);
    expect(turns[0]?.mergedCount).toBeGreaterThan(10);
  });
});

describe('分桶', () => {
  it('不同 sender 各自成桶，互不合并', () => {
    const { clock, turns, merger } = setup();
    merger.push({ ...msg('a1', '甲的', 0), senderId: 'u-1' });
    merger.push({ ...msg('b1', '乙的', 0), senderId: 'u-2' });
    clock.advance(2400);
    expect(turns).toHaveLength(2);
    expect(turns.map((t) => t.senderId).sort()).toEqual(['u-1', 'u-2']);
  });
});

describe('flushAll / dispose', () => {
  it('flushAll 立即冲刷并等待回调', async () => {
    const { turns, merger } = setup();
    merger.push(msg('m1', '停机前最后一句', 0));
    await merger.flushAll();
    expect(turns).toHaveLength(1);
  });

  it('dispose 后定时器不再触发', () => {
    const { clock, turns, merger } = setup();
    merger.push(msg('m1', '丢掉', 0));
    merger.dispose();
    clock.advance(20_000);
    expect(turns).toHaveLength(0);
  });

  it('hasPending 反映桶内是否还有消息', async () => {
    const { merger } = setup();
    expect(merger.hasPending('org-a', 'u-1')).toBe(false);
    merger.push(msg('m1', 'x', 0));
    expect(merger.hasPending('org-a', 'u-1')).toBe(true);
    await merger.flushAll();
    expect(merger.hasPending('org-a', 'u-1')).toBe(false);
  });
});

/**
 * B37-I05 · D 方案（自适应静默窗），参数按用户拍板：
 * T1 = 1800/2000/2200 三角分布（默认中点 2000），T2 = 3000。
 *
 * 单条消息的 flush 时刻 = T1 的三角分布采样值（不是固定 2000ms）：首条 push 先消耗硬顶的
 * 均匀采样，再消耗短窗的三角采样，所以下面是同一个种子下的复算，用来逐毫秒断言。
 */
function preChangeSingleDelay(seed: number): number {
  const probe = createSeededRng(seed);
  uniform({ min: 12_000, max: 18_000 }, probe);
  return triangular({ min: 1800, mode: 2000, max: 2200 }, probe);
}

const T2 = 3000;

describe('B37-I05 P1：单条消息的 flush 时刻', () => {
  it('等于同种子下 T1(1800/2000/2200) 的采样值，逐毫秒一致（种子 99 → 2075.04ms）', () => {
    const expected = preChangeSingleDelay(99);
    const { clock, turns, merger } = setup({ escalatedWindow: T2 });

    merger.push(msg('p1-a', '就一句', 0));
    clock.advance(expected - 1);
    expect(turns).toHaveLength(0); // 不许提前收口
    clock.advance(1);

    expect(turns).toHaveLength(1);
    expect(turns[0]?.mergedCount).toBe(1);
    // 具体时刻，不是"差不多"（浮点误差 < 1e-9）
    expect(clock.now()).toBeCloseTo(expected, 9);
    expect(turns[0]?.silenceMs).toBeCloseTo(expected, 9);
    expect(clock.now()).toBeGreaterThan(1800);
    expect(clock.now()).toBeLessThanOrEqual(2200);
  });

  it('多个种子下都落在 [1800,2200]，绝不短于 1800（防有人偷偷调小）', () => {
    for (const seed of [7, 42, 99, 123]) {
      const expected = preChangeSingleDelay(seed);
      expect(expected, `seed=${seed}`).toBeGreaterThanOrEqual(1800);
      expect(expected, `seed=${seed}`).toBeLessThanOrEqual(2200);
    }
  });

  it('重投同一 event_id 不冒充"又来一条"：不升窗，收口时刻不变', () => {
    const expected = preChangeSingleDelay(99);
    const { clock, turns, merger } = setup({ escalatedWindow: T2 });

    merger.push(msg('dup-a', '在吗', 0));
    merger.push(msg('dup-a', '在吗', 0));
    clock.advance(expected - 1);
    expect(turns).toHaveLength(0);
    clock.advance(1);

    expect(turns).toHaveLength(1);
    expect(turns[0]?.mergedCount).toBe(1);
    expect(clock.now()).toBeCloseTo(expected, 9);
  });

  it('未配置 escalatedWindow 时退化为纯 T1 单窗（缺省不升窗）', () => {
    const expected = preChangeSingleDelay(99);
    const { clock, turns, merger } = setup();
    merger.push(msg('p1-b', '就一句', 0));
    clock.advance(expected - 1);
    expect(turns).toHaveLength(0);
    clock.advance(1);
    expect(turns).toHaveLength(1);
    expect(clock.now()).toBeCloseTo(expected, 9);
  });
});

describe('B37-I05 P2：连续两条（间隔 < T1 下限）升窗', () => {
  it('窗口升到 T2=3000，mergedCount=2，onFlush 恰 1 次', () => {
    const { clock, turns, merger } = setup({ escalatedWindow: T2 });

    merger.push(msg('p2-a', '那个报告', 0));
    clock.advance(400); // < T1 下限 1800，首条一定还在桶里
    expect(turns).toHaveLength(0);
    merger.push(msg('p2-b', '我看了', 400));

    clock.advance(T2 - 1);
    expect(turns).toHaveLength(0); // 若仍是 T1（≤2200）早就 flush 了 ⇒ 已升窗
    clock.advance(1);

    expect(turns).toHaveLength(1);
    expect(turns[0]?.mergedCount).toBe(2);
    expect(turns[0]?.messageIds).toEqual(['p2-a', 'p2-b']);
  });
});

describe('B37-I05 P3：用户原场景（第一条 → 停 1.5s → 第二条）', () => {
  it('停 1.5s 补第二条仍是同一段：mergedCount=2，onFlush 恰 1 次', () => {
    const { clock, turns, merger } = setup({ escalatedWindow: T2 });

    merger.push(msg('p3-a', '那个报告', 0));
    clock.advance(1500); // 用户停下来想词：1500 < T1 下限 1800，首条还没 flush
    expect(turns).toHaveLength(0);
    merger.push(msg('p3-b', '我看了', 1500)); // 判定分段发送，升 T2

    clock.advance(T2 - 1);
    expect(turns).toHaveLength(0);
    clock.advance(1);

    expect(turns).toHaveLength(1);
    expect(turns[0]?.mergedCount).toBe(2);
    expect(turns[0]?.messageIds).toEqual(['p3-a', 'p3-b']);
  });

  it('停 1.7s（< T1 下限 1800）同样不切段', () => {
    const { clock, turns, merger } = setup({ escalatedWindow: T2 });

    merger.push(msg('p3c-a', '那个报告', 0));
    clock.advance(1700);
    merger.push(msg('p3c-b', '数据好像不对', 1700));
    clock.advance(T2);
    expect(turns).toHaveLength(1);
    expect(turns[0]?.mergedCount).toBe(2);
  });
});

describe('B37-I05 P11：升窗后同段内不降级', () => {
  it('升到 T2 后即使每条间隔 2300ms（> T1 上限 2200）也不切段', () => {
    const { clock, turns, merger } = setup({ escalatedWindow: T2 });

    merger.push(msg('n-a', '一', 0));
    clock.advance(500);
    merger.push(msg('n-b', '二', 500)); // 升 T2
    clock.advance(2600);
    merger.push(msg('n-c', '三', 3100)); // 间隔 2600ms > T1 上限 2200：若降回 T1 必被切成两段

    clock.advance(T2 - 1);
    expect(turns).toHaveLength(0);
    clock.advance(1);
    expect(turns).toHaveLength(1);
    expect(turns[0]?.mergedCount).toBe(3);
  });
});

describe('B37-I05 P4：硬顶不可被升窗/重置突破', () => {
  it('T2 比硬顶还长也必须到硬顶就 flush（硬顶计时器从首条起算）', () => {
    const capProbe = createSeededRng(99);
    const cap = uniform({ min: 12_000, max: 18_000 }, capProbe); // 与 setup 同种子 ⇒ 同一个硬顶采样值
    const clock = createFakeClock(0);
    const flushed: MergedTurn[] = [];
    const at: number[] = [];
    const { merger } = setup({
      clock,
      escalatedWindow: 60_000, // 故意把 T2 设得比硬顶还长
      onFlush: (turn) => {
        flushed.push(turn);
        at.push(clock.now());
      },
    });

    for (let i = 0; i < 100; i += 1) {
      merger.push(msg(`hc-${i}`, '刷屏', clock.now()));
      clock.advance(200);
    }

    expect(at[0]).toBeCloseTo(cap, 6);
    expect(at[0]).toBeLessThanOrEqual(18_000);
    expect(flushed[0]?.mergedCount).toBe(20);
  });
});

describe('B37-I05 P8：升窗标记与定时器不泄漏', () => {
  it('flush 后标记随桶销毁：下一段重新从 T1 起算，且没有残留定时器', () => {
    const { clock, turns, merger } = setup({ escalatedWindow: T2 });

    merger.push(msg('z-a', '一', 0));
    clock.advance(300);
    merger.push(msg('z-b', '二', 300));
    clock.advance(T2);
    expect(turns).toHaveLength(1);
    expect(clock.pending()).toBe(0); // 窗口 / 硬顶定时器都已清理

    merger.push(msg('z-c', '下一段', clock.now()));
    clock.advance(2200); // T1 上限内必须 flush ⇒ 没继承上一段的 T2
    expect(turns).toHaveLength(2);
    expect(turns[1]?.silenceMs).toBeLessThanOrEqual(2200);
    expect(merger.hasPending('org-a', 'u-1')).toBe(false);
    expect(clock.pending()).toBe(0);
  });
});
