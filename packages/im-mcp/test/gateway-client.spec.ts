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
  it('ensureDm 发送正确 URL / 头部 / 请求体，挂超时信号', async () => {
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
              targetMxid: '@alice:hs',
              roomId: '!r:hs',
              created: true,
            }),
            { status: 200 },
          ),
        calls,
      ),
    });

    const res = await client.ensureDm('@alice:hs');

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe('http://matrix-gateway:9002/internal/im/dm/ensure');
    expect(call.init.method).toBe('POST');
    expect(call.init.headers).toMatchObject({
      'Content-Type': 'application/json',
      'X-Internal-Token': 'secret-token',
    });
    expect(JSON.parse(String(call.init.body))).toEqual({
      agentId: 'dsh-pilot',
      targetMxid: '@alice:hs',
    });
    expect(call.init.signal).toBeInstanceOf(AbortSignal);
    expect(client.timeoutMs).toBe(20_000);
    expect(res).toMatchObject({ roomId: '!r:hs', created: true });
  });

  it('sendMessage 请求体带 txnId 与正文', async () => {
    const calls: CapturedCall[] = [];
    const client = new GatewayClient({
      baseUrl: 'http://gw:9002/',
      token: 't',
      agentId: 'dsh-pilot',
      fetch: fakeFetch(
        () =>
          new Response(
            JSON.stringify({
              agentId: 'dsh-pilot',
              targetMxid: '@alice:hs',
              roomId: '!r:hs',
              eventId: '$e1',
              created: true,
              textLength: 2,
            }),
            { status: 200 },
          ),
        calls,
      ),
    });

    const res = await client.sendMessage('@alice:hs', 'hi', 'txn-1');

    const call = calls[0]!;
    expect(call.url).toBe('http://gw:9002/internal/im/messages');
    expect(JSON.parse(String(call.init.body))).toEqual({
      agentId: 'dsh-pilot',
      targetMxid: '@alice:hs',
      text: 'hi',
      txnId: 'txn-1',
    });
    expect(res.textLength).toBe(2);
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

    await expect(client.ensureDm('@alice:hs')).rejects.toMatchObject({
      name: 'GatewayApiError',
      code: 'TARGET_NOT_ALLOWED',
      status: 403,
      message: 'not in allowlist',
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

    await expect(client.ensureDm('@alice:hs')).rejects.toMatchObject({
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
        () =>
          new Response(
            JSON.stringify({
              agentId: 'dsh-pilot',
              targetMxid: '@alice:hs',
              roomId: '!r:hs',
              created: false,
            }),
            { status: 200 },
          ),
        calls,
      ),
    });

    await client.ensureDm('@alice:hs');
    expect(client.timeoutMs).toBe(12_345);
  });
});
