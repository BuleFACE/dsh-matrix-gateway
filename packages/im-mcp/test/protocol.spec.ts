import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  GatewayApiError,
  GatewayUnreachableError,
  type EnsureDmResult,
  type GatewayPort,
  type SendMessageResult,
} from '../src/gateway-client.js';
import { runServer, type McpServerOptions } from '../src/mcp.js';

interface RecordedCall {
  readonly op: 'ensure' | 'send';
  readonly body: Record<string, unknown>;
}

class FakeGateway implements GatewayPort {
  readonly calls: RecordedCall[] = [];
  ensureImpl: (target: string) => Promise<EnsureDmResult> = async () => ({
    agentId: 'dsh-pilot',
    targetMxid: '@alice:hs',
    roomId: '!r:hs',
    created: true,
  });
  sendImpl: (target: string, text: string, txnId: string) => Promise<SendMessageResult> =
    async () => ({
      agentId: 'dsh-pilot',
      targetMxid: '@alice:hs',
      roomId: '!r:hs',
      eventId: '$e1',
      created: true,
      textLength: 2,
    });

  async ensureDm(target: string): Promise<EnsureDmResult> {
    this.calls.push({ op: 'ensure', body: { agentId: 'dsh-pilot', targetMxid: target } });
    return this.ensureImpl(target);
  }

  async sendMessage(target: string, text: string, txnId: string): Promise<SendMessageResult> {
    this.calls.push({
      op: 'send',
      body: { agentId: 'dsh-pilot', targetMxid: target, text, txnId },
    });
    return this.sendImpl(target, text, txnId);
  }
}

interface Harness {
  readonly input: PassThrough;
  readonly lines: string[];
  readonly gateway: FakeGateway;
  readonly server: Promise<void>;
}

async function makeHarness(maxChars = 4000): Promise<Harness> {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines: string[] = [];
  output.setEncoding('utf8');
  output.on('data', (chunk: string) => {
    for (const line of chunk.split('\n')) {
      if (line.trim()) lines.push(line);
    }
  });
  const gateway = new FakeGateway();
  const opts: McpServerOptions = { agentId: 'dsh-pilot', maxChars, gateway, log: () => {} };
  const server = runServer(opts, input, output);
  return { input, lines, gateway, server };
}

function send(h: Harness, req: unknown): void {
  h.input.write(`${JSON.stringify(req)}\n`);
}

async function nextLine(h: Harness): Promise<Record<string, unknown>> {
  await vi.waitFor(
    () => {
      expect(h.lines.length).toBeGreaterThan(0);
    },
    { timeout: 1_000 },
  );
  return JSON.parse(h.lines.shift()!) as Record<string, unknown>;
}

function callPayload(res: Record<string, unknown>): Record<string, unknown> {
  const result = res.result as Record<string, unknown>;
  const content = result.content as Array<{ text: string }>;
  return JSON.parse(content[0]!.text) as Record<string, unknown>;
}

