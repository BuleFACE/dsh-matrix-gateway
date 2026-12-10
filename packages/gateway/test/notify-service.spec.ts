import { describe, expect, it, vi } from 'vitest';
import { DmError } from '../src/dm-service.js';
import { createNotifyService, truncateCodePoints } from '../src/notify-service.js';
import { createMemoryStore, type NotifyTaskRow, type Store } from '../src/store.js';

const AGENTS = [{ id: 'dsh-pilot', localpart: 'dsh-pilot' }];

function makeDm(options: {
  ensureError?: (target: string) => Error | undefined;
  sendError?: (target: string) => Error | undefined;
} = {}) {
  const ensureDm = vi.fn(async ({ agentId, targetMxid }: { agentId: string; targetMxid: string }) => {
    const err = options.ensureError?.(targetMxid);
    if (err) throw err;
    return { agentId, targetMxid, roomId: `!dm-${targetMxid}`, created: true };
  });
  const sendMessage = vi.fn(
    async ({ agentId, targetMxid, text }: { agentId: string; targetMxid: string; text: string }) => {
      const err = options.sendError?.(targetMxid);
      if (err) throw err;
      return {
        agentId,
        targetMxid,
        roomId: `!dm-${targetMxid}`,
        eventId: `$evt-${targetMxid}`,
        created: true,
        textLength: [...text].length,
        txnId: `txn-${targetMxid}`,
      };
    },
  );
  return { ensureDm, sendMessage };
}

function makeService(
  dm = makeDm(),
  store: Store = createMemoryStore(),
  maxChars = 10,
  newBatchId: () => string = () => 'ntf-20261211103000-a1b2c3d4',
) {
  return createNotifyService({
    store,
    dm,
    agents: AGENTS,
    maxChars,
    newBatchId,
    log: () => {},
  });
}

