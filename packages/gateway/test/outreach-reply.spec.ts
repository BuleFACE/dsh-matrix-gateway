/**
 * B40-G08 验收：im_send 记发起人 + batch，目标回话时把 `replyContext` 带进信封。
 *
 * 口径：issue #85 评论 7683336525（项目负责人裁决）。
 * 六条验收逐条对应下面的 it 标题，编号写在标题里便于对照派单。
 */
import { createFakeClock, createSeededRng } from '@dsh-matrix/behavior';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { GatewayApp } from '../src/app.js';
import type { InboundEnvelope, Publisher } from '../src/bus.js';
import { loadConfig } from '../src/config.js';
import type { DmService } from '../src/dm-service.js';
import type { MediaTransport } from '../src/files.js';
import { createImSendService, ImSendError, type ImSendService } from '../src/im-send.js';
import type { MatrixEvent } from '../src/http.js';
import { createInternalServer, type InternalHandlers } from '../src/internal-http.js';
import type { MatrixSender } from '../src/matrix.js';
import { createNotifyService } from '../src/notify-service.js';
import { createOutreachBatchService, type OutreachBatchService } from '../src/outreach-batch.js';
import { PlatformClient } from '../src/platform.js';
import type { RoomDirectory, RoomFacts } from '../src/room.js';
import { createMemoryStore, type Store } from '../src/store.js';

const SERVER = '192.168.66.10';
const ALICE = `@alice:${SERVER}`;
const BOB = `@bob:${SERVER}`;
const MALLORY = `@mallory:${SERVER}`;
const DM_ROOM = `!dm-dsh-pilot-bob:${SERVER}`;

const env = {
  MATRIX_SERVER_NAME: SERVER,
  MATRIX_AS_TOKEN: 'as',
  MATRIX_HS_TOKEN: 'hs',
  PLATFORM_INTERNAL_TOKEN: 'p',
  C7_INTERNAL_TOKEN: 'c',
  GW_PG_URL: 'postgres://x',
  DSH_ORG_ID: 'corp',
};

const DM: RoomFacts = { isDirect: true, agentJoined: true };
const directoryOf = (facts: RoomFacts = DM): RoomDirectory => ({ async facts() { return facts; } });

/** 已接线 outreach 的 im-send：假 dm / 假 sender，真 memory store。 */
function imSendFixture(store: Store): {
  service: ImSendService;
  outreach: OutreachBatchService;
  sendContent: ReturnType<typeof vi.fn>;
} {
  const outreach = createOutreachBatchService({ store, log: () => {} });
  const sendContent = vi.fn(async ({ roomId }: { roomId: string }) => ({ eventId: `$ev-${roomId}` }));
  const dm = {
    async ensureDm({ agentId, targetMxid }: { agentId: string; targetMxid: string }) {
      return { agentId, targetMxid, roomId: DM_ROOM, created: false };
    },
  };
  const media = {
    sizeOf: vi.fn(async () => 1),
    download: vi.fn(async () => ({ data: new Uint8Array([1]), mime: 'text/plain', size: 1 })),
    upload: vi.fn(async () => 'mxc://hs/x'),
    sendFile: vi.fn(async () => undefined),
    sendText: vi.fn(async () => undefined),
  };
  const service = createImSendService({
    dm: dm as unknown as Pick<DmService, 'ensureDm'>,
    sender: { sendContent } as unknown as Pick<MatrixSender, 'sendContent'>,
    media: media as unknown as MediaTransport,
    agents: [{ id: 'dsh-pilot', localpart: 'dsh-pilot' }],
    serverName: SERVER,
    maxChars: 4000,
    outreach,
    newBatchId: () => 'otr-fixed-0001',
    log: () => {},
  });
  return { service, outreach, sendContent };
}

async function codeOf(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ImSendError);
    return (err as ImSendError).code;
  }
  throw new Error('expected throw');
}

function replyEvent(id: string, body: string, sender = BOB): MatrixEvent {
  return {
    event_id: id,
    room_id: DM_ROOM,
    sender,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body },
  };
}

