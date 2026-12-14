import {
  C7SessionMissingError,
  createMemoryStore,
  type InboundEnvelope,
  PlatformClient,
  SessionBusyError,
  sessionMapKey,
  type Store,
} from '@dsh-matrix/gateway';
import { describe, expect, it, vi } from 'vitest';
import { ImBridge, isExpired, type C7OutboundPort } from '../src/bridge.js';

function envelope(overrides: Partial<InboundEnvelope> = {}): InboundEnvelope {
  const now = Date.now();
  return {
    schemaVersion: '1.0',
    kind: 'im.inbound',
    orgId: 'corp',
    eventId: '$e1',
    traceId: '$e1',
    sessionId: 'im-dm-0123456789abcdef0123456789abcdef',
    userId: '@alice:hs',
    subjectRef: 'agent:pilot',
    matrix: { eventId: '$e1', roomId: '!dm:hs', threadRoot: '$e1', senderMxid: '@alice:hs' },
    text: '帮我看下',
    occurredAt: new Date(now).toISOString(),
    deadline: new Date(now + 300_000).toISOString(),
    ...overrides,
  };
}

function platformStub(overrides: Partial<PlatformClient> = {}): PlatformClient {
  return {
    async openSession() {
      return { sessionId: 'im-dm-0123456789abcdef0123456789abcdef', cwd: '/w' };
    },
    async turn(_id: string, _text: string, onEvent?: (event: Record<string, unknown>) => void) {
      onEvent?.({ type: 'text-delta', delta: '好' });
    },
    async deleteSession() {},
    ...overrides,
  } as unknown as PlatformClient;
}

interface C7Stub extends C7OutboundPort {
  readonly ensureBaseline: ReturnType<typeof vi.fn>;
  readonly catchUp: ReturnType<typeof vi.fn>;
  readonly reset: ReturnType<typeof vi.fn>;
}

function c7Stub(overrides: Partial<C7Stub> = {}): C7Stub {
  return {
    ensureBaseline: vi.fn(async () => {}),
    catchUp: vi.fn(async (_env: InboundEnvelope, _sid: string) => ({ drained: true })),
    reset: vi.fn(),
    ...overrides,
  };
}

describe('isExpired', () => {
  it('deadline 之后为 true', () => {
    const env = envelope();
    expect(isExpired(env, Date.parse(env.deadline) + 1)).toBe(true);
    expect(isExpired(env, Date.parse(env.deadline) - 1)).toBe(false);
  });

  it('非法 deadline 视为未过期', () => {
    expect(isExpired(envelope({ deadline: 'garbage' }), Date.now())).toBe(false);
  });
});

