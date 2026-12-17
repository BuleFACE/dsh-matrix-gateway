import { afterEach, describe, expect, it } from 'vitest';

/** B40-G08：im_send 必填的发起人（测试用）。 */
const FROM_MXID = '@demo1:hs';
import { GatewayApiError, type GatewayPort } from '../src/gateway-client.js';
import {
  createImMcpHttpServer,
  type ImMcpHttpServer,
} from '../src/http-server.js';

/** 网关调用记录：agentId 只来自 URL 路径，便于断言身份归属。 */
interface RecordedCall {
  readonly agentId: string;
  readonly op: 'send';
  readonly targetMxid: string;
  readonly text: string;
}

interface GatewayFactory {
  readonly calls: RecordedCall[];
  readonly factory: (agentId: string) => GatewayPort;
}

function makeGatewayFactory(overrides?: { readonly sendError?: Error }): GatewayFactory {
  const calls: RecordedCall[] = [];
  const factory = (agentId: string): GatewayPort => ({
    async sendRich(input) {
      const text = typeof input.content['text'] === 'string' ? input.content['text'] : '';
      for (const targetMxid of input.to) calls.push({ agentId, op: 'send', targetMxid, text });
      if (overrides?.sendError) throw overrides.sendError;
      return {
        agentId,
        type: input.type,
        items: input.to.map((targetMxid, index) => ({
          targetMxid,
          status: 'sent' as const,
          roomId: '!r:hs',
          eventId: `$e${index}`,
          created: true,
        })),
      };
    },
    async uploadMedia(input) {
      return { mxc: 'mxc://hs/abc', sizeBytes: 1, mime: input.mime, filename: input.filename };
    },
    async downloadMedia(mxc) {
      return { mxc, mime: 'text/plain', sizeBytes: 2, text: 'hi', contentBase64: 'aGk=', truncated: false };
    },
  });
  return { calls, factory };
}

interface Harness {
  readonly s: ImMcpHttpServer;
  readonly base: string;
  readonly calls: RecordedCall[];
}

async function makeHarness(options: {
  readonly jsonResponse?: boolean;
  readonly maxBodyBytes?: number;
  readonly gateway?: GatewayFactory;
} = {}): Promise<Harness> {
  const gateway = options.gateway ?? makeGatewayFactory();
  const s = createImMcpHttpServer({
    agents: ['dsh-pilot', 'dsh-ops'],
    maxChars: 4000,
    gatewayFor: gateway.factory,
    jsonResponse: options.jsonResponse ?? true,
    host: '127.0.0.1',
    port: 0,
    log: () => {},
    ...(options.maxBodyBytes === undefined ? {} : { maxBodyBytes: options.maxBodyBytes }),
  });
  await s.listen();
  return { s, base: `http://127.0.0.1:${s.port}`, calls: gateway.calls };
}

const opened: Harness[] = [];

afterEach(async () => {
  await Promise.all(opened.map((h) => h.s.close()));
  opened.length = 0;
});

const JSON_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
};

interface RequestOptions {
  readonly method?: string;
  readonly body?: unknown;
  readonly rawBody?: string;
  readonly headers?: Record<string, string>;
  readonly sessionId?: string | undefined;
}

async function request(base: string, path: string, options: RequestOptions = {}): Promise<Response> {
  const headers = { ...JSON_HEADERS, ...(options.headers ?? {}) };
  if (options.sessionId) headers['mcp-session-id'] = options.sessionId;
  const init: RequestInit = { method: options.method ?? 'POST', headers };
  const raw =
    options.rawBody ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  if (raw !== undefined) init.body = raw;
  return fetch(`${base}${path}`, init);
}

function parseErrorCode(body: string): string | null {
  try {
    const parsed = JSON.parse(body) as { error?: { code?: unknown } };
    if (parsed?.error && typeof parsed.error.code === 'string') return parsed.error.code;
  } catch {
    // 非 JSON 错误体：code 留空
  }
  return null;
}

