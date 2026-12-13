import { describe, expect, it, vi } from 'vitest';
import { createDmService, DmError, parseDmAllowlist, type DmMatrixLookup } from '../src/dm-service.js';
import { createMemoryStore } from '../src/store.js';
import type { DmRoomPrimitives } from '../src/dm-room.js';
import type { MatrixSender } from '../src/matrix.js';

const SERVER = 'hs';
const AGENTS = [{ id: 'dsh-pilot', localpart: 'dsh-pilot' }];

interface FakeRooms {
  calls: { createDirect: number; invite: number };
  createDirect: DmRoomPrimitives['createDirect'];
  invite: DmRoomPrimitives['invite'];
}

interface FakeRoomsOptions {
  inviteFail?: boolean | undefined;
  createFail?: boolean | undefined;
  /** invite 被调用前的观察点：用来断言「落库先于邀请」。 */
  onInvite?: (() => Promise<void>) | undefined;
}

function fakeRooms(opts?: FakeRoomsOptions): FakeRooms {
  const calls = { createDirect: 0, invite: 0 };
  const createDirect: FakeRooms['createDirect'] = async () => {
    calls.createDirect += 1;
    if (opts?.createFail) throw new Error('createRoom -> 500 boom');
    return { roomId: '!r:hs' };
  };
  const invite: FakeRooms['invite'] = async () => {
    if (opts?.onInvite) await opts.onInvite();
    calls.invite += 1;
    if (opts?.inviteFail) throw new Error('invite !r:hs -> 500 boom');
    return 'invited';
  };
  return { calls, createDirect, invite };
}

/** Matrix 侧事实的替身：`m.direct` / `joined_rooms` 求证到的 1:1 房间。 */
interface FakeLookup {
  calls: Array<{ agentMxid: string; targetMxid: string }>;
  rooms: Array<{ agentMxid: string; targetMxid: string; roomId: string; targetInRoom: boolean }>;
  findDirectRoom: DmMatrixLookup['findDirectRoom'];
}

function fakeLookup(seed: FakeLookup['rooms'] = []): FakeLookup {
  const calls: FakeLookup['calls'] = [];
  const rooms = [...seed];
  const findDirectRoom: DmMatrixLookup['findDirectRoom'] = async (input) => {
    calls.push({ agentMxid: input.agentMxid, targetMxid: input.targetMxid });
    const hit = rooms.find((r) => r.agentMxid === input.agentMxid && r.targetMxid === input.targetMxid);
    return hit ? { roomId: hit.roomId, targetInRoom: hit.targetInRoom } : null;
  };
  return { calls, rooms, findDirectRoom };
}

interface FakeSender {
  calls: Array<{ roomId: string; text: string; sender: string; txnId?: string | undefined }>;
  sendMessage: MatrixSender['sendMessage'];
}

function fakeSender(): FakeSender {
  const calls: FakeSender['calls'] = [];
  const sendMessage: FakeSender['sendMessage'] = async (input) => {
    calls.push({ roomId: input.roomId, text: input.text, sender: input.sender ?? '', txnId: input.txnId });
    return { eventId: '$event:hs' };
  };
  return { calls, sendMessage };
}

interface MakeDepsOverrides {
  allowlist?: readonly string[];
  inviteFail?: boolean;
  createFail?: boolean;
  lookup?: DmMatrixLookup;
  onInvite?: (() => Promise<void>) | undefined;
}

function makeDeps(overrides: MakeDepsOverrides = {}) {
  const store = createMemoryStore();
  const rooms = fakeRooms({
    inviteFail: overrides.inviteFail,
    createFail: overrides.createFail,
    onInvite: overrides.onInvite,
  });
  const sender = fakeSender();
  const service = createDmService({
    store,
    rooms,
    sender,
    ...(overrides.lookup ? { lookup: overrides.lookup } : {}),
    allowlist: overrides.allowlist ?? ['@alice:hs'],
    serverName: SERVER,
    agents: AGENTS,
  });
  return { store, rooms, sender, service };
}

async function expectDmError(
  promise: Promise<unknown>,
  code: string,
  status: number,
): Promise<DmError> {
  const err = await promise.catch((e) => e);
  expect(err).toBeInstanceOf(DmError);
  const dmErr = err as DmError;
  expect(dmErr.code).toBe(code);
  expect(dmErr.status).toBe(status);
  return dmErr;
}

