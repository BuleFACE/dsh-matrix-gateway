import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createInternalServer,
  isInternalApiError,
  type InternalApiError,
  type InternalHandlers,
} from '../src/internal-http.js';

const TOKEN = 'internal-token-test-0123456789';

function makeHandlers(overrides?: Partial<InternalHandlers>): InternalHandlers {
  return {
    ensureDm: vi.fn(async ({ agentId, targetMxid }) => ({
      agentId,
      targetMxid,
      roomId: '!r:hs',
      created: true,
    })),
    sendMessage: vi.fn(async ({ agentId, targetMxid }) => ({
      agentId,
      targetMxid,
      roomId: '!r:hs',
      eventId: '$e1',
      created: true,
      textLength: 3,
    })),
    ...overrides,
  };
}

function start(handlers: InternalHandlers, opts?: { maxBodyBytes?: number }) {
  const { server, close } = createInternalServer({
    host: '127.0.0.1',
    port: 0,
    token: TOKEN,
    handlers,
    ...opts,
  });
  return new Promise<{ base: string; close: () => Promise<void>; handlers: InternalHandlers }>(
    (resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const port = (server.address() as AddressInfo).port;
        resolve({ base: `http://127.0.0.1:${port}`, close, handlers });
      });
    },
  );
}

let closer: (() => Promise<void>) | undefined;

afterEach(async () => {
  if (closer) await closer();
  closer = undefined;
});

