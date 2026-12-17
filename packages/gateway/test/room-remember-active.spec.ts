/**
 * B37.5-G12：dm_room_map 语义 = 「该用户**最近一次真正与智能体交互**的房间」（含群聊）。
 *
 * 现场：A 在 Element 里删了会话（本地隐藏、人没离房），之后智能体在【旧房】回执，
 * A 看不到，以为回执丢了；`status=sent` 为真、日志无异常，排查十几分钟。
 *
 * 七条验收里与「覆盖点」相关的都在这里：
 * 1) 私聊换房覆盖；2) 群聊 @ 覆盖；3) **群聊闲聊不覆盖**（最关键）；4) 非成员不覆盖；
 * 5) 日志字段；另加「锁定当前行为」的 group-cover-then-send（见文件末尾）。
 *
 * 先红验证方式：把 `app.ts` 里 `if (facts.agentJoined)` 前加回 `decision.hit &&` 的反面——
 * 即将登记块移回 `evaluateTrigger` 之前（或把条件改成 `facts.agentJoined` 无条件成立、
 * 触发判定前即写），用例「群聊闲聊不覆盖」立即变红（映射被改成闲聊群）。
 *
 * 变更记录：本文件第 3 条用例即 issue #96 的「先红」靶子；实现里的
 * `decision.hit === true` 前置条件是它绿的唯一原因。
 */
import { createFakeClock, createSeededRng } from '@dsh-matrix/behavior';
import { describe, expect, it } from 'vitest';
import { GatewayApp } from '../src/app.js';
import type { InboundEnvelope, Publisher } from '../src/bus.js';
import { loadConfig } from '../src/config.js';
import type { DmService } from '../src/dm-service.js';
import type { MatrixEvent } from '../src/http.js';
import { createImSendService, type ImSendService } from '../src/im-send.js';
import type { MatrixSender } from '../src/matrix.js';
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
/** 智能体不在房里（被踢 / 成员事实查不到）。 */
const NOT_MEMBER: RoomFacts = { isDirect: false, agentJoined: false };

interface Logs {
  readonly entries: Array<{ msg: string; meta?: Record<string, unknown> }>;
}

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
  const logs: Logs['entries'] = [];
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

function rememberLogs(entries: Logs['entries']) {
  return entries.filter((item) => item.msg === 'room.remember-active');
}

describe('room.remember-active：只有真正触发才登记（B37.5-G12）', () => {
  it('验收1｜私聊换房：X 触发 → X；Y 触发 → Y（后者覆盖前者）', async () => {
    const store = createMemoryStore();
    // 开头先放一条「停了几天的旧房」，贴近内网现场（updated_at 很久没动）
    await store.putDmRoom({ agentId: AGENT_ID, targetMxid: ZHANG, roomId: `!stale:${SERVER}` });

    const { app, logs } = await setup(DM, store);
    await app.handleEvent(evt('$g12-1a', '今天有什么安排', `!room-x:${SERVER}`));
    expect((await store.getDmRoom(AGENT_ID, ZHANG))?.roomId).toBe(`!room-x:${SERVER}`);

    await app.handleEvent(evt('$g12-1b', '换台电脑了，接着说', `!room-y:${SERVER}`));
    expect((await store.getDmRoom(AGENT_ID, ZHANG))?.roomId).toBe(`!room-y:${SERVER}`);
    expect(await store.listDmRooms!()).toHaveLength(1);

    const last = rememberLogs(logs).at(-1);
    expect(last?.meta?.['overwritten']).toBe(true);
    expect(last?.meta?.['previousRoomId']).toBe(`!room-x:${SERVER}`);
    expect(last?.meta?.['direct']).toBe(true);
  });

  it('验收2｜群聊 @ 智能体（触发）→ 映射 = 群，日志 direct=false', async () => {
    const store = createMemoryStore();
    await store.putDmRoom({ agentId: AGENT_ID, targetMxid: ZHANG, roomId: `!old-dm:${SERVER}` });
    const { app, logs } = await setup(GROUP, store);

    await app.handleEvent(evt('$g12-2', '@dsh-pilot 帮我看下这单', `!group-g:${SERVER}`));

    expect((await store.getDmRoom(AGENT_ID, ZHANG))?.roomId).toBe(`!group-g:${SERVER}`);
    const [entry] = rememberLogs(logs);
    expect(entry?.meta?.['direct']).toBe(false);
    expect(entry?.meta?.['overwritten']).toBe(true);
    expect(entry?.meta?.['previousRoomId']).toBe(`!old-dm:${SERVER}`);
    expect(entry?.meta?.['agentId']).toBe(AGENT_ID);
    expect(entry?.meta?.['targetMxid']).toBe(ZHANG);
  });

  it('验收3（先红靶子）｜群聊闲聊不触发 → 映射保持不变', async () => {
    const store = createMemoryStore();
    // A 最近在 G1 里 @ 智能体说过话
    const lastActive = `!group-g1:${SERVER}`;
    await store.putDmRoom({ agentId: AGENT_ID, targetMxid: ZHANG, roomId: lastActive });
    const { app, logs, published } = await setup(GROUP, store);

    // 换到 G2 闲聊（没 @ 智能体）：evaluateTrigger 走 no_mention，不产生任何回复。
    // 若登记发生在触发判定之前，这里会把映射改写成 G2 —— 回执就会发进一间
    // 智能体根本不该主动说话的群。这是本 issue 最关键的一条。
    await app.handleEvent(evt('$g12-3', '我下午晚点上来', `!group-g2:${SERVER}`));

    expect((await store.getDmRoom(AGENT_ID, ZHANG))?.roomId).toBe(lastActive);
    expect(rememberLogs(logs)).toHaveLength(0);
    expect(logs.some((item) => item.msg === '未触发' && item.meta?.['reason'] === 'no_mention')).toBe(true);
    // 没有触发就没有信封（顺带锁住「闲聊不进 turn」）
    expect(published).toHaveLength(0);
  });

  it('验收3b｜同一间群里闲聊（未 @）：不重复写、不打登记日志', async () => {
    const store = createMemoryStore();
    const room = `!group-g1:${SERVER}`;
    await store.putDmRoom({ agentId: AGENT_ID, targetMxid: ZHANG, roomId: room });
    const { app, logs } = await setup(GROUP, store);

    await app.handleEvent(evt('$g12-3b', '晚上吃饭吗', room));

    expect((await store.getDmRoom(AGENT_ID, ZHANG))?.roomId).toBe(room);
    // 值虽然"没变"，但没触发就一次也不该写（否则 updated_at 会被闲聊刷成"刚活跃"）
    expect(rememberLogs(logs)).toHaveLength(0);
  });

  it('验收4｜智能体不在的房（agentJoined=false）→ 不覆盖', async () => {
    const store = createMemoryStore();
    const keep = `!group-g:${SERVER}`;
    await store.putDmRoom({ agentId: AGENT_ID, targetMxid: ZHANG, roomId: keep });
    const { app, logs } = await setup(NOT_MEMBER, store);

    await app.handleEvent(evt('$g12-4', '@dsh-pilot 在吗', `!no-agent-room:${SERVER}`));

    expect((await store.getDmRoom(AGENT_ID, ZHANG))?.roomId).toBe(keep);
    expect(rememberLogs(logs)).toHaveLength(0);
  });

  it('验收5｜日志 room.remember-active：direct / overwritten / previousRoomId 齐备', async () => {
    const store = createMemoryStore();
    const { app, logs } = await setup(DM, store);

    await app.handleEvent(evt('$g12-5', '你好', `!fresh-dm:${SERVER}`));

    const [entry] = rememberLogs(logs);
    expect(entry).toBeDefined();
    expect(Object.keys(entry!.meta!).sort()).toEqual(
      ['agentId', 'direct', 'overwritten', 'previousRoomId', 'roomId', 'targetMxid'].sort(),
    );
    expect(entry!.meta).toMatchObject({
      agentId: AGENT_ID,
      targetMxid: ZHANG,
      roomId: `!fresh-dm:${SERVER}`,
      direct: true,
      overwritten: false,
      previousRoomId: undefined,
    });
    // 旧日志名不再出现（改了名就别留双份）
    expect(logs.some((item) => item.msg === 'dm.remember-inbound')).toBe(false);
  });
});