async function gatewayWith(outreach: OutreachBatchService | undefined, store: Store) {
  const clock = createFakeClock(0);
  const published: InboundEnvelope[] = [];
  const publisher: Publisher = {
    async publish(_subject, data) {
      published.push(JSON.parse(new TextDecoder().decode(data)) as InboundEnvelope);
    },
    async close() {},
  };
  const app = new GatewayApp({
    config: loadConfig(env),
    store,
    publisher,
    platform: {} as PlatformClient,
    roomDirectory: directoryOf(),
    rng: createSeededRng(7),
    clock,
    ...(outreach ? { outreach } : {}),
    log: () => {},
  });
  return { app, clock, published };
}

const tick = () => new Promise<void>((r) => setImmediate(r));

/** internal-http 的必填两个 handler：本条只测 imSend，其余给不会走到的桩。 */
function emptyHandlers(): InternalHandlers {
  return {
    async ensureDm({ agentId, targetMxid }) {
      return { agentId, targetMxid, roomId: DM_ROOM, created: false };
    },
    async sendMessage({ agentId, targetMxid }) {
      return { agentId, targetMxid, roomId: DM_ROOM, eventId: '$x', created: false, textLength: 0 };
    },
  };
}

describe('B40-G08 im_send 发起人与 batch', () => {
  it('验收 1：带合法 fromMxid ⇒ 发送成功，notify_task 落 kind=outreach 且 from_mxid 正确', async () => {
    const store = createMemoryStore();
    // A( alice ) 是这个 agent 聊过的人（dm_room_map 有记录）⇒ 放行
    await store.putDmRoom({ agentId: 'dsh-pilot', targetMxid: ALICE, roomId: DM_ROOM });
    const { service, sendContent } = imSendFixture(store);

    const result = await service.send({
      agentId: 'dsh-pilot',
      to: [BOB],
      type: 'text',
      content: { text: '这单我批了' },
      fromMxid: ALICE,
    });

    expect(result.items.map((item) => item.status)).toEqual(['sent']);
    expect(sendContent).toHaveBeenCalledOnce();
    expect(result.batchId).toBe('otr-fixed-0001');

    const rows = await store.listNotifyTasksByBatch('otr-fixed-0001');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      batchId: 'otr-fixed-0001',
      agentId: 'dsh-pilot',
      targetMxid: BOB,
      roomId: DM_ROOM,
      status: 'sent',
      kind: 'outreach',
      fromMxid: ALICE,
      eventId: `$ev-${DM_ROOM}`,
    });
    expect(Number.isNaN(Date.parse(rows[0]!.expiresAt))).toBe(false);
  });

  it('验收 2：带 agent 没聊过的 mxid ⇒ 拒 FROM_NOT_ALLOWED、不发送、有审计', async () => {
    const store = createMemoryStore();
    await store.putDmRoom({ agentId: 'dsh-pilot', targetMxid: ALICE, roomId: DM_ROOM });
    const { service, sendContent } = imSendFixture(store);

    expect(
      await codeOf(() =>
        service.send({
          agentId: 'dsh-pilot',
          to: [BOB],
          type: 'text',
          content: { text: '这单我批了' },
          fromMxid: MALLORY,
        }),
      ),
    ).toBe('FROM_NOT_ALLOWED');

    // 校验不过就阻断发送：一条都没发、一行 batch 都没落
    expect(sendContent).not.toHaveBeenCalled();
    expect(await store.listNotifyTasksByBatch('otr-fixed-0001')).toEqual([]);

    const audit = (await store.listAudit?.()) ?? [];
    expect(audit.map((entry) => entry.action)).toContain('im.send.from_not_allowed');
    expect(audit.find((entry) => entry.action === 'im.send.from_not_allowed')).toMatchObject({
      agentId: 'dsh-pilot',
      senderMxid: MALLORY,
      detail: { reason: 'FROM_NOT_ALLOWED' },
    });
  });

  it('fromMxid 形态非法 ⇒ INVALID_INPUT（不查库、不发送）', async () => {
    const store = createMemoryStore();
    const { service, sendContent } = imSendFixture(store);
    expect(
      await codeOf(() =>
        service.send({ agentId: 'dsh-pilot', to: [BOB], type: 'text', content: { text: 'hi' }, fromMxid: 'alice' }),
      ),
    ).toBe('INVALID_INPUT');
    expect(sendContent).not.toHaveBeenCalled();
  });

  it('未接线 outreach 时给 fromMxid ⇒ fail-closed 拒 FROM_NOT_ALLOWED', async () => {
    const media = { sizeOf: vi.fn(), download: vi.fn(), upload: vi.fn(), sendFile: vi.fn(), sendText: vi.fn() };
    const service = createImSendService({
      dm: { ensureDm: vi.fn() } as unknown as Pick<DmService, 'ensureDm'>,
      sender: { sendContent: vi.fn() } as unknown as Pick<MatrixSender, 'sendContent'>,
      media: media as unknown as MediaTransport,
      agents: [{ id: 'dsh-pilot', localpart: 'dsh-pilot' }],
      serverName: SERVER,
      maxChars: 4000,
      log: () => {},
    });
    expect(
      await codeOf(() =>
        service.send({ agentId: 'dsh-pilot', to: [BOB], type: 'text', content: { text: 'hi' }, fromMxid: ALICE }),
      ),
    ).toBe('FROM_NOT_ALLOWED');
  });
});

