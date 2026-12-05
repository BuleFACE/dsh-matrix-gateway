#!/usr/bin/env node
/**
 * 端到端验收：以 AS 身份建一个临时房间，发一条消息，等智能体回复。
 *
 * 用法（在能访问 homeserver 的机器上）：
 *   MATRIX_HS_URL=http://192.168.66.10:8008 \
 *   MATRIX_AS_TOKEN=... MATRIX_SERVER_NAME=192.168.66.10 \
 *   node scripts/e2e.mjs
 *
 * 退出码 0 表示收到回复；1 表示超时或链路失败。
 */

const HS = (process.env.MATRIX_HS_URL ?? 'http://127.0.0.1:8008').replace(/\/$/, '');
const TOKEN = required('MATRIX_AS_TOKEN');
const SERVER = required('MATRIX_SERVER_NAME');
const AGENT = process.env.E2E_AGENT_LOCALPART ?? 'dsh-pilot';
const TIMEOUT_MS = Number(process.env.E2E_TIMEOUT_MS ?? 180_000);
const PROMPT = process.env.E2E_PROMPT ?? '在吗？回我一句"收到"就行';

function required(name) {
  const value = process.env[name];
  if (!value) {
    console.error(`缺少环境变量 ${name}`);
    process.exit(2);
  }
  return value;
}

const user = (localpart) => `@${localpart}:${SERVER}`;

async function call(method, path, { body, asUser } = {}) {
  const url = new URL(`${HS}${path}`);
  if (asUser) url.searchParams.set('user_id', user(asUser));
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

async function ensureUser(localpart) {
  try {
    await call('PUT', '/_matrix/client/v3/register', {
      body: { type: 'm.login.application_service', username: localpart },
    });
    console.log(`注册虚拟用户 ${localpart}`);
  } catch (err) {
    if (!/M_USER_IN_USE/.test(String(err))) throw err;
  }
}

async function main() {
  const started = Date.now();
  const versions = await call('GET', '/_matrix/client/versions');
  console.log(`homeserver 可用，版本 ${versions.versions?.at(-1) ?? 'unknown'}`);

  const local = `dsh-e2e-${Math.random().toString(36).slice(2, 8)}`;
  await ensureUser(local);

  const created = await call('POST', '/_matrix/client/v3/createRoom', {
    asUser: local,
    body: { preset: 'private_chat', invite: [user(AGENT)], name: 'e2e' },
  });
  const roomId = created.room_id;
  console.log(`房间 ${roomId}，邀请 ${user(AGENT)}`);

  await call('PUT', `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${Date.now()}`, {
    asUser: local,
    body: { msgtype: 'm.text', body: PROMPT },
  });
  console.log('已发送，等回复…');

  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 3_000));
    const res = await call(
      'GET',
      `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/messages?dir=b&limit=20`,
      { asUser: local },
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
