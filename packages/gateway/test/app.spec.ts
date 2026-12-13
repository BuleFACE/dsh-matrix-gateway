import { createFakeClock, createSeededRng } from '@dsh-matrix/behavior';
import { describe, expect, it } from 'vitest';
import { GatewayApp } from '../src/app.js';
import type { InboundEnvelope, Publisher } from '../src/bus.js';
import { loadConfig } from '../src/config.js';
import type { MatrixEvent } from '../src/http.js';
import { createNotifyService } from '../src/notify-service.js';
import type { PlatformClient } from '../src/platform.js';
import type { RoomDirectory, RoomFacts } from '../src/room.js';
import { createMemoryStore, sessionMapKey, type Store } from '../src/store.js';

const env = {
  MATRIX_SERVER_NAME: '192.168.66.10',
  MATRIX_AS_TOKEN: 'as',
  MATRIX_HS_TOKEN: 'hs',
  PLATFORM_INTERNAL_TOKEN: 'p',
  C7_INTERNAL_TOKEN: 'c',
  GW_PG_URL: 'postgres://x',
  DSH_ORG_ID: 'corp',
};

function evt(id: string, body: string, overrides: Partial<MatrixEvent> = {}): MatrixEvent {
  return {
    event_id: id,
    room_id: '!dm-dsh-pilot:192.168.66.10',
    sender: '@alice:192.168.66.10',
    type: 'm.room.message',
    content: { msgtype: 'm.text', body },
    ...overrides,
  };
}

const DM: RoomFacts = { isDirect: true, agentJoined: true };

const AGENTS = [
  { id: 'dsh-pilot', localpart: 'dsh-pilot', displayName: '小豆', rooms: [] },
  { id: 'dsh-coder', localpart: 'dsh-coder', displayName: '小码', rooms: [] },
  { id: 'dsh-ops', localpart: 'dsh-ops', displayName: '小运', rooms: [] },
];

const AGENTS_WITH_PRESET = [
  { id: 'dsh-pilot', localpart: 'dsh-pilot', displayName: '小豆', rooms: [], preset: 'ps_demo_pilot' },
  AGENTS[1],
  AGENTS[2],
];

function directoryOf(facts: RoomFacts = DM): RoomDirectory {
  return { async facts() { return facts; } };
}

function memberDirectory(members: readonly string[]): RoomDirectory {
  return {
    async facts(_roomId, agentMxid) {
      const joined = members.includes(agentMxid);
      return {
        isDirect: joined && members.length === 2,
        agentJoined: joined,
        members,
      };
    },
  };
}

const GROUP: RoomFacts = {
  isDirect: false,
  agentJoined: true,
  members: ['@alice:192.168.66.10', '@dsh-pilot:192.168.66.10', '@dsh-coder:192.168.66.10', '@dsh-ops:192.168.66.10'],
};

async function setup(
  facts: RoomFacts = DM,
  agents?: unknown,
  directory?: RoomDirectory,
  notify?: ConstructorParameters<typeof GatewayApp>[0]['notify'],
) {
  const clock = createFakeClock(0);
  const published: Array<{ subject: string; envelope: InboundEnvelope; msgId: string }> = [];
  const publisher: Publisher = {
    async publish(subject, data, options) {
      published.push({
        subject,
        envelope: JSON.parse(new TextDecoder().decode(data)) as InboundEnvelope,
        msgId: options.msgId,
      });
    },
    async close() {},
  };
  const store = createMemoryStore();
  const app = new GatewayApp({
    config: loadConfig(agents === undefined ? env : { ...env, GW_AGENTS: JSON.stringify(agents) }),
    store,
    publisher,
    platform: {} as PlatformClient,
    roomDirectory: directory ?? directoryOf(facts),
    rng: createSeededRng(7),
    clock,
    ...(notify ? { notify } : {}),
  });
  return { app, clock, published, store };
}

const tick = () => new Promise<void>((r) => setImmediate(r));

