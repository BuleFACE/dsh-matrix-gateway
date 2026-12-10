#!/usr/bin/env node
/**
 * MG-09-I8 IM DM 回环联调 / 真机演示（契约 docs/09-MG-09-IM-DM主动消息壳批次.md §3.2/3.4/3.5/3.6/§7）。
 *
 * 两档模式：
 *   --mode=loopback  本进程起假 Synapse + 内部端口 + 真实 im-mcp stdio 子进程，跑全部回环断言（B 档）。
 *   --mode=real      只走环境变量对接已部署网关；本机不做任何猜测、不提供默认值顶替（C 档，需真机）。
 *
 * 网络前提：本机（云沙箱）到测试机 192.168.66.10:22 不通、无 docker；
 *           loopback 只是回环联调，不能当作真机验收。real 档需在测试机或能访问它的机器上执行。
 *
 * real 档必填环境变量（缺失逐个列出后 exit 2，不用默认值顶替）：
 *   GW_INTERNAL_URL / GW_INTERNAL_TOKEN / AGENT_ID / IM_DM_TARGET / IM_DM_DENY_TARGET
 * real 档选填：
 *   MATRIX_HS_URL + MATRIX_AS_TOKEN  给了就额外取证 joined_members 与最近消息
 *   MATRIX_SERVER_NAME               缺省取 MATRIX_HS_URL 的 host
 *   GW_PG_URL                        给了且本机有 psql 就打 dm_room_map 与近 5 条 audit_log
 *   IM_DM_MESSAGE                    演示消息正文（缺省固定文案）
 *
 * 退出码：0 全部 PASS；1 任一断言失败；2 缺必填变量 / 参数非法。
 */
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createInternalServer } from '../packages/gateway/src/internal-http.ts';
import { createDmService } from '../packages/gateway/src/dm-service.ts';
import { createDmRoomPrimitives } from '../packages/gateway/src/dm-room.ts';
import { MatrixSender } from '../packages/gateway/src/matrix.ts';
import { createMemoryStore } from '../packages/gateway/src/store.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..');
const TSX_BIN = join(REPO_ROOT, 'node_modules/.bin/tsx');
const MCP_MAIN = join(REPO_ROOT, 'packages/im-mcp/src/main.ts');

// ---- loopback 固定凭据（仅回环用，不进任何部署配置）----
const LB_AS_TOKEN = 'as-token-test-0123456789abcdef';
const LB_GW_TOKEN = 'internal-token-test-0123456789';
const LB_SERVER = 'hs';
const LB_AGENT_ID = 'dsh-pilot';
const LB_AGENT_MXID = `@${LB_AGENT_ID}:${LB_SERVER}`;
const LB_TARGET = '@alice:hs';
const LB_DENY = '@mallory:hs';
const RPC_TIMEOUT_MS = 30_000;

const results = [];

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function parseArgs(argv) {
  const opts = { mode: null, help: false };
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg.startsWith('--mode=')) opts.mode = arg.slice('--mode='.length);
    else throw new Error(`未知参数：${arg}（支持 --mode=loopback|real、--help）`);
  }
  return opts;
}

function printUsage() {
  console.log(`用法：
  bash scripts/im-dm-demo.sh --mode=loopback   # 回环联调：假 Synapse + 内部端口 + MCP 子进程
  bash scripts/im-dm-demo.sh --mode=real      # 真机：对接已部署网关（必填环境变量见脚本头注释）
  bash scripts/im-dm-demo.sh --help`);
}

// ---- 极简行分隔 JSON-RPC 2.0 stdio 客户端 ----
class McpClient {
  constructor(proc) {
    this.proc = proc;
    this.pending = new Map();
    this.nextId = 0;
    this.buffer = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      this.buffer += chunk;
      let idx;
      while ((idx = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, idx);
        this.buffer = this.buffer.slice(idx + 1);
        if (line.trim() !== '') this.handleLine(line);
      }
    });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => process.stderr.write(`[im-mcp stderr] ${chunk}`));
    proc.on('exit', () => {
      for (const [, resolve] of this.pending) {
        resolve({ id: -1, error: { code: -1, message: 'mcp process exited' } });
      }
      this.pending.clear();
    });
  }

  handleLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const resolve = this.pending.get(Number(msg.id));
    if (resolve) {
      this.pending.delete(Number(msg.id));
      resolve(msg);
    }
  }

  request(method, params) {
    const id = (this.nextId += 1);
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params: params ?? {} })}\n`);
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

  notify(method, params) {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params: params ?? {} })}\n`);
  }

  async initialize() {
    await this.request('initialize', { protocolVersion: '2024-11-05' });
    this.notify('notifications/initialized');
  }

  async callTool(name, args) {
    const result = (await this.request('tools/call', { name, arguments: args })) ?? {};
    const text = result.content?.[0]?.text ?? '{}';
    return { isError: result.isError === true, payload: JSON.parse(text) };
  }

  kill() {
    try {
      this.proc.stdin.end();
    } catch {
      // 进程已退出
    }
    this.proc.kill('SIGTERM');
  }
}