describe('ImBridge', () => {
  it('首次执行会开会话并落映射，事件交给下游', async () => {
    const store: Store = createMemoryStore();
    const onRun = vi.fn(async (_env: InboundEnvelope, _events: readonly Record<string, unknown>[]) => {});
    const bridge = new ImBridge({ platform: platformStub(), store, onRun });

    expect(await bridge.handle(envelope())).toBe('ok');
    expect(onRun).toHaveBeenCalledOnce();
    expect(onRun.mock.calls[0]?.[1]).toEqual([{ type: 'text-delta', delta: '好' }]);

    const key = sessionMapKey('pilot', '!dm:hs', '$e1', '@alice:hs');
    const saved = await store.getSession(key);
    expect(saved?.sessionId).toBe('im-dm-0123456789abcdef0123456789abcdef');
  });

  it('信封带 agentPreset 时，首次开会话把 preset 透传给平台', async () => {
    const openSession = vi.fn(async (_opts: { preset?: string }) => ({
      sessionId: 'im-dm-0123456789abcdef0123456789abcdef',
      cwd: '/w',
    }));
    const bridge = new ImBridge({
      platform: platformStub({ openSession } as Partial<PlatformClient>),
      store: createMemoryStore(),
    });

    expect(await bridge.handle(envelope({ agentPreset: 'ps_demo_pilot' }))).toBe('ok');
    expect(openSession).toHaveBeenCalledOnce();
    expect(openSession.mock.calls[0]?.[0]?.preset).toBe('ps_demo_pilot');
  });

  it('信封不带 agentPreset 时，首次开会话 preset 仍为空串', async () => {
    const openSession = vi.fn(async (_opts: { preset?: string }) => ({
      sessionId: 'im-dm-0123456789abcdef0123456789abcdef',
      cwd: '/w',
    }));
    const bridge = new ImBridge({
      platform: platformStub({ openSession } as Partial<PlatformClient>),
      store: createMemoryStore(),
    });

    expect(await bridge.handle(envelope())).toBe('ok');
    expect(openSession.mock.calls[0]?.[0]?.preset).toBe('');
  });

  it('信封 agentPreset 显式为空串时，首次开会话 preset 仍为空串', async () => {
    const openSession = vi.fn(async (_opts: { preset?: string }) => ({
      sessionId: 'im-dm-0123456789abcdef0123456789abcdef',
      cwd: '/w',
    }));
    const bridge = new ImBridge({
      platform: platformStub({ openSession } as Partial<PlatformClient>),
      store: createMemoryStore(),
    });

    expect(await bridge.handle(envelope({ agentPreset: '' }))).toBe('ok');
    expect(openSession.mock.calls[0]?.[0]?.preset).toBe('');
  });

  it('B40-G08：信封上的 replyContext 原样下递到 turn（没有则不传第 4 参数）', async () => {
    const store = createMemoryStore();
    const turn = vi.fn(async () => {});
    const bridge = new ImBridge({ platform: platformStub({ turn } as Partial<PlatformClient>), store });
    const replyContext = { batchId: 'otr-1', fromMxid: '@alice:hs', sentAt: '2026-12-14T00:00:00.000Z' };

    expect(await bridge.handle(envelope({ replyContext }))).toBe('ok');
    expect(turn).toHaveBeenCalledOnce();
    expect(turn.mock.calls[0]).toEqual([
      'im-dm-0123456789abcdef0123456789abcdef',
      '帮我看下',
      expect.any(Function),
      { replyContext },
    ]);

    // 无 replyContext：第 4 参数是 undefined，body 与旧版一致
    const plain = vi.fn(async (_sid: string, _text: string, _onEvent?: unknown, _options?: unknown) => {});
    const bridge2 = new ImBridge({ platform: platformStub({ turn: plain } as Partial<PlatformClient>), store: createMemoryStore() });
    expect(await bridge2.handle(envelope())).toBe('ok');
    expect(plain.mock.calls[0]?.[3]).toBeUndefined();
  });

  it('过期信封不执行', async () => {
    const store = createMemoryStore();
    const turn = vi.fn();
    const onExpired = vi.fn(async () => {});
    const bridge = new ImBridge({
      platform: platformStub({ turn } as Partial<PlatformClient>),
      store,
      onExpired,
      now: () => Date.now() + 600_000,
    });
    expect(await bridge.handle(envelope())).toBe('expired');
    expect(turn).not.toHaveBeenCalled();
    expect(onExpired).toHaveBeenCalledOnce();
  });

  it('执行失败会先回执再抛出（交给重投）', async () => {
    const onError = vi.fn(async (_env: InboundEnvelope, _err: Error) => {});
    const bridge = new ImBridge({
      platform: platformStub({
        async turn() {
          throw new Error('turn timeout 30000ms');
        },
      } as Partial<PlatformClient>),
      store: createMemoryStore(),
      onError,
    });

    await expect(bridge.handle(envelope())).rejects.toThrow('turn timeout');
    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0]?.[1].message).toBe('turn timeout 30000ms');
  });

  it('会话忙返回 busy，不吞异常', async () => {
    const bridge = new ImBridge({
      platform: platformStub({
        async turn(id: string) {
          throw new SessionBusyError(id);
        },
      } as Partial<PlatformClient>),
      store: createMemoryStore(),
    });
    expect(await bridge.handle(envelope())).toBe('busy');
  });

  it('空文本跳过', async () => {
    const bridge = new ImBridge({ platform: platformStub(), store: createMemoryStore() });
    expect(await bridge.handle(envelope({ text: '  ' }))).toBe('skipped');
  });

  it('平台会话已关闭时重开并重试一次', async () => {
    const store = createMemoryStore();
    const key = sessionMapKey('pilot', '!dm:hs', '$e1', '@alice:hs');
    await store.putSession({
      mapKey: key,
      sessionId: 'old-1',
      agentId: 'pilot',
      roomId: '!dm:hs',
      threadRoot: '$e1',
      userId: '@alice:hs',
    });

    let opens = 0;
    const turns: string[] = [];
    const platform = platformStub({
      async openSession() {
        opens += 1;
        return { sessionId: `new-${opens}`, cwd: '/w' };
      },
      async turn(id: string, _text: string, onEvent?: (event: Record<string, unknown>) => void) {
        turns.push(id);
        if (id === 'old-1') {
          onEvent?.({ type: 'error', message: `会话 ${id} 已关闭` });
          return;
        }
        onEvent?.({ type: 'stream.delta', text: '好' });
      },
    } as Partial<PlatformClient>);

    const onRun = vi.fn(async (_env: InboundEnvelope, _events: readonly Record<string, unknown>[]) => {});
    const bridge = new ImBridge({ platform, store, onRun });

    expect(await bridge.handle(envelope())).toBe('ok');
    expect(turns).toEqual(['old-1', 'new-1']);
    expect((await store.getSession(key))?.sessionId).toBe('new-1');
    expect(onRun).toHaveBeenCalledOnce();
  });

  it('会话失效重开时，把信封 agentPreset 透传给平台', async () => {
    const store = createMemoryStore();
    const key = sessionMapKey('pilot', '!dm:hs', '$e1', '@alice:hs');
    await store.putSession({
      mapKey: key,
      sessionId: 'old-1',
      agentId: 'pilot',
      roomId: '!dm:hs',
      threadRoot: '$e1',
      userId: '@alice:hs',
    });

    const opens: Array<{ preset: string }> = [];
    const platform = platformStub({
      async openSession(opts: { resume: boolean; preset: string }) {
        opens.push(opts);
        return { sessionId: `new-${opens.length}`, cwd: '/w' };
      },
      async turn(id: string, _text: string, onEvent?: (event: Record<string, unknown>) => void) {
        if (id === 'old-1') {
          onEvent?.({ type: 'error', message: `会话 ${id} 已关闭` });
          return;
        }
        onEvent?.({ type: 'stream.delta', text: '好' });
      },
    } as Partial<PlatformClient>);

    const bridge = new ImBridge({ platform, store });

    expect(await bridge.handle(envelope({ agentPreset: 'ps_demo_pilot' }))).toBe('ok');
    expect(opens).toHaveLength(1);
    expect(opens[0]?.preset).toBe('ps_demo_pilot');
  });
});

