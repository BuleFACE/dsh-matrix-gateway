import { describe, expect, it, vi } from 'vitest';
import { createDmRoomPrimitives, type DmRoomPrimitives } from '../src/dm-room.js';

const baseOpts = {
  homeserverUrl: 'http://hs:8008/',
  asToken: 'as-token',
  serverName: 'hs',
};

interface Call {
  url: string;
  method: string;
  body: Record<string, unknown>;
}

function mockFetch(routes: Record<string, (init?: RequestInit) => Response>) {
  const calls: Call[] = [];
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ url: u, method: init?.method ?? 'GET', body });
    for (const [needle, handler] of Object.entries(routes)) {
      if (u.includes(needle)) return handler(init);
    }
    return new Response('not found', { status: 404 });
  }) as unknown as typeof fetch;
  return { f, calls };
}

function makePrimitives(f: typeof fetch, sleep?: (ms: number) => Promise<void>): DmRoomPrimitives {
  return createDmRoomPrimitives({ ...baseOpts, fetch: f, ...(sleep ? { sleep } : {}) });
}

describe('createDirect', () => {
  it('URL 带 user_id，body 五个字段齐全且 invite 是数组、is_direct 为 true', async () => {
    const { f, calls } = mockFetch({
      '/createRoom': () => new Response('{"room_id":"!r:hs"}', { status: 200 }),
    });
    const prim = createDmRoomPrimitives({ ...baseOpts, fetch: f });
    const result = await prim.createDirect({ creatorMxid: '@dsh-pilot:hs', inviteMxid: '@alice:hs' });
    expect(result).toEqual({ roomId: '!r:hs' });
    expect(calls[0]?.url).toBe(
      'http://hs:8008/_matrix/client/v3/createRoom?user_id=%40dsh-pilot%3Ahs',
    );
    const parsed = calls[0]?.body ?? {};
    expect(parsed['preset']).toBe('trusted_private_chat');
    expect(parsed['is_direct']).toBe(true);
    expect(parsed['visibility']).toBe('private');
    expect(parsed['invite']).toEqual(['@alice:hs']);
    expect(parsed['creation_content']).toEqual({ 'm.federate': false });
  });

  it('creator 传 localpart 也能解析成本 homeserver 的 mxid', async () => {
    const { f, calls } = mockFetch({
      '/createRoom': () => new Response('{"room_id":"!r:hs"}', { status: 200 }),
    });
    const prim = makePrimitives(f);
    await prim.createDirect({ creatorMxid: 'dsh-pilot', inviteMxid: '@alice:hs' });
    expect(calls[0]?.url).toContain('user_id=%40dsh-pilot%3Ahs');
  });

  it('响应缺少 room_id 抛错', async () => {
    const { f, calls } = mockFetch({
      '/createRoom': () => new Response('{"room_alias":""}', { status: 200 }),
    });
    const prim = makePrimitives(f);
    await expect(prim.createDirect({ creatorMxid: '@dsh-pilot:hs', inviteMxid: '@alice:hs' })).rejects.toThrow(
      /room_id/,
    );
    expect(calls).toHaveLength(1);
  });

  it('非 @dsh-* 的 creator 在发请求前拒绝', async () => {
    const f = vi.fn() as unknown as typeof fetch;
    const prim = makePrimitives(f);
    await expect(prim.createDirect({ creatorMxid: '@alice:hs', inviteMxid: '@bob:hs' })).rejects.toThrow(
      /localpart/,
    );
    expect(f).not.toHaveBeenCalled();
  });

  it('跨 homeserver 的 creator 在发请求前拒绝', async () => {
    const f = vi.fn() as unknown as typeof fetch;
    const prim = makePrimitives(f);
    await expect(
      prim.createDirect({ creatorMxid: '@dsh-pilot:evil.example', inviteMxid: '@bob:hs' }),
    ).rejects.toThrow(/homeserver/);
    expect(f).not.toHaveBeenCalled();
  });

  it('非 2xx 抛错，错误信息带状态码与截断文本', async () => {
    const { f } = mockFetch({
      '/createRoom': () => new Response('{"errcode":"M_FORBIDDEN"}', { status: 403 }),
    });
    const prim = makePrimitives(f);
    await expect(prim.createDirect({ creatorMxid: '@dsh-pilot:hs', inviteMxid: '@alice:hs' })).rejects.toThrow(
      /createRoom -> 403/,
    );
  });
});