describe('入站编排', () => {
  it('三条消息合成一个信封，subject 与 subjectRef 正确', async () => {
    const { app, clock, published } = await setup();
    await app.handleEvent(evt('$1', '那个报告我看了'));
    clock.advance(500);
    await app.handleEvent(evt('$2', '数据好像不对'));
    clock.advance(500);
    await app.handleEvent(evt('$3', '你看下第三页'));
    // B37-I05：三连发判定为分段发送，窗口升到 T2=3000，故虚拟时钟要推到 1000+3000；
    // 断言本身（合成一个信封、subject、msgId）一字未改。
    clock.advance(3200);
    await tick();

    expect(published).toHaveLength(1);
    expect(published[0]?.subject).toBe('dsh.org.corp.business.im-inbound');
    expect(published[0]?.msgId).toBe('$1');
    expect(published[0]?.envelope.subjectRef).toBe('agent:dsh-pilot');
    expect(published[0]?.envelope.text).toBe('那个报告我看了\n数据好像不对\n你看下第三页');
  });

  it('B37-I05 P3：第一条 → 停 1.5s → 第二条，仍合成一个信封（走 loadConfig 默认 T1=2000/T2=3000）', async () => {
    const { app, clock, published } = await setup();
    await app.handleEvent(evt('$seg-1', '那个报告'));
    clock.advance(1500); // 用户停下来想词 1.5s：1500 < T1 下限 1800，首条还没收口
    await app.handleEvent(evt('$seg-2', '我看了'));
    clock.advance(3000); // T2
    await tick();

    expect(published).toHaveLength(1);
    expect(published[0]?.envelope.text).toBe('那个报告\n我看了');
    expect(published[0]?.msgId).toBe('$seg-1');
  });

  it('GW_AGENTS 配了 preset：信封带 agentPreset', async () => {
    const { app, clock, published } = await setup(DM, AGENTS_WITH_PRESET);
    await app.handleEvent(evt('$preset-1', '你好'));
    clock.advance(2400);
    await tick();

    expect(published).toHaveLength(1);
    expect(published[0]?.envelope.agentPreset).toBe('ps_demo_pilot');
  });

  it('GW_AGENTS 未配 preset：信封不带 agentPreset 键', async () => {
    const { app, clock, published } = await setup(DM, AGENTS);
    await app.handleEvent(evt('$preset-2', '你好'));
    clock.advance(2400);
    await tick();

    expect(published).toHaveLength(1);
    const envelope = published[0]?.envelope;
    expect(envelope).toBeDefined();
    if (!envelope) return;
    expect('agentPreset' in envelope).toBe(false);
  });

  it('被通知人回复：routeAgent 之前按 room+sender 打标，不要求 @', async () => {
    const calls: Array<{ roomId: string; targetMxid: string; replyText: string; replyEventId: string }> = [];
    const notify = {
      async markReplied(input: {
        roomId: string;
        targetMxid: string;
        replyText: string;
        replyEventId: string;
      }) {
        calls.push(input);
        return null;
      },
    };
    const { app } = await setup(DM, undefined, undefined, notify);

    await app.handleEvent(evt('$notify-reply', '收到'));

    expect(calls).toEqual([
      {
        roomId: '!dm-dsh-pilot:192.168.66.10',
        targetMxid: '@alice:192.168.66.10',
        replyText: '收到',
        replyEventId: '$notify-reply',
      },
    ]);
  });

  it('打标抛错不阻断 turn 发布（fake store 直接抛）', async () => {
    const base = createMemoryStore();
    const throwingStore: Store = {
      ...base,
      async markNotifyReplied() {
        throw new Error('store down');
      },
    };
    const notify = createNotifyService({
      store: throwingStore,
      dm: {
        async ensureDm({ agentId, targetMxid }) {
          return { agentId, targetMxid, roomId: '!dm:hs', created: true };
        },
        async sendMessage({ agentId, targetMxid, text }) {
          return {
            agentId,
            targetMxid,
            roomId: '!dm:hs',
            eventId: '$e1',
            created: true,
            textLength: [...text].length,
            txnId: 'txn-1',
          };
        },
      },
      agents: [{ id: 'dsh-pilot', localpart: 'dsh-pilot' }],
      maxChars: 4000,
      log: () => {},
    });
    const { app, clock, published } = await setup(DM, undefined, undefined, notify);

    await app.handleEvent(evt('$notify-reply-throw', '收到'));
    clock.advance(2400);
    await tick();

    expect(published).toHaveLength(1);
    expect(published[0]?.envelope.text).toBe('收到');
  });

  it('重复 event_id 只处理一次', async () => {
    const { app, clock, published } = await setup();
    await app.handleEvent(evt('$dup', '在吗'));
    await app.handleEvent(evt('$dup', '在吗'));
    clock.advance(2400);
    await tick();
    expect(published).toHaveLength(1);
    expect(published[0]?.envelope.text).toBe('在吗');
  });

  it('非消息事件不触发', async () => {
    const { app, clock, published } = await setup();
    await app.handleEvent(evt('$r', '', { type: 'm.room.member' }));
    clock.advance(5000);
    await tick();
    expect(published).toHaveLength(0);
  });

  it('@dsh-* 自己的消息不触发，且不写路由审计', async () => {
    const { app, clock, published, store } = await setup();
    await app.handleEvent(evt('$self', '我是机器人', { sender: '@dsh-pilot:192.168.66.10' }));
    clock.advance(5000);
    await tick();
    expect(published).toHaveLength(0);
    expect((await store.listAudit?.()) ?? []).toEqual([]);
  });

  it('会话键确定且可复用', async () => {
    const { app, clock, published } = await setup();
    await app.handleEvent(evt('$a', '第一次'));
    clock.advance(2400);
    await tick();
    await app.handleEvent(evt('$b', '第二次'));
    clock.advance(2400);
    await tick();

    expect(published).toHaveLength(2);
    expect(published[0]?.envelope.sessionId).toBe(published[1]?.envelope.sessionId);
    expect(published[0]?.envelope.sessionId).toMatch(/^im-dm-[0-9a-f]{32}$/);
  });

  it('"取消"直接终止会话，不进合并', async () => {
    const clock = createFakeClock(0);
    const store = createMemoryStore();
    await store.putSession({
      mapKey: sessionMapKey('dsh-pilot', '!dm-dsh-pilot:192.168.66.10', '', '@alice:192.168.66.10'),
      sessionId: 'im-dm-live',
      agentId: 'dsh-pilot',
      roomId: '!dm-dsh-pilot:192.168.66.10',
      threadRoot: '',
      userId: '@alice:192.168.66.10',
    });
    const deleted: string[] = [];
    const published: unknown[] = [];
    const app = new GatewayApp({
      config: loadConfig(env),
      store,
      publisher: {
        async publish(subject, data) {
          published.push({ subject, data });
        },
        async close() {},
      },
      platform: {
        async deleteSession(sessionId: string) {
          deleted.push(sessionId);
        },
      } as unknown as PlatformClient,
      roomDirectory: directoryOf(),
      rng: createSeededRng(3),
      clock,
    });

    await app.handleEvent(evt('$cancel', '取消'));
    clock.advance(5000);
    await tick();

    expect(deleted).toEqual(['im-dm-live']);
    expect(published).toHaveLength(0);
  });

  it('合并投递后写一条审计', async () => {
    const clock = createFakeClock(0);
    const store = createMemoryStore();
    const app = new GatewayApp({
      config: loadConfig(env),
      store,
      publisher: { async publish() {}, async close() {} },
      platform: {} as PlatformClient,
      roomDirectory: directoryOf(),
      rng: createSeededRng(17),
      clock,
    });

    await app.handleEvent(evt('$audit', '记一下'));
    clock.advance(2400);
    await tick();

    const audit = await store.listAudit?.();
    expect(audit?.map((a) => a.action)).toContain('turn.published');
    const entry = audit?.find((a) => a.action === 'turn.published');
    expect(entry?.senderMxid).toBe('@alice:192.168.66.10');
    expect(entry?.agentId).toBe('dsh-pilot');
  });

  it('信封 deadline 等于 TTL 之后', async () => {
    const { app, clock, published } = await setup();
    await app.handleEvent(evt('$d', 'x'));
    clock.advance(2400);
    await tick();
    const env0 = published[0]?.envelope;
    expect(env0).toBeDefined();
    if (!env0) return;
    const delta = Date.parse(env0.deadline) - Date.parse(env0.occurredAt);
    expect(delta).toBe(300_000);
  });

  it('文件消息：信封带 mxc 附件，正文补附件说明', async () => {
    const { app, clock, published } = await setup();
    await app.handleEvent({
      event_id: '$file-1',
      room_id: '!dm-dsh-pilot:192.168.66.10',
      sender: '@alice:192.168.66.10',
      type: 'm.room.message',
      content: {
        msgtype: 'm.file',
        body: '报告.pdf',
        url: 'mxc://hs/m1',
        info: { size: 2048, mimetype: 'application/pdf' },
      },
    });
    clock.advance(2400);
    await tick();

    expect(published).toHaveLength(1);
    expect(published[0]?.envelope.attachments).toEqual([
      { mxc: 'mxc://hs/m1', name: '报告.pdf', size: 2048, mime: 'application/pdf' },
    ]);
    expect(published[0]?.envelope.text).toBe('[附件] 报告.pdf（application/pdf，2.0KB）');
  });

  it('群房间（三人）没 @ 智能体：不触发', async () => {
    const { app, clock, published } = await setup({ isDirect: false, agentJoined: true });
    await app.handleEvent(evt('$g1', '大家好，今天讨论一下'));
    clock.advance(5000);
    await tick();
    expect(published).toHaveLength(0);
  });

  it('群房间里 @ 到智能体：触发', async () => {
    const { app, clock, published } = await setup({ isDirect: false, agentJoined: true });
    await app.handleEvent(evt('$g2', '@dsh-pilot 帮忙看下'));
    clock.advance(2400);
    await tick();
    expect(published).toHaveLength(1);
  });

  it('智能体不在房里：不触发（AS 在房不等于智能体在房）', async () => {
    const { app, clock, published } = await setup({ isDirect: false, agentJoined: false });
    await app.handleEvent(evt('$g3', '@dsh-pilot 帮忙看下'));
    clock.advance(5000);
    await tick();
    expect(published).toHaveLength(0);
  });

  it('三 agent 同群，分别 @ 到各自 agent：各回一次且 session 不串', async () => {
    const roomId = '!group:192.168.66.10';
    const { app, clock, published, store } = await setup(GROUP, AGENTS, memberDirectory(GROUP.members ?? []));
    const mention = (eventId: string, localpart: string) =>
      app.handleEvent(
        evt(eventId, `@${localpart} 看一下`, {
          room_id: roomId,
          content: {
            msgtype: 'm.text',
            body: `@${localpart} 看一下`,
            'm.mentions': { user_ids: [`@${localpart}:192.168.66.10`] },
          },
        }),
      );

    await mention('$m-pilot', 'dsh-pilot');
    clock.advance(2400);
    await tick();
    await mention('$m-coder', 'dsh-coder');
    clock.advance(2400);
    await tick();
    await mention('$m-ops', 'dsh-ops');
    clock.advance(2400);
    await tick();

    expect(published.map((item) => item.envelope.subjectRef)).toEqual(['agent:dsh-pilot', 'agent:dsh-coder', 'agent:dsh-ops']);
    const sessionIds = published.map((item) => item.envelope.sessionId);
    expect(new Set(sessionIds).size).toBe(3);
    for (const agentId of ['dsh-pilot', 'dsh-coder', 'dsh-ops']) {
      const row = await store.getSession(
        sessionMapKey(agentId, roomId, '', '@alice:192.168.66.10'),
      );
      expect(row?.agentId).toBe(agentId);
      expect(sessionIds).toContain(row?.sessionId);
    }
  });

  it('私聊没有 mention：按唯一 @dsh-* 成员选 coder，pilot 不回', async () => {
    const members = ['@alice:192.168.66.10', '@dsh-coder:192.168.66.10'];
    const { app, clock, published } = await setup(undefined, AGENTS, memberDirectory(members));
    await app.handleEvent(evt('$dm-coder', '你好', { room_id: '!dm-coder:192.168.66.10' }));
    clock.advance(2400);
    await tick();
    expect(published).toHaveLength(1);
    expect(published[0]?.envelope.subjectRef).toBe('agent:dsh-coder');
  });

  it('一条消息同时 @ 两个 agent：按配置顺序回 pilot，审计记录被忽略的 coder', async () => {
    const roomId = '!group:192.168.66.10';
    const { app, clock, published, store } = await setup(GROUP, AGENTS, memberDirectory(GROUP.members ?? []));
    await app.handleEvent(
      evt('$multi', '@dsh-pilot @dsh-coder 一起看', {
        room_id: roomId,
        content: {
          msgtype: 'm.text',
          body: '@dsh-pilot @dsh-coder 一起看',
          'm.mentions': {
            user_ids: ['@dsh-pilot:192.168.66.10', '@dsh-coder:192.168.66.10'],
          },
        },
      }),
    );
    clock.advance(2400);
    await tick();

    expect(published).toHaveLength(1);
    expect(published[0]?.envelope.subjectRef).toBe('agent:dsh-pilot');
    const audit = await store.listAudit?.();
    const route = audit?.find((entry) => entry.action === 'agent.route.multi_mention_ignored');
    expect(route?.detail).toMatchObject({
      source: 'm.mentions',
      selectedAgentId: 'dsh-pilot',
      ignoredAgentIds: ['dsh-coder'],
    });
    expect(await store.getSession(sessionMapKey('dsh-coder', roomId, '', '@alice:192.168.66.10'))).toBeNull();
  });

  it('body 同时 @ 两个 agent（无 m.mentions）：同样按配置顺序并审计', async () => {
    const roomId = '!group:192.168.66.10';
    const { app, clock, published, store } = await setup(GROUP, AGENTS, memberDirectory(GROUP.members ?? []));
    await app.handleEvent(evt('$body-multi', '@dsh-pilot @dsh-coder 一起看', { room_id: roomId }));
    clock.advance(2400);
    await tick();

    expect(published).toHaveLength(1);
    expect(published[0]?.envelope.subjectRef).toBe('agent:dsh-pilot');
    const route = (await store.listAudit?.())?.find((entry) => entry.action === 'agent.route.multi_mention_ignored');
    expect(route?.detail).toMatchObject({ source: 'body', ignoredAgentIds: ['dsh-coder'] });
  });

  it('body 的 @localpart 带词边界：@dsh-pilot2 不吃 @dsh-pilot', async () => {
    const { app, clock, published } = await setup(GROUP, AGENTS, memberDirectory(GROUP.members ?? []));
    await app.handleEvent(evt('$boundary', '@dsh-pilot2 你好', { room_id: '!group:192.168.66.10' }));
    clock.advance(5000);
    await tick();
    expect(published).toHaveLength(0);
  });

  it('rooms 非空时 ACL 不放宽：未列出的房间不能被 @ 触发', async () => {
    const agents = [
      { id: 'dsh-pilot', localpart: 'dsh-pilot', rooms: ['!other:192.168.66.10'] },
      { id: 'dsh-coder', localpart: 'dsh-coder', rooms: [] },
    ];
    const roomId = '!group:192.168.66.10';
    const { app, clock, published } = await setup(
      GROUP,
      agents,
      memberDirectory(['@alice:192.168.66.10', '@dsh-pilot:192.168.66.10', '@dsh-coder:192.168.66.10']),
    );

    await app.handleEvent(evt('$acl-pilot', '@dsh-pilot 你好', { room_id: roomId }));
    clock.advance(5000);
    await tick();
    expect(published).toHaveLength(0);

    await app.handleEvent(evt('$acl-coder', '@dsh-coder 你好', { room_id: roomId }));
    clock.advance(2400);
    await tick();
    expect(published).toHaveLength(1);
    expect(published[0]?.envelope.subjectRef).toBe('agent:dsh-coder');
  });
});