describe('parseDmAllowlist', () => {
  it('undefined / 空串 → []', () => {
    expect(parseDmAllowlist(undefined)).toEqual([]);
    expect(parseDmAllowlist('')).toEqual([]);
    expect(parseDmAllowlist('   ,  \t ')).toEqual([]);
  });

  it('逗号/空白分隔，trim 去空', () => {
    expect(parseDmAllowlist('@alice:hs, @bob:hs  @carol:hs')).toEqual(['@alice:hs', '@bob:hs', '@carol:hs']);
  });

  it('非法项抛错且带原文', () => {
    expect(() => parseDmAllowlist('@alice:hs, alice')).toThrow('IM_DM_ALLOWLIST 非法项：alice');
  });
});

describe('校验拒绝（不建房、不发送）', () => {
  it('非白名单 → 403 TARGET_NOT_ALLOWED，createDirect/sender 均未调用', async () => {
    const { rooms, sender, service, store } = makeDeps();
    const err = await expectDmError(
      service.ensureDm({ agentId: 'dsh-pilot', targetMxid: '@bob:hs' }),
      'TARGET_NOT_ALLOWED',
      403,
    );
    expect(err.detail).toBeUndefined();
    expect(rooms.calls.createDirect).toBe(0);
    expect(rooms.calls.invite).toBe(0);
    expect(sender.calls).toHaveLength(0);
    const audit = (await store.listAudit?.()) ?? [];
    expect(audit).toHaveLength(1);
    expect(audit[0]?.action).toBe('im.dm.denied');
    expect(audit[0]?.detail).toEqual({ targetMxid: '@bob:hs', reason: 'TARGET_NOT_ALLOWED' });
    expect(audit[0]?.roomId).toBe('');
    expect(audit[0]?.senderMxid).toBe('@dsh-pilot:hs');
  });

  it('空白名单 → 403 TARGET_NOT_ALLOWED，不建房', async () => {
    const { rooms, sender, service } = makeDeps({ allowlist: [] });
    await expectDmError(
      service.ensureDm({ agentId: 'dsh-pilot', targetMxid: '@alice:hs' }),
      'TARGET_NOT_ALLOWED',
      403,
    );
    expect(rooms.calls.createDirect).toBe(0);
    expect(sender.calls).toHaveLength(0);
  });

  it('跨域目标 → 403 CROSS_DOMAIN_TARGET', async () => {
    const { rooms, service } = makeDeps({ allowlist: ['@alice:other'] });
    await expectDmError(
      service.ensureDm({ agentId: 'dsh-pilot', targetMxid: '@alice:other' }),
      'CROSS_DOMAIN_TARGET',
      403,
    );
    expect(rooms.calls.createDirect).toBe(0);
  });

  it('localpart 以 dsh- 开头 → 403 TARGET_IS_AGENT', async () => {
    const { rooms, service } = makeDeps({ allowlist: ['@dsh-bot:hs'] });
    await expectDmError(
      service.ensureDm({ agentId: 'dsh-pilot', targetMxid: '@dsh-bot:hs' }),
      'TARGET_IS_AGENT',
      403,
    );
    expect(rooms.calls.createDirect).toBe(0);
  });

  it('未知 agent → 404 UNKNOWN_AGENT，denied 审计 senderMxid 为空', async () => {
    const { rooms, sender, service, store } = makeDeps();
    const err = await expectDmError(
      service.ensureDm({ agentId: 'nobody', targetMxid: '@alice:hs' }),
      'UNKNOWN_AGENT',
      404,
    );
    expect(err.message).toBe('UNKNOWN_AGENT');
    expect(rooms.calls.createDirect).toBe(0);
    expect(sender.calls).toHaveLength(0);
    const audit = (await store.listAudit?.()) ?? [];
    expect(audit[0]?.action).toBe('im.dm.denied');
    expect(audit[0]?.senderMxid).toBe('');
    expect(audit[0]?.detail).toEqual({ targetMxid: '@alice:hs', reason: 'UNKNOWN_AGENT' });
  });

  it('mxid 形态非法 → 400 INVALID_INPUT', async () => {
    const { rooms, service } = makeDeps();
    await expectDmError(
      service.ensureDm({ agentId: 'dsh-pilot', targetMxid: 'not-a-mxid' }),
      'INVALID_INPUT',
      400,
    );
    expect(rooms.calls.createDirect).toBe(0);
  });
});

