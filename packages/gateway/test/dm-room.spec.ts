import { describe, expect, it, vi } from 'vitest';
import { createDmMatrixLookup, createDmRoomPrimitives, type DmRoomPrimitives } from '../src/dm-room.js';
import { createDmAssembly } from '../src/index.js';
import { createMemoryStore } from '../src/store.js';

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

describe('createDmMatrixLookup', () => {
  const AGENT = '@dsh-pilot:hs';
  const TARGET = '@alice:hs';

  function makeLookup(f: typeof fetch, log?: (msg: string, meta?: Record<string, unknown>) => void) {
    return createDmMatrixLookup({ ...baseOpts, fetch: f, ...(log ? { log } : {}) });
  }

  it('m.direct 已登记且目标在房 → 命中，且不再查 joined_rooms', async () => {
    const { f, calls } = mockFetch({
      '/account_data/m.direct': () => new Response(`{"${TARGET}":["!dm:hs"]}`, { status: 200 }),
      '/joined_members': () =>
        new Response(`{"joined":{"${AGENT}":{},"${TARGET}":{}}}`, { status: 200 }),
    });
    const hit = await makeLookup(f).findDirectRoom({ agentMxid: AGENT, targetMxid: TARGET });
    expect(hit).toEqual({ roomId: '!dm:hs', targetInRoom: true });
    expect(calls[0]?.url).toBe(
      'http://hs:8008/_matrix/client/v3/user/%40dsh-pilot%3Ahs/account_data/m.direct?user_id=%40dsh-pilot%3Ahs',
    );
    expect(calls.some((c) => c.url.includes('/joined_rooms'))).toBe(false);
  });

  it('m.direct 登记的房间还在、目标已离开 → 仍返回该房，targetInRoom=false', async () => {
    const { f } = mockFetch({
      '/account_data/m.direct': () => new Response(`{"${TARGET}":["!dm:hs"]}`, { status: 200 }),
      '/joined_members': () => new Response(`{"joined":{"${AGENT}":{}}}`, { status: 200 }),
    });
    const hit = await makeLookup(f).findDirectRoom({ agentMxid: AGENT, targetMxid: TARGET });
    expect(hit).toEqual({ roomId: '!dm:hs', targetInRoom: false });
  });

  it('m.direct 里有多个房间：取登记在后的那个（客户端把最新追加在尾部）', async () => {
    const { f } = mockFetch({
      '/account_data/m.direct': () => new Response(`{"${TARGET}":["!old:hs","!new:hs"]}`, { status: 200 }),
      '/joined_members': () =>
        new Response(`{"joined":{"${AGENT}":{},"${TARGET}":{}}}`, { status: 200 }),
    });
    const hit = await makeLookup(f).findDirectRoom({ agentMxid: AGENT, targetMxid: TARGET });
    expect(hit?.roomId).toBe('!new:hs');
  });

  it('m.direct 404（从未设置）→ joined_rooms 兜底：2 人房且 is_direct=true 命中', async () => {
    const { f, calls } = mockFetch({
      '/account_data/m.direct': () => new Response('{"errcode":"M_NOT_FOUND"}', { status: 404 }),
      '/joined_rooms': () => new Response('{"joined_rooms":["!x:hs"]}', { status: 200 }),
      '/joined_members': () =>
        new Response(`{"joined":{"${AGENT}":{},"${TARGET}":{}}}`, { status: 200 }),
      '/state/m.room.member/': () => new Response('{"membership":"join","is_direct":true}', { status: 200 }),
    });
    const hit = await makeLookup(f).findDirectRoom({ agentMxid: AGENT, targetMxid: TARGET });
    expect(hit).toEqual({ roomId: '!x:hs', targetInRoom: true });
    expect(calls.some((c) => c.url.includes('/joined_rooms'))).toBe(true);
  });

  it('joined_rooms 里房间有第三人 → 不算私聊，返回 null', async () => {
    const { f } = mockFetch({
      '/account_data/m.direct': () => new Response('{"errcode":"M_NOT_FOUND"}', { status: 404 }),
      '/joined_rooms': () => new Response('{"joined_rooms":["!g:hs"]}', { status: 200 }),
      '/joined_members': () =>
        new Response(`{"joined":{"${AGENT}":{},"${TARGET}":{},"@bob:hs":{}}}`, { status: 200 }),
      '/state/m.room.member/': () => new Response('{"membership":"join","is_direct":true}', { status: 200 }),
    });
    const hit = await makeLookup(f).findDirectRoom({ agentMxid: AGENT, targetMxid: TARGET });
    expect(hit).toBeNull();
  });

  it('m.direct 指向的房间 agent 已不在房（403）→ 跳过，随后兜底也查不到 → null', async () => {
    const { f } = mockFetch({
      '/account_data/m.direct': () => new Response(`{"${TARGET}":["!gone:hs"]}`, { status: 200 }),
      '/joined_rooms': () => new Response('{"joined_rooms":[]}', { status: 200 }),
      '/joined_members': () => new Response('{"errcode":"M_FORBIDDEN"}', { status: 403 }),
    });
    const hit = await makeLookup(f).findDirectRoom({ agentMxid: AGENT, targetMxid: TARGET });
    expect(hit).toBeNull();
  });

  it('2 人房但缺 is_direct 标记 → 仍算私聊，但记 direct-flag-missing 告警', async () => {
    const logs: string[] = [];
    const { f } = mockFetch({
      '/account_data/m.direct': () => new Response('{"errcode":"M_NOT_FOUND"}', { status: 404 }),
      '/joined_rooms': () => new Response('{"joined_rooms":["!x:hs"]}', { status: 200 }),
      '/joined_members': () =>
        new Response(`{"joined":{"${AGENT}":{},"${TARGET}":{}}}`, { status: 200 }),
      '/state/m.room.member/': () => new Response('{"membership":"join"}', { status: 200 }),
    });
    const hit = await makeLookup(f, (msg) => logs.push(msg)).findDirectRoom({
      agentMxid: AGENT,
      targetMxid: TARGET,
    });
    expect(hit).toEqual({ roomId: '!x:hs', targetInRoom: true });
    expect(logs).toContain('dm-lookup.direct-flag-missing');
  });

  it('m.direct 读取失败（5xx）→ 抛错交给上层（上层记 warn 后按无结论处理）', async () => {
    const { f } = mockFetch({
      '/account_data/m.direct': () => new Response('boom', { status: 500 }),
    });
    await expect(makeLookup(f).findDirectRoom({ agentMxid: AGENT, targetMxid: TARGET })).rejects.toThrow(
      /m\.direct/,
    );
  });

  it('跨 homeserver 的 agent 在发请求前拒绝', async () => {
    const f = vi.fn() as unknown as typeof fetch;
    await expect(
      makeLookup(f).findDirectRoom({ agentMxid: '@dsh-pilot:evil.example', targetMxid: TARGET }),
    ).rejects.toThrow(/homeserver/);
    expect(f).not.toHaveBeenCalled();
  });

  it('targetMxid 缺失在发请求前拒绝', async () => {
    const f = vi.fn() as unknown as typeof fetch;
    await expect(makeLookup(f).findDirectRoom({ agentMxid: AGENT, targetMxid: '' })).rejects.toThrow(
      /targetMxid/,
    );
    expect(f).not.toHaveBeenCalled();
  });
});

