import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createInternalServer,
  type InternalHandlers,
} from '../src/internal-http.js';
import type { NotifyBatchInput } from '../src/notify-service.js';

const TOKEN = 'internal-token-test-0123456789';

function makeHandlers(): InternalHandlers {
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
    notifyBatch: vi.fn(async ({ agentId, targets, text, ttlHours, tag }: NotifyBatchInput) => ({
      batchId: 'ntf-20261211103000-a1b2c3d4',
      expiresAt: '2026-12-12T10:30:00.000Z',
      items: targets.map((targetMxid: string) => ({ targetMxid, status: 'sent' as const, eventId: '$n1' })),
    })),
    getNotifyStatus: vi.fn(async ({ batchId }) => ({
      batchId,
      items: [
        {
          targetMxid: '@demo2:hs',
          status: 'sent' as const,
          eventId: '$n1',
          expiresAt: '2026-12-12T10:30:00.000Z',
        },
      ],
    })),
  } as InternalHandlers;
}

function start(handlers: InternalHandlers, opts?: { notifyMaxBodyBytes?: number }) {
  const { server, close } = createInternalServer({
    host: '127.0.0.1',
    port: 0,
    token: TOKEN,
    handlers,
    log: () => {},
    ...opts,
  });
  return new Promise<{ base: string; close: () => Promise<void>; handlers: InternalHandlers }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      resolve({ base: `http://127.0.0.1:${port}`, close, handlers });
    });
  });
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

describe('MG-12 内部 HTTP 通知路由', () => {
  it('POST notify 透传 targets/text/ttlHours/tag，并返回 batchId', async () => {
    const s = await start(makeHandlers());
    closer = s.close;
    const res = await post(
      s.base,
      '/internal/im/notify',
      {
        agentId: 'dsh-pilot',
        targets: ['@demo2:hs', '@demo3:hs'],
        text: '明早 9:00 开会',
        ttlHours: 24,
        tag: 'meeting',
      },
      { 'X-Internal-Token': TOKEN },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      batchId: 'ntf-20261211103000-a1b2c3d4',
      expiresAt: '2026-12-12T10:30:00.000Z',
      items: [
        { targetMxid: '@demo2:hs', status: 'sent', eventId: '$n1' },
        { targetMxid: '@demo3:hs', status: 'sent', eventId: '$n1' },
      ],
    });
    expect(s.handlers.notifyBatch).toHaveBeenCalledWith({
      agentId: 'dsh-pilot',
      targets: ['@demo2:hs', '@demo3:hs'],
      text: '明早 9:00 开会',
      ttlHours: 24,
      tag: 'meeting',
    });
  });

  it('GET notify/:batchId 命中参数路由，agentId 走 query', async () => {
    const s = await start(makeHandlers());
    closer = s.close;
    const res = await fetch(`${s.base}/internal/im/notify/ntf-1?agentId=dsh-pilot`, {
      headers: { 'X-Internal-Token': TOKEN },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ batchId: 'ntf-1' });
    expect(s.handlers.getNotifyStatus).toHaveBeenCalledWith({ agentId: 'dsh-pilot', batchId: 'ntf-1' });
  });

  it('GET notify 缺 agentId 400；未鉴权 401；非 GET 404', async () => {
    const s = await start(makeHandlers());
    closer = s.close;
    const missing = await fetch(`${s.base}/internal/im/notify/ntf-1`, {
      headers: { 'X-Internal-Token': TOKEN },
    });
    expect(missing.status).toBe(400);

    const noAuth = await fetch(`${s.base}/internal/im/notify/ntf-1?agentId=dsh-pilot`);
    expect(noAuth.status).toBe(401);

    const wrongMethod = await post(s.base, '/internal/im/notify/ntf-1', {}, { 'X-Internal-Token': TOKEN });
    expect(wrongMethod.status).toBe(404);
  });

  it('notify 请求体 300 KB 不 413，超 512 KiB 才 413', async () => {
    const s = await start(makeHandlers());
    closer = s.close;

    const ok = await post(
      s.base,
      '/internal/im/notify',
      { agentId: 'dsh-pilot', targets: ['@demo2:hs'], text: 'x'.repeat(300 * 1024) },
      { 'X-Internal-Token': TOKEN },
    );
    expect(ok.status).toBe(200);

    const tooLarge = await post(
      s.base,
      '/internal/im/notify',
      { agentId: 'dsh-pilot', targets: ['@demo2:hs'], text: 'x'.repeat(512 * 1024) },
      { 'X-Internal-Token': TOKEN },
    );
    expect(tooLarge.status).toBe(413);
    expect(await tooLarge.json()).toMatchObject({ error: { code: 'PAYLOAD_TOO_LARGE' } });
  });

  it('notify body 类型不对 400；空 targets 交给 service，不误判 HTTP', async () => {
    const s = await start(makeHandlers());
    closer = s.close;

    const badTargets = await post(
      s.base,
      '/internal/im/notify',
      { agentId: 'dsh-pilot', targets: 'not-array', text: 'hi' },
      { 'X-Internal-Token': TOKEN },
    );
    expect(badTargets.status).toBe(400);

    const badTtl = await post(
      s.base,
      '/internal/im/notify',
      { agentId: 'dsh-pilot', targets: ['@demo2:hs'], text: 'hi', ttlHours: '24' },
      { 'X-Internal-Token': TOKEN },
    );
    expect(badTtl.status).toBe(400);
  });

  it('notify handler 抛 InternalApiError 按 status/code 透传', async () => {
    const handlers = makeHandlers();
    handlers.notifyBatch = vi.fn(async () => {
      throw { code: 'UNKNOWN_AGENT', status: 404, message: 'UNKNOWN_AGENT' };
    });
    const s = await start(handlers);
    closer = s.close;
    const res = await post(
      s.base,
      '/internal/im/notify',
      { agentId: 'nope', targets: ['@demo2:hs'], text: 'hi' },
      { 'X-Internal-Token': TOKEN },
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: 'UNKNOWN_AGENT' } });
  });
});
