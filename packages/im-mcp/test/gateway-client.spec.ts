import { describe, expect, it } from 'vitest';
import {
  GatewayApiError,
  GatewayClient,
  GatewayUnreachableError,
} from '../src/gateway-client.js';

interface CapturedCall {
  readonly url: string;
  readonly init: RequestInit;
}

function fakeFetch(
  handler: (url: string, init: RequestInit) => Response,
  calls: CapturedCall[],
): typeof fetch {
  return (async (url: unknown, init?: unknown) => {
    calls.push({ url: String(url), init: (init ?? {}) as RequestInit });
    return handler(String(url), (init ?? {}) as RequestInit);
  }) as unknown as typeof fetch;
}

describe('GatewayClient', () => {
  it('sendRich 打 /internal/im/send：URL / 头部 / 请求体（含 type、不含 roomId）', async () => {
    const calls: CapturedCall[] = [];
    const client = new GatewayClient({
      baseUrl: 'http://matrix-gateway:9002',
      token: 'secret-token',
      agentId: 'dsh-pilot',
      fetch: fakeFetch(
        () =>
          new Response(
            JSON.stringify({
              agentId: 'dsh-pilot',
              type: 'text',
              items: [{ targetMxid: '@alice:hs', status: 'sent', roomId: '!r:hs', eventId: '$e1' }],
            }),
            { status: 200 },
          ),
        calls,
      ),
    });

    const res = await client.sendRich({ to: ['@alice:hs'], type: 'text', content: { text: 'hi' } });

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe('http://matrix-gateway:9002/internal/im/send');
    expect(call.init.method).toBe('POST');
    expect(call.init.headers).toMatchObject({
      'Content-Type': 'application/json',
      'X-Internal-Token': 'secret-token',
    });
    const body = JSON.parse(String(call.init.body)) as Record<string, unknown>;
    expect(body).toEqual({
      agentId: 'dsh-pilot',
      to: ['@alice:hs'],
      type: 'text',
      content: { text: 'hi' },
    });
    expect(body).not.toHaveProperty('roomId');
    expect(call.init.signal).toBeInstanceOf(AbortSignal);
    expect(client.timeoutMs).toBe(20_000);
    expect(res.items[0]).toMatchObject({ eventId: '$e1' });
  });

  it('uploadMedia 打 /internal/im/media/upload，带内容本身而非路径', async () => {
    const calls: CapturedCall[] = [];
    const client = new GatewayClient({
      baseUrl: 'http://gw:9002/',
      token: 't',
      agentId: 'dsh-pilot',
      fetch: fakeFetch(
        () =>
          new Response(
            JSON.stringify({ mxc: 'mxc://hs/abc', sizeBytes: 3, mime: 'text/plain', filename: 'a.txt' }),
            { status: 200 },
          ),
        calls,
      ),
    });

    const res = await client.uploadMedia({
      filename: 'a.txt',
      mime: 'text/plain',
      contentBase64: Buffer.from('abc').toString('base64'),
    });

    const call = calls[0]!;
    expect(call.url).toBe('http://gw:9002/internal/im/media/upload');
    expect(JSON.parse(String(call.init.body))).toEqual({
      agentId: 'dsh-pilot',
      filename: 'a.txt',
      mime: 'text/plain',
      contentBase64: Buffer.from('abc').toString('base64'),
    });
    expect(res.mxc).toBe('mxc://hs/abc');
  });

  it('downloadMedia 打 /internal/im/media/download，按 mxc 取回', async () => {
    const calls: CapturedCall[] = [];
    const client = new GatewayClient({
      baseUrl: 'http://gw:9002',
      token: 't',
      agentId: 'dsh-pilot',
      fetch: fakeFetch(
        () =>
          new Response(
            JSON.stringify({
              mxc: 'mxc://hs/abc',
              mime: 'text/plain',
              sizeBytes: 2,
              text: 'hi',
              contentBase64: 'aGk=',
              truncated: false,
            }),
            { status: 200 },
          ),
        calls,
      ),
    });

    const res = await client.downloadMedia('mxc://hs/abc');
    expect(calls[0]!.url).toBe('http://gw:9002/internal/im/media/download');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      agentId: 'dsh-pilot',
      mxc: 'mxc://hs/abc',
    });
    expect(res.text).toBe('hi');
  });

  it('403 错误体映射成 GatewayApiError，code 原样透传', async () => {
    const calls: CapturedCall[] = [];
    const client = new GatewayClient({
      baseUrl: 'http://gw:9002',
      token: 't',
      agentId: 'dsh-pilot',
      fetch: fakeFetch(
        () =>
          new Response(
            JSON.stringify({ error: { code: 'TARGET_NOT_ALLOWED', message: 'not in allowlist' } }),
            { status: 403 },
          ),
        calls,
      ),
    });

    await expect(
      client.sendRich({ to: ['@alice:hs'], type: 'text', content: { text: 'hi' } }),
    ).rejects.toMatchObject({
      name: 'GatewayApiError',
      code: 'TARGET_NOT_ALLOWED',
      status: 403,
      message: 'not in allowlist',
    });
  });

  it('超长 text 的 400 TEXT_TOO_LONG 原样透传', async () => {
    const client = new GatewayClient({
      baseUrl: 'http://gw:9002',
      token: 't',
      agentId: 'dsh-pilot',
      fetch: fakeFetch(
        () =>
          new Response(JSON.stringify({ error: { code: 'TEXT_TOO_LONG', message: 'text exceeds 20 characters' } }), {
            status: 400,
          }),
        [],
      ),
    });

    await expect(client.sendRich({ to: ['@a:hs'], type: 'text', content: { text: 'x' } })).rejects.toMatchObject({
      code: 'TEXT_TOO_LONG',
      status: 400,
    });
  });

  it('网络异常映射成 GATEWAY_UNREACHABLE', async () => {
    const calls: CapturedCall[] = [];
    const client = new GatewayClient({
      baseUrl: 'http://gw:9002',
      token: 't',
      agentId: 'dsh-pilot',
      fetch: fakeFetch(() => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:9002');
      }, calls),
    });

    await expect(client.downloadMedia('mxc://hs/abc')).rejects.toMatchObject({
      name: 'GatewayUnreachableError',
      code: 'GATEWAY_UNREACHABLE',
    });
  });

  it('超时参数可注入并保留', async () => {
    const calls: CapturedCall[] = [];
    const client = new GatewayClient({
      baseUrl: 'http://gw:9002',
      token: 't',
      agentId: 'dsh-pilot',
      timeoutMs: 12_345,
      fetch: fakeFetch(
        () => new Response(JSON.stringify({ agentId: 'dsh-pilot', type: 'text', items: [] }), { status: 200 }),
        calls,
      ),
    });

    await client.sendRich({ to: ['@a:hs'], type: 'text', content: { text: 'hi' } });
    expect(client.timeoutMs).toBe(12_345);
    expect(GatewayApiError).toBeDefined();
  });
});