function spawnMcp(agentId, internalUrl, token, extraEnv = {}) {
  const proc = spawn(TSX_BIN, [MCP_MAIN], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      AGENT_ID: agentId,
      GW_INTERNAL_TOKEN: token,
      GW_INTERNAL_URL: internalUrl,
      IM_MCP_MAX_CHARS: '4000',
      ...extraEnv,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return new McpClient(proc);
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    server.on('error', reject);
  });
}

async function scenario(title, fn) {
  console.log(`=== ${title}`);
  try {
    await fn();
    console.log('PASS');
    results.push({ ok: true });
  } catch (err) {
    console.log(`FAIL: ${err instanceof Error ? err.message : String(err)}`);
    results.push({ ok: false });
  }
}

// ---- 假 Synapse：记录每次上游调用的 user_id / Bearer / body ----
function startFakeHs() {
  const records = [];
  let roomSeq = 0;
  let eventSeq = 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk.toString('utf8');
    });
    req.on('end', () => {
      let body = null;
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          body = raw;
        }
      }
      const userId = url.searchParams.get('user_id') ?? '';
      const auth = req.headers['authorization'] ?? '';
      records.push({ method: req.method ?? '', path: url.pathname, userId, authOk: auth === `Bearer ${LB_AS_TOKEN}`, body });

      const json = (status, payload) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.method === 'POST' && url.pathname === '/_matrix/client/v3/createRoom') {
        roomSeq += 1;
        json(200, { room_id: `!dm${roomSeq}:${LB_SERVER}` });
        return;
      }
      if (req.method === 'POST' && /^\/_matrix\/client\/v3\/rooms\/[^/]+\/invite$/.test(url.pathname)) {
        json(200, {});
        return;
      }
      if (req.method === 'PUT' && /^\/_matrix\/client\/v3\/rooms\/[^/]+\/send\/m\.room\.message\/[^/]+$/.test(url.pathname)) {
        eventSeq += 1;
        json(200, { event_id: `$ev${eventSeq}:${LB_SERVER}` });
        return;
      }
      json(404, { error: 'unexpected route' });
    });
  });
  return {
    server,
    records,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

async function runLoopback() {
  const hs = startFakeHs();
  const hsPort = await listen(hs.server);
  const hsUrl = `http://127.0.0.1:${hsPort}`;

  const store = createMemoryStore();
  const rooms = createDmRoomPrimitives({ homeserverUrl: hsUrl, asToken: LB_AS_TOKEN, serverName: LB_SERVER });
  const sender = new MatrixSender({
    baseUrl: hsUrl,
    asToken: LB_AS_TOKEN,
    serverName: LB_SERVER,
    senderLocalpart: LB_AGENT_ID,
  });
  const service = createDmService({
    store,
    rooms,
    sender,
    allowlist: [LB_TARGET],
    serverName: LB_SERVER,
    agents: [{ id: LB_AGENT_ID, localpart: LB_AGENT_ID }],
  });

  let internalCalls = 0;
  const internal = createInternalServer({
    host: '127.0.0.1',
    port: 0,
    token: LB_GW_TOKEN,
    handlers: {
      ensureDm: async (input) => {
        internalCalls += 1;
        return service.ensureDm(input);
      },
      sendMessage: async (input) => {
        internalCalls += 1;
        return service.sendMessage(input);
      },
    },
  });
  const internalPort = await listen(internal.server);
  const internalUrl = `http://127.0.0.1:${internalPort}`;

  const mcp = spawnMcp(LB_AGENT_ID, internalUrl, LB_GW_TOKEN);
  await mcp.initialize();

  const createRoomRecords = () =>
    hs.records.filter((r) => r.method === 'POST' && r.path === '/_matrix/client/v3/createRoom');
  const sendRecords = () =>
    hs.records.filter((r) => r.method === 'PUT' && r.path.includes('/send/m.room.message/'));

  try {
    await scenario('场景 1：tools/list 仅两个工具，additionalProperties:false', async () => {
      const result = (await mcp.request('tools/list')) ?? {};
      const names = (result.tools ?? []).map((t) => t.name);
      assert(JSON.stringify(names) === JSON.stringify(['im_open_dm', 'im_send_message']), `工具列表不符：${names.join(',')}`);
      for (const tool of result.tools ?? []) {
        assert(tool.inputSchema?.additionalProperties === false, `${tool.name} inputSchema 未封 additionalProperties`);
      }
    });

    await scenario('场景 2：首次 im_open_dm → created:true，createRoom 入参符合契约', async () => {
      const before = createRoomRecords().length;
      const { isError, payload } = await mcp.callTool('im_open_dm', { target_mxid: LB_TARGET });
      assert(!isError, `调用失败：${JSON.stringify(payload)}`);
      assert(payload.created === true, `created 应为 true：${payload.created}`);
      assert(typeof payload.room_id === 'string' && payload.room_id.length > 0, 'room_id 为空');
      const fresh = createRoomRecords().slice(before);
      assert(fresh.length === 1, `createRoom 请求数 ${fresh.length}`);
      const body = fresh[0]?.body ?? {};
      assert(body.is_direct === true, `is_direct 不符：${JSON.stringify(body)}`);
      assert(JSON.stringify(body.invite) === JSON.stringify([LB_TARGET]), `invite 不符：${JSON.stringify(body.invite)}`);
      assert(body.preset === 'trusted_private_chat', `preset 不符：${body.preset}`);
      for (const record of hs.records) {
        assert(record.userId === LB_AGENT_MXID, `user_id 不符：${record.userId}`);
        assert(record.authOk, `Bearer 令牌不符：${record.path}`);
      }
    });

    await scenario('场景 3：第二次 im_open_dm → created:false、同一 room_id，不重复建房', async () => {
      const existing = await store.getDmRoom(LB_AGENT_ID, LB_TARGET);
      assert(existing, '内存 store 尚无 DM 映射');
      const { isError, payload } = await mcp.callTool('im_open_dm', { target_mxid: LB_TARGET });
      assert(!isError, `调用失败：${JSON.stringify(payload)}`);
      assert(payload.created === false, `created 应为 false：${payload.created}`);
      assert(payload.room_id === existing.roomId, `room_id 不一致：${payload.room_id} != ${existing.roomId}`);
      assert(createRoomRecords().length === 1, `createRoom 计数应为 1，实际 ${createRoomRecords().length}`);
    });

    const demoBody = 'MG-09 回环联调：你好，这是一条 DM 主动消息。';
    await scenario('场景 4：im_send_message → event_id / text_length 正确，发送身份为 agent 虚拟用户', async () => {
      const { isError, payload } = await mcp.callTool('im_send_message', { target_mxid: LB_TARGET, text: demoBody });
      assert(!isError, `调用失败：${JSON.stringify(payload)}`);
      assert(typeof payload.event_id === 'string' && payload.event_id.length > 0, 'event_id 为空');
      assert(payload.text_length === [...demoBody].length, `text_length 应为 ${[...demoBody].length}，实际 ${payload.text_length}`);
      const sends = sendRecords();
      assert(sends.length === 1, `send 请求数 ${sends.length}`);
      assert(sends[0]?.userId === LB_AGENT_MXID, `发送身份应为 ${LB_AGENT_MXID}，实际 ${sends[0]?.userId}`);
      assert(sends[0]?.authOk, 'Bearer 令牌不符');
    });

    await scenario('场景 5：非白名单 → TARGET_NOT_ALLOWED，不建房', async () => {
      const before = createRoomRecords().length;
      const { isError, payload } = await mcp.callTool('im_open_dm', { target_mxid: LB_DENY });
      assert(isError, '应返回 isError:true');
      assert(payload.error?.code === 'TARGET_NOT_ALLOWED', `code 应为 TARGET_NOT_ALLOWED：${payload.error?.code}`);
      assert(createRoomRecords().length === before, '拒绝路径触发了建房');
    });

    await scenario('场景 6：4001 字符 → TEXT_TOO_LONG，内部端口无请求', async () => {
      const beforeCalls = internalCalls;
      const { isError, payload } = await mcp.callTool('im_send_message', {
        target_mxid: LB_TARGET,
        text: 'a'.repeat(4001),
      });
      assert(isError, '应返回 isError:true');
      assert(payload.error?.code === 'TEXT_TOO_LONG', `code 应为 TEXT_TOO_LONG：${payload.error?.code}`);
      assert(internalCalls === beforeCalls, `超长正文到达了内部端口（${beforeCalls} → ${internalCalls}）`);
    });

    await scenario('场景 7：内存 store 仅一行映射；审计三类齐全且 proactive detail 不含正文', async () => {
      const rooms = await store.listDmRooms();
      assert(rooms.length === 1, `dm_room_map 应为 1 行，实际 ${rooms.length}`);
      const audit = await store.listAudit();
      const actions = audit.map((a) => a.action);
      for (const required of ['im.dm.ensure', 'im.dm.proactive', 'im.dm.denied']) {
        assert(actions.includes(required), `审计缺 ${required}`);
      }
      const proactive = audit.find((a) => a.action === 'im.dm.proactive');
      assert(proactive, '缺 im.dm.proactive 审计');
      assert(!JSON.stringify(proactive.detail).includes(demoBody), 'proactive detail 泄漏了消息正文');
    });
  } finally {
    mcp.kill();
    await internal.close();
    await hs.close();
  }
}

async function fetchJson(url, token) {
  const res = await fetch(url, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status} ${text.slice(0, 160)}`);
  return text ? JSON.parse(text) : {};
}

async function runReal() {
  const required = ['GW_INTERNAL_URL', 'GW_INTERNAL_TOKEN', 'AGENT_ID', 'IM_DM_TARGET', 'IM_DM_DENY_TARGET'];
  const missing = required.filter((k) => !(process.env[k] ?? '').trim());
  if (missing.length > 0) {
    console.error('缺少必填环境变量（real 档不提供默认值顶替）：');
    for (const key of missing) console.error(`  - ${key}`);
    console.error('提示：回环联调用 --mode=loopback，无需这些变量。');
    process.exit(2);
  }

  const internalUrl = process.env.GW_INTERNAL_URL.trim();
  const token = process.env.GW_INTERNAL_TOKEN.trim();
  const agentId = process.env.AGENT_ID.trim();
  const target = process.env.IM_DM_TARGET.trim();
  const denyTarget = process.env.IM_DM_DENY_TARGET.trim();
  const hsUrl = (process.env.MATRIX_HS_URL ?? '').trim();
  const asToken = (process.env.MATRIX_AS_TOKEN ?? '').trim();
  const demoBody = (process.env.IM_DM_MESSAGE ?? 'MG-09 真机演示：你好，这是一条 DM 主动消息。').trim();

  const mcp = spawnMcp(agentId, internalUrl, token);
  let roomId = '';
  try {
    await mcp.initialize();

    await scenario('场景 1：im_open_dm（白名单目标）', async () => {
      const { isError, payload } = await mcp.callTool('im_open_dm', { target_mxid: target });
      assert(!isError, `调用失败：${JSON.stringify(payload)}`);
      assert(typeof payload.room_id === 'string' && payload.room_id.length > 0, 'room_id 为空');
      roomId = payload.room_id;
    });

    await scenario('场景 2：再次 im_open_dm → 同一 room_id、created:false', async () => {
      const { isError, payload } = await mcp.callTool('im_open_dm', { target_mxid: target });
      assert(!isError, `调用失败：${JSON.stringify(payload)}`);
      assert(payload.created === false, `created 应为 false：${payload.created}`);
      assert(payload.room_id === roomId, `room_id 不一致：${payload.room_id} != ${roomId}`);
    });

    await scenario('场景 3：im_send_message 发送演示正文', async () => {
      const { isError, payload } = await mcp.callTool('im_send_message', { target_mxid: target, text: demoBody });
      assert(!isError, `调用失败：${JSON.stringify(payload)}`);
      assert(typeof payload.event_id === 'string' && payload.event_id.length > 0, 'event_id 为空');
      assert(payload.text_length === [...demoBody].length, `text_length 应为 ${[...demoBody].length}，实际 ${payload.text_length}`);
    });

    await scenario('场景 4：非白名单目标 → TARGET_NOT_ALLOWED', async () => {
      const { isError, payload } = await mcp.callTool('im_open_dm', { target_mxid: denyTarget });
      assert(isError, '应返回 isError:true');
      assert(payload.error?.code === 'TARGET_NOT_ALLOWED', `code 应为 TARGET_NOT_ALLOWED：${payload.error?.code}`);
    });

    await scenario('场景 5：4001 字符 → TEXT_TOO_LONG', async () => {
      const { isError, payload } = await mcp.callTool('im_send_message', {
        target_mxid: target,
        text: 'a'.repeat(4001),
      });
      assert(isError, '应返回 isError:true');
      assert(payload.error?.code === 'TEXT_TOO_LONG', `code 应为 TEXT_TOO_LONG：${payload.error?.code}`);
    });

    // 额外取证：Homeserver 侧成员与最近事件
    if (hsUrl && asToken && roomId) {
      await scenario('取证：joined_members 与最近 5 条消息', async () => {
        const serverName =
          (process.env.MATRIX_SERVER_NAME ?? '').trim() || (() => {
            try {
              return new URL(hsUrl).host;
            } catch {
              return 'hs';
            }
          })();
        const agentMxid = `@${agentId}:${serverName}`;
        const members = await fetchJson(
          `${hsUrl}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/joined_members?user_id=${encodeURIComponent(agentMxid)}`,
          asToken,
        );
        console.log('  房间成员：');
        for (const [mxid, info] of Object.entries(members.joined ?? {})) {
          console.log(`    ${mxid}（${info?.display_name ?? '-'}）`);
        }
        const msgs = await fetchJson(
          `${hsUrl}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/messages?dir=b&limit=5&user_id=${encodeURIComponent(agentMxid)}`,
          asToken,
        );
        console.log('  最近事件：');
        for (const event of msgs.chunk ?? []) {
          const body = event.content?.body ?? '';
          console.log(`    ${event.sender ?? '?'} | ${event.type ?? '?'} | body ${[...body].length} 字符`);
        }
      });
    } else {
      console.log('=== 取证：跳过（未同时提供 MATRIX_HS_URL 与 MATRIX_AS_TOKEN）');
    }

    // 额外取证：PG dm_room_map 与近 5 条审计
    const pgUrl = (process.env.GW_PG_URL ?? '').trim();
    if (pgUrl) {
      const probe = spawnSync('psql', ['--version'], { encoding: 'utf8' });
      if (probe.status === 0) {
        console.log('=== 取证：dm_room_map');
        const map = spawnSync('psql', [pgUrl, '-c', 'SELECT agent_id, target_mxid, room_id FROM matrix_gw.dm_room_map;'], {
          encoding: 'utf8',
        });
        console.log(map.stdout ?? map.stderr);
        console.log('=== 取证：近 5 条 audit_log');
        const audit = spawnSync(
          'psql',
          [pgUrl, '-c', "SELECT action, room_id, sender_mxid, detail FROM matrix_gw.audit_log ORDER BY at DESC LIMIT 5;"],
          { encoding: 'utf8' },
        );
        console.log(audit.stdout ?? audit.stderr);
      } else {
        console.log('=== 取证：跳过 PG（本机无 psql）');
      }
    }

    console.log('=== 人工核对清单（Element）');
    console.log(`  room_id: ${roomId}`);
    console.log(`  1. 邀请：${target} 收到来自 ${agentId} 的 DM 邀请`);
    console.log('  2. 加入：用户在 Element 接受邀请 / 加入房间');
    console.log('  3. 看到消息：加入后能看到上面发出的文本消息');
    console.log('  4. 回复：用户在该房间回复，触发同一 agent 回复到同一房间');
  } finally {
    mcp.kill();
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    return;
  }
  if (opts.mode !== 'loopback' && opts.mode !== 'real') {
    console.error('--mode=loopback|real 必填');
    printUsage();
    process.exit(2);
  }

  try {
    if (opts.mode === 'loopback') await runLoopback();
    else await runReal();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    console.log('RESULT=FAIL');
    process.exit(1);
  }

  const failed = results.filter((r) => !r.ok).length;
  if (failed > 0) {
    console.log(`RESULT=FAIL（${failed}/${results.length} 场景未通过）`);
    process.exit(1);
  }
  console.log(`RESULT=PASS（${results.length}/${results.length} 场景通过）`);
}

await main();
