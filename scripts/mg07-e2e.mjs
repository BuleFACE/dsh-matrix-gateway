#!/usr/bin/env node
/**
 * MG-07 多智能体验收脚本（真 Matrix / 真网关 / 真平台）。
 *
 * 前置：网关已按三 agent 配置启动，且 MATRIX_AS_TOKEN 属于该 homeserver 的 AS。
 * 用法：
 *   MATRIX_HS_URL=http://192.168.66.10:8008 \
 *   MATRIX_SERVER_NAME=192.168.66.10 \
 *   MATRIX_AS_TOKEN=... \
 *   node scripts/mg07-e2e.mjs
 *
 * 输出：每个场景的原始消息事件摘要、目标 agent 是否回复、耗时。
 * 退出码 0 表示四条场景全部符合预期；1 表示有场景不符合。
 */
const HS = (process.env.MATRIX_HS_URL ?? 'http://127.0.0.1:8008').replace(/\/$/, '');
const AS_TOKEN = required('MATRIX_AS_TOKEN');
const SERVER = required('MATRIX_SERVER_NAME');
const AGENTS = (process.env.MG07_AGENTS ?? 'dsh-pilot,dsh-coder,dsh-ops').split(',').filter(Boolean);
const WAIT_MS = Number(process.env.MG07_WAIT_MS ?? 90_000);
const PASSWORD = `mg07-${Math.random().toString(36).slice(2, 10)}!`;
const HUMAN = `mx-mg07-${Math.random().toString(36).slice(2, 8)}`;

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`缺少环境变量 ${name}`);
  return value;
}

const mxid = (localpart) => `@${localpart}:${SERVER}`;