/**
 * 「锁定当前行为」：群聊覆盖后，**主动发送会发到群里**。
 *
 * 这是用户明确要求的语义（"他最后在哪个房间跟我说话，回执就回哪个房间"，
 * 多人群聊靠 @ 也算）带来的**已知代价**：群内可见。
 *
 * 这条用例故意把当前行为钉死——将来谁想把「主动发送优先私聊」（拆 dm_room +
 * last_active_room 两列的方案）塞进来，它会先变红，逼他先改语义 + 改注释 + 改 issue，
 * 而不是让行为静默漂移。允许改它，但必须同时更新 store.ts 的隐私边界注释。
 */
describe('known-limitation-group-leak：群聊覆盖后主动发送会进群（锁定当前行为）', () => {
  it('group-cover-then-send｜A 在群 G @ 触发 → im_send(to=[A]) 落到 G', async () => {
    const store = createMemoryStore();
    const { app } = await setup(GROUP, store);
    const groupRoom = `!group-g:${SERVER}`;

    // 1) A 在群里 @ 智能体说话：映射 = 群
    await app.handleEvent(evt('$g12-leak-1', '@dsh-pilot 帮我约下张三', groupRoom));
    expect((await store.getDmRoom(AGENT_ID, ZHANG))?.roomId).toBe(groupRoom);

    // 2) 智能体随后 im_send 主动发给 A：房间由网关按映射解析（DmService 缓存优先，
    //    真相源 Matrix 只补「目标是否还在房里」，不改 roomId）
    const used: string[] = [];
    const ensureDm = async ({ targetMxid }: { agentId: string; targetMxid: string }) => {
      const mapped = await store.getDmRoom(AGENT_ID, targetMxid);
      const found =
        mapped ?? { agentId: AGENT_ID, targetMxid, roomId: `!brand-new-dm:${SERVER}` };
      return { ...found, created: mapped === null };
    };
    const imSend: ImSendService = createImSendService({
      dm: { ensureDm } as unknown as Pick<DmService, 'ensureDm'>,
      sender: {
        async sendContent({ roomId }: { roomId: string }) {
          used.push(roomId);
          return { eventId: `$ev-${used.length}` };
        },
      } as unknown as Pick<MatrixSender, 'sendContent'>,
      media: {} as never,
      agents: [{ id: AGENT_ID, localpart: AGENT_ID }],
      serverName: SERVER,
      maxChars: 4000,
      store,
      log: () => {},
    });

    const result = await imSend.send({ agentId: AGENT_ID, to: [ZHANG], type: 'text', content: { text: '张三已确认' } });

    // 断言当前行为：发进群（群内可见），不是私聊
    expect(used).toEqual([groupRoom]);
    expect(result.items[0]).toMatchObject({ targetMxid: ZHANG, status: 'sent', roomId: groupRoom });
    // 群不是 DM——语义漂移（改成自动建私聊）会先让上面两行变红
    expect(result.items[0]?.created).toBe(false);
  });
});