describe('MG-12 notify-service', () => {
  it('批量发送：去重、保序、逐目标 sent + event_id', async () => {
    const dm = makeDm();
    const store = createMemoryStore();
    const service = makeService(dm, store);

    const result = await service.notifyBatch({
      agentId: 'dsh-pilot',
      targets: ['@demo2:hs', ' @demo3:hs ', '@demo2:hs'],
      text: '明早 9:00 开会',
      ttlHours: 24,
      tag: 'meeting',
    });

    expect(result.batchId).toBe('ntf-20261211103000-a1b2c3d4');
    expect(result.items).toEqual([
      { targetMxid: '@demo2:hs', status: 'sent', eventId: '$evt-@demo2:hs' },
      { targetMxid: '@demo3:hs', status: 'sent', eventId: '$evt-@demo3:hs' },
    ]);
    expect(dm.ensureDm).toHaveBeenCalledTimes(2);
    expect(dm.sendMessage).toHaveBeenCalledTimes(2);
    const rows = await store.listNotifyTasksByBatch(result.batchId);
    expect(rows.map((row) => [row.targetMxid, row.status, row.eventId])).toEqual([
      ['@demo2:hs', 'sent', '$evt-@demo2:hs'],
      ['@demo3:hs', 'sent', '$evt-@demo3:hs'],
    ]);
  });

  it('部分失败：白名单外 TARGET_NOT_ALLOWED 与发送失败都不回滚其他目标', async () => {
    const dm = makeDm({
      ensureError: (target) =>
        target === '@bad:hs' ? new DmError('TARGET_NOT_ALLOWED', 403, 'TARGET_NOT_ALLOWED') : undefined,
      sendError: (target) =>
        target === '@sendfail:hs' ? new DmError('MATRIX_UPSTREAM_FAILED', 502, 'boom') : undefined,
    });
    const store = createMemoryStore();
    const service = makeService(dm, store);

    const result = await service.notifyBatch({
      agentId: 'dsh-pilot',
      targets: ['@ok:hs', '@bad:hs', '@sendfail:hs'],
      text: '请确认',
    });

    expect(result.items).toEqual([
      { targetMxid: '@ok:hs', status: 'sent', eventId: '$evt-@ok:hs' },
      { targetMxid: '@bad:hs', status: 'failed', code: 'TARGET_NOT_ALLOWED', message: 'TARGET_NOT_ALLOWED' },
      { targetMxid: '@sendfail:hs', status: 'failed', code: 'MATRIX_UPSTREAM_FAILED', message: 'boom' },
    ]);
    const rows = await store.listNotifyTasksByBatch(result.batchId);
    expect(rows.map((row) => [row.targetMxid, row.status, row.failCode])).toEqual([
      ['@ok:hs', 'sent', undefined],
      ['@sendfail:hs', 'failed', 'MATRIX_UPSTREAM_FAILED'],
    ]);
  });

  it('入参边界：空 targets / 超 20 / 超长 / ttl 越界 / 未知 agent 都在打网关前拒绝', async () => {
    const dm = makeDm();
    const service = makeService(dm);

    await expect(
      service.notifyBatch({ agentId: 'dsh-pilot', targets: [], text: 'hi' }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      service.notifyBatch({
        agentId: 'dsh-pilot',
        targets: Array.from({ length: 21 }, (_, i) => `@u${i}:hs`),
        text: 'hi',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      service.notifyBatch({ agentId: 'dsh-pilot', targets: ['@u:hs'], text: '12345678901' }),
    ).rejects.toMatchObject({ code: 'TEXT_TOO_LONG' });
    await expect(
      service.notifyBatch({ agentId: 'dsh-pilot', targets: ['@u:hs'], text: 'hi', ttlHours: 0 }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      service.notifyBatch({ agentId: 'nope', targets: ['@u:hs'], text: 'hi' }),
    ).rejects.toMatchObject({ code: 'UNKNOWN_AGENT' });
    expect(dm.ensureDm).not.toHaveBeenCalled();
    expect(dm.sendMessage).not.toHaveBeenCalled();
  });

  it('状态查询：只允许发起方；过期返回 expired；replyText 按码点截断 500', async () => {
    const base = createMemoryStore();
    const longReply = '回'.repeat(600);
    const row: NotifyTaskRow = {
      id: 1,
      batchId: 'ntf-1',
      agentId: 'dsh-pilot',
      targetMxid: '@demo2:hs',
      roomId: '!dm:hs',
      eventId: '$e1',
      requestText: '通知',
      status: 'expired',
      replyText: longReply,
      createdAt: '2026-12-10T00:00:00.000Z',
      expiresAt: '2026-12-10T01:00:00.000Z',
    };
    const store = {
      ...base,
      async listNotifyTasksByBatch() {
        return [row];
      },
    } satisfies Store;
    const service = makeService(makeDm(), store);

    const result = await service.getStatus({ agentId: 'dsh-pilot', batchId: 'ntf-1' });
    expect(result.items).toEqual([
      {
        targetMxid: '@demo2:hs',
        status: 'expired',
        eventId: '$e1',
        replyText: truncateCodePoints(longReply, 500),
        expiresAt: '2026-12-10T01:00:00.000Z',
      },
    ]);
    await expect(service.getStatus({ agentId: 'dsh-ops', batchId: 'ntf-1' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('回执打标：命中最新 sent 行、正文截断、重复 reply_event_id 不重复写', async () => {
    const dm = makeDm();
    const store = createMemoryStore();
    const service = makeService(dm, store);
    const batch = await service.notifyBatch({
      agentId: 'dsh-pilot',
      targets: ['@demo2:hs'],
      text: '请确认',
    });
    const roomId = '!dm-@demo2:hs';
    const replyText = '收'.repeat(600);

    const first = await service.markReplied({
      roomId,
      targetMxid: '@demo2:hs',
      replyText,
      replyEventId: '$reply-1',
    });
    expect(first).toEqual({
      batchId: batch.batchId,
      targetMxid: '@demo2:hs',
      replyEventId: '$reply-1',
    });

    const status = await service.getStatus({ agentId: 'dsh-pilot', batchId: batch.batchId });
    expect(status.items[0]).toMatchObject({
      targetMxid: '@demo2:hs',
      status: 'replied',
      replyText: truncateCodePoints(replyText, 500),
      repliedAt: expect.any(String),
    });

    const audit = (await store.listAudit?.()) ?? [];
    const entry = audit.find((item) => item.action === 'im.notify.replied');
    expect(entry?.detail).toMatchObject({
      batchId: batch.batchId,
      replyEventId: '$reply-1',
      replyLength: 600,
    });
    expect(entry?.detail).not.toHaveProperty('replyText');

    expect(
      await service.markReplied({
        roomId,
        targetMxid: '@demo2:hs',
        replyText: '第二次',
        replyEventId: '$reply-1',
      }),
    ).toBeNull();
    expect((await store.listAudit?.())?.filter((item) => item.action === 'im.notify.replied')).toHaveLength(1);
  });

  it('回执打标命中同一房间+人的最新 sent 行，旧批次保持 sent', async () => {
    const store = createMemoryStore();
    let seq = 0;
    const service = makeService(makeDm(), store, 10, () => `ntf-20261211103000-${String(seq++).padStart(8, '0')}`);
    const first = await service.notifyBatch({ agentId: 'dsh-pilot', targets: ['@demo2:hs'], text: '第一封' });
    const second = await service.notifyBatch({ agentId: 'dsh-pilot', targets: ['@demo2:hs'], text: '第二封' });
    expect(second.batchId).not.toBe(first.batchId);

    await service.markReplied({
      roomId: '!dm-@demo2:hs',
      targetMxid: '@demo2:hs',
      replyText: '收到',
      replyEventId: '$reply-latest',
    });

    const firstStatus = await service.getStatus({ agentId: 'dsh-pilot', batchId: first.batchId });
    const secondStatus = await service.getStatus({ agentId: 'dsh-pilot', batchId: second.batchId });
    expect(firstStatus.items[0]?.status).toBe('sent');
    expect(secondStatus.items[0]?.status).toBe('replied');
    expect(secondStatus.items[0]?.replyText).toBe('收到');
  });
});