describe('ImBridge c7 出站模式', () => {
  it('基线 → turn → markProcessed → catchUp，基线在 turn 之前且只 1 次，不调 onRun', async () => {
    const store = createMemoryStore();
    const markProcessed = vi.spyOn(store, 'markProcessed');
    const c7 = c7Stub();
    const turn = vi.fn(async (_id: string, _text: string, onEvent?: (ev: Record<string, unknown>) => void) => {
      onEvent?.({ type: 'text-delta', delta: '好' });
    });
    const onRun = vi.fn(async (_env: InboundEnvelope, _events: readonly Record<string, unknown>[]) => {});
    const bridge = new ImBridge({
      platform: platformStub({ turn } as Partial<PlatformClient>),
      store,
      mode: 'c7',
      c7Outbound: c7,
      onRun,
    });

    expect(await bridge.handle(envelope())).toBe('ok');

    expect(onRun).not.toHaveBeenCalled();
    expect(c7.ensureBaseline).toHaveBeenCalledOnce();
    expect(c7.catchUp).toHaveBeenCalledOnce();
    const order = {
      baseline: c7.ensureBaseline.mock.invocationCallOrder[0]!,
      turn: turn.mock.invocationCallOrder[0]!,
      marked: markProcessed.mock.invocationCallOrder[0]!,
      catchUp: c7.catchUp.mock.invocationCallOrder[0]!,
    };
    expect(order.baseline).toBeLessThan(order.turn);
    expect(order.turn).toBeLessThan(order.marked);
    expect(order.marked).toBeLessThan(order.catchUp);
  });

  it('基线读到快照 cursor=5 后，catchUp 从 5 起拉（本轮新增事件 >5 不被吞）', async () => {
    const store = createMemoryStore();
    // 模拟 I4 适配器基线：本地游标 0 时读快照，快照游标 5 写回本地。
    const ensureBaseline = vi.fn(async (sid: string) => {
      if ((await store.getCursor(sid)) === 0) await store.setCursor(sid, 5);
    });
    const startCursor = { value: -1 };
    const catchUp = vi.fn(async (_env: InboundEnvelope, sid: string) => {
      startCursor.value = await store.getCursor(sid);
      return { drained: true };
    });
    const reset = vi.fn();
    const bridge = new ImBridge({
      platform: platformStub(),
      store,
      mode: 'c7',
      c7Outbound: { ensureBaseline, catchUp, reset },
    });

    expect(await bridge.handle(envelope())).toBe('ok');
    expect(startCursor.value).toBe(5);
  });

  it('ndjson 模式只调 onRun，不碰 ensureBaseline / catchUp', async () => {
    const store = createMemoryStore();
    const c7 = c7Stub();
    const onRun = vi.fn(async (_env: InboundEnvelope, _events: readonly Record<string, unknown>[]) => {});
    const bridge = new ImBridge({ platform: platformStub(), store, mode: 'ndjson', c7Outbound: c7, onRun });

    expect(await bridge.handle(envelope())).toBe('ok');
    expect(onRun).toHaveBeenCalledOnce();
    expect(c7.ensureBaseline).not.toHaveBeenCalled();
    expect(c7.catchUp).not.toHaveBeenCalled();
  });

  it('c7 会话失效（404）重开一次：重开 → 基线 → turn → catchUp，更新映射并 reset 旧会话', async () => {
    const store = createMemoryStore();
    const key = sessionMapKey('pilot', '!dm:hs', '$e1', '@alice:hs');
    await store.putSession({
      mapKey: key,
      sessionId: 'old-1',
      agentId: 'pilot',
      roomId: '!dm:hs',
      threadRoot: '$e1',
      userId: '@alice:hs',
    });

    const opens: Array<{ resume: boolean; preset: string }> = [];
    const turns: string[] = [];
    const turn = vi.fn(async (id: string, _text: string, onEvent?: (event: Record<string, unknown>) => void) => {
      turns.push(id);
      onEvent?.({ type: 'text-delta', delta: '好' });
    });
    const platform = platformStub({
      async openSession(opts: { resume: boolean; preset: string }) {
        opens.push(opts);
        return { sessionId: `new-${opens.length}`, cwd: '/w' };
      },
      turn,
    } as Partial<PlatformClient>);

    const ensureBaseline = vi.fn(async (sid: string) => {
      if (sid === 'old-1') throw new C7SessionMissingError(sid, '会话不存在');
    });
    const catchUp = vi.fn(async (_env: InboundEnvelope, sid: string) => ({ drained: true }));
    const reset = vi.fn();
    const bridge = new ImBridge({
      platform,
      store,
      mode: 'c7',
      c7Outbound: { ensureBaseline, catchUp, reset },
    });

    expect(await bridge.handle(envelope())).toBe('ok');

    expect(opens).toHaveLength(1);
    expect(opens[0]).toMatchObject({ resume: false, preset: '' });
    expect(reset).toHaveBeenCalledWith('old-1');
    expect(ensureBaseline).toHaveBeenNthCalledWith(1, 'old-1');
    expect(ensureBaseline).toHaveBeenNthCalledWith(2, 'new-1');
    expect(turns).toEqual(['new-1']);
    expect(catchUp).toHaveBeenCalledOnce();
    expect(catchUp.mock.calls[0]?.[1]).toBe('new-1');
    expect((await store.getSession(key))?.sessionId).toBe('new-1');

    // 重开后的第二次基线必须在 turn 之前，turn 在 catchUp 之前。
    expect(ensureBaseline.mock.invocationCallOrder[1]!).toBeLessThan(
      turn.mock.invocationCallOrder[0]!,
    );
    expect(turn.mock.invocationCallOrder[0]!).toBeLessThan(
      catchUp.mock.invocationCallOrder[0]!,
    );
  });

  it('c7 会话 404 重开时，把信封 agentPreset 透传给平台', async () => {
    const store = createMemoryStore();
    const key = sessionMapKey('pilot', '!dm:hs', '$e1', '@alice:hs');
    await store.putSession({
      mapKey: key,
      sessionId: 'old-1',
      agentId: 'pilot',
      roomId: '!dm:hs',
      threadRoot: '$e1',
      userId: '@alice:hs',
    });

    const opens: Array<{ preset: string }> = [];
    const platform = platformStub({
      async openSession(opts: { resume: boolean; preset: string }) {
        opens.push(opts);
        return { sessionId: `new-${opens.length}`, cwd: '/w' };
      },
    } as Partial<PlatformClient>);

    const ensureBaseline = vi.fn(async (sid: string) => {
      if (sid === 'old-1') throw new C7SessionMissingError(sid, '会话不存在');
    });
    const catchUp = vi.fn(async (_env: InboundEnvelope, sid: string) => ({ drained: true }));
    const reset = vi.fn();
    const bridge = new ImBridge({
      platform,
      store,
      mode: 'c7',
      c7Outbound: { ensureBaseline, catchUp, reset },
    });

    expect(await bridge.handle(envelope({ agentPreset: 'ps_demo_pilot' }))).toBe('ok');
    expect(opens).toHaveLength(1);
    expect(opens[0]?.preset).toBe('ps_demo_pilot');
  });

  it('c7 基线（turn 前）抛普通错误原样上抛，turn / 收据 / catchUp 均不执行', async () => {
    const store = createMemoryStore();
    const turn = vi.fn(async (_id: string, _text: string, onEvent?: (ev: Record<string, unknown>) => void) => {
      onEvent?.({ type: 'text-delta', delta: '好' });
    });
    const markProcessed = vi.spyOn(store, 'markProcessed');
    const ensureBaseline = vi.fn(async () => {
      throw new Error('snapshot 500');
    });
    const catchUp = vi.fn(async () => ({ drained: true }));
    const reset = vi.fn();
    const bridge = new ImBridge({
      platform: platformStub({ turn } as Partial<PlatformClient>),
      store,
      mode: 'c7',
      c7Outbound: { ensureBaseline, catchUp, reset },
    });

    await expect(bridge.handle(envelope())).rejects.toThrow('snapshot 500');
    expect(turn).not.toHaveBeenCalled();
    expect(markProcessed).not.toHaveBeenCalled();
    expect(catchUp).not.toHaveBeenCalled();
  });

  it('c7 出站其它错误记 error 日志不抛，返回 ok，无第二次补齐', async () => {
    const log = vi.fn();
    const ensureBaseline = vi.fn(async () => {});
    const catchUp = vi.fn(async () => {
      throw new Error('snapshot 500');
    });
    const reset = vi.fn();
    const bridge = new ImBridge({
      platform: platformStub(),
      store: createMemoryStore(),
      mode: 'c7',
      c7Outbound: { ensureBaseline, catchUp, reset },
      log,
    });

    expect(await bridge.handle(envelope())).toBe('ok');
    expect(catchUp).toHaveBeenCalledOnce();
    expect(reset).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(
      'c7 出站失败，游标留待下轮补齐',
      expect.objectContaining({ error: 'snapshot 500' }),
    );
  });

  it('c7 模式未注入 c7Outbound 构造即抛错（fail-closed，不静默降级）', () => {
    expect(() =>
      new ImBridge({ platform: platformStub(), store: createMemoryStore(), mode: 'c7' }),
    ).toThrow(/c7Outbound/);
  });

  it('c7 模式下同 eventId 重投只执行一次（收据先落，判据 9）', async () => {
    const store = createMemoryStore();
    const c7 = c7Stub();
    const turn = vi.fn(async (_id: string, _text: string, onEvent?: (ev: Record<string, unknown>) => void) => {
      onEvent?.({ type: 'text-delta', delta: '好' });
    });
    const bridge = new ImBridge({
      platform: platformStub({ turn } as Partial<PlatformClient>),
      store,
      mode: 'c7',
      c7Outbound: c7,
    });

    expect(await bridge.handle(envelope())).toBe('ok');
    expect(await bridge.handle(envelope())).toBe('skipped');
    expect(turn).toHaveBeenCalledOnce();
    expect(c7.catchUp).toHaveBeenCalledOnce();
  });
});