async function call(method, path, { body, token = AS_TOKEN, asUser, auth = true } = {}) {
  const url = new URL(`${HS}${path}`);
  if (asUser) url.searchParams.set('user_id', mxid(asUser));
  const res = await fetch(url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(auth ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

async function registerAgent(localpart) {
  try {
    await call('POST', '/_matrix/client/v3/register', {
      body: { type: 'm.login.application_service', username: localpart, inhibit_login: true },
    });
  } catch (err) {
    if (!/M_USER_IN_USE|409/.test(String(err))) throw err;
  }
}

async function loginHuman() {
  try {
    await call('POST', '/_matrix/client/v3/register', {
      auth: false,
      body: { username: HUMAN, password: PASSWORD, auth: { type: 'm.login.dummy' } },
    });
  } catch (err) {
    if (!/M_USER_IN_USE/.test(String(err))) throw err;
  }
  const res = await call('POST', '/_matrix/client/v3/login', {
    auth: false,
    body: {
      type: 'm.login.password',
      identifier: { type: 'm.id.user', user: HUMAN },
      password: PASSWORD,
    },
  });
  if (!res?.access_token) throw new Error('登录未拿到 access_token');
  return res.access_token;
}

async function createRoom(humanToken, invite, name) {
  const created = await call('POST', '/_matrix/client/v3/createRoom', {
    token: humanToken,
    body: { preset: 'private_chat', invite, name },
  });
  const roomId = created.room_id;
  const invited = new Set(invite);
  for (const agent of AGENTS) {
    if (!invited.has(mxid(agent))) continue;
    await call('POST', `/_matrix/client/v3/join/${encodeURIComponent(roomId)}`, {
      asUser: agent,
      body: {},
    });
  }
  return roomId;
}

async function send(humanToken, roomId, body, mentionAgents = []) {
  const content = {
    msgtype: 'm.text',
    body,
    ...(mentionAgents.length > 0 ? { 'm.mentions': { user_ids: mentionAgents.map(mxid) } } : {}),
  };
  const txn = `mg07-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  return call('PUT', `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${txn}`, {
    token: humanToken,
    body: content,
  });
}

async function messages(humanToken, roomId) {
  const res = await call(
    'GET',
    `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/messages?dir=b&limit=80`,
    { token: humanToken },
  );
  return res.chunk ?? [];
}

function agentOfEvent(event) {
  return AGENTS.find((agent) => event.sender === mxid(agent));
}

async function waitFor(humanToken, roomId, predicate, timeoutMs = WAIT_MS) {
  const start = Date.now();
  const seen = new Map();
  while (Date.now() - start < timeoutMs) {
    await new Promise((r) => setTimeout(r, 2000));
    for (const event of await messages(humanToken, roomId)) {
      if (event.type !== 'm.room.message') continue;
      seen.set(event.event_id, event);
      if (predicate(event)) return { event, elapsedMs: Date.now() - start, seen: [...seen.values()] };
    }
  }
  return { event: null, elapsedMs: Date.now() - start, seen: [...seen.values()] };
}

function printEvents(events) {
  for (const event of events) {
    if (event.type !== 'm.room.message') continue;
    const agent = agentOfEvent(event);
    console.log(
      `  ${event.event_id} sender=${event.sender}${agent ? ` agent=${agent}` : ''} body=${JSON.stringify(
        String(event.content?.body ?? '').slice(0, 120),
      )}`,
    );
  }
}

async function scenarioGroup(humanToken) {
  console.log('\n=== 场景 1：三 agent 同群，分别 @ ===');
  const roomId = await createRoom(
    humanToken,
    AGENTS.map(mxid),
    `mg07-group-${Date.now()}`,
  );
  console.log(`room=${roomId} members=${AGENTS.join(',')}`);
  const received = [];
  for (const agent of AGENTS) {
    const marker = `MG07-${agent}-${Date.now()}`;
    const sentAt = Date.now();
    await send(humanToken, roomId, `@${agent} ${marker} 请回复“收到”`, [agent]);
    const hit = await waitFor(
      humanToken,
      roomId,
      (event) => event.sender === mxid(agent) && (event.origin_server_ts ?? 0) >= sentAt - 1000,
    );
    console.log(`@${agent} -> ${hit.event ? '回复' : '超时'} (${hit.elapsedMs}ms)`);
    printEvents(hit.seen);
    received.push({ agent, hit: !!hit.event, elapsedMs: hit.elapsedMs });
  }
  const ok = received.every((item) => item.hit);
  console.log(`场景 1 结果：${ok ? 'PASS' : 'FAIL'} ${JSON.stringify(received)}`);
  return { ok, roomId, received };
}

async function scenarioDm(humanToken) {
  console.log('\n=== 场景 2：私聊唯一 @dsh-* 成员 ===');
  const roomId = await createRoom(humanToken, [mxid('dsh-coder')], `mg07-dm-${Date.now()}`);
  console.log(`room=${roomId} members=@${HUMAN},@dsh-coder`);
  const sentAt = Date.now();
  await send(humanToken, roomId, '私聊不带 mention，应该只有 coder 回');
  const coder = await waitFor(
    humanToken,
    roomId,
    (event) => event.sender === mxid('dsh-coder') && (event.origin_server_ts ?? 0) >= sentAt - 1000,
  );
  const pilot = await waitFor(
    humanToken,
    roomId,
    (event) => event.sender === mxid('dsh-pilot') && (event.origin_server_ts ?? 0) >= sentAt - 1000,
    10_000,
  );
  console.log(`coder -> ${coder.event ? '回复' : '超时'} (${coder.elapsedMs}ms)`);
  printEvents(coder.seen);
  console.log(`pilot -> ${pilot.event ? '错误地回复' : '未回复'}`);
  const ok = !!coder.event && !pilot.event;
  console.log(`场景 2 结果：${ok ? 'PASS' : 'FAIL'}`);
  return { ok, roomId };
}

async function scenarioMulti(humanToken) {
  console.log('\n=== 场景 3：一条消息同时 @ 两个 agent ===');
  const roomId = await createRoom(humanToken, AGENTS.map(mxid), `mg07-multi-${Date.now()}`);
  const sentAt = Date.now();
  await send(humanToken, roomId, '@dsh-pilot @dsh-coder 同时提到两个，按配置顺序只回一个', [
    'dsh-pilot',
    'dsh-coder',
  ]);
  const first = await waitFor(
    humanToken,
    roomId,
    (event) =>
      !!agentOfEvent(event) &&
      ['dsh-pilot', 'dsh-coder'].includes(agentOfEvent(event)) &&
      (event.origin_server_ts ?? 0) >= sentAt - 1000,
  );
  // 多等一轮，确认另一个没有回
  await new Promise((r) => setTimeout(r, 12_000));
  const all = await messages(humanToken, roomId);
  const replies = all.filter(
    (event) =>
      event.type === 'm.room.message' &&
      !!agentOfEvent(event) &&
      (event.origin_server_ts ?? 0) >= sentAt - 1000,
  );
  console.log(`首条回复：${first.event ? `${first.event.sender} (${first.elapsedMs}ms)` : '超时'}`);
  printEvents(replies);
  const senders = [...new Set(replies.map((event) => agentOfEvent(event)))];
  const ok = senders.length === 1 && senders[0] === 'dsh-pilot';
  console.log(`回复 agent 集合：${JSON.stringify(senders)}；场景 3 结果：${ok ? 'PASS' : 'FAIL'}`);
  return { ok, roomId, senders, replies };
}

async function main() {
  console.log(`MG-07 E2E HS=${HS} SERVER=${SERVER} agents=${AGENTS.join(',')}`);
  for (const agent of AGENTS) await registerAgent(agent);
  const humanToken = await loginHuman();
  console.log(`human=@${HUMAN}:${SERVER}`);

  const group = await scenarioGroup(humanToken);
  const dm = await scenarioDm(humanToken);
  const multi = await scenarioMulti(humanToken);

  const ok = group.ok && dm.ok && multi.ok;
  console.log(`\n=== 总结果：${ok ? 'PASS' : 'FAIL'} ===`);
  console.log(JSON.stringify({ group, dm, multi }, null, 2));
  process.exit(ok ? 0 : 1);
}

await main();
