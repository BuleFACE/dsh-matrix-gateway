import { describe, expect, it } from 'vitest';
import { ensureConfiguredIdentities, ensureUser, joinRoom, type IdentityRecord } from '../src/identity.js';

const opts = {
  homeserverUrl: 'http://synapse:8008',
  asToken: 'as',
  serverName: '192.168.66.10',
};

function mockFetch(routes: Record<string, (init?: RequestInit) => Response>) {
  const calls: string[] = [];
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    calls.push(`${init?.method ?? 'GET'} ${u}`);
    for (const [needle, handler] of Object.entries(routes)) {
      if (u.includes(needle)) return handler(init);
    }
    return new Response('not found', { status: 404 });
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe('ensureUser', () => {
  it('注册请求带 AS type，成功后设置昵称并带 user_id', async () => {
    let registerBody: Record<string, unknown> = {};
    const { f, calls } = mockFetch({
      '/register': (init) => {
        registerBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response('{"user_id":"@dsh-pilot:192.168.66.10"}', { status: 200 });
      },
      '/profile/': () => new Response('{}', { status: 200 }),
    });
    const user = await ensureUser({ ...opts, fetch: f }, { localpart: 'dsh-pilot', displayName: '小豆' });
    expect(user.mxid).toBe('@dsh-pilot:192.168.66.10');
    expect(user.userId).toBe('im-dsh-pilot');
    expect(registerBody['type']).toBe('m.login.application_service');
    expect(
      calls.some(
        (c) =>
          c.startsWith('PUT') &&
          c.includes('/profile/%40dsh-pilot%3A192.168.66.10/displayname') &&
          c.includes('user_id=%40dsh-pilot%3A192.168.66.10'),
      ),
    ).toBe(true);
  });

  it('409 已存在视为幂等成功', async () => {
    const { f } = mockFetch({
      '/register': () => new Response('{"errcode":"M_USER_IN_USE"}', { status: 409 }),
      '/profile/': () => new Response('{}', { status: 200 }),
    });
    const user = await ensureUser({ ...opts, fetch: f }, { localpart: 'dsh-pilot', displayName: '小豆' });
    expect(user.mxid).toBe('@dsh-pilot:192.168.66.10');
  });

  it('M_USER_IN_USE（400）视为成功', async () => {
    const { f } = mockFetch({
      '/register': () => new Response('{"errcode":"M_USER_IN_USE"}', { status: 400 }),
      '/profile/': () => new Response('{}', { status: 200 }),
    });
    const user = await ensureUser({ ...opts, fetch: f }, { localpart: 'dsh-pilot', displayName: '小豆' });
    expect(user.mxid).toBe('@dsh-pilot:192.168.66.10');
  });

  it('429 退避后重试', async () => {
    let n = 0;
    const sleeps: number[] = [];
    const { f } = mockFetch({
      '/register': () => {
        n += 1;
        if (n === 1) return new Response('{"errcode":"M_LIMIT_EXCEEDED"}', { status: 429 });
        return new Response('{"user_id":"x"}', { status: 200 });
      },
      '/profile/': () => new Response('{}', { status: 200 }),
    });
    await ensureUser(
      { ...opts, fetch: f, sleep: async (ms) => { sleeps.push(ms); } },
      { localpart: 'dsh-a', displayName: 'A' },
    );
    expect(n).toBe(2);
    expect(sleeps).toEqual([1000]);
  });

  it('profile 失败 fail-closed，错误带步骤与状态码', async () => {
    const { f } = mockFetch({
      '/register': () => new Response('{"user_id":"@dsh-pilot:192.168.66.10"}', { status: 200 }),
      '/profile/': () => new Response('{"errcode":"M_FORBIDDEN"}', { status: 403 }),
    });
    await expect(ensureUser({ ...opts, fetch: f }, { localpart: 'dsh-pilot', displayName: '小豆' })).rejects.toThrow(
      /profile displayname dsh-pilot -> 403/,
    );
  });

  it('avatar 有值才写 avatar_url，无值不请求', async () => {
    const { f, calls } = mockFetch({
      '/register': () => new Response('{"user_id":"@dsh-pilot:192.168.66.10"}', { status: 200 }),
      '/profile/': () => new Response('{}', { status: 200 }),
    });
    await ensureUser(
      { ...opts, fetch: f },
      { localpart: 'dsh-pilot', displayName: '小豆', avatarUrl: 'mxc://hs/avatar' },
    );
    expect(calls.filter((c) => c.startsWith('PUT') && c.includes('/profile/'))).toHaveLength(2);
    expect(calls.some((c) => c.includes('/avatar_url') && c.includes('user_id='))).toBe(true);
  });

  it('其它注册错误抛出', async () => {
    const { f } = mockFetch({ '/register': () => new Response('bad', { status: 400 }) });
    await expect(ensureUser({ ...opts, fetch: f }, { localpart: 'dsh-x', displayName: 'X' })).rejects.toThrow(/register/);
  });

  it('非 @dsh-* 的 localpart 在发请求前就拒绝', async () => {
    const { f, calls } = mockFetch({});
    await expect(ensureUser({ ...opts, fetch: f }, { localpart: 'alice', displayName: 'A' })).rejects.toThrow(/localpart/);
    expect(calls).toHaveLength(0);
  });
});

describe('ensureConfiguredIdentities', () => {
  it('逐个 agent 注册并落 identity_map，重启重复注册 409 不丢行', async () => {
    const rows = new Map<string, IdentityRecord>();
    let registerCalls = 0;
    const { f } = mockFetch({
      '/register': () => {
        registerCalls += 1;
        return registerCalls === 1
          ? new Response('{"user_id":"@dsh-pilot:192.168.66.10"}', { status: 200 })
          : new Response('{"errcode":"M_USER_IN_USE"}', { status: 409 });
      },
      '/profile/': () => new Response('{}', { status: 200 }),
    });
    const agents = [
      { id: 'dsh-pilot', localpart: 'dsh-pilot', displayName: '小豆' },
      { id: 'dsh-coder', localpart: 'dsh-coder', displayName: '小码' },
    ];
    const sink = {
      async putIdentity(row: IdentityRecord) {
        rows.set(row.mxid, row);
      },
    };

    await ensureConfiguredIdentities({ ...opts, fetch: f }, agents, sink);
    expect(rows.size).toBe(2);
    expect(rows.get('@dsh-coder:192.168.66.10')?.agentId).toBe('dsh-coder');

    await ensureConfiguredIdentities({ ...opts, fetch: f }, agents, sink);
    expect(rows.size).toBe(2);
    expect(registerCalls).toBe(4);
  });

  it('任一 agent 失败则整体失败，错误带 agent id', async () => {
    const { f } = mockFetch({
      '/register': () => new Response('bad', { status: 400 }),
      '/profile/': () => new Response('{}', { status: 200 }),
    });
    await expect(
      ensureConfiguredIdentities(
        { ...opts, fetch: f },
        [{ id: 'dsh-pilot', localpart: 'dsh-pilot', displayName: '小豆' }],
        { async putIdentity() {} },
      ),
    ).rejects.toThrow(/agent dsh-pilot 身份注册失败.*register dsh-pilot -> 400/);
  });
});

describe('joinRoom', () => {
  it('带 user_id 参数调用', async () => {
    const { f, calls } = mockFetch({ '/join/': () => new Response('{"room_id":"!r"}', { status: 200 }) });
    await joinRoom({ ...opts, fetch: f }, '@dsh-pilot:192.168.66.10', '!room:x');
    expect(calls[0]).toContain('user_id=%40dsh-pilot%3A192.168.66.10');
  });

  it('M_FORBIDDEN 只告警不抛', async () => {
    const { f } = mockFetch({ '/join/': () => new Response('{"errcode":"M_FORBIDDEN"}', { status: 403 }) });
    await expect(joinRoom({ ...opts, fetch: f }, '@dsh-pilot:192.168.66.10', '!r:x')).resolves.toBeUndefined();
  });

  it('拒绝跨 homeserver 的 mxid', async () => {
    const { f, calls } = mockFetch({});
    await expect(joinRoom({ ...opts, fetch: f }, '@dsh-pilot:evil.example', '!r:x')).rejects.toThrow(/homeserver/);
    expect(calls).toHaveLength(0);
  });
});
