import { describe, expect, it } from 'vitest';
import { buildSchemaSql, createMemoryStore, createPgStore, sessionMapKey } from '../src/store.js';

describe('幂等', () => {
  it('首次 true，重复 false', async () => {
    const s = createMemoryStore();
    expect(await s.markProcessed({ eventId: '$e1', roomId: '!r', senderMxid: '@a:x' })).toBe(true);
    expect(await s.markProcessed({ eventId: '$e1', roomId: '!r', senderMxid: '@a:x' })).toBe(false);
  });

  it('不同事件互不影响', async () => {
    const s = createMemoryStore();
    await s.markProcessed({ eventId: '$e1', roomId: '!r', senderMxid: '@a:x' });
    expect(await s.markProcessed({ eventId: '$e2', roomId: '!r', senderMxid: '@a:x' })).toBe(true);
  });
});

describe('会话映射', () => {
  it('同一个键取回同一行', async () => {
    const s = createMemoryStore();
    const key = sessionMapKey('dsh-pilot', '!r:x', '$root', 'u-1');
    await s.putSession({
      mapKey: key,
      sessionId: 'im-th-abc',
      agentId: 'dsh-pilot',
      roomId: '!r:x',
      threadRoot: '$root',
      userId: 'u-1',
    });
    expect((await s.getSession(key))?.sessionId).toBe('im-th-abc');
  });

  it('没有映射返回 null', async () => {
    const s = createMemoryStore();
    expect(await s.getSession('nope')).toBeNull();
  });

  it('键包含四个维度且顺序固定', () => {
    expect(sessionMapKey('a', 'r', 't', 'u')).toBe('a|r|t|u');
  });
});

describe('身份映射', () => {
  it('按 mxid 幂等写入并保留 agentId', async () => {
    const s = createMemoryStore();
    const row = {
      mxid: '@dsh-pilot:hs',
      agentId: 'dsh-pilot',
      dshUserId: 'im-dsh-pilot',
      displayName: '小豆',
    };
    await s.putIdentity(row);
    await s.putIdentity({ ...row, displayName: '小豆2' });
    expect(await s.getIdentity('@dsh-pilot:hs')).toMatchObject({ agentId: 'dsh-pilot', displayName: '小豆2' });
    expect(await s.listIdentities?.()).toHaveLength(1);
  });
});

describe('出站游标', () => {
  it('默认 0，可自增', async () => {
    const s = createMemoryStore();
    expect(await s.getCursor('im-dm-1')).toBe(0);
    await s.setCursor('im-dm-1', 42);
    expect(await s.getCursor('im-dm-1')).toBe(42);
  });
});

describe('DM 房间映射', () => {
  it('未命中返回 null', async () => {
    const s = createMemoryStore();
    expect(await s.getDmRoom('dsh-pilot', '@u:hs')).toBeNull();
  });

  it('写入后命中同一行', async () => {
    const s = createMemoryStore();
    await s.putDmRoom({ agentId: 'dsh-pilot', targetMxid: '@u:hs', roomId: '!dm:hs' });
    expect(await s.getDmRoom('dsh-pilot', '@u:hs')).toMatchObject({
      agentId: 'dsh-pilot',
      targetMxid: '@u:hs',
      roomId: '!dm:hs',
    });
  });

  it('同键重复写覆盖 room_id', async () => {
    const s = createMemoryStore();
    await s.putDmRoom({ agentId: 'dsh-pilot', targetMxid: '@u:hs', roomId: '!dm1:hs' });
    await s.putDmRoom({ agentId: 'dsh-pilot', targetMxid: '@u:hs', roomId: '!dm2:hs' });
    expect((await s.getDmRoom('dsh-pilot', '@u:hs'))?.roomId).toBe('!dm2:hs');
    expect(await s.listDmRooms?.()).toHaveLength(1);
  });

  it('不同 target 互不影响', async () => {
    const s = createMemoryStore();
    await s.putDmRoom({ agentId: 'dsh-pilot', targetMxid: '@u:hs', roomId: '!dm1:hs' });
    await s.putDmRoom({ agentId: 'dsh-pilot', targetMxid: '@v:hs', roomId: '!dm2:hs' });
    expect((await s.getDmRoom('dsh-pilot', '@u:hs'))?.roomId).toBe('!dm1:hs');
    expect((await s.getDmRoom('dsh-pilot', '@v:hs'))?.roomId).toBe('!dm2:hs');
  });

  it('不同 agent 互不影响', async () => {
    const s = createMemoryStore();
    await s.putDmRoom({ agentId: 'dsh-pilot', targetMxid: '@u:hs', roomId: '!dm1:hs' });
    await s.putDmRoom({ agentId: 'dsh-crew', targetMxid: '@u:hs', roomId: '!dm2:hs' });
    expect((await s.getDmRoom('dsh-pilot', '@u:hs'))?.roomId).toBe('!dm1:hs');
    expect((await s.getDmRoom('dsh-crew', '@u:hs'))?.roomId).toBe('!dm2:hs');
  });
});

describe('PG 实现的安全边界', () => {
  it('非法 schema 名拒绝连接', async () => {
    await expect(createPgStore('postgres://x', 'bad;drop')).rejects.toThrow(/schema/);
  });
});

describe('建表脚本', () => {
  it('schema.sql 里没有残留默认 schema 名，且目标 schema 被替换', () => {
    const sql = buildSchemaSql('tenant_a');
    expect(sql).toContain('CREATE SCHEMA IF NOT EXISTS tenant_a');
    expect(sql).toContain('tenant_a.processed_events');
    expect(sql).not.toContain('matrix_gw');
  });

  it('包含 dm_room_map 表与 room_id 唯一索引', () => {
    const sql = buildSchemaSql('matrix_gw');
    expect(sql).toContain('dm_room_map');
    expect(sql).toContain('dm_room_map_room_idx');
  });
});