describe('B40-G08 端到端：真 HTTP 端口 + 真 service + memory store', () => {
  it('验收 1/2：POST /internal/im/send 带合法 fromMxid ⇒ 200 且落 outreach 行；未知对话者 ⇒ 403 FROM_NOT_ALLOWED', async () => {
    const store = createMemoryStore();
    await store.putDmRoom({ agentId: 'dsh-pilot', targetMxid: ALICE, roomId: DM_ROOM });
    const { service } = imSendFixture(store);
    const { server, close } = createInternalServer({
      host: '127.0.0.1',
      port: 0,
      token: 'tok-g08',
      handlers: { ...emptyHandlers(), sendRich: (input) => service.send(input) },
      log: () => {},
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const post = (body: unknown) =>
      fetch(`http://127.0.0.1:${port}/internal/im/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Internal-Token': 'tok-g08' },
        body: JSON.stringify(body),
      });
    try {
      const ok = await post({
        agentId: 'dsh-pilot',
        to: [BOB],
        type: 'text',
        content: { text: '这单我批了' },
        fromMxid: ALICE,
      });
      expect(ok.status).toBe(200);
      const payload = (await ok.json()) as { batchId?: string };
      expect(payload.batchId).toBe('otr-fixed-0001');
      const rows = await store.listNotifyTasksByBatch('otr-fixed-0001');
      expect(rows[0]).toMatchObject({ kind: 'outreach', fromMxid: ALICE, targetMxid: BOB });

      const denied = await post({
        agentId: 'dsh-pilot',
        to: [BOB],
        type: 'text',
        content: { text: '这单我批了' },
        fromMxid: MALLORY,
      });
      expect(denied.status).toBe(403);
      expect(await denied.json()).toMatchObject({ error: { code: 'FROM_NOT_ALLOWED' } });
    } finally {
      await close();
    }
  });
});

describe('B40-G08 回话信封的 replyContext', () => {  it('验收 3：B 回话 ⇒ 信封含 replyContext.fromMxid = A', async () => {
    const store = createMemoryStore();
    const outreach = createOutreachBatchService({ store, log: () => {} });
    await outreach.record({
      batchId: 'otr-20261214-abc12345',
      agentId: 'dsh-pilot',
      targetMxid: BOB,
      roomId: DM_ROOM,
      requestText: '这单我批了',
      eventId: '$out-1',
      fromMxid: ALICE,
    });

    const { app, clock, published } = await gatewayWith(outreach, store);
    await app.handleEvent(replyEvent('$bob-reply-1', '同意'));
    clock.advance(2400);
    await tick();

    expect(published).toHaveLength(1);
    const envelope = published[0]!;
    // 贴原文：这是验收要看的 envelope JSON（replyContext 段）
    expect(JSON.parse(JSON.stringify(envelope.replyContext))).toEqual({
      batchId: 'otr-20261214-abc12345',
      fromMxid: ALICE,
      // sentAt 来自行的 created_at（memory store 用真实时钟），只断言是合法 ISO
      sentAt: expect.any(String),
    });
    expect(Number.isNaN(Date.parse(String(envelope.replyContext?.sentAt)))).toBe(false);
    expect(envelope.text).toBe('同意');

    // 已回执：同一批不会再被认领第二次
    const rows = await store.listNotifyTasksByBatch('otr-20261214-abc12345');
    expect(rows[0]).toMatchObject({ status: 'replied', replyEventId: '$bob-reply-1' });
  });

  it('验收 4：B 回话但无未回执 batch ⇒ 信封不含 replyContext 键', async () => {
    const store = createMemoryStore();
    const outreach = createOutreachBatchService({ store, log: () => {} });
    const { app, clock, published } = await gatewayWith(outreach, store);

    await app.handleEvent(replyEvent('$bob-reply-2', '同意'));
    clock.advance(2400);
    await tick();

    expect(published).toHaveLength(1);
    expect('replyContext' in (published[0] as object)).toBe(false);
  });

  it('已过期 / 已回执 / 没记发起人 ⇒ 都不带 replyContext', async () => {
    // 过期：直接落一行 expires_at 已过的（store 层不校验 ttl，-1 小时即过期）
    for (const kind of ['expired', 'replied', 'no-from'] as const) {
      const store = createMemoryStore();
      const outreach = createOutreachBatchService({ store, log: () => {} });
      await store.createNotifyTask({
        batchId: `otr-${kind}`,
        agentId: 'dsh-pilot',
        targetMxid: BOB,
        roomId: DM_ROOM,
        requestText: '这批通知',
        ttlHours: kind === 'expired' ? -1 : 24,
        kind: 'outreach',
        ...(kind === 'no-from' ? {} : { fromMxid: ALICE }),
      });
      if (kind === 'replied') {
        await store.claimOutreachReply({ roomId: DM_ROOM, targetMxid: BOB, replyText: '收到', replyEventId: '$pre' });
      }

      const { app, clock, published } = await gatewayWith(outreach, store);
      await app.handleEvent(replyEvent(`$bob-${kind}`, '同意'));
      clock.advance(2400);
      await tick();

      expect(published, kind).toHaveLength(1);
      expect('replyContext' in (published[0] as object), kind).toBe(false);
    }
  });

  it('不接线 outreach ⇒ 行为与 G08 之前逐字一致（无 replyContext 键）', async () => {
    const store = createMemoryStore();
    const { app, clock, published } = await gatewayWith(undefined, store);
    await app.handleEvent(replyEvent('$bob-plain', '同意'));
    clock.advance(2400);
    await tick();
    expect(published).toHaveLength(1);
    expect('replyContext' in (published[0] as object)).toBe(false);
  });
});

describe('B40-G08 不污染既有通知接口', () => {
  it('验收 6：getStatus 查 kind=outreach 的 batch ⇒ NOT_FOUND', async () => {
    const store = createMemoryStore();
    const outreach = createOutreachBatchService({ store, log: () => {} });
    await outreach.record({
      batchId: 'otr-status-1',
      agentId: 'dsh-pilot',
      targetMxid: BOB,
      roomId: DM_ROOM,
      requestText: '这单我批了',
      fromMxid: ALICE,
    });
    const notify = createNotifyService({
      store,
      dm: { ensureDm: vi.fn(), sendMessage: vi.fn() } as unknown as Pick<DmService, 'ensureDm' | 'sendMessage'>,
      agents: [{ id: 'dsh-pilot', localpart: 'dsh-pilot' }],
      maxChars: 4000,
      log: () => {},
    });

    await expect(notify.getStatus({ agentId: 'dsh-pilot', batchId: 'otr-status-1' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    });
  });
});

describe('B40-G08 replyContext 的三跳下递', () => {
  it('platform.turn 的 body 带 replyContext（无则不出现该键）', async () => {
    const bodies: unknown[] = [];
    const fakeFetch = (async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body));
      return new Response('', { status: 200 });
    }) as unknown as typeof fetch;
    const client = new PlatformClient({ baseUrl: 'http://p', internalToken: 't', fetch: fakeFetch });
    const ctx = { batchId: 'otr-1', fromMxid: ALICE, sentAt: '2026-12-14T00:00:00.000Z' };

    await client.turn('sid', '同意', undefined, { replyContext: ctx });
    await client.turn('sid', '同意');

    expect(bodies[0]).toEqual({ text: '同意', replyContext: ctx });
    expect(bodies[1]).toEqual({ text: '同意' });
  });
});
