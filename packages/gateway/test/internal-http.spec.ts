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

describe('内部 HTTP：B40-G06 富消息与媒体路由', () => {
  it('POST /internal/im/send 无令牌 401 / 错令牌 401', async () => {
    const s = await start(makeHandlers());
    closer = s.close;
    const noToken = await post(s.base, '/internal/im/send', {
      agentId: 'dsh-pilot',
      to: ['@a:hs'],
      type: 'text',
      content: { text: 'hi' },
    });
    expect(noToken.status).toBe(401);
    const wrong = await post(
      s.base,
      '/internal/im/send',
      { agentId: 'dsh-pilot', to: ['@a:hs'], type: 'text', content: { text: 'hi' } },
      { 'X-Internal-Token': 'nope' },
    );
    expect(wrong.status).toBe(401);
  });

  it('POST /internal/im/send 200：handler 收到 to / type / content，且无 roomId', async () => {
    const sendRich = vi.fn(async (input: { agentId: string; to: readonly string[]; type: string }) => ({
      agentId: input.agentId,
      type: input.type as 'text',
      items: input.to.map((targetMxid) => ({ targetMxid, status: 'sent' as const, eventId: '$e1' })),
    }));
    const s = await start(makeHandlers({ sendRich }));
    closer = s.close;
    const res = await post(
      s.base,
      '/internal/im/send',
      {
        agentId: 'dsh-pilot',
        to: ['@a:hs', '@b:hs'],
        type: 'text',
        content: { text: 'hi' },
        roomId: '!evil:hs',
      },
      { 'X-Internal-Token': TOKEN },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      agentId: 'dsh-pilot',
      type: 'text',
      items: [
        { targetMxid: '@a:hs', status: 'sent', eventId: '$e1' },
        { targetMxid: '@b:hs', status: 'sent', eventId: '$e1' },
      ],
    });
    // roomId 被忽略：handler 入参里根本没有这个字段
    expect(sendRich).toHaveBeenCalledWith({
      agentId: 'dsh-pilot',
      to: ['@a:hs', '@b:hs'],
      type: 'text',
      content: { text: 'hi' },
    });
  });

  it('POST /internal/im/send 带 fromMxid：原样交给 handler；不给则入参里没有该键（B40-G08）', async () => {
    const sendRich = vi.fn(async (input: { agentId: string; to: readonly string[]; type: string; fromMxid?: string }) => ({
      agentId: input.agentId,
      type: input.type as 'text',
      items: input.to.map((targetMxid) => ({ targetMxid, status: 'sent' as const, eventId: '$e1' })),
      ...(input.fromMxid === undefined ? {} : { batchId: 'otr-1' }),
    }));
    const s = await start(makeHandlers({ sendRich }));
    closer = s.close;

    const withFrom = await post(
      s.base,
      '/internal/im/send',
      { agentId: 'dsh-pilot', to: ['@b:hs'], type: 'text', content: { text: 'hi' }, fromMxid: '@a:hs' },
      { 'X-Internal-Token': TOKEN },
    );
    expect(withFrom.status).toBe(200);
    expect(await withFrom.json()).toMatchObject({ batchId: 'otr-1' });
    expect(sendRich).toHaveBeenLastCalledWith({
      agentId: 'dsh-pilot',
      to: ['@b:hs'],
      type: 'text',
      content: { text: 'hi' },
      fromMxid: '@a:hs',
    });

    const withoutFrom = await post(
      s.base,
      '/internal/im/send',
      { agentId: 'dsh-pilot', to: ['@b:hs'], type: 'text', content: { text: 'hi' } },
      { 'X-Internal-Token': TOKEN },
    );
    expect(withoutFrom.status).toBe(200);
    // 旧调用方：入参里不出现 fromMxid 键（不是 undefined 占位）
    expect(Object.keys(sendRich.mock.calls[1]![0] as object)).toEqual(['agentId', 'to', 'type', 'content']);

    const bad = await post(
      s.base,
      '/internal/im/send',
      { agentId: 'dsh-pilot', to: ['@b:hs'], type: 'text', content: { text: 'hi' }, fromMxid: '' },
      { 'X-Internal-Token': TOKEN },
    );
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: { code: 'INVALID_INPUT' } });
  });

  it('POST /internal/im/send 入参不合法 400（缺 to / 空 to / 超 20 人 / content 非对象 / type 非字符串）', async () => {
    const s = await start(makeHandlers({ sendRich: vi.fn() }));
    closer = s.close;
    const cases: unknown[] = [
      { agentId: 'dsh-pilot', type: 'text', content: { text: 'hi' } },
      { agentId: 'dsh-pilot', to: [], type: 'text', content: { text: 'hi' } },
      { agentId: 'dsh-pilot', to: Array.from({ length: 21 }, (_, i) => `@u${i}:hs`), type: 'text', content: { text: 'hi' } },
      { agentId: 'dsh-pilot', to: ['@a:hs'], type: 'text', content: 'hi' },
      { agentId: 'dsh-pilot', to: ['@a:hs'], type: 5, content: {} },
      { agentId: 'dsh-pilot', to: ['@a:hs', ''], type: 'text', content: { text: 'hi' } },
    ];
    for (const body of cases) {
      const res = await post(s.base, '/internal/im/send', body, { 'X-Internal-Token': TOKEN });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: 'INVALID_INPUT' } });
    }
  });

  it('POST /internal/im/send handler 抛 TEXT_TOO_LONG 400 原样回包', async () => {
    const s = await start(
      makeHandlers({
        sendRich: vi.fn(async () => {
          const err: InternalApiError = { code: 'TEXT_TOO_LONG', status: 400, message: 'text exceeds 20 characters' };
          throw err;
        }),
      }),
    );
    closer = s.close;
    const res = await post(
      s.base,
      '/internal/im/send',
      { agentId: 'dsh-pilot', to: ['@a:hs'], type: 'text', content: { text: 'x'.repeat(21) } },
      { 'X-Internal-Token': TOKEN },
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: 'TEXT_TOO_LONG' } });
  });

  it('POST /internal/im/media/upload 200：base64 解成字节后交给 handler', async () => {
    const mediaUpload = vi.fn(async (input: { agentId: string; filename: string; mime: string; data: Uint8Array }) => ({
      mxc: 'mxc://hs/abc',
      sizeBytes: input.data.byteLength,
      mime: input.mime,
      filename: input.filename,
    }));
    const s = await start(makeHandlers({ mediaUpload }));
    closer = s.close;
    const res = await post(
      s.base,
      '/internal/im/media/upload',
      {
        agentId: 'dsh-pilot',
        filename: 'a.txt',
        mime: 'text/plain',
        contentBase64: Buffer.from('abc').toString('base64'),
      },
      { 'X-Internal-Token': TOKEN },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ mxc: 'mxc://hs/abc', sizeBytes: 3, mime: 'text/plain', filename: 'a.txt' });
    const call = mediaUpload.mock.calls[0]![0] as { data: Uint8Array };
    expect(Buffer.from(call.data).toString('utf8')).toBe('abc');
  });

  it('POST /internal/im/media/upload 非法 base64 / 缺字段 400', async () => {
    const s = await start(makeHandlers({ mediaUpload: vi.fn() }));
    closer = s.close;
    for (const body of [
      { agentId: 'dsh-pilot', filename: 'a.txt', mime: 'text/plain', contentBase64: 'not base64!!' },
      { agentId: 'dsh-pilot', filename: 'a.txt', mime: 'text/plain', contentBase64: 'abc' },
      { agentId: 'dsh-pilot', mime: 'text/plain', contentBase64: 'YWJj' },
      { agentId: 'dsh-pilot', filename: 'a.txt', mime: 'text/plain' },
    ]) {
      const res = await post(s.base, '/internal/im/media/upload', body, { 'X-Internal-Token': TOKEN });
      expect(res.status).toBe(400);
    }
  });

  it('POST /internal/im/media/download 200：handler 收到 mxc', async () => {
    const mediaDownload = vi.fn(async ({ mxc }: { agentId: string; mxc: string }) => ({
      mxc,
      mime: 'text/plain',
      sizeBytes: 2,
      text: 'hi',
      contentBase64: 'aGk=',
      truncated: false,
    }));
    const s = await start(makeHandlers({ mediaDownload }));
    closer = s.close;
    const res = await post(
      s.base,
      '/internal/im/media/download',
      { agentId: 'dsh-pilot', mxc: 'mxc://hs/abc' },
      { 'X-Internal-Token': TOKEN },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ mxc: 'mxc://hs/abc', text: 'hi' });
    expect(mediaDownload).toHaveBeenCalledWith({ agentId: 'dsh-pilot', mxc: 'mxc://hs/abc' });
  });

  it('POST /internal/im/media/download 缺 mxc 400；未接线 handler 500', async () => {
    const s = await start(makeHandlers());
    closer = s.close;
    const missing = await post(
      s.base,
      '/internal/im/media/download',
      { agentId: 'dsh-pilot' },
      { 'X-Internal-Token': TOKEN },
    );
    expect(missing.status).toBe(400);
    const unconfigured = await post(
      s.base,
      '/internal/im/media/download',
      { agentId: 'dsh-pilot', mxc: 'mxc://hs/abc' },
      { 'X-Internal-Token': TOKEN },
    );
    expect(unconfigured.status).toBe(500);
  });

  it('GET 打 /internal/im/send 仍 404（路由方法不变）', async () => {
    const s = await start(makeHandlers({ sendRich: vi.fn() }));
    closer = s.close;
    const res = await fetch(`${s.base}/internal/im/send`, { headers: { 'X-Internal-Token': TOKEN } });
    expect(res.status).toBe(404);
  });

  it('媒体上传 body 上限（默认 2 MiB）落 413', async () => {
    const s = await start(makeHandlers({ mediaUpload: vi.fn() }));
    closer = s.close;
    const res = await post(
      s.base,
      '/internal/im/media/upload',
      'x'.repeat(2 * 1024 * 1024 + 1),
      { 'X-Internal-Token': TOKEN },
    );
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ error: { code: 'PAYLOAD_TOO_LARGE' } });
  });

  it('媒体上传：base64 字符数超限 → 解码前就拒（413 TOO_LARGE），handler 未调用', async () => {
    const mediaUpload = vi.fn();
    const s = await start(makeHandlers({ mediaUpload }));
    closer = s.close;
    // 2 MiB 的 body 上限之内，但解码后远超 1 MiB 的内容上限
    const body = {
      agentId: 'dsh-pilot',
      filename: 'huge.bin',
      mime: 'application/octet-stream',
      contentBase64: 'A'.repeat(1_900_000),
    };
    const res = await post(s.base, '/internal/im/media/upload', body, { 'X-Internal-Token': TOKEN });
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ error: { code: 'TOO_LARGE' } });
    expect(mediaUpload).not.toHaveBeenCalled();
  });
});
