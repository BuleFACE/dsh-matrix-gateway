/**
 * MG-09-I8 集成测试：真实假 Synapse（node:http）→ 真实内部 HTTP 端口 →
 * 真实 DM 服务编排 + 内存 store → 真实 im-mcp stdio 子进程（tsx 拉起）。
 *
 * 契约：docs/09-MG-09-IM-DM主动消息壳批次.md §3.2 / §3.4 / §3.5 / §3.6。
 * 不打 mock 分支：建房、复用、发送、拒绝、长度上限、未知 agent 全部走真链路。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createInternalServer } from '../src/internal-http.js';
import { createDmService } from '../src/dm-service.js';
import { createDmRoomPrimitives } from '../src/dm-room.js';
import { createMatrixMediaTransport } from '../src/files.js';
import { createImSendService } from '../src/im-send.js';
import { createOutreachBatchService } from '../src/outreach-batch.js';
import { MatrixSender } from '../src/matrix.js';
import { createMemoryStore, type Store } from '../src/store.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../');
const TSX_BIN = join(REPO_ROOT, 'node_modules/.bin/tsx');
const MCP_MAIN = join(REPO_ROOT, 'packages/im-mcp/src/main.ts');

const AS_TOKEN = 'as-token-test-0123456789abcdef';
const GW_TOKEN = 'internal-token-test-0123456789';
const SERVER_NAME = 'hs';
const AGENT_ID = 'dsh-pilot';
const AGENT_MXID = `@${AGENT_ID}:${SERVER_NAME}`;
const TARGET = '@alice:hs';
/** B40-G08：发起人（与收件人分离）——它的 DM 由 harness seed，用于 fromMxid 校验。 */
const FROM_TARGET = '@sender:hs';
const TARGET2 = '@bob:hs';
const DENY_TARGET = '@mallory:hs';
const RPC_TIMEOUT_MS = 30_000;

interface FakeHsRecord {
  readonly method: string;
  readonly path: string;
  readonly userId: string;
  readonly authOk: boolean;
  readonly body: unknown;
}

interface FakeHs {
  readonly server: Server;
  readonly records: FakeHsRecord[];
  close(): Promise<void>;
}

function startFakeHs(): FakeHs {
  const records: FakeHsRecord[] = [];
  let roomSeq = 0;
  let eventSeq = 0;

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    let raw = '';
    req.on('data', (chunk: Buffer) => {
      raw += chunk.toString('utf8');
    });
    req.on('end', () => {
      let body: unknown = null;
      if (raw) {
        try {
          body = JSON.parse(raw) as unknown;
        } catch {
          body = raw;
        }
      }
      const userId = url.searchParams.get('user_id') ?? '';
      const auth = req.headers['authorization'] ?? '';
      const authOk = auth === `Bearer ${AS_TOKEN}`;
      records.push({ method: req.method ?? '', path: url.pathname, userId, authOk, body });

      const json = (status: number, payload: unknown): void => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };

      if (req.method === 'POST' && url.pathname === '/_matrix/client/v3/createRoom') {
        roomSeq += 1;
        json(200, { room_id: `!dm${roomSeq}:${SERVER_NAME}` });
        return;
      }
      if (req.method === 'POST' && /^\/_matrix\/client\/v3\/rooms\/[^/]+\/invite$/.test(url.pathname)) {
        json(200, {});
        return;
      }
      if (req.method === 'PUT' && /^\/_matrix\/client\/v3\/rooms\/[^/]+\/send\/m\.room\.message\/[^/]+$/.test(url.pathname)) {
        eventSeq += 1;
        json(200, { event_id: `$ev${eventSeq}:${SERVER_NAME}` });
        return;
      }
      json(404, { error: 'unexpected route' });
    });
  });

  return {
    server,
    records,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as AddressInfo).port);
    });
    server.on('error', reject);
  });
}

interface RpcResponse {
  readonly id: number;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
}

class McpClient {
  private readonly proc: ChildProcess;
  private readonly pending = new Map<number, (msg: RpcResponse) => void>();
  private nextId = 0;
  private buffer = '';
  readonly stderr: string[] = [];

