import {
  createMemoryStore,
  type InboundEnvelope,
  PlatformClient,
  SessionBusyError,
  sessionMapKey,
  type Store,
} from '@dsh-matrix/gateway';
import { describe, expect, it, vi } from 'vitest';
import { ImBridge, isExpired } from '../src/bridge.js';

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
});