describe('createDmAssembly（index.ts 生产装配路径）', () => {
  const AGENT = '@dsh-pilot:hs';
  const TARGET = '@alice:hs';
  const matrix = {
    homeserverUrl: 'http://hs:8008',
    asToken: 'as-token',
    serverName: 'hs',
    senderLocalpart: 'dsh-gateway',
  };
  const agents = [{ id: 'dsh-pilot', localpart: 'dsh-pilot' }];

  it('判据7：装配出的依赖里 lookup 已接线，且 ensureDm 真的会调用它', async () => {
    const store = createMemoryStore();
    const { f, calls } = mockFetch({
      '/account_data/m.direct': () => new Response(`{"${TARGET}":["!dm:hs"]}`, { status: 200 }),
      '/joined_members': () =>
        new Response(`{"joined":{"${AGENT}":{},"${TARGET}":{}}}`, { status: 200 }),
      '/createRoom': () => new Response('{"room_id":"!new:hs"}', { status: 200 }),
    });
    const assembly = createDmAssembly({ store, matrix, allowlist: [TARGET], agents, fetch: f });
    expect(assembly.deps.lookup).toBeDefined();
    expect(assembly.deps.rooms).toBeDefined();
    expect(assembly.deps.sender).toBeDefined();

    await assembly.service.ensureDm({ agentId: 'dsh-pilot', targetMxid: TARGET });
    expect(calls.some((c) => c.url.includes('/account_data/m.direct'))).toBe(true);
  });

  it('判据8：真实装配 + fake Matrix，m.direct 已有房且缓存为空 → 复用、不建房、回填缓存', async () => {
    const store = createMemoryStore();
    let createRoomCalls = 0;
    const { f } = mockFetch({
      '/account_data/m.direct': () => new Response(`{"${TARGET}":["!dm:hs"]}`, { status: 200 }),
      '/joined_members': () =>
        new Response(`{"joined":{"${AGENT}":{},"${TARGET}":{}}}`, { status: 200 }),
      '/createRoom': () => {
        createRoomCalls += 1;
        return new Response('{"room_id":"!new:hs"}', { status: 200 });
      },
    });
    const assembly = createDmAssembly({ store, matrix, allowlist: [TARGET], agents, fetch: f });
    expect(await store.getDmRoom('dsh-pilot', TARGET)).toBeNull();

    const result = await assembly.service.ensureDm({ agentId: 'dsh-pilot', targetMxid: TARGET });

    expect(result).toEqual({ agentId: 'dsh-pilot', targetMxid: TARGET, roomId: '!dm:hs', created: false });
    expect(createRoomCalls).toBe(0);
    const cached = await store.getDmRoom('dsh-pilot', TARGET);
    expect(cached?.roomId).toBe('!dm:hs');
  });
});