  constructor(proc: ChildProcess) {
    this.proc = proc;
    const stdout = proc.stdout;
    const stderr = proc.stderr;
    if (stdout) {
      stdout.setEncoding('utf8');
      stdout.on('data', (chunk: string) => {
        this.buffer += chunk;
        let idx: number;
        while ((idx = this.buffer.indexOf('\n')) >= 0) {
          const line = this.buffer.slice(0, idx);
          this.buffer = this.buffer.slice(idx + 1);
          if (line.trim() !== '') this.handleLine(line);
        }
      });
    }
    if (stderr) {
      stderr.setEncoding('utf8');
      stderr.on('data', (chunk: string) => this.stderr.push(chunk));
    }
    proc.on('exit', () => {
      for (const [, resolve] of this.pending) {
        resolve({ id: -1, error: { code: -1, message: 'mcp process exited' } });
      }
      this.pending.clear();
    });
  }

  private handleLine(line: string): void {
    let msg: RpcResponse;
    try {
      msg = JSON.parse(line) as RpcResponse;
    } catch {
      return;
    }
    const resolve = this.pending.get(Number(msg.id));
    if (resolve) {
      this.pending.delete(Number(msg.id));
      resolve(msg);
    }
  }

  async request(method: string, params?: unknown): Promise<unknown> {
    const id = (this.nextId += 1);
    this.proc.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params: params ?? {} })}\n`);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`rpc ${method} 超时（${RPC_TIMEOUT_MS}ms）`));
      }, RPC_TIMEOUT_MS);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        if (msg.error) reject(new Error(`${msg.error.code} ${msg.error.message}`));
        else resolve(msg.result);
      });
    });
  }

  notify(method: string, params?: unknown): void {
    this.proc.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', method, params: params ?? {} })}\n`);
  }

  async initialize(): Promise<void> {
    await this.request('initialize', { protocolVersion: '2024-11-05' });
    this.notify('notifications/initialized');
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ isError: boolean; payload: Record<string, unknown> }> {
    const result = (await this.request('tools/call', { name, arguments: args })) as {
      isError?: boolean;
      content?: Array<{ type: string; text: string }>;
    };
    const text = result.content?.[0]?.text ?? '{}';
    return { isError: result.isError === true, payload: JSON.parse(text) as Record<string, unknown> };
  }

  kill(): void {
    try {
      this.proc.stdin?.end();
    } catch {
      // 进程已退出
    }
    this.proc.kill('SIGTERM');
  }
}