describe('正文长度校验', () => {
  it('4000 字符通过；4001 拒绝且未建房、未发送', async () => {
    const ok = makeDeps();
    const passed = await ok.service.sendMessage({ agentId: 'dsh-pilot', targetMxid: '@alice:hs', text: 'a'.repeat(4000) });
    expect(passed.textLength).toBe(4000);
    expect(ok.rooms.calls.createDirect).toBe(1);
    expect(ok.sender.calls).toHaveLength(1);

    const over = makeDeps();
    const err = await expectDmError(
      over.service.sendMessage({ agentId: 'dsh-pilot', targetMxid: '@alice:hs', text: 'a'.repeat(4001) }),
      'TEXT_TOO_LONG',
      400,
    );
    expect(err.detail).toEqual({ limit: 4000, length: 4001 });
    expect(over.rooms.calls.createDirect).toBe(0);
    expect(over.sender.calls).toHaveLength(0);
  });

  it('emoji 按码点口径：2500 个 emoji（5000 UTF-16 单元）通过，4001 个 emoji 拒绝', async () => {
    const ok = makeDeps();
    const passed = await ok.service.sendMessage({ agentId: 'dsh-pilot', targetMxid: '@alice:hs', text: '😀'.repeat(2500) });
    expect(passed.textLength).toBe(2500);

    const over = makeDeps();
    await expectDmError(
      over.service.sendMessage({ agentId: 'dsh-pilot', targetMxid: '@alice:hs', text: '😀'.repeat(4001) }),
      'TEXT_TOO_LONG',
      400,
    );
    expect(over.rooms.calls.createDirect).toBe(0);
    expect(over.sender.calls).toHaveLength(0);
  });

  it('空正文 / 纯空白 → 400 TEXT_EMPTY', async () => {
    const { rooms, sender, service } = makeDeps();
    await expectDmError(
      service.sendMessage({ agentId: 'dsh-pilot', targetMxid: '@alice:hs', text: '' }),
      'TEXT_EMPTY',
      400,
    );
    await expectDmError(
      service.sendMessage({ agentId: 'dsh-pilot', targetMxid: '@alice:hs', text: '   \t\n ' }),
      'TEXT_EMPTY',
      400,
    );
    expect(rooms.calls.createDirect).toBe(0);
    expect(sender.calls).toHaveLength(0);
  });
});

describe('建房与复用', () => {
  it('首次 ensure → created=true 落库；第二次 ensure → created=false，createDirect 仅 1 次、不再补发邀请（invite 仍 1 次）', async () => {
    const { store, rooms, service } = makeDeps();

    const first = await service.ensureDm({ agentId: 'dsh-pilot', targetMxid: '@alice:hs' });
    expect(first).toMatchObject({ agentId: 'dsh-pilot', targetMxid: '@alice:hs', roomId: '!r:hs', created: true });
    expect(await store.getDmRoom('dsh-pilot', '@alice:hs')).toEqual({
      agentId: 'dsh-pilot',
      targetMxid: '@alice:hs',
      roomId: '!r:hs',
    });

    const second = await service.ensureDm({ agentId: 'dsh-pilot', targetMxid: '@alice:hs' });
    expect(second.created).toBe(false);
    expect(second.roomId).toBe('!r:hs');
    expect(rooms.calls.createDirect).toBe(1);
    // 改造前这里是 2（命中缓存仍无条件补发邀请），现在复用分支求证不到就不邀请。
    expect(rooms.calls.invite).toBe(1);
  });

  it('复用分支 invite 失败不再影响返回（旧行为：warn 后继续）', async () => {
    // 目标确实不在房 → 走条件邀请；invite 失败只 warn，房间仍可复用。
    const lookup = fakeLookup([{ agentMxid: '@dsh-pilot:hs', targetMxid: '@alice:hs', roomId: '!cached:hs', targetInRoom: false }]);
    const { store, rooms, service } = makeDeps({ lookup, inviteFail: true });
    await store.putDmRoom({ agentId: 'dsh-pilot', targetMxid: '@alice:hs', roomId: '!cached:hs' });

    const result = await service.ensureDm({ agentId: 'dsh-pilot', targetMxid: '@alice:hs' });
    expect(result.roomId).toBe('!cached:hs');
    expect(result.created).toBe(false);
    expect(rooms.calls.invite).toBe(1);
    expect(rooms.calls.createDirect).toBe(0);
  });

  it('send 首次 → created=true、eventId 回传、sender 身份等于 @dsh-pilot:hs、txnId 透传', async () => {
    const { rooms, sender, service } = makeDeps();
    const result = await service.sendMessage({
      agentId: 'dsh-pilot',
      targetMxid: '@alice:hs',
      text: 'hello',
      txnId: 'txn-1',
    });
    expect(result).toMatchObject({
      agentId: 'dsh-pilot',
      targetMxid: '@alice:hs',
      roomId: '!r:hs',
      eventId: '$event:hs',
      created: true,
      textLength: 5,
      txnId: 'txn-1',
    });
    expect(rooms.calls.createDirect).toBe(1);
    expect(sender.calls).toHaveLength(1);
    expect(sender.calls[0]?.sender).toBe('@dsh-pilot:hs');
    expect(sender.calls[0]?.txnId).toBe('txn-1');
  });

  it('send 未给 txnId → 生成 im-<uuid> 并回传', async () => {
    const { sender, service } = makeDeps();
    const result = await service.sendMessage({ agentId: 'dsh-pilot', targetMxid: '@alice:hs', text: 'hi' });
    expect(result.txnId).toMatch(/^im-[0-9a-f-]{36}$/);
    expect(sender.calls[0]?.txnId).toBe(result.txnId);
  });

  it('send 第二次 → created=false，复用同一 roomId', async () => {
    const { service, sender } = makeDeps();
    const first = await service.sendMessage({ agentId: 'dsh-pilot', targetMxid: '@alice:hs', text: 'one' });
    const second = await service.sendMessage({ agentId: 'dsh-pilot', targetMxid: '@alice:hs', text: 'two' });
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.roomId).toBe(first.roomId);
    expect(sender.calls).toHaveLength(2);
  });

  it('createRoom 成功但 invite 失败 → 502 MATRIX_UPSTREAM_FAILED，map 已落库可重试复用', async () => {
    const { store, rooms, service } = makeDeps({ inviteFail: true });
    const err = await expectDmError(
      service.ensureDm({ agentId: 'dsh-pilot', targetMxid: '@alice:hs' }),
      'MATRIX_UPSTREAM_FAILED',
      502,
    );
    expect(err.detail).toEqual({ upstreamStatus: 500 });
    // map 行已落库：重试走复用分支，不会重复建房。
    const row = await store.getDmRoom('dsh-pilot', '@alice:hs');
    expect(row).toEqual({ agentId: 'dsh-pilot', targetMxid: '@alice:hs', roomId: '!r:hs' });
    expect(rooms.calls.createDirect).toBe(1);
  });
});