async function readError(res: Response): Promise<{ status: number; code: string | null; body: string }> {
  const body = await res.text();
  return { status: res.status, code: parseErrorCode(body), body };
}

function initializeRpc(id: number): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'vitest', version: '1' },
    },
  };
}

async function initAgent(base: string, agent: string, id = 1) {
  const res = await request(base, `/mcp/${agent}`, { body: initializeRpc(id) });
  const sessionId = res.headers.get('mcp-session-id') ?? undefined;
  const text = await res.text();
  return { res, sessionId, text };
}

async function callTool(
  base: string,
  agent: string,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
  id = 10,
) {
  const res = await request(base, `/mcp/${agent}`, {
    sessionId,
    body: {
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    },
  });
  const text = await res.text();
  let body: Record<string, unknown> | undefined;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = undefined;
  }
  return { res, text, body };
}

describe('im-mcp HTTP 两 agent 隔离', () => {
  it('两 agent 隔离：同一目标 MXID 下，网关记录的 agentId 分别为各自路径值', async () => {
    const h = await makeHarness();
    opened.push(h);
    const target = '@alice:hs';

    const pilot = await initAgent(h.base, 'dsh-pilot');
    const ops = await initAgent(h.base, 'dsh-ops', 2);
    expect(pilot.res.status).toBe(200);
    expect(ops.res.status).toBe(200);
    expect(pilot.sessionId).toBeTruthy();
    expect(ops.sessionId).toBeTruthy();

    const pilotCall = await callTool(
      h.base,
      'dsh-pilot',
      pilot.sessionId!,
      'im_send',
      { fromMxid: FROM_MXID, to: [target], type: 'text', content: { text: 'hi' } },
      11,
    );
    const opsCall = await callTool(
      h.base,
      'dsh-ops',
      ops.sessionId!,
      'im_send',
      { fromMxid: FROM_MXID, to: [target], type: 'text', content: { text: 'hello' } },
      12,
    );
    expect(pilotCall.res.status).toBe(200);
    expect(opsCall.res.status).toBe(200);

    expect(h.calls.map((c) => c.agentId)).toEqual(['dsh-pilot', 'dsh-ops']);
    const pilotEntry = h.calls.find((c) => c.agentId === 'dsh-pilot')!;
    const opsEntry = h.calls.find((c) => c.agentId === 'dsh-ops')!;
    expect(pilotEntry.targetMxid).toBe(target);
    expect(opsEntry.targetMxid).toBe(target);
  });

  it('跨 URL 复用 session：pilot 会话打 dsh-ops 被拒，网关零新增调用', async () => {
    const h = await makeHarness();
    opened.push(h);
    const pilot = await initAgent(h.base, 'dsh-pilot');
    expect(pilot.res.status).toBe(200);

    const callsBefore = h.calls.length;
    const res = await callTool(
      h.base,
      'dsh-ops',
      pilot.sessionId!,
      'im_send',
      { fromMxid: FROM_MXID, to: ['@alice:hs'], type: 'text', content: { text: 'hi' } },
      11,
    );
    expect(res.res.status).toBe(404);
    expect(parseErrorCode(res.text)).toBe('SESSION_AGENT_MISMATCH');
    expect(h.calls.length).toBe(callsBefore);
  });

  it('未知 agent：404 AGENT_NOT_FOUND，不落会话、网关零调用', async () => {
    const h = await makeHarness();
    opened.push(h);
    const res = await request(h.base, '/mcp/nope', { body: initializeRpc(1) });
    const err = await readError(res);
    expect(err.status).toBe(404);
    expect(err.code).toBe('AGENT_NOT_FOUND');
    expect(h.s.sessions.size).toBe(0);
    expect(h.calls).toHaveLength(0);
  });

  it('工具参数塞 agent_id/sender 不改身份：网关仍记 dsh-pilot，记录里无 evil', async () => {
    const h = await makeHarness();
    opened.push(h);
    const pilot = await initAgent(h.base, 'dsh-pilot');
    const call = await callTool(
      h.base,
      'dsh-pilot',
      pilot.sessionId!,
      'im_send',
      {
        fromMxid: FROM_MXID,
        to: ['@alice:hs'],
        type: 'text',
        content: { text: 'hi' },
        agent_id: 'evil',
        sender: '@evil:hs',
      },
      11,
    );
    expect(call.res.status).toBe(200);
    expect(h.calls).toHaveLength(1);
    const entry = h.calls[0]!;
    expect(entry.agentId).toBe('dsh-pilot');
    expect(entry.agentId).not.toBe('evil');
    expect(JSON.stringify(h.calls)).not.toContain('evil');
  });

  it('GET /healthz：ok=true、agents 含两个、sessions 随建会话增长', async () => {
    const h = await makeHarness();
    opened.push(h);

    const beforeRes = await request(h.base, '/healthz', { method: 'GET' });
    const before = (await beforeRes.json()) as { ok: boolean; agents: string[]; sessions: number };
    expect(before.ok).toBe(true);
    expect(before.agents).toEqual(['dsh-pilot', 'dsh-ops']);
    expect(before.sessions).toBe(0);

    const pilot = await initAgent(h.base, 'dsh-pilot');
    expect(pilot.res.status).toBe(200);

    const afterRes = await request(h.base, '/healthz', { method: 'GET' });
    const after = (await afterRes.json()) as { ok: boolean; sessions: number };
    expect(after.ok).toBe(true);
    expect(after.sessions).toBe(1);
  });

  it('DELETE 会话：200，旧 session 再访问 404 SESSION_NOT_FOUND，会话表清空', async () => {
    const h = await makeHarness();
    opened.push(h);
    const pilot = await initAgent(h.base, 'dsh-pilot');
    expect(pilot.res.status).toBe(200);

    const del = await request(h.base, '/mcp/dsh-pilot', {
      method: 'DELETE',
      sessionId: pilot.sessionId,
    });
    expect(del.status).toBe(200);

    const res = await request(h.base, '/mcp/dsh-pilot', {
      sessionId: pilot.sessionId,
      body: initializeRpc(2),
    });
    const err = await readError(res);
    expect(err.status).toBe(404);
    expect(err.code).toBe('SESSION_NOT_FOUND');
    expect(h.s.sessions.size).toBe(0);
  });

  it('未带 session 的非 initialize 请求：400 SESSION_REQUIRED', async () => {
    const h = await makeHarness();
    opened.push(h);
    const res = await request(h.base, '/mcp/dsh-pilot', {
      body: { jsonrpc: '2.0', id: 1, method: 'ping', params: {} },
    });
    const err = await readError(res);
    expect(err.status).toBe(400);
    expect(err.code).toBe('SESSION_REQUIRED');
  });

  it('非法 JSON body 400 INVALID_INPUT；body 为数组 "[]" 同样 400', async () => {
    const h = await makeHarness();
    opened.push(h);

    const bad = await request(h.base, '/mcp/dsh-pilot', { rawBody: '{oops' });
    const badErr = await readError(bad);
    expect(badErr.status).toBe(400);
    expect(badErr.code).toBe('INVALID_INPUT');

    const arr = await request(h.base, '/mcp/dsh-pilot', { rawBody: '[]' });
    const arrErr = await readError(arr);
    expect(arrErr.status).toBe(400);
    expect(arrErr.code).toBe('INVALID_INPUT');
  });

  it('body 超 maxBodyBytes：413 PAYLOAD_TOO_LARGE，错误体可读', async () => {
    const h = await makeHarness({ maxBodyBytes: 1024 });
    opened.push(h);
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { pad: 'x'.repeat(8192) },
    });
    const res = await request(h.base, '/mcp/dsh-pilot', { rawBody: payload });
    const err = await readError(res);
    expect(err.status).toBe(413);
    expect(err.code).toBe('PAYLOAD_TOO_LARGE');
    expect(err.body).toContain('PAYLOAD_TOO_LARGE');
  });

  it('Content-Type 非 application/json → 415；Accept 仅 application/json → 406', async () => {
    const h = await makeHarness();
    opened.push(h);

    const badType = await request(h.base, '/mcp/dsh-pilot', {
      headers: { 'Content-Type': 'text/plain', Accept: 'application/json, text/event-stream' },
      body: initializeRpc(1),
    });
    const typeErr = await readError(badType);
    expect(typeErr.status).toBe(415);
    expect(typeErr.code).toBe('UNSUPPORTED_MEDIA_TYPE');

    const badAccept = await request(h.base, '/mcp/dsh-pilot', {
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: initializeRpc(2),
    });
    const acceptErr = await readError(badAccept);
    expect(acceptErr.status).toBe(406);
    expect(acceptErr.code).toBe('NOT_ACCEPTABLE');
  });

  it('PUT /mcp/:agentId：405 且 Allow 头含 POST/GET/DELETE', async () => {
    const h = await makeHarness();
    opened.push(h);
    const res = await request(h.base, '/mcp/dsh-pilot', {
      method: 'PUT',
      body: initializeRpc(1),
    });
    expect(res.status).toBe(405);
    const allow = res.headers.get('allow') ?? '';
    expect(allow).toContain('POST');
    expect(allow).toContain('GET');
    expect(allow).toContain('DELETE');
  });

  it('非路由路径：/internal/im/healthz、/mcp、/mcp/a/b 均 404 NOT_FOUND（不做通用代理）', async () => {
    const h = await makeHarness();
    opened.push(h);
    for (const path of ['/internal/im/healthz', '/mcp', '/mcp/a/b']) {
      const res = await request(h.base, path, { body: initializeRpc(1) });
      const err = await readError(res);
      expect(err.status).toBe(404);
      expect(err.code).toBe('NOT_FOUND');
    }
  });

  it('jsonResponse=false：initialize 回 SSE 流，带 mcp-session-id，body 含 serverInfo', async () => {
    const h = await makeHarness({ jsonResponse: false });
    opened.push(h);
    const res = await request(h.base, '/mcp/dsh-pilot', { body: initializeRpc(1) });
    expect(res.status).toBe(200);
    const contentType = res.headers.get('content-type') ?? '';
    expect(contentType).toContain('text/event-stream');
    const sessionId = res.headers.get('mcp-session-id');
    expect(sessionId).toBeTruthy();
    expect(res.body).not.toBeNull();

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let collected = '';
    let found = false;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      collected += decoder.decode(value, { stream: true });
      if (collected.includes('serverInfo')) {
        found = true;
        break;
      }
    }
    reader.releaseLock();
    expect(found).toBe(true);
  });

  it('网关 403：工具结果 isError=true，错误码原样透传 TARGET_NOT_ALLOWED', async () => {
    const gateway = makeGatewayFactory({
      sendError: new GatewayApiError('TARGET_NOT_ALLOWED', 403, 'denied'),
    });
    const h = await makeHarness({ gateway });
    opened.push(h);
    const pilot = await initAgent(h.base, 'dsh-pilot');
    expect(pilot.res.status).toBe(200);

    const call = await callTool(
      h.base,
      'dsh-pilot',
      pilot.sessionId!,
      'im_send',
      { fromMxid: FROM_MXID, to: ['@alice:hs'], type: 'text', content: { text: 'hi' } },
      11,
    );
    expect(call.res.status).toBe(200);

    const result = call.body?.result as Record<string, unknown> | undefined;
    expect(result?.isError).toBe(true);
    const content = result?.content as Array<{ text: string }> | undefined;
    const parsed = JSON.parse(content?.[0]?.text ?? '') as { error: { code: string } };
    expect(parsed.error.code).toBe('TARGET_NOT_ALLOWED');
  });
});
