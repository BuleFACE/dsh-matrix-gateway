/**
 * B37.5-G12：im_send 发送侧的**诊断** warn（不改行为）。
 *
 * 现场事故：回执发进了用户已在 Element 里删掉（本地隐藏、人还在房里）的旧房间，
 * `status=sent` 是真、日志里却什么都没有，排查十几分钟。
 *
 * 这里锁的是：映射房 ≠ 本次实际发送房（含「映射为空」）时打 `im-send.room-mismatch`；
 * 一致时**不打**；诊断自身失败也不影响发送（store 挂了一样发得出去）。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { DmService } from '../src/dm-service.js';
import type { MediaTransport } from '../src/files.js';
import { createImSendService } from '../src/im-send.js';
import type { MatrixSender } from '../src/matrix.js';
import { createMemoryStore, type Store } from '../src/store.js';

const AGENT = 'dsh-pilot';
const SERVER = 'hs';
const ZHANG = '@zhangshuoyuan:hs';
const MAPPED = '!last-active:hs';
const USED = '!used-now:hs';

interface LogEntry {
  readonly msg: string;
  readonly meta?: Record<string, unknown>;
}

function build(options: { mapped?: string | null; storeThrows?: boolean; noStore?: boolean } = {}) {
  const logs: LogEntry[] = [];
  const sendContent = vi.fn(async ({ roomId }: { roomId: string }) => ({ eventId: `$ev-${roomId}` }));
  const inner = createMemoryStore();
  const store: Store = options.storeThrows
    ? { ...inner, async getDmRoom() { throw new Error('db down'); } }
    : {
        ...inner,
        async getDmRoom() {
          return options.mapped === null || options.mapped === undefined
            ? null
            : { agentId: AGENT, targetMxid: ZHANG, roomId: options.mapped };
        },
      };
  const service = createImSendService({
    dm: {
      // ensureDm 用「本次实际房间」USED：模拟缓存被 Matrix 求证纠正后的结果
      async ensureDm({ targetMxid }: { agentId: string; targetMxid: string }) {
        return { agentId: AGENT, targetMxid, roomId: USED, created: false };
      },
    } as unknown as Pick<DmService, 'ensureDm'>,
    sender: { sendContent } as unknown as Pick<MatrixSender, 'sendContent'>,
    media: {} as unknown as MediaTransport,
    agents: [{ id: AGENT, localpart: AGENT }],
    serverName: SERVER,
    maxChars: 4000,
    ...(options.noStore ? {} : { store }),
    log: (msg, meta) => logs.push({ msg, ...(meta ? { meta } : {}) }),
  });
  return { service, logs, sendContent };
}

const mismatchLogs = (logs: readonly LogEntry[]) => logs.filter((item) => item.msg === 'im-send.room-mismatch');

describe('im-send.room-mismatch 诊断 warn（B37.5-G12）', () => {
  it('映射房与实发房不一致：打 warn，字段齐备，且照常发出', async () => {
    const { service, logs, sendContent } = build({ mapped: MAPPED });

    const result = await service.send({ agentId: AGENT, to: [ZHANG], type: 'text', content: { text: '张三已确认' } });

    expect(sendContent).toHaveBeenCalledTimes(1);
    expect(result.items[0]).toMatchObject({ status: 'sent', roomId: USED });
    const [warn] = mismatchLogs(logs);
    expect(warn?.meta).toEqual({
      agentId: AGENT,
      targetMxid: ZHANG,
      mappedRoom: MAPPED,
      usedRoom: USED,
      kind: 'outreach',
    });
  });

  it('映射为空（这人从没跟智能体交互过）：同样打 warn，mappedRoom 为空', async () => {
    const { service, logs } = build({ mapped: null });

    await service.send({ agentId: AGENT, to: [ZHANG], type: 'text', content: { text: '在吗' } });

    const [warn] = mismatchLogs(logs);
    expect(warn?.meta?.['mappedRoom']).toBeUndefined();
    expect(warn?.meta?.['usedRoom']).toBe(USED);
  });

  it('映射房与实发房一致：不打 warn（正常私聊不该有噪音）', async () => {
    const { service, logs } = build({ mapped: USED });

    await service.send({ agentId: AGENT, to: [ZHANG], type: 'text', content: { text: '你好' } });

    expect(mismatchLogs(logs)).toHaveLength(0);
  });

  it('诊断查库抛错：吞掉，不影响发送，也不打 warn', async () => {
    const { service, logs, sendContent } = build({ storeThrows: true });

    const result = await service.send({ agentId: AGENT, to: [ZHANG], type: 'text', content: { text: '你好' } });

    expect(sendContent).toHaveBeenCalledTimes(1);
    expect(result.items[0]?.status).toBe('sent');
    expect(mismatchLogs(logs)).toHaveLength(0);
  });

  it('未接线 store（老装配）：行为不变，但构造时打一次 diagnostics-disabled（不许静默）', async () => {
    const { service, logs, sendContent } = build({ noStore: true });

    const result = await service.send({ agentId: AGENT, to: [ZHANG], type: 'text', content: { text: '你好' } });

    expect(sendContent).toHaveBeenCalledTimes(1);
    expect(result.items[0]?.status).toBe('sent');
    expect(mismatchLogs(logs)).toHaveLength(0);
    // B37.5-G12：装配漏了 store 时不能静默——构造期打一次，启动日志就能看见诊断没接线
    const disabled = logs.filter((item) => item.msg === 'im-send.diagnostics-disabled');
    expect(disabled).toHaveLength(1);
    expect(disabled[0]?.meta).toEqual({ missing: 'store', effect: 'im-send.room-mismatch muted' });
  });

  it('接线 store：构造期不打 diagnostics-disabled', () => {
    const { logs } = build({ mapped: USED });
    expect(logs.some((item) => item.msg === 'im-send.diagnostics-disabled')).toBe(false);
  });
});

/**
 * 装配层锁：`index.ts` 的 `createImSendService({...})` 入参里必须有 `store`。
 *
 * 为什么用源码断言：`bootstrap()` 要连 PG + NATS，单测里起不来；而「deps 少接一个键」
 * 恰恰是本仓已经踩过两次的坑（G08 的 `outreach`、G12 的 `store`）——两次都是
 * 「用例自己传了 mock，用例全绿，生产静默」。这条读源码的断言是唯一能在 CI 里
 * 低成本拦住「有人把它删了」的手段；改装配就得同时改这里，成本极低。
 */
describe('装配层锁：index.ts 必须把 store 交给 createImSendService（B37.5-G12）', () => {
  it('index.ts 的 createImSendService 入参含 store', () => {
    const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
    const at = source.indexOf('createImSendService({');
    expect(at).toBeGreaterThan(-1);
    const call = source.slice(at, source.indexOf('});', at));
    expect(call).toMatch(/^\s*store,\s*$/m);
  });
});