describe('审计留痕', () => {
  it('ensure / proactive / denied 三类齐全，denied reason 正确', async () => {
    const { store, service } = makeDeps();
    await service.ensureDm({ agentId: 'dsh-pilot', targetMxid: '@alice:hs' });
    await service.sendMessage({ agentId: 'dsh-pilot', targetMxid: '@alice:hs', text: 'hello' });
    await service.ensureDm({ agentId: 'dsh-pilot', targetMxid: '@bob:hs' }).catch(() => undefined);

    const audit = (await store.listAudit?.()) ?? [];
    const actions = audit.map((entry) => entry.action);
    expect(actions).toContain('im.dm.ensure');
    expect(actions).toContain('im.dm.proactive');
    expect(actions).toContain('im.dm.denied');

    const denied = audit.find((entry) => entry.action === 'im.dm.denied');
    expect(denied?.detail).toEqual({ targetMxid: '@bob:hs', reason: 'TARGET_NOT_ALLOWED' });

    const ensure = audit.find((entry) => entry.action === 'im.dm.ensure');
    expect(ensure?.detail).toEqual({ targetMxid: '@alice:hs', created: true });

    const proactive = audit.find((entry) => entry.action === 'im.dm.proactive');
    // 前面 ensureDm 已建房，本条消息走复用分支，created=false。
    expect(proactive?.detail).toMatchObject({ targetMxid: '@alice:hs', eventId: '$event:hs', textLength: 5 });
    expect(proactive?.detail?.created).toBe(false);
  });
});

/**
 * issue #73 判据 1-5：房间的存在性是 Matrix 的事实，`dm_rooms` 只是缓存；
 * 邀请是条件动作，不是复用分支的固定动作。
 */
