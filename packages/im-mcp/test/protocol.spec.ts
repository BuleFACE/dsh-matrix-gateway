import { PassThrough } from 'node:stream';

/** B40-G08：im_send 必填的发起人（测试用）。 */
const FROM_MXID = '@demo1:hs';
import { describe, expect, it, vi } from 'vitest';
import {
  GatewayApiError,
  GatewayUnreachableError,
  type GatewayPort,
  type ImSendRequest,
  type ImSendResult,
  type MediaDownloadResult,
  type MediaUploadRequest,
  type MediaUploadResult,
} from '../src/gateway-client.js';
import { runServer, type McpServerOptions } from '../src/mcp.js';

interface RecordedCall {
  readonly op: 'send' | 'upload' | 'download';
  readonly body: Record<string, unknown>;
}

class FakeGateway implements GatewayPort {
  readonly calls: RecordedCall[] = [];
  sendImpl: (input: ImSendRequest) => Promise<ImSendResult> = async (input) => ({
    agentId: 'dsh-pilot',
    type: input.type,
    items: input.to.map((target, index) => ({
      targetMxid: target,
      status: 'sent' as const,
      roomId: '!r:hs',
      eventId: `$e${index}`,
      created: true,
    })),
  });
  uploadImpl: (input: MediaUploadRequest) => Promise<MediaUploadResult> = async (input) => ({
    mxc: 'mxc://hs/abc123',
    sizeBytes: Buffer.from(input.contentBase64, 'base64').byteLength,
    mime: input.mime,
    filename: input.filename,
  });
  downloadImpl: (mxc: string) => Promise<MediaDownloadResult> = async (mxc) => ({
    mxc,
    mime: 'text/plain',
    sizeBytes: 2,
    filename: 'note.txt',
    text: 'hi',
    contentBase64: Buffer.from('hi').toString('base64'),
    truncated: false,
  });

  async sendRich(input: ImSendRequest): Promise<ImSendResult> {
    this.calls.push({
      op: 'send',
      body: {
        agentId: 'dsh-pilot',
        to: [...input.to],
        type: input.type,
        content: input.content,
      },
    });
    return this.sendImpl(input);
  }

  async uploadMedia(input: MediaUploadRequest): Promise<MediaUploadResult> {
    this.calls.push({ op: 'upload', body: { ...input } });
    return this.uploadImpl(input);
  }

