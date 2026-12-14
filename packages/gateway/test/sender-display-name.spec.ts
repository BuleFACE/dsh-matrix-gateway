/**
 * B37.5-G09：入站信封带发送者显示名。
 *
 * 目标行为（平台侧按此接，不改名）：
 *   `InboundEnvelope.matrix.senderDisplayName?: string`
 *
 * 解析顺序：事件 `unsigned.display_name`（若上游给了）→ `GET /profile/{mxid}` 的
 * `displayname` → **省略该键**（不写空串、不写 mxid）。
 * displayname 查询必须走进程内缓存，否则每条消息打一次 HS。
 */
import { createFakeClock, createSeededRng } from '@dsh-matrix/behavior';
import { describe, expect, it } from 'vitest';
import { createMatrixSenderProfile, GatewayApp } from '../src/app.js';
import type { InboundEnvelope, Publisher } from '../src/bus.js';
import { loadConfig } from '../src/config.js';
import type { MatrixEvent } from '../src/http.js';
import type { PlatformClient } from '../src/platform.js';
import type { RoomDirectory, RoomFacts } from '../src/room.js';
import { createMemoryStore } from '../src/store.js';

const SERVER = '192.168.66.10';
const env = {
  MATRIX_SERVER_NAME: SERVER,
  MATRIX_AS_TOKEN: 'as',
  MATRIX_HS_TOKEN: 'hs',
  PLATFORM_INTERNAL_TOKEN: 'p',
  C7_INTERNAL_TOKEN: 'c',
  GW_PG_URL: 'postgres://x',
  DSH_ORG_ID: 'corp',
};

const AGENTS = [
  { id: 'dsh-pilot', localpart: 'dsh-pilot', displayName: '小豆', rooms: [] },
  { id: 'dsh-coder', localpart: 'dsh-coder', displayName: '小码', rooms: [] },
  { id: 'dsh-ops', localpart: 'dsh-ops', displayName: '小运', rooms: [] },
];

const ZHANG = '@zhangshuoyuan:192.168.66.10';
const ROOM = `!dm-zhang:${SERVER}`;
const DM: RoomFacts = { isDirect: true, agentJoined: true };

/**
 * 假 HS：只实现 profile 端点。
 * `status` 决定 200/404；`displayname` 决定返回体。
 */
