#!/usr/bin/env node
/**
 * 端到端验收：真实用户注册/登录 → 建临时房间 → 邀请智能体 → 发一条消息 → 等回复。
 *
 * 用法（在能访问 homeserver 的机器上）：
 *   MATRIX_HS_URL=http://192.168.66.10:8008 \
 *   MATRIX_AS_TOKEN=... MATRIX_SERVER_NAME=192.168.66.10 \
 *   node scripts/e2e.mjs
 *
 * 前置：homeserver 开了 enable_registration_without_verification，或提供
 *       MATRIX_USER_TOKEN 复用已有用户令牌（此时跳过注册/登录）。
 * 退出码 0 表示收到回复；1 表示超时或链路失败。
 */

const HS = (process.env.MATRIX_HS_URL ?? 'http://127.0.0.1:8008').replace(/\/$/, '');
const TOKEN = required('MATRIX_AS_TOKEN');
const SERVER = required('MATRIX_SERVER_NAME');
const AGENT = process.env.E2E_AGENT_LOCALPART ?? 'dsh-pilot';
const TIMEOUT_MS = Number(process.env.E2E_TIMEOUT_MS ?? 180_000);
const PROMPT = process.env.E2E_PROMPT ?? '在吗？回我一句"收到"就行';
const USER_TOKEN = process.env.MATRIX_USER_TOKEN ?? '';
const PASSWORD = process.env.E2E_USER_PASSWORD ?? `mg-${Math.random().toString(36).slice(2, 10)}!`;

function required(name) {
  const value = process.env[name];
  if (!value) {
    console.error(`缺少环境变量 ${name}`);
    process.exit(2);
  }
  return value;
}

const user = (localpart) => `@${localpart}:${SERVER}`;

async function call(method, path, { body, asUser, token, auth = true } = {}) {
  const url = new URL(`${HS}${path}`);
  if (asUser) url.searchParams.set('user_id', user(asUser));
  const bearer = token ?? TOKEN;
  const res = await fetch(url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(auth ? { Authorization: `Bearer ${bearer}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

/** AS 命名空间里的虚拟用户（智能体本体）。 */
async function ensureAgentUser(localpart) {
  try {
    await call('POST', '/_matrix/client/v3/register', {
      body: { type: 'm.login.application_service', username: localpart },
    });
    console.log(`注册虚拟用户 ${localpart}`);
  } catch (err) {
    if (!/M_USER_IN_USE/.test(String(err))) throw err;
  }
}

/** 真实用户：注册（幂等）+ 登录拿自己的 access_token。 */
async function loginHuman(localpart) {
  try {
    await call('POST', '/_matrix/client/v3/register', {
      auth: false,
      body: { username: localpart, password: PASSWORD, auth: { type: 'm.login.dummy' } },
    });
    console.log(`注册用户 ${localpart}`);
  } catch (err) {
    if (!/M_USER_IN_USE/.test(String(err))) throw err;
  }
  const res = await call('POST', '/_matrix/client/v3/login', {
    auth: false,
    body: {
      type: 'm.login.password',
      identifier: { type: 'm.id.user', user: localpart },
      password: PASSWORD,
    },
  });
  if (!res?.access_token) throw new Error('登录没有拿到 access_token');
  return res.access_token;
}

async function main() {
  const started = Date.now();
  // versions 是匿名端点；带 AS token 反而被 Synapse 判 M_UNKNOWN_TOKEN
  const versions = await call('GET', '/_matrix/client/versions', { auth: false });
  console.log(`homeserver 可用，版本 ${versions.versions?.at(-1) ?? 'unknown'}`);

  // 不能用 dsh- 前缀：网关把 @dsh-* 视为自家命名空间，会当成自激发言直接忽略
  const local = `mx-e2e-${Math.random().toString(36).slice(2, 8)}`;
  const userToken = USER_TOKEN || (await loginHuman(local));
  await ensureAgentUser(AGENT);

  const created = await call('POST', '/_matrix/client/v3/createRoom', {
    token: userToken,
    body: { preset: 'private_chat', invite: [user(AGENT)], name: 'e2e' },
  });
  const roomId = created.room_id;
  console.log(`房间 ${roomId}，邀请 ${user(AGENT)}`);

  // 原生 AS 不会自动处理 invite，显式让智能体进房
  await call('POST', `/_matrix/client/v3/join/${encodeURIComponent(roomId)}`, {
    asUser: AGENT,
    body: {},
  });
  console.log('智能体已入房');

  await call('PUT', `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${Date.now()}`, {
    token: userToken,
    body: { msgtype: 'm.text', body: PROMPT },
  });
  console.log('已发送，等回复…');

  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 3_000));
    const res = await call(
      'GET',
      `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/messages?dir=b&limit=20`,
      { token: userToken },
    );
    const replies = (res.chunk ?? []).filter(
      (e) => e.type === 'm.room.message' && e.sender !== user(local),
    );
    if (replies.length > 0) {
      const text = replies.map((e) => e.content?.body).filter(Boolean).join('\n---\n');
      console.log(`收到 ${replies.length} 条回复：\n${text}`);
      console.log(`耗时 ${Math.round((Date.now() - started) / 1000)}s`);
      process.exit(0);
    }
  }

  console.error(`超时（${TIMEOUT_MS}ms）未收到回复`);
  process.exit(1);
}

await main();
