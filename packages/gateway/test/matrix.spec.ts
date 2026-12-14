import { describe, expect, it, vi } from 'vitest';
import { MatrixSender } from '../src/matrix.js';
import { resolveSenderMxid } from '../src/mxid.js';

describe('resolveSenderMxid', () => {
  const fallback = '@dsh-gateway:hs';

  it('缺省用 AS sender', () => {
    expect(resolveSenderMxid(undefined, 'hs', fallback)).toBe(fallback);
  });

  it('localpart 补全为本 homeserver 的 mxid', () => {
    expect(resolveSenderMxid('dsh-pilot', 'hs', fallback)).toBe('@dsh-pilot:hs');
  });

  it('拒绝非 @dsh-* 命名空间（防冒名真人）', () => {
    expect(() => resolveSenderMxid('alice', 'hs', fallback)).toThrow(/localpart/);
    expect(() => resolveSenderMxid('@alice:hs', 'hs', fallback)).toThrow(/localpart/);
  });

  it('拒绝跨 homeserver 的 mxid', () => {
    expect(() => resolveSenderMxid('@dsh-pilot:evil.example', 'hs', fallback)).toThrow(/homeserver/);
  });

  it('拒绝畸形 mxid', () => {
    expect(() => resolveSenderMxid('@dsh-pilot', 'hs', fallback)).toThrow(/mxid/);
  });
});

describe('MatrixSender', () => {
  const base = {
    baseUrl: 'http://hs:8008/',
    asToken: 'tok',
    serverName: 'hs',
    senderLocalpart: 'dsh-gateway',
  };

  it('构造时校验 AS localpart', () => {
    expect(() => new MatrixSender({ ...base, senderLocalpart: 'alice' })).toThrow(/localpart/);
  });

  it('发消息带 user_id，路径做编码', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), ...(init ? { init } : {}) });
      return new Response('{"event_id":"$e"}', { status: 200 });
    }) as unknown as typeof fetch;
    const s = new MatrixSender({ ...base, fetch: f, txnId: () => 't1' });
    await s.sendMessage({ roomId: '!r:hs', text: 'hi', sender: 'dsh-pilot' });
    expect(calls[0]?.url).toBe('http://hs:8008/_matrix/client/v3/rooms/!r%3Ahs/send/m.room.message/t1?user_id=%40dsh-pilot%3Ahs');
  });

  it('拒绝用自己的 mxid 去冒名其他服务器', async () => {
    const f = vi.fn() as unknown as typeof fetch;
    const s = new MatrixSender({ ...base, fetch: f });
    await expect(
      s.sendMessage({ roomId: '!r:hs', text: 'hi', sender: '@dsh-pilot:evil.example' }),
    ).rejects.toThrow(/homeserver/);
    expect(vi.mocked(f)).not.toHaveBeenCalled();
  });

  it('content 缺省：body 仍是 {msgtype:"m.text", body:text}（旧调用方逐字不变）', async () => {
    const calls: Array<{ body: unknown }> = [];
    const f = (async (_input: string | URL | Request, init?: RequestInit) => {
      calls.push({ body: JSON.parse(String(init?.body ?? '{}')) as unknown });
      return new Response('{"event_id":"$e"}', { status: 200 });
    }) as unknown as typeof fetch;
    const s = new MatrixSender({ ...base, fetch: f, txnId: () => 't1' });
    await s.sendMessage({ roomId: '!r:hs', text: 'hi', sender: 'dsh-pilot' });
    expect(calls[0]?.body).toEqual({ msgtype: 'm.text', body: 'hi' });
  });

  it('content 存在：整条 content 覆盖（富消息/文件出口），txnId 语义不变', async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? '{}')) as unknown });
      return new Response('{"event_id":"$e"}', { status: 200 });
    }) as unknown as typeof fetch;
    const s = new MatrixSender({ ...base, fetch: f, txnId: () => 't1' });
    const content = {
      msgtype: 'm.text',
      body: 'plain',
      format: 'org.matrix.custom.html',
      formatted_body: '<b>plain</b>',
    };
    await s.sendMessage({ roomId: '!r:hs', text: 'plain', sender: 'dsh-pilot', content, txnId: 'txn-x' });
    expect(calls[0]?.url).toContain('/send/m.room.message/txn-x');
    expect(calls[0]?.body).toEqual(content);
  });
});