describe('B37.5-G09：显示名下递平台', () => {
  it('信封带 matrix.senderDisplayName 时，openSession 入参带 speakerDisplayName', async () => {
    const openSession = vi.fn(async (_opts: { preset?: string; speakerDisplayName?: string }) => ({
      sessionId: 'im-dm-0123456789abcdef0123456789abcdef',
      cwd: '/w',
    }));
    const bridge = new ImBridge({
      platform: platformStub({ openSession } as Partial<PlatformClient>),
      store: createMemoryStore(),
    });

    const env = envelope({
      matrix: {
        eventId: '$e1',
        roomId: '!dm:hs',
        threadRoot: '$e1',
        senderMxid: '@alice:hs',
        senderDisplayName: '张烁元',
      },
    });
    expect(await bridge.handle(env)).toBe('ok');
    expect(openSession).toHaveBeenCalledOnce();
    const opts = openSession.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(opts['speakerDisplayName']).toBe('张烁元');
    // 与 userId 同级，不进 metadata
    expect(opts['userId']).toBe('@alice:hs');
    expect(opts['metadata']).toBeUndefined();
  });

  it('信封没有显示名时，openSession 入参不带该键', async () => {
    const openSession = vi.fn(async (_opts: { preset?: string; speakerDisplayName?: string }) => ({
      sessionId: 'im-dm-0123456789abcdef0123456789abcdef',
      cwd: '/w',
    }));
    const bridge = new ImBridge({
      platform: platformStub({ openSession } as Partial<PlatformClient>),
      store: createMemoryStore(),
    });

    expect(await bridge.handle(envelope())).toBe('ok');
    const opts = openSession.mock.calls[0]?.[0] as Record<string, unknown>;
    expect('speakerDisplayName' in opts).toBe(false);
  });

  it('真实 PlatformClient：发给平台的 body 里 speakerDisplayName 与 userId 同级', async () => {
    let body: Record<string, unknown> = {};
    const f = (async (url: string | URL | Request, init?: RequestInit) => {
      // 只抓 openSession（POST /internal/sessions）；turn 的 body 是另一回事
      if (String(url).endsWith('/internal/sessions')) {
        body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response(JSON.stringify({ sessionId: 'im-dm-0123456789abcdef0123456789abcdef', cwd: '/w' }), {
          status: 200,
        });
      }
      return new Response('{"type":"text-delta","delta":"好"}\n', { status: 200 });
    }) as unknown as typeof fetch;
    const bridge = new ImBridge({
      platform: new PlatformClient({ baseUrl: 'http://platform:3100', internalToken: 'tok', fetch: f }),
      store: createMemoryStore(),
    });

    const env = envelope({
      matrix: {
        eventId: '$e1',
        roomId: '!dm:hs',
        threadRoot: '$e1',
        senderMxid: '@alice:hs',
        senderDisplayName: '张烁元',
      },
    });
    expect(await bridge.handle(env)).toBe('ok');
    expect(body['speakerDisplayName']).toBe('张烁元');
    expect(body['userId']).toBe('@alice:hs');
    expect(body['metadata']).toBeUndefined();
  });
});