async function post(
  base: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('内部 HTTP 服务', () => {
  it('healthz 免鉴权 200', async () => {
    const s = await start(makeHandlers());
    closer = s.close;
    const res = await fetch(`${s.base}/internal/im/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, service: 'im-internal' });
  });

  it('无令牌 401', async () => {
    const s = await start(makeHandlers());
    closer = s.close;
    const res = await post(s.base, '/internal/im/dm/ensure', {
      agentId: 'dsh-pilot',
      targetMxid: '@u:hs',
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
  });

  it('错令牌 401', async () => {
    const s = await start(makeHandlers());
    closer = s.close;
    const res = await post(
      s.base,
      '/internal/im/dm/ensure',
      { agentId: 'dsh-pilot', targetMxid: '@u:hs' },
      { 'X-Internal-Token': 'wrong-token' },
    );
    expect(res.status).toBe(401);
  });

  it('Bearer 头不被接受，仍 401', async () => {
    const s = await start(makeHandlers());
    closer = s.close;
    const res = await post(
      s.base,
      '/internal/im/dm/ensure',
      { agentId: 'dsh-pilot', targetMxid: '@u:hs' },
      { Authorization: `Bearer ${TOKEN}` },
    );
    expect(res.status).toBe(401);
  });

  it('ensure 200 且 handler 收到入参', async () => {
    const s = await start(makeHandlers());
    closer = s.close;
    const res = await post(
      s.base,
      '/internal/im/dm/ensure',
      { agentId: 'dsh-pilot', targetMxid: '@alice:hs', extra: 'ignored' },
      { 'X-Internal-Token': TOKEN },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      agentId: 'dsh-pilot',
      targetMxid: '@alice:hs',
      roomId: '!r:hs',
      created: true,
    });
    expect(s.handlers.ensureDm).toHaveBeenCalledWith({
      agentId: 'dsh-pilot',
      targetMxid: '@alice:hs',
    });
  });

  it('messages 200，txnId 透传', async () => {
    const s = await start(makeHandlers());
    closer = s.close;
    const res = await post(
      s.base,
      '/internal/im/messages',
      { agentId: 'dsh-pilot', targetMxid: '@alice:hs', text: 'hi', txnId: 't-1' },
      { 'X-Internal-Token': TOKEN },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      agentId: 'dsh-pilot',
      targetMxid: '@alice:hs',
      roomId: '!r:hs',
      eventId: '$e1',
      created: true,
      textLength: 3,
    });
    expect(s.handlers.sendMessage).toHaveBeenCalledWith({
      agentId: 'dsh-pilot',
      targetMxid: '@alice:hs',
      text: 'hi',
      txnId: 't-1',
    });
  });

  it('未知路径 404', async () => {
    const s = await start(makeHandlers());
    closer = s.close;
    const res = await post(s.base, '/internal/im/unknown', {}, { 'X-Internal-Token': TOKEN });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
  });

  it('GET 打 POST 路由 404', async () => {
    const s = await start(makeHandlers());
    closer = s.close;
    const res = await fetch(`${s.base}/internal/im/messages`, {
      headers: { 'X-Internal-Token': TOKEN },
    });
    expect(res.status).toBe(404);
  });

  it('坏 JSON 400', async () => {
    const s = await start(makeHandlers());
    closer = s.close;
    const res = await post(s.base, '/internal/im/dm/ensure', '{not-json', {
      'X-Internal-Token': TOKEN,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: 'INVALID_INPUT' } });
  });

  it('请求体超 64 KiB 413', async () => {
    const s = await start(makeHandlers());
    closer = s.close;
    const res = await post(
      s.base,
      '/internal/im/messages',
      'x'.repeat(64 * 1024 + 1),
      { 'X-Internal-Token': TOKEN },
    );
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ error: { code: 'PAYLOAD_TOO_LARGE' } });
  });

  it('handler 抛 InternalApiError → 按其 status/code 回包 403', async () => {
    const s = await start(
      makeHandlers({
        ensureDm: vi.fn(async () => {
          const err: InternalApiError = {
            code: 'TARGET_NOT_ALLOWED',
            status: 403,
            message: 'target not in allowlist',
          };
          throw err;
        }),
      }),
    );
    closer = s.close;
    const res = await post(
      s.base,
      '/internal/im/dm/ensure',
      { agentId: 'dsh-pilot', targetMxid: '@alice:hs' },
      { 'X-Internal-Token': TOKEN },
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      error: { code: 'TARGET_NOT_ALLOWED', message: 'target not in allowlist' },
    });
  });

  it('handler 抛普通 Error → 500 INTERNAL_ERROR', async () => {
    const s = await start(
      makeHandlers({
        sendMessage: vi.fn(async () => {
          throw new Error('boom');
        }),
      }),
    );
    closer = s.close;
    const res = await post(
      s.base,
      '/internal/im/messages',
      { agentId: 'dsh-pilot', targetMxid: '@alice:hs', text: 'hi' },
      { 'X-Internal-Token': TOKEN },
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error: { code: 'INTERNAL_ERROR' } });
  });

  it('缺字段 / 类型不对 400', async () => {
    const s = await start(makeHandlers());
    closer = s.close;

    const missing = await post(
      s.base,
      '/internal/im/dm/ensure',
      { targetMxid: '@alice:hs' },
      { 'X-Internal-Token': TOKEN },
    );
    expect(missing.status).toBe(400);

    const textNotString = await post(
      s.base,
      '/internal/im/messages',
      { agentId: 'dsh-pilot', targetMxid: '@alice:hs', text: 123 },
      { 'X-Internal-Token': TOKEN },
    );
    expect(textNotString.status).toBe(400);

    const txnNotString = await post(
      s.base,
      '/internal/im/messages',
      { agentId: 'dsh-pilot', targetMxid: '@alice:hs', text: 'hi', txnId: 7 },
      { 'X-Internal-Token': TOKEN },
    );
    expect(txnNotString.status).toBe(400);

    const bodyNotObject = await post(
      s.base,
      '/internal/im/dm/ensure',
      '[1,2]',
      { 'X-Internal-Token': TOKEN },
    );
    expect(bodyNotObject.status).toBe(400);
  });

  it('isInternalApiError 鸭子类型判定', () => {
    expect(isInternalApiError({ code: 'TARGET_NOT_ALLOWED', status: 403 })).toBe(true);
    expect(isInternalApiError(new Error('x'))).toBe(false);
    expect(isInternalApiError({ code: 1, status: 403 })).toBe(false);
    expect(isInternalApiError({ code: 'x', status: '403' })).toBe(false);
    expect(isInternalApiError(null)).toBe(false);
  });
});
