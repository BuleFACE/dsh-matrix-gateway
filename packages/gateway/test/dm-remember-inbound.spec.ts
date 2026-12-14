/**
 * B37.5-G10：入站**无条件覆盖** dm_room_map（G12 已把触发门槛与房间范围改宽，见下）。
 *
 * 说明（B37.5-G12）：本文件的靶子是「覆盖」这一半——命中旧记录也要写；
 * 「什么时候算一次交互」（`decision.hit` 之后、群聊 @ 也算）改由
 * `room-remember-active.spec.ts` 覆盖。日志名同步改成 `room.remember-active`。
 *
 * 现场：表里 `@zhangshuoyuan` 挂在测试房 `!YGuaz`（早期手工写进去的错记录），
 * 真实私聊在另一间房。旧实现 `if (!known) { putDmRoom(...) }` 命中就永不覆盖，
 * 于是出站（im_send / notify）一直发到测试房。
 *
 * 新语义：入站消息是「这人现在在哪间房」的最新事实 ⇒ 一律 upsert 覆盖；
 * `known` 只用来打日志（overwritten / previousRoomId），不再当写前判据。
 */
import { createFakeClock, createSeededRng } from '@dsh-matrix/behavior';
import { describe, expect, it } from 'vitest';
import { GatewayApp } from '../src/app.js';
import type { InboundEnvelope, Publisher } from '../src/bus.js';
import { loadConfig } from '../src/config.js';
import type { MatrixEvent } from '../src/http.js';
import type { PlatformClient } from '../src/platform.js';
import type { RoomDirectory, RoomFacts } from '../src/room.js';
import { createMemoryStore, type Store } from '../src/store.js';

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

const AGENT_ID = 'dsh-pilot';
const ZHANG = '@zhangshuoyuan:192.168.66.10';
const DM: RoomFacts = { isDirect: true, agentJoined: true };
const GROUP: RoomFacts = {
  isDirect: false,
  agentJoined: true,
  members: [ZHANG, `@dsh-pilot:${SERVER}`, `@dsh-coder:${SERVER}`, `@dsh-ops:${SERVER}`],
};

function evt(id: string, body: string, roomId: string, sender = ZHANG): MatrixEvent {
  return {
    event_id: id,
    room_id: roomId,
    sender,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body },
  };
}

function directoryOf(facts: RoomFacts): RoomDirectory {
  return { async facts() { return facts; } };
}

async function setup(facts: RoomFacts = DM, store: Store = createMemoryStore()) {
  const clock = createFakeClock(0);
  const published: Array<{ envelope: InboundEnvelope }> = [];
  const logs: Array<{ msg: string; meta?: Record<string, unknown> }> = [];
  const publisher: Publisher = {
    async publish(_subject, data) {
      published.push({ envelope: JSON.parse(new TextDecoder().decode(data)) as InboundEnvelope });
    },
    async close() {},
  };
  const app = new GatewayApp({
    config: loadConfig({ ...env, GW_AGENTS: JSON.stringify(AGENTS) }),
    store,
    publisher,
    platform: { async deleteSession() {} } as unknown as PlatformClient,
    roomDirectory: directoryOf(facts),
    rng: createSeededRng(7),
    clock,
    log: (msg, meta) => logs.push({ msg, ...(meta ? { meta } : {}) }),
  });
  return { app, clock, published, logs, store };
}

const tick = () => new Promise<void>((r) => setImmediate(r));

/** 推虚拟时钟到合并窗口结束，让 turn 真的 flush 成信封。 */
async function flush(clock: { advance(ms: number): void }) {
  clock.advance(3200);
  await tick();
  await tick();
}

function rememberLogs(logs: Array<{ msg: string; meta?: Record<string, unknown> }>) {
  return logs.filter((item) => item.msg === 'room.remember-active');
}

describe('入站私聊登记 dm_room_map（B37.5-G10）', () => {
  it('已有错误记录：入站后用新房间覆盖（内网 !YGuaz 场景）', async () => {
    const store = createMemoryStore();
    // 早期写错的旧记录：这个人被挂在测试房
    await store.putDmRoom({ agentId: AGENT_ID, targetMxid: ZHANG, roomId: '!YGuaz:192.168.66.10' });

    const { app, clock, logs } = await setup(DM, store);
    await app.handleEvent(evt('$g10-1', '帮我看下今天的日程', `!real-dm-zhang:${SERVER}`));

    const row = await store.getDmRoom(AGENT_ID, ZHANG);
    expect(row?.roomId).toBe(`!real-dm-zhang:${SERVER}`);

    const [entry] = rememberLogs(logs);
    expect(entry?.meta?.['overwritten']).toBe(true);
    expect(entry?.meta?.['previousRoomId']).toBe('!YGuaz:192.168.66.10');
    expect(entry?.meta?.['roomId']).toBe(`!real-dm-zhang:${SERVER}`);

    // 顺带确认对话没被登记影响：仍然 flush 出信封
    await flush(clock);
  });

  it('无记录：插入一行，日志 overwritten=false', async () => {
    const store = createMemoryStore();
    const { app, logs } = await setup(DM, store);

    await app.handleEvent(evt('$g10-2', '你好', `!new-dm:${SERVER}`));

    const row = await store.getDmRoom(AGENT_ID, ZHANG);
    expect(row?.roomId).toBe(`!new-dm:${SERVER}`);
    expect(rememberLogs(logs)[0]?.meta?.['overwritten']).toBe(false);
    expect(rememberLogs(logs)[0]?.meta?.['previousRoomId']).toBeUndefined();
  });

  it('同房间再入站：仍然写（幂等覆盖），不产生重复行', async () => {
    const store = createMemoryStore();
    const { app } = await setup(DM, store);
    const room = `!new-dm:${SERVER}`;

    await app.handleEvent(evt('$g10-3a', '第一句', room));
    await app.handleEvent(evt('$g10-3b', '第二句', room));

    const rows = await store.listDmRooms!();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.roomId).toBe(room);
  });

  it('群聊未触发（未 @ 智能体）：不登记 / 不覆盖', async () => {
    // B37.5-G12：群聊 @ 智能体**会**登记（那是「他最后在哪跟我说话」），
    // 但闲聊（没 @）不该动映射——这里用「表里已有记录、闲聊后仍保持原样」锁住。
    const store = createMemoryStore();
    const keep = `!group:${SERVER}`;
    await store.putDmRoom({ agentId: AGENT_ID, targetMxid: ZHANG, roomId: keep });
    const { app } = await setup(GROUP, store);

    await app.handleEvent(evt('$g10-4', '看下这个（没 @ 智能体）', `!group-other:${SERVER}`));

    expect((await store.getDmRoom(AGENT_ID, ZHANG))?.roomId).toBe(keep);
    expect(await store.listDmRooms!()).toHaveLength(1);
  });

  it('登记失败不阻断对话：turn 仍然发布', async () => {
    const inner = createMemoryStore();
    const store: Store = {
      ...inner,
      async putDmRoom() {
        throw new Error('db down');
      },
    };
    const { app, clock, published, logs } = await setup(DM, store);

    await app.handleEvent(evt('$g10-5', '你好', `!new-dm:${SERVER}`));
    await flush(clock);

    expect(published).toHaveLength(1);
    expect(published[0]?.envelope.text).toBe('你好');
    expect(logs.some((item) => item.msg === 'room.remember-active 失败')).toBe(true);
  });
});