function spawnMcp(agentId: string, internalUrl: string): McpClient {
  const proc = spawn(TSX_BIN, [MCP_MAIN], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      AGENT_ID: agentId,
      GW_INTERNAL_TOKEN: GW_TOKEN,
      GW_INTERNAL_URL: internalUrl,
      IM_MCP_MAX_CHARS: '4000',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return new McpClient(proc);
}

// ---- 装配句柄（beforeAll 填充）----
let hs: FakeHs;
let store: Store;
let internalUrl = '';
let internalCalls = 0;
let pilot: McpClient;
let internalServer: Server;
let internalClose: () => Promise<void>;

beforeAll(async () => {
  // 假 Synapse
  const rawHs = startFakeHs();
  const hsPort = await listen(rawHs.server);
  const hsUrl = `http://127.0.0.1:${hsPort}`;
  hs = {
    server: rawHs.server,
    records: rawHs.records,
    close: rawHs.close,
  };

  // 内存 store + 房间原语 + 发送器 + DM 编排
  store = createMemoryStore();
  // B40-G08：seed 发起人的 DM——fromMxid 校验要求「已知对话者」，而本节只测出站，
  // 没有入站来登记，故显式预置；收件人（TARGET）保持未 seed，建房路径照旧被覆盖。
  await store.putDmRoom({ agentId: AGENT_ID, targetMxid: FROM_TARGET, roomId: '!sender-dm:hs' });
  const rooms = createDmRoomPrimitives({
    homeserverUrl: hsUrl,
    asToken: AS_TOKEN,
    serverName: SERVER_NAME,
  });
  const sender = new MatrixSender({
    baseUrl: hsUrl,
    asToken: AS_TOKEN,
    serverName: SERVER_NAME,
    senderLocalpart: AGENT_ID,
  });
  const service = createDmService({
    store,
    rooms,
    sender,
    allowlist: [TARGET, TARGET2],
    serverName: SERVER_NAME,
    agents: [{ id: AGENT_ID, localpart: AGENT_ID }],
  });
  // B40-G06：im_send 走的富消息服务（房间仍由 dm.ensureDm 解析）。
  // B40-G08：fromMxid 校验与 outreach batch 落库依赖它；缺省时 im-send 会 fail-closed（一律 FROM_NOT_ALLOWED）。
  const outreach = createOutreachBatchService({ store });
  const imSend = createImSendService({
    dm: service,
    outreach,
    sender,
    media: createMatrixMediaTransport({
      baseUrl: hsUrl,
      asToken: AS_TOKEN,
      serverName: SERVER_NAME,
      senderLocalpart: AGENT_ID,
    }),
    agents: [{ id: AGENT_ID, localpart: AGENT_ID }],
    serverName: SERVER_NAME,
    maxChars: 4000,
    log: () => {},
  });

  // 真实内部 HTTP 端口
  const internal = createInternalServer({
    host: '127.0.0.1',
    port: 0,
    token: GW_TOKEN,
    handlers: {
      ensureDm: async (input) => {
        internalCalls += 1;
        return service.ensureDm(input);
      },
      sendMessage: async (input) => {
        internalCalls += 1;
        return service.sendMessage(input);
      },
      sendRich: async (input) => {
        internalCalls += 1;
        return imSend.send(input);
      },
      mediaUpload: async (input) => imSend.upload(input),
      mediaDownload: async (input) => imSend.download(input),
    },
  });
  internalServer = internal.server;
  internalClose = internal.close;
  const internalPort = await listen(internalServer);
  internalUrl = `http://127.0.0.1:${internalPort}`;

  // 真实 MCP 子进程
  pilot = spawnMcp(AGENT_ID, internalUrl);
  await pilot.initialize();
}, RPC_TIMEOUT_MS);

afterAll(async () => {
  pilot.kill();
  await internalClose();
  await hs.close();
});

function createRoomRecords(): FakeHsRecord[] {
  return hs.records.filter(
    (r) => r.method === 'POST' && r.path === '/_matrix/client/v3/createRoom',
  );
}

function sendRecords(): FakeHsRecord[] {
  return hs.records.filter(
    (r) => r.method === 'PUT' && r.path.includes('/send/m.room.message/'),
  );
}

describe('MG-09 IM DM 回环联调（真 Synapse 替身 + 真内部端口 + 真 MCP 子进程）', () => {
  it(
    'tools/list 恰为 im_send / im_files（B40-G06 两工具面），且 inputSchema additionalProperties:false',
    async () => {
      const result = (await pilot.request('tools/list')) as {
        tools: Array<{ name: string; inputSchema: { additionalProperties: boolean } }>;
      };
      expect(result.tools.map((t) => t.name)).toEqual(['im_send', 'im_files']);
      for (const legacy of ['im_open_dm', 'im_send_message', 'im_notify_batch', 'im_notification_status']) {
        expect(result.tools.map((t) => t.name)).not.toContain(legacy);
      }
      for (const tool of result.tools) {
        expect(tool.inputSchema.additionalProperties).toBe(false);
      }
    },
    { timeout: 30_000 },
  );

  it(
    '首次 im_send → 网关内部 ensureDm 建房，返回非空 room_id / event_id；createRoom 入参符合契约',
    async () => {
      const before = createRoomRecords().length;
      const { isError, payload } = await pilot.callTool('im_send', {
        fromMxid: FROM_TARGET,
        to: [TARGET],
        type: 'text',
        content: { text: 'hi' },
      });
      expect(isError).toBe(false);
      const items = payload.items as Array<Record<string, unknown>>;
      expect(items).toHaveLength(1);
      expect(typeof items[0]![ 'room_id' ] === 'string' && String(items[0]!['room_id']).length > 0).toBe(true);
      expect(typeof items[0]!['event_id'] === 'string').toBe(true);

      const fresh = createRoomRecords().slice(before);
      expect(fresh).toHaveLength(1);
      const body = fresh[0]?.body as Record<string, unknown>;
      expect(body['is_direct']).toBe(true);
      expect(body['invite']).toEqual([TARGET]);
      expect(body['preset']).toBe('trusted_private_chat');

      // 每次上游调用都带 agent 虚拟用户 user_id 与 AS Bearer 令牌
      for (const record of hs.records) {
        expect(record.userId).toBe(AGENT_MXID);
        expect(record.authOk).toBe(true);
      }
    },
    { timeout: 30_000 },
  );

  it(
    '第二次 im_send → 复用同一 room_id，createRoom 请求数仍为 1',
    async () => {
      const existing = await store.getDmRoom(AGENT_ID, TARGET);
      expect(existing).not.toBeNull();
      const { isError, payload } = await pilot.callTool('im_send', {
        fromMxid: FROM_TARGET,
        to: [TARGET],
        type: 'text',
        content: { text: 'hi again' },
      });
      expect(isError).toBe(false);
      const items = payload.items as Array<Record<string, unknown>>;
      expect(items[0]!['room_id']).toBe(existing?.roomId);
      expect(createRoomRecords()).toHaveLength(1);
    },
    { timeout: 30_000 },
  );

  it(
    'im_send type:text → Matrix content 是 m.text 原文；发送身份是 @dsh-pilot:hs（不是 alice、不是 dsh-gateway）',
    async () => {
      const before = sendRecords().length;
      const text = 'hello from dsh-pilot';
      const { isError, payload } = await pilot.callTool('im_send', {
        fromMxid: FROM_TARGET,
        to: [TARGET],
        type: 'text',
        content: { text },
      });
      expect(isError).toBe(false);
      const items = payload.items as Array<Record<string, unknown>>;
      expect(typeof items[0]!['event_id'] === 'string' && String(items[0]!['event_id']).length > 0).toBe(true);

      const sends = sendRecords().slice(before);
      expect(sends).toHaveLength(1);
      expect(sends[0]?.userId).toBe(AGENT_MXID);
      expect(sends[0]?.authOk).toBe(true);
      expect(sends[0]?.body).toEqual({ msgtype: 'm.text', body: text });
    },
    { timeout: 30_000 },
  );

  it(
    '非白名单 @mallory:hs → isError:true、code TARGET_NOT_ALLOWED，createRoom 计数不变',
    async () => {
      const before = createRoomRecords().length;
      const { isError, payload } = await pilot.callTool('im_send', {
        fromMxid: FROM_TARGET,
        to: [DENY_TARGET],
        type: 'text',
        content: { text: 'hi' },
      });
      expect(isError).toBe(true);
      expect((payload.error as Record<string, unknown>).code).toBe('TARGET_NOT_ALLOWED');
      expect(createRoomRecords()).toHaveLength(before);
    },
    { timeout: 30_000 },
  );

  it(
    'text 超 20 字 → isError:true、code TEXT_TOO_LONG，内部端口没有收到任何请求（一条都不发）',
    async () => {
      const beforeInternalCalls = internalCalls;
      const { isError, payload } = await pilot.callTool('im_send', {
        fromMxid: FROM_TARGET,
        to: [TARGET],
        type: 'text',
        content: { text: 'a'.repeat(21) },
      });
      expect(isError).toBe(true);
      expect((payload.error as Record<string, unknown>).code).toBe('TEXT_TOO_LONG');
      expect(internalCalls).toBe(beforeInternalCalls);
    },
    { timeout: 30_000 },
  );

  it(
    '另起 AGENT_ID=dsh-ghost 的 MCP 子进程 → UNKNOWN_AGENT（身份只认服务端配置）',
    async () => {
      const ghost = spawnMcp('dsh-ghost', internalUrl);
      try {
        await ghost.initialize();
        const { isError, payload } = await ghost.callTool('im_send', {
          fromMxid: FROM_TARGET,
          to: [TARGET],
          type: 'text',
          content: { text: 'hi' },
        });
        expect(isError).toBe(true);
        expect((payload.error as Record<string, unknown>).code).toBe('UNKNOWN_AGENT');
      } finally {
        ghost.kill();
      }
    },
    { timeout: 30_000 },
  );

  it(
    'im_send type:form → 真实 Matrix content 是 m.text，body 以 ```lt-form 代码块开头',
    async () => {
      const before = sendRecords().length;
      const form = {
        id: 'visit-approval-form',
        title: '来访人员审批登记',
        description: '请填写',
        fields: [
          { name: 'owner', label: '负责人', type: 'text', required: true },
          { name: 'department', label: '部门', type: 'select', options: ['销售部', '研发部'], required: true },
        ],
      };
      const { isError } = await pilot.callTool('im_send', { fromMxid: FROM_TARGET, to: [TARGET], type: 'form', content: form });
      expect(isError).toBe(false);

      const sends = sendRecords().slice(before);
      expect(sends).toHaveLength(1);
      const body = sends[0]?.body as { msgtype: string; body: string };
      expect(body.msgtype).toBe('m.text');
      expect(body.body.startsWith('```lt-form\n')).toBe(true);
      expect(body.body.endsWith('\n```')).toBe(true);
      const payload = JSON.parse(body.body.slice('```lt-form\n'.length, -'\n```'.length)) as Record<string, unknown>;
      expect(payload['id']).toBe('visit-approval-form');
      expect(payload['fields']).toHaveLength(2);
    },
    { timeout: 30_000 },
  );

  it(
    'im_send type:chart → m.text，body 以 ```lt-chart 开头且 JSON 可回解',
    async () => {
      const before = sendRecords().length;
      const chart = {
        type: 'bar',
        title: '各部门本月工单量',
        unit: '单',
        labels: ['销售部', '研发部'],
        series: [{ name: '工单量', data: [500, 450] }],
      };
      const { isError } = await pilot.callTool('im_send', { fromMxid: FROM_TARGET, to: [TARGET], type: 'chart', content: chart });
      expect(isError).toBe(false);

      const body = sendRecords().slice(before)[0]?.body as { msgtype: string; body: string };
      expect(body.msgtype).toBe('m.text');
      expect(body.body.startsWith('```lt-chart\n')).toBe(true);
      const payload = JSON.parse(body.body.slice('```lt-chart\n'.length, -'\n```'.length)) as Record<string, unknown>;
      expect(payload).toEqual(chart);
    },
    { timeout: 30_000 },
  );

  it(
    'im_send type:code → m.text，body 是 ```<language> 代码块；html → format + formatted_body',
    async () => {
      const before = sendRecords().length;
      const code = await pilot.callTool('im_send', {
        fromMxid: FROM_TARGET,
        to: [TARGET],
        type: 'code',
        content: { language: 'ts', code: 'const a = 1;' },
      });
      expect(code.isError).toBe(false);
      const html = await pilot.callTool('im_send', {
        fromMxid: FROM_TARGET,
        to: [TARGET],
        type: 'html',
        content: { html: '<b>你好</b>' },
      });
      expect(html.isError).toBe(false);

      const sends = sendRecords().slice(before);
      expect(sends).toHaveLength(2);
      expect(sends[0]?.body).toEqual({ msgtype: 'm.text', body: '```ts\nconst a = 1;\n```' });
      expect(sends[1]?.body).toEqual({
        msgtype: 'm.text',
        body: '你好',
        format: 'org.matrix.custom.html',
        formatted_body: '<b>你好</b>',
      });
    },
    { timeout: 30_000 },
  );

  it(
    'im_send type:file（mxc → image/png）→ 真实 content 是 m.image，url 为 mxc://，info 齐',
    async () => {
      const before = sendRecords().length;
      const { isError } = await pilot.callTool('im_send', {
        fromMxid: FROM_TARGET,
        to: [TARGET],
        type: 'file',
        content: { mxc: 'mxc://hs/AbC123', filename: 'a.png', mime: 'image/png', sizeBytes: 2048 },
      });
      expect(isError).toBe(false);

      const body = sendRecords().slice(before)[0]?.body as Record<string, unknown>;
      expect(body).toEqual({
        msgtype: 'm.image',
        body: 'a.png',
        filename: 'a.png',
        url: 'mxc://hs/AbC123',
        info: { mimetype: 'image/png', size: 2048 },
      });
    },
    { timeout: 30_000 },
  );

  it(
    'im_send 一次调用 to 两人 → 各 ensureDm 复用后各发 1 条（两次 true 聊天式连发）',
    async () => {
      const before = sendRecords().length;
      const { isError, payload } = await pilot.callTool('im_send', {
        fromMxid: FROM_TARGET,
        to: [TARGET, TARGET2],
        type: 'text',
        content: { text: '明天三点开会' },
      });
      expect(isError).toBe(false);
      const items = payload.items as Array<Record<string, unknown>>;
      expect(items).toHaveLength(2);
      expect(new Set(items.map((item) => item['room_id'])).size).toBe(2);
      const sends = sendRecords().slice(before);
      expect(sends).toHaveLength(2);
      for (const record of sends) expect(record.userId).toBe(AGENT_MXID);
    },
    { timeout: 30_000 },
  );
});
