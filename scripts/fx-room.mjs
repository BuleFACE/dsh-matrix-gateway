#!/usr/bin/env node
/**
 * C7 fixture 用的 Matrix 侧驱动器（测试机脚本，不入主链路）。
 *
 * 子命令：
 *   node scripts/fx-room.mjs setup
 *       注册随机用户 → 建房间 → 邀请并拉入智能体 → 发第一条消息 → 打印 ROOM=<id>
 *   node scripts/fx-room.mjs send --room <roomId> --text "<文本>" [--watch 45]
 *       在既有房间再发一条，轮询房间消息，打印本次发送之后出现的所有非本人消息
 */
const HS = (process.env.MATRIX_HS_URL ?? process.env.HS_URL ?? 'http://127.0.0.1:8008').replace(/\/$/, '');
const TOKEN = process.env.MATRIX_AS_TOKEN;
const SERVER = process.env.MATRIX_SERVER_NAME;
const AGENT = process.env.E2E_AGENT_LOCALPART ?? 'dsh-pilot';

if (!TOKEN || !SERVER) {
  console.error('缺少 MATRIX_AS_TOKEN / MATRIX_SERVER_NAME');
  process.exit(2);
}
const user = (localpart) => `@${localpart}:${SERVER}`;

async function call(method, path, { body, asUser, token, auth = true, timeout = 20000 } = {}) {
  const url = new URL(`${HS}${path}`);
  if (asUser) url.searchParams.set('user_id', user(asUser));
  const res = await fetch(url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(auth ? { Authorization: `Bearer ${token ?? TOKEN}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeout),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

async function ensureAgent(localpart) {
  try {
    await call('POST', '/_matrix/client/v3/register', {
      body: { type: 'm.login.application_service', username: localpart },
    });
    console.log(`注册虚拟用户 ${localpart}`);
  } catch (err) {
    if (!/M_USER_IN_USE/.test(String(err))) throw err;
  }
}

async function loginHuman(localpart) {
  const password = `fx-${Math.random().toString(36).slice(2, 10)}!`;
  await call('POST', '/_matrix/client/v3/register', {
    auth: false,
    body: { username: localpart, password, auth: { type: 'm.login.dummy' } },
  });
  const res = await call('POST', '/_matrix/client/v3/login', {
    auth: false,
    body: { type: 'm.login.password', identifier: { type: 'm.id.user', user: localpart }, password },
  });
  if (!res?.access_token) throw new Error('登录没有拿到 access_token');
  return res.access_token;
}

const argOf = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};

async function send(roomId, userToken, text) {
  const txn = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  await call('PUT', `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${txn}`, {
    token: userToken,
    body: { msgtype: 'm.text', body: text },
  });
}

async function setup() {
  const versions = await call('GET', '/_matrix/client/versions', { auth: false });
  console.log(`homeserver 可用，版本 ${versions.versions?.at(-1) ?? 'unknown'}`);
  const local = `mx-fx-${Math.random().toString(36).slice(2, 8)}`;
  const userToken = await loginHuman(local);
  await ensureAgent(AGENT);
  const created = await call('POST', '/_matrix/client/v3/createRoom', {
    token: userToken,
    body: { preset: 'private_chat', invite: [user(AGENT)], name: 'c7-fixture' },
  });
  const roomId = created.room_id;
  await call('POST', `/_matrix/client/v3/join/${encodeURIComponent(roomId)}`, { asUser: AGENT, body: {} });
  await send(roomId, userToken, 'fx 第一条：建会话');
  console.log(`ROOM=${roomId}`);
  console.log(`USER_TOKEN=${userToken}`);
  console.log(`LOCALPART=${local}`);
}

async function sendMode() {
  const roomId = argOf('room');
  const text = argOf('text', 'fx 第二条');
  const watch = Number(argOf('watch', '45'));
  const userToken = process.env.MATRIX_USER_TOKEN;
  if (!roomId || !userToken) throw new Error('缺少 --room 或 MATRIX_USER_TOKEN');
  const startedAt = Date.now();
  await send(roomId, userToken, text);
  console.log(`已发送 room=${roomId} text=${JSON.stringify(text)} at=${new Date().toISOString()}`);
  const seen = new Map();
  const deadline = Date.now() + watch * 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1500));
    const res = await call('GET', `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/messages?dir=b&limit=30`, {
      token: userToken,
    });
    for (const e of res.chunk ?? []) {
      if (e.type !== 'm.room.message') continue;
      if (e.sender?.startsWith('@mx-fx-') || e.sender?.startsWith('@mx-e2e-')) continue;
      if ((e.origin_server_ts ?? 0) < startedAt - 500) continue;
      if (seen.has(e.event_id)) continue;
      seen.set(e.event_id, true);
      console.log(`REPLY ts=${new Date(e.origin_server_ts).toISOString()} sender=${e.sender} body=${JSON.stringify(e.content?.body)}`);
    }
  }
  console.log(`replies=${seen.size}`);
  if (seen.size === 0) process.exit(1);
}

const mode = process.argv[2];
if (mode === 'setup') await setup();
else if (mode === 'send') await sendMode();
else {
  console.error('用法: fx-room.mjs setup | send --room <id> --text <t> [--watch 45]');
  process.exit(2);
}