function fakeHomeserver(options: { displayname?: string; status?: number } = {}) {
  const calls: string[] = [];
  const status = options.status ?? 200;
  const fetchImpl = (async (url: string | URL | Request) => {
    const href = String(url);
    calls.push(href);
    if (status !== 200) return new Response('{"errcode":"M_NOT_FOUND"}', { status });
    return new Response(JSON.stringify({ displayname: options.displayname ?? '张烁元' }), { status: 200 });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

function evt(id: string, body: string, overrides: Partial<MatrixEvent> = {}): MatrixEvent {
  return {
    event_id: id,
    room_id: ROOM,
    sender: ZHANG,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body },
    ...overrides,
  };
}

function directoryOf(facts: RoomFacts): RoomDirectory {
  return { async facts() { return facts; } };
}

async function setup(profiles?: ReturnType<typeof createMatrixSenderProfile>) {
  const clock = createFakeClock(0);
  const published: InboundEnvelope[] = [];
  const publisher: Publisher = {
    async publish(_subject, data) {
      published.push(JSON.parse(new TextDecoder().decode(data)) as InboundEnvelope);
    },
    async close() {},
  };
  const app = new GatewayApp({
    config: loadConfig({ ...env, GW_AGENTS: JSON.stringify(AGENTS) }),
    store: createMemoryStore(),
    publisher,
    platform: { async deleteSession() {} } as unknown as PlatformClient,
    roomDirectory: directoryOf(DM),
    rng: createSeededRng(7),
    clock,
    ...(profiles ? { senderProfiles: profiles } : {}),
  });
  return { app, clock, published };
}

async function flush(clock: { advance(ms: number): void }) {
  clock.advance(3200);
  for (let i = 0; i < 5; i += 1) await new Promise<void>((r) => setImmediate(r));
}

function profileOf(options: { displayname?: string; status?: number } = {}) {
  const hs = fakeHomeserver(options);
  const profiles = createMatrixSenderProfile({
    baseUrl: `http://hs:8008`,
    asToken: 'as',
    fetch: hs.fetchImpl,
  });
  return { hs, profiles };
}

describe('信封 senderDisplayName（B37.5-G09）', () => {
  it('envelope 带 profile 显示名', async () => {
    const { hs, profiles } = profileOf({ displayname: '张烁元' });
    const { app, clock, published } = await setup(profiles);

    await app.handleEvent(evt('$g09-1', '帮我看下日程'));
    await flush(clock);

    expect(published).toHaveLength(1);
    expect(published[0]?.matrix.senderDisplayName).toBe('张烁元');
    // senderMxid 语义不变
    expect(published[0]?.matrix.senderMxid).toBe(ZHANG);
    expect(hs.calls[0]).toContain('/_matrix/client/v3/profile/%40zhangshuoyuan%3A192.168.66.10');
  });

  it('profile 404 时省略该键（不是空串）', async () => {
    const { profiles } = profileOf({ status: 404 });
    const { app, clock, published } = await setup(profiles);

    await app.handleEvent(evt('$g09-2', '你好'));
    await flush(clock);

    expect(published).toHaveLength(1);
    const matrix = published[0]!.matrix;
    expect('senderDisplayName' in matrix).toBe(false);
    expect(Object.keys(matrix).sort()).toEqual(['eventId', 'roomId', 'senderMxid', 'threadRoot']);
  });

  it('profile 返回空 displayname 时同样省略该键', async () => {
    const { profiles } = profileOf({ displayname: '   ' });
    const { app, clock, published } = await setup(profiles);

    await app.handleEvent(evt('$g09-3', '你好'));
    await flush(clock);

    expect('senderDisplayName' in published[0]!.matrix).toBe(false);
  });

  it('同一发送者两条消息，profile 只查一次（缓存生效）', async () => {
    const { hs, profiles } = profileOf({ displayname: '张烁元' });
    const { app, clock, published } = await setup(profiles);

    await app.handleEvent(evt('$g09-4a', '第一句'));
    await flush(clock);
    await app.handleEvent(evt('$g09-4b', '第二句'));
    await flush(clock);

    expect(published).toHaveLength(2);
    expect(published[0]?.matrix.senderDisplayName).toBe('张烁元');
    expect(published[1]?.matrix.senderDisplayName).toBe('张烁元');
    expect(hs.calls).toHaveLength(1);
  });

  it('事件自带 unsigned.display_name 时直接用，不打 profile', async () => {
    const { hs, profiles } = profileOf({ displayname: '张烁元' });
    const { app, clock, published } = await setup(profiles);

    await app.handleEvent(evt('$g09-5', '你好', { unsigned: { display_name: '张（客户端名）' } }));
    await flush(clock);

    expect(published[0]?.matrix.senderDisplayName).toBe('张（客户端名）');
    expect(hs.calls).toHaveLength(0);
  });

  it('未接线 senderProfiles：信封不带该键（与 G09 之前一致）', async () => {
    const { app, clock, published } = await setup();

    await app.handleEvent(evt('$g09-6', '你好'));
    await flush(clock);

    expect('senderDisplayName' in published[0]!.matrix).toBe(false);
  });

  it('profile 查询抛错/超时：不阻断发布，也不带该键', async () => {
    const profiles = createMatrixSenderProfile({
      baseUrl: 'http://hs:8008',
      asToken: 'as',
      fetch: (async () => {
        throw new Error('ECONNREFUSED');
      }) as unknown as typeof fetch,
    });
    const { app, clock, published } = await setup(profiles);

    await app.handleEvent(evt('$g09-7', '你好'));
    await flush(clock);

    expect(published).toHaveLength(1);
    expect('senderDisplayName' in published[0]!.matrix).toBe(false);
  });
});