describe('issue #73｜DM 房间复用（判据 1-5）', () => {
  async function seedCache(store: ReturnType<typeof createMemoryStore>, roomId = '!cached:hs'): Promise<void> {
    await store.putDmRoom({ agentId: 'dsh-pilot', targetMxid: '@alice:hs', roomId });
  }

  it('判据1｜缓存命中但求证不到 Matrix 事实 → invite 0 次、createDirect 0 次', async () => {
    // 不注入 lookup：无法求证「目标在不在」，宁可少发一次邀请也不再无条件补发。
    const { store, rooms, service } = makeDeps();
    await seedCache(store);

    const result = await service.ensureDm({ agentId: 'dsh-pilot', targetMxid: '@alice:hs' });
    expect(result).toEqual({ agentId: 'dsh-pilot', targetMxid: '@alice:hs', roomId: '!cached:hs', created: false });
    expect(rooms.calls.invite).toBe(0);
    expect(rooms.calls.createDirect).toBe(0);
  });

  it('判据1b｜缓存命中 + lookup 抛错 → 吞掉错误、invite 0 次（不因求证失败而邀请）', async () => {
    const lookup: DmMatrixLookup = {
      findDirectRoom: async () => {
        throw new Error('m.direct -> 500 boom');
      },
    };
    const { store, rooms, service } = makeDeps({ lookup });
    await seedCache(store);

    const result = await service.ensureDm({ agentId: 'dsh-pilot', targetMxid: '@alice:hs' });
    expect(result.roomId).toBe('!cached:hs');
    expect(result.created).toBe(false);
    expect(rooms.calls.invite).toBe(0);
    expect(rooms.calls.createDirect).toBe(0);
  });

  it('判据2｜缓存命中但目标不在房间 → invite 恰好 1 次', async () => {
    const lookup = fakeLookup([
      { agentMxid: '@dsh-pilot:hs', targetMxid: '@alice:hs', roomId: '!cached:hs', targetInRoom: false },
    ]);
    const { store, rooms, service } = makeDeps({ lookup });
    await seedCache(store);

    const result = await service.ensureDm({ agentId: 'dsh-pilot', targetMxid: '@alice:hs' });
    expect(result.roomId).toBe('!cached:hs');
    expect(rooms.calls.invite).toBe(1);
    expect(rooms.calls.createDirect).toBe(0);
    expect(lookup.calls).toEqual([{ agentMxid: '@dsh-pilot:hs', targetMxid: '@alice:hs' }]);
  });

  it('判据2b｜缓存命中且目标已在房间 → invite 0 次', async () => {
    const lookup = fakeLookup([
      { agentMxid: '@dsh-pilot:hs', targetMxid: '@alice:hs', roomId: '!cached:hs', targetInRoom: true },
    ]);
    const { store, rooms, service } = makeDeps({ lookup });
    await seedCache(store);

    const result = await service.ensureDm({ agentId: 'dsh-pilot', targetMxid: '@alice:hs' });
    expect(result.roomId).toBe('!cached:hs');
    expect(result.created).toBe(false);
    expect(rooms.calls.invite).toBe(0);
    expect(rooms.calls.createDirect).toBe(0);
  });

  it('判据2c｜缓存与 Matrix 房间号不一致 → 以缓存为准、invite 0 次、不切房', async () => {
    const lookup = fakeLookup([
      { agentMxid: '@dsh-pilot:hs', targetMxid: '@alice:hs', roomId: '!matrix:hs', targetInRoom: false },
    ]);
    const { store, rooms, service } = makeDeps({ lookup });
    await seedCache(store);

    const result = await service.ensureDm({ agentId: 'dsh-pilot', targetMxid: '@alice:hs' });
    expect(result.roomId).toBe('!cached:hs');
    expect(rooms.calls.invite).toBe(0);
    expect(rooms.calls.createDirect).toBe(0);
  });

  it('判据3｜缓存未命中 → createDirect 1 次、invite 1 次，且 putDmRoom 先于 invite 落库', async () => {
    let rowAtInvite: unknown = 'not-called';
    const { store, rooms, service } = makeDeps({
      onInvite: async () => {
        rowAtInvite = await store.getDmRoom('dsh-pilot', '@alice:hs');
      },
    });

    const result = await service.ensureDm({ agentId: 'dsh-pilot', targetMxid: '@alice:hs' });
    expect(result.created).toBe(true);
    expect(rooms.calls.createDirect).toBe(1);
    expect(rooms.calls.invite).toBe(1);
    // invite 被调用时缓存行必须已经在：invite 失败后重试才能走复用分支。
    expect(rowAtInvite).toEqual({ agentId: 'dsh-pilot', targetMxid: '@alice:hs', roomId: '!r:hs' });
  });

  it('判据4｜Matrix 有、缓存没有 → 复用 Matrix 房间并回填 dm_rooms，createDirect 0 次', async () => {
    const lookup = fakeLookup([
      { agentMxid: '@dsh-pilot:hs', targetMxid: '@alice:hs', roomId: '!from-element:hs', targetInRoom: true },
    ]);
    const { store, rooms, service } = makeDeps({ lookup });

    const result = await service.ensureDm({ agentId: 'dsh-pilot', targetMxid: '@alice:hs' });
    expect(result).toEqual({
      agentId: 'dsh-pilot',
      targetMxid: '@alice:hs',
      roomId: '!from-element:hs',
      created: false,
    });
    expect(rooms.calls.createDirect).toBe(0);
    expect(rooms.calls.invite).toBe(0);
    // 回填缓存：下一次直接命中缓存，不再打扰 Matrix。
    expect(await store.getDmRoom('dsh-pilot', '@alice:hs')).toEqual({
      agentId: 'dsh-pilot',
      targetMxid: '@alice:hs',
      roomId: '!from-element:hs',
    });
    expect(await store.listDmRooms?.()).toHaveLength(1);

    const again = await service.ensureDm({ agentId: 'dsh-pilot', targetMxid: '@alice:hs' });
    expect(again.roomId).toBe('!from-element:hs');
    expect(rooms.calls.createDirect).toBe(0);
    expect(rooms.calls.invite).toBe(0);
  });

  it('判据4b｜Matrix 有该房间但目标已不在 → 复用 + invite 恰好 1 次，createDirect 0 次', async () => {
    const lookup = fakeLookup([
      { agentMxid: '@dsh-pilot:hs', targetMxid: '@alice:hs', roomId: '!from-element:hs', targetInRoom: false },
    ]);
    const { rooms, service } = makeDeps({ lookup });

    const result = await service.ensureDm({ agentId: 'dsh-pilot', targetMxid: '@alice:hs' });
    expect(result.roomId).toBe('!from-element:hs');
    expect(result.created).toBe(false);
    expect(rooms.calls.createDirect).toBe(0);
    expect(rooms.calls.invite).toBe(1);
  });

  it('判据4c｜Matrix 也没有（lookup 返回 null）→ 才建房，createDirect 1 次', async () => {
    const lookup = fakeLookup();
    const { rooms, service } = makeDeps({ lookup });

    const result = await service.ensureDm({ agentId: 'dsh-pilot', targetMxid: '@alice:hs' });
    expect(result.created).toBe(true);
    expect(result.roomId).toBe('!r:hs');
    expect(rooms.calls.createDirect).toBe(1);
    expect(lookup.calls).toHaveLength(1);
  });

  it('判据5｜同 (agent,target) 连发 3 条 → 第二次起建房 0 次、邀请总计 ≤1 次、dm_rooms 仍 1 行', async () => {
    const lookup = fakeLookup();
    const { store, rooms, sender, service } = makeDeps({ lookup });

    const first = await service.sendMessage({ agentId: 'dsh-pilot', targetMxid: '@alice:hs', text: 'one' });
    expect(first.created).toBe(true);
    expect(rooms.calls.createDirect).toBe(1);
    expect(rooms.calls.invite).toBe(1);
    // 建房成功后 Matrix 侧事实同步（目标已进房），后续复用不再邀请。
    lookup.rooms.push({ agentMxid: '@dsh-pilot:hs', targetMxid: '@alice:hs', roomId: '!r:hs', targetInRoom: true });

    const second = await service.sendMessage({ agentId: 'dsh-pilot', targetMxid: '@alice:hs', text: 'two' });
    expect(second.created).toBe(false);
    expect(rooms.calls.createDirect).toBe(1);
    expect(rooms.calls.invite).toBe(1);

    const third = await service.sendMessage({ agentId: 'dsh-pilot', targetMxid: '@alice:hs', text: 'three' });
    expect(third.created).toBe(false);
    expect(rooms.calls.createDirect).toBe(1);
    expect(rooms.calls.invite).toBeLessThanOrEqual(1);
    expect(third.roomId).toBe(first.roomId);
    expect(sender.calls).toHaveLength(3);
    expect(await store.listDmRooms?.()).toHaveLength(1);
  });

  it('幂等兜底｜无 lookup 时连发 3 条 → 仍只建 1 次房、只邀 1 次', async () => {
    const { store, rooms, service } = makeDeps();
    for (const text of ['one', 'two', 'three']) {
      await service.sendMessage({ agentId: 'dsh-pilot', targetMxid: '@alice:hs', text });
    }
    expect(rooms.calls.createDirect).toBe(1);
    expect(rooms.calls.invite).toBe(1);
    expect(await store.listDmRooms?.()).toHaveLength(1);
  });
});