  async downloadMedia(mxc: string): Promise<MediaDownloadResult> {
    this.calls.push({ op: 'download', body: { agentId: 'dsh-pilot', mxc } });
    return this.downloadImpl(mxc);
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

async function call(h: Harness, name: string, args: Record<string, unknown>, id = 10) {
  send(h, {
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  return nextLine(h);
}

const CHART_CONTENT = {
  type: 'bar',
  title: '各部门本月工单量',
  unit: '单',
  labels: ['销售部', '研发部'],
  series: [{ name: '工单量', data: [500, 450] }],
};

const FORM_CONTENT = {
  id: 'visit-approval-form',
  title: '来访人员审批登记',
  fields: [{ name: 'owner', label: '负责人', type: 'text', required: true }],
};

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

  it('tools/list 恰为 2 个工具（im_send / im_files），旧 4 名不出现', async () => {
    const h = await makeHarness();
    send(h, { jsonrpc: '2.0', id: 4, method: 'tools/list' });
    const res = await nextLine(h);
    const tools = (res.result as Record<string, unknown>).tools as Array<Record<string, unknown>>;
    expect(tools.map((t) => t.name)).toEqual(['im_send', 'im_files']);
    for (const legacy of ['im_open_dm', 'im_send_message', 'im_notify_batch', 'im_notification_status']) {
      expect(tools.map((t) => t.name)).not.toContain(legacy);
    }
    for (const tool of tools) {
      const schema = tool.inputSchema as Record<string, unknown>;
      expect(schema.additionalProperties).toBe(false);
    }
    h.input.end();
    await h.server;
  });

  it('im_send 入参 schema 不含 roomId / messages / path（房间由网关管）', async () => {
    const h = await makeHarness();
    send(h, { jsonrpc: '2.0', id: 41, method: 'tools/list' });
    const res = await nextLine(h);
    const tools = (res.result as Record<string, unknown>).tools as Array<Record<string, unknown>>;
    const imSendTool = tools.find((t) => t.name === 'im_send')!;
    const schema = imSendTool.inputSchema as {
      properties: Record<string, unknown>;
      required: string[];
    };
    for (const banned of ['roomId', 'room_id', 'messages', 'path', 'filePath', 'target_mxid']) {
      expect(schema.properties).not.toHaveProperty(banned);
    }
    expect(schema.required).toEqual(['to', 'type', 'content', 'fromMxid']);

    const filesTool = tools.find((t) => t.name === 'im_files')!;
    const filesSchema = filesTool.inputSchema as { properties: Record<string, unknown> };
    for (const banned of ['path', 'filePath', 'localPath', 'roomId']) {
      expect(filesSchema.properties).not.toHaveProperty(banned);
    }
    h.input.end();
    await h.server;
  });

  it('im_send type:text 两人：一次调用只打一次网关，to 原样透传，逐人回 event_id', async () => {
    const h = await makeHarness();
    const res = await call(h, 'im_send', {
      fromMxid: FROM_MXID,
      to: ['@demo2:hs', '@demo3:hs'],
      type: 'text',
      content: { text: '明早 9:00 开会' },
    });
    expect((res.result as Record<string, unknown>).isError).toBe(false);
    expect(callPayload(res)).toEqual({
      type: 'text',
      sent: 2,
      failed: 0,
      items: [
        { to: '@demo2:hs', status: 'sent', room_id: '!r:hs', event_id: '$e0' },
        { to: '@demo3:hs', status: 'sent', room_id: '!r:hs', event_id: '$e1' },
      ],
    });
    expect(h.gateway.calls).toHaveLength(1);
    const body = h.gateway.calls[0]!.body;
    expect(body).toMatchObject({ type: 'text', to: ['@demo2:hs', '@demo3:hs'], content: { text: '明早 9:00 开会' } });
    // 身份只来自服务端，不由参数给出；也不传房间号。
    expect(body['agentId']).toBe('dsh-pilot');
    expect(body).not.toHaveProperty('roomId');
    expect(body).not.toHaveProperty('room_id');
    h.input.end();
    await h.server;
  });

  it('im_send type:text 超 20 字 → TEXT_TOO_LONG 且一次网关调用都没有', async () => {
    const h = await makeHarness();
    const res = await call(h, 'im_send', {
      fromMxid: FROM_MXID,
      to: ['@demo2:hs'],
      type: 'text',
      content: { text: '一二三四五六七八九十一二三四五六七八九十一' },
    });
    expect((res.result as Record<string, unknown>).isError).toBe(true);
    expect(callPayload(res).error).toMatchObject({ code: 'TEXT_TOO_LONG' });
    expect(h.gateway.calls).toHaveLength(0);
    h.input.end();
    await h.server;
  });

  it('20 字上限只约束 text：code 正文超 20 字不被拦', async () => {
    const h = await makeHarness();
    const longCode = `console.log('${'x'.repeat(200)}')`;
    const res = await call(h, 'im_send', {
      fromMxid: FROM_MXID,
      to: ['@demo2:hs'],
      type: 'code',
      content: { language: 'js', code: longCode },
    });
    expect((res.result as Record<string, unknown>).isError).toBe(false);
    expect(h.gateway.calls).toHaveLength(1);
    expect(h.gateway.calls[0]!.body).toMatchObject({ type: 'code', content: { language: 'js', code: longCode } });
    h.input.end();
    await h.server;
  });

  it('im_send type:chart / form：content 原样交给网关（格式由网关产出）', async () => {
    const h = await makeHarness();
    const chart = await call(h, 'im_send', { fromMxid: FROM_MXID, to: ['@demo2:hs'], type: 'chart', content: CHART_CONTENT }, 11);
    const form = await call(h, 'im_send', { fromMxid: FROM_MXID, to: ['@demo2:hs'], type: 'form', content: FORM_CONTENT }, 12);
    expect((chart.result as Record<string, unknown>).isError).toBe(false);
    expect((form.result as Record<string, unknown>).isError).toBe(false);
    expect(h.gateway.calls.map((c) => c.body['type'])).toEqual(['chart', 'form']);
    expect(h.gateway.calls[0]!.body['content']).toEqual(CHART_CONTENT);
    expect(h.gateway.calls[1]!.body['content']).toEqual(FORM_CONTENT);
    h.input.end();
    await h.server;
  });

  it('im_send type:file 只吃 mxc；本地路径 / 裸 URL 直接拒且不打网关', async () => {
    const h = await makeHarness();
    for (const [index, mxc] of ['/tmp/a.png', 'http://example.com/a.png', 'mxc://hs/../etc/passwd'].entries()) {
      const res = await call(
        h,
        'im_send',
        { fromMxid: FROM_MXID, to: ['@demo2:hs'], type: 'file', content: { mxc, filename: 'a.png', mime: 'image/png' } },
        20 + index,
      );
      expect((res.result as Record<string, unknown>).isError).toBe(true);
      expect(['MXC_INVALID', 'INVALID_INPUT']).toContain((callPayload(res).error as { code: string }).code);
    }
    expect(h.gateway.calls).toHaveLength(0);

    const ok = await call(
      h,
      'im_send',
      { fromMxid: FROM_MXID, to: ['@demo2:hs'], type: 'file', content: { mxc: 'mxc://hs/abc123', mime: 'image/png' } },
      30,
    );
    expect((ok.result as Record<string, unknown>).isError).toBe(false);
    expect(h.gateway.calls).toHaveLength(1);
    h.input.end();
    await h.server;
  });

  it('im_send 空 to / 超 20 人 / 非 mxid 收件人 → INVALID_INPUT 且不打网关', async () => {
    const h = await makeHarness();
    const cases: Array<Record<string, unknown>> = [
      { fromMxid: FROM_MXID, to: [], type: 'text', content: { text: 'hi' } },
      { fromMxid: FROM_MXID, to: Array.from({ length: 21 }, (_, i) => `@u${i}:hs`), type: 'text', content: { text: 'hi' } },
      { fromMxid: FROM_MXID, to: ['!room:hs'], type: 'text', content: { text: 'hi' } },
      { fromMxid: FROM_MXID, to: ['@u:hs'], type: 'nope', content: { text: 'hi' } },
      { fromMxid: FROM_MXID, to: ['@u:hs'], type: 'text', content: 'hi' },
    ];
    for (const [index, args] of cases.entries()) {
      const res = await call(h, 'im_send', args, 40 + index);
      expect((res.result as Record<string, unknown>).isError).toBe(true);
      expect(callPayload(res).error).toMatchObject({ code: 'INVALID_INPUT' });
    }
    expect(h.gateway.calls).toHaveLength(0);
    h.input.end();
    await h.server;
  });

  it('im_send 部分失败：仍算成功返回，failed 计数与 code 可见', async () => {
    const h = await makeHarness();
    h.gateway.sendImpl = async (input) => ({
      agentId: 'dsh-pilot',
      type: input.type,
      items: [
        { targetMxid: input.to[0]!, status: 'sent', roomId: '!r:hs', eventId: '$e0' },
        { targetMxid: input.to[1]!, status: 'failed', code: 'TARGET_NOT_ALLOWED' },
      ],
    });
    const res = await call(h, 'im_send', { fromMxid: FROM_MXID, to: ['@a:hs', '@b:hs'], type: 'text', content: { text: 'hi' } });
    expect((res.result as Record<string, unknown>).isError).toBe(false);
    expect(callPayload(res)).toMatchObject({
      sent: 1,
      failed: 1,
      items: [
        { to: '@a:hs', status: 'sent', event_id: '$e0' },
        { to: '@b:hs', status: 'failed', code: 'TARGET_NOT_ALLOWED' },
      ],
    });
    h.input.end();
    await h.server;
  });

  it('im_send 全员失败：错误码透传（不再伪造成功）', async () => {
    const h = await makeHarness();
    h.gateway.sendImpl = async (input) => ({
      agentId: 'dsh-pilot',
      type: input.type,
      items: input.to.map((target) => ({
        targetMxid: target,
        status: 'failed' as const,
        code: 'TARGET_NOT_ALLOWED',
      })),
    });
    const res = await call(h, 'im_send', { fromMxid: FROM_MXID, to: ['@a:hs'], type: 'text', content: { text: 'hi' } });
    expect((res.result as Record<string, unknown>).isError).toBe(true);
    expect(callPayload(res).error).toMatchObject({ code: 'TARGET_NOT_ALLOWED' });
    h.input.end();
    await h.server;
  });

  it('im_files download：text/* 回正文，binary 回 base64', async () => {
    const h = await makeHarness();
    const text = await call(h, 'im_files', { direction: 'download', mxc: 'mxc://hs/abc123' });
    expect(callPayload(text)).toEqual({
      direction: 'download',
      kind: 'text',
      mxc: 'mxc://hs/abc123',
      mime: 'text/plain',
      sizeBytes: 2,
      filename: 'note.txt',
      truncated: false,
      text: 'hi',
    });

    h.gateway.downloadImpl = async (mxc) => ({
      mxc,
      mime: 'image/png',
      sizeBytes: 3,
      filename: 'a.png',
      contentBase64: Buffer.from([1, 2, 3]).toString('base64'),
      truncated: false,
    });
    const binary = await call(h, 'im_files', { direction: 'download', mxc: 'mxc://hs/img1' }, 11);
    expect(callPayload(binary)).toMatchObject({
      direction: 'download',
      kind: 'binary',
      contentBase64: Buffer.from([1, 2, 3]).toString('base64'),
    });
    h.input.end();
    await h.server;
  });

  it('im_files download：非 mxc / 穿越路径 → MXC_INVALID 且不打网关', async () => {
    const h = await makeHarness();
    for (const [index, mxc] of ['https://example.com/a.txt', 'mxc://hs/%2e%2e/secret', '/tmp/a'].entries()) {
      const res = await call(h, 'im_files', { direction: 'download', mxc }, 20 + index);
      expect((res.result as Record<string, unknown>).isError).toBe(true);
      expect(callPayload(res).error).toMatchObject({ code: 'MXC_INVALID' });
    }
    expect(h.gateway.calls).toHaveLength(0);
    h.input.end();
    await h.server;
  });

  it('im_files upload：contentText 转 base64 上传，回 mxc 与 sizeBytes', async () => {
    const h = await makeHarness();
    const res = await call(h, 'im_files', {
      direction: 'upload',
      filename: 'note.txt',
      mime: 'text/plain',
      contentText: '你好',
    });
    expect((res.result as Record<string, unknown>).isError).toBe(false);
    expect(callPayload(res)).toEqual({
      direction: 'upload',
      mxc: 'mxc://hs/abc123',
      filename: 'note.txt',
      mime: 'text/plain',
      sizeBytes: 6,
    });
    const body = h.gateway.calls[0]!.body;
    expect(body['contentBase64']).toBe(Buffer.from('你好', 'utf8').toString('base64'));
    h.input.end();
    await h.server;
  });

  it('im_files upload：>1 MiB → TOO_LARGE；带路径文件名 / 双份内容 → INVALID_INPUT；均不打网关', async () => {
    const h = await makeHarness();
    const tooLarge = await call(h, 'im_files', {
      direction: 'upload',
      filename: 'big.bin',
      mime: 'application/octet-stream',
      contentBase64: Buffer.alloc(1024 * 1024 + 1).toString('base64'),
    });
    expect(callPayload(tooLarge).error).toMatchObject({ code: 'TOO_LARGE' });

    const withPath = await call(
      h,
      'im_files',
      { direction: 'upload', filename: '../etc/passwd', mime: 'text/plain', contentText: 'x' },
      11,
    );
    expect(callPayload(withPath).error).toMatchObject({ code: 'INVALID_INPUT' });

    const both = await call(
      h,
      'im_files',
      { direction: 'upload', filename: 'a.txt', contentText: 'x', contentBase64: 'eA==' },
      12,
    );
    expect(callPayload(both).error).toMatchObject({ code: 'INVALID_INPUT' });

    // 极端：base64 字符串本身 ~8 MiB（解码前就该拒，不能先解码）
    const huge = await call(
      h,
      'im_files',
      { direction: 'upload', filename: 'huge.bin', mime: 'application/octet-stream', contentBase64: 'A'.repeat(8 * 1024 * 1024) },
      13,
    );
    expect(callPayload(huge).error).toMatchObject({ code: 'TOO_LARGE' });

    expect(h.gateway.calls).toHaveLength(0);
    h.input.end();
    await h.server;
  });

  it('多传 agent_id / sender 被忽略，网关请求体不含该字段', async () => {
    const h = await makeHarness();
    const res = await call(h, 'im_send', {
      fromMxid: FROM_MXID,
      to: ['@alice:hs'],
      type: 'text',
      content: { text: 'hi' },
      agent_id: 'evil-agent',
      sender: '@evil:hs',
    });
    expect((res.result as Record<string, unknown>).isError).toBe(false);
    const body = h.gateway.calls[0]!.body;
    expect(body['agentId']).toBe('dsh-pilot');
    expect(body).not.toHaveProperty('agent_id');
    expect(body).not.toHaveProperty('sender');
    h.input.end();
    await h.server;
  });

  it('网关 403：isError 且 code 原样透传', async () => {
    const h = await makeHarness();
    h.gateway.sendImpl = async () => {
      throw new GatewayApiError('TARGET_NOT_ALLOWED', 403, 'denied');
    };
    const res = await call(h, 'im_send', { fromMxid: FROM_MXID, to: ['@alice:hs'], type: 'text', content: { text: 'hi' } });
    expect((res.result as Record<string, unknown>).isError).toBe(true);
    expect(callPayload(res).error).toMatchObject({ code: 'TARGET_NOT_ALLOWED' });
    h.input.end();
    await h.server;
  });

  it('网关不可达：code 为 GATEWAY_UNREACHABLE', async () => {
    const h = await makeHarness();
    h.gateway.sendImpl = async () => {
      throw new GatewayUnreachableError(new Error('ECONNREFUSED'));
    };
    const res = await call(h, 'im_send', { fromMxid: FROM_MXID, to: ['@alice:hs'], type: 'text', content: { text: 'hi' } });
    expect((res.result as Record<string, unknown>).isError).toBe(true);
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

  it('旧工具名不再注册：im_send_message / im_open_dm 一律 UNKNOWN_TOOL', async () => {
    const h = await makeHarness();
    for (const [index, name] of [
      'im_open_dm',
      'im_send_message',
      'im_notify_batch',
      'im_notification_status',
    ].entries()) {
      const res = await call(h, name, { target_mxid: '@alice:hs', text: 'hi' }, 60 + index);
      expect((res.result as Record<string, unknown>).isError).toBe(true);
      expect(callPayload(res).error).toMatchObject({ code: 'UNKNOWN_TOOL' });
    }
    expect(h.gateway.calls).toHaveLength(0);
    h.input.end();
    await h.server;
  });

  it('原型链键 constructor / __proto__ 不命中工具，不调 gateway', async () => {
    const h = await makeHarness();
    for (const [index, name] of ['constructor', '__proto__', 'toString'].entries()) {
      const res = await call(h, name, {}, 70 + index);
      expect((res.result as Record<string, unknown>).isError).toBe(true);
      expect(callPayload(res).error).toMatchObject({ code: 'UNKNOWN_TOOL' });
    }
    expect(h.gateway.calls).toHaveLength(0);
    h.input.end();
    await h.server;
  });
});