describe('invite', () => {
  it('成功返回 invited', async () => {
    const { f, calls } = mockFetch({
      '/invite': () => new Response('{}', { status: 200 }),
    });
    const prim = makePrimitives(f);
    const result = await prim.invite({ roomId: '!r:hs', senderMxid: '@dsh-pilot:hs', targetMxid: '@alice:hs' });
    expect(result).toBe('invited');
    expect(calls[0]?.url).toBe(
      'http://hs:8008/_matrix/client/v3/rooms/!r%3Ahs/invite?user_id=%40dsh-pilot%3Ahs',
    );
    expect(calls[0]?.body).toEqual({ user_id: '@alice:hs' });
  });

  it('403 且文本含 already → already', async () => {
    const { f, calls } = mockFetch({
      '/invite': () => new Response('{"errcode":"M_FORBIDDEN","error":"already in room"}', { status: 403 }),
    });
    const prim = makePrimitives(f);
    const result = await prim.invite({ roomId: '!r:hs', senderMxid: '@dsh-pilot:hs', targetMxid: '@alice:hs' });
    expect(result).toBe('already');
    expect(calls).toHaveLength(1);
  });

  it('400 且文本含 M_BAD_STATE → already', async () => {
    const { f, calls } = mockFetch({
      '/invite': () => new Response('{"errcode":"M_BAD_STATE"}', { status: 400 }),
    });
    const prim = makePrimitives(f);
    const result = await prim.invite({ roomId: '!r:hs', senderMxid: '@dsh-pilot:hs', targetMxid: '@alice:hs' });
    expect(result).toBe('already');
    expect(calls).toHaveLength(1);
  });

  it('429 重试一次后成功', async () => {
    let n = 0;
    const sleeps: number[] = [];
    const { f, calls } = mockFetch({
      '/invite': () => {
        n += 1;
        return n === 1
          ? new Response('{"errcode":"M_LIMIT_EXCEEDED"}', { status: 429 })
          : new Response('{}', { status: 200 });
      },
    });
    const prim = makePrimitives(f, async (ms) => {
      sleeps.push(ms);
    });
    const result = await prim.invite({ roomId: '!r:hs', senderMxid: '@dsh-pilot:hs', targetMxid: '@alice:hs' });
    expect(result).toBe('invited');
    expect(n).toBe(2);
    expect(calls).toHaveLength(2);
    expect(sleeps).toEqual([200]);
  });

  it('500 两次后抛错', async () => {
    let n = 0;
    const { f, calls } = mockFetch({
      '/invite': () => {
        n += 1;
        return new Response('boom', { status: 500 });
      },
    });
    const prim = makePrimitives(f);
    await expect(
      prim.invite({ roomId: '!r:hs', senderMxid: '@dsh-pilot:hs', targetMxid: '@alice:hs' }),
    ).rejects.toThrow(/invite !r:hs -> 500/);
    expect(n).toBe(2);
    expect(calls).toHaveLength(2);
  });

  it('非 @dsh-* 的 sender 在发请求前拒绝', async () => {
    const f = vi.fn() as unknown as typeof fetch;
    const prim = makePrimitives(f);
    await expect(
      prim.invite({ roomId: '!r:hs', senderMxid: '@alice:hs', targetMxid: '@bob:hs' }),
    ).rejects.toThrow(/localpart/);
    expect(f).not.toHaveBeenCalled();
  });

  it('跨 homeserver 的 sender 在发请求前拒绝', async () => {
    const f = vi.fn() as unknown as typeof fetch;
    const prim = makePrimitives(f);
    await expect(
      prim.invite({ roomId: '!r:hs', senderMxid: '@dsh-pilot:evil.example', targetMxid: '@bob:hs' }),
    ).rejects.toThrow(/homeserver/);
    expect(f).not.toHaveBeenCalled();
  });

  it('其它非 2xx 抛错并带状态码与文本', async () => {
    const { f } = mockFetch({
      '/invite': () => new Response('{"errcode":"M_FORBIDDEN"}', { status: 403 }),
    });
    const prim = makePrimitives(f);
    await expect(
      prim.invite({ roomId: '!r:hs', senderMxid: '@dsh-pilot:hs', targetMxid: '@alice:hs' }),
    ).rejects.toThrow(/invite !r:hs -> 403/);
  });
});