describe('im-mcp 协议往返', () => {
  it('initialize 回客户端协议版本，缺省 2024-11-05，带 capabilities 与 serverInfo', async () => {
    const h = await makeHarness();

    send(h, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    });
    const res = await nextLine(h);
    expect(res.id).toBe(1);
    const result = res.result as Record<string, unknown>;
    expect(result.protocolVersion).toBe('2025-03-26');
    expect(result.capabilities).toEqual({ tools: {} });
    expect(result.serverInfo).toMatchObject({ name: 'dsh-im-mcp', version: '0.1.0' });

    send(h, { jsonrpc: '2.0', id: 2, method: 'initialize' });
    const res2 = await nextLine(h);
    expect((res2.result as Record<string, unknown>).protocolVersion).toBe('2024-11-05');

    h.input.end();
    await h.server;
  });

  it('ping 回空结果', async () => {
    const h = await makeHarness();
    send(h, { jsonrpc: '2.0', id: 3, method: 'ping' });
    const res = await nextLine(h);
    expect(res.result).toEqual({});
    h.input.end();
    await h.server;
  });

  it('tools/list 固定两个工具，inputSchema 均 additionalProperties:false', async () => {
    const h = await makeHarness();
    send(h, { jsonrpc: '2.0', id: 4, method: 'tools/list' });
    const res = await nextLine(h);
    const tools = (res.result as Record<string, unknown>).tools as Array<Record<string, unknown>>;
    expect(tools.map((t) => t.name)).toEqual(['im_open_dm', 'im_send_message']);
    for (const tool of tools) {
      const schema = tool.inputSchema as Record<string, unknown>;
      expect(schema.additionalProperties).toBe(false);
    }
    h.input.end();
    await h.server;
  });

  it('im_open_dm 成功：出参字段映射，请求体不含身份参数', async () => {
    const h = await makeHarness();
    send(h, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'im_open_dm', arguments: { target_mxid: '@alice:hs' } },
    });
    const res = await nextLine(h);
    const result = res.result as Record<string, unknown>;
    expect(result.isError).toBe(false);
    expect(callPayload(res)).toEqual({
      room_id: '!r:hs',
      created: true,
      target_mxid: '@alice:hs',
    });
    expect(h.gateway.calls).toHaveLength(1);
    const call = h.gateway.calls[0]!;
    expect(call.op).toBe('ensure');
    expect(call.body).toEqual({ agentId: 'dsh-pilot', targetMxid: '@alice:hs' });
    expect(call.body).not.toHaveProperty('agent_id');
    expect(call.body).not.toHaveProperty('sender');
    h.input.end();
    await h.server;
  });

  it('im_send_message 成功：生成 txnId，回显 event_id 与 text_length', async () => {
    const h = await makeHarness();
    send(h, {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'im_send_message', arguments: { target_mxid: '@alice:hs', text: 'hi' } },
    });
    const res = await nextLine(h);
    const result = res.result as Record<string, unknown>;
    expect(result.isError).toBe(false);
    expect(callPayload(res)).toEqual({
      room_id: '!r:hs',
      event_id: '$e1',
      target_mxid: '@alice:hs',
      text_length: 2,
    });
    const call = h.gateway.calls[0]!;
    expect(call.op).toBe('send');
    expect(call.body).toMatchObject({ agentId: 'dsh-pilot', targetMxid: '@alice:hs', text: 'hi' });
    expect(String(call.body.txnId)).toMatch(/^mcp-/);
    expect(call.body).not.toHaveProperty('agent_id');
    expect(call.body).not.toHaveProperty('sender');
    h.input.end();
    await h.server;
  });

  it('多传 agent_id / sender 被忽略，请求体不含该字段', async () => {
    const h = await makeHarness();
    send(h, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'im_open_dm',
        arguments: { target_mxid: '@alice:hs', agent_id: 'evil-agent', sender: '@evil:hs' },
      },
    });
    const res = await nextLine(h);
    expect((res.result as Record<string, unknown>).isError).toBe(false);
    const call = h.gateway.calls[0]!;
    expect(call.body).toEqual({ agentId: 'dsh-pilot', targetMxid: '@alice:hs' });
    h.input.end();
    await h.server;
  });

  it('TEXT_TOO_LONG：预检拦截，不发 HTTP', async () => {
    const h = await makeHarness(10);
    send(h, {
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: {
        name: 'im_send_message',
        arguments: { target_mxid: '@alice:hs', text: '一二三四五六七八九十十一' },
      },
    });
    const res = await nextLine(h);
    const result = res.result as Record<string, unknown>;
    expect(result.isError).toBe(true);
    expect(callPayload(res).error).toMatchObject({ code: 'TEXT_TOO_LONG' });
    expect(h.gateway.calls).toHaveLength(0);
    h.input.end();
    await h.server;
  });

  it('网关 403：isError 且 code 原样透传', async () => {
    const h = await makeHarness();
    h.gateway.ensureImpl = async () => {
      throw new GatewayApiError('TARGET_NOT_ALLOWED', 403, 'denied');
    };
    send(h, {
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'im_open_dm', arguments: { target_mxid: '@alice:hs' } },
    });
    const res = await nextLine(h);
    const result = res.result as Record<string, unknown>;
    expect(result.isError).toBe(true);
    expect(callPayload(res).error).toMatchObject({ code: 'TARGET_NOT_ALLOWED' });
    h.input.end();
    await h.server;
  });

  it('网关不可达：code 为 GATEWAY_UNREACHABLE', async () => {
    const h = await makeHarness();
    h.gateway.ensureImpl = async () => {
      throw new GatewayUnreachableError(new Error('ECONNREFUSED'));
    };
    send(h, {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'im_open_dm', arguments: { target_mxid: '@alice:hs' } },
    });
    const res = await nextLine(h);
    const result = res.result as Record<string, unknown>;
    expect(result.isError).toBe(true);
    expect(callPayload(res).error).toMatchObject({ code: 'GATEWAY_UNREACHABLE' });
    h.input.end();
    await h.server;
  });

  it('未知方法回 -32601', async () => {
    const h = await makeHarness();
    send(h, { jsonrpc: '2.0', id: 11, method: 'admin.shutdown' });
    const res = await nextLine(h);
    expect(res.error).toMatchObject({ code: -32601 });
    h.input.end();
    await h.server;
  });

  it('坏 JSON 回 -32700 且 id 为 null', async () => {
    const h = await makeHarness();
    h.input.write('{oops\n');
    const res = await nextLine(h);
    expect(res.error).toMatchObject({ code: -32700 });
    expect(res.id).toBeNull();
    h.input.end();
    await h.server;
  });

  it('通知一律不回包', async () => {
    const h = await makeHarness();
    send(h, { jsonrpc: '2.0', method: 'notifications/initialized' });
    send(h, { jsonrpc: '2.0', method: 'notifications/anything' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.lines).toHaveLength(0);
    h.input.end();
    await h.server;
  });

  it('未知工具回 UNKNOWN_TOOL', async () => {
    const h = await makeHarness();
    send(h, {
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'im_nope', arguments: {} },
    });
    const res = await nextLine(h);
    expect((res.result as Record<string, unknown>).isError).toBe(true);
    expect(callPayload(res).error).toMatchObject({ code: 'UNKNOWN_TOOL' });
    h.input.end();
    await h.server;
  });

  it('原型链键 constructor 不命中工具，不调 gateway', async () => {
    const h = await makeHarness();
    send(h, {
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: { name: 'constructor', arguments: {} },
    });
    const res = await nextLine(h);
    expect((res.result as Record<string, unknown>).isError).toBe(true);
    expect(callPayload(res).error).toMatchObject({ code: 'UNKNOWN_TOOL' });
    expect(h.gateway.calls).toHaveLength(0);
    h.input.end();
    await h.server;
  });

  it('原型链键 __proto__ 不命中工具，不调 gateway', async () => {
    const h = await makeHarness();
    send(h, {
      jsonrpc: '2.0',
      id: 14,
      method: 'tools/call',
      params: { name: '__proto__', arguments: {} },
    });
    const res = await nextLine(h);
    expect((res.result as Record<string, unknown>).isError).toBe(true);
    expect(callPayload(res).error).toMatchObject({ code: 'UNKNOWN_TOOL' });
    expect(h.gateway.calls).toHaveLength(0);
    h.input.end();
    await h.server;
  });
});
