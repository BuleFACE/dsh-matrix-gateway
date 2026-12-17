/**
 * DM 房间原语：以 AppService 身份创建私聊房间、补发邀请。
 *
 * 只做协议层动作：白名单校验、`dm_room_map` 落库、审计留痕均由服务层编排。
 * agent 身份（creator / sender）只来自入参，不做任何隐式默认；
 * 入参 mxid 必须属于本 homeserver 的 `@dsh-*` 命名空间，跨域冒名在发请求前拒绝。
 */
import type { DmDirectRoomHit, DmMatrixLookup } from './dm-service.js';
import { resolveSenderMxid } from './mxid.js';

export interface DmRoomPrimitivesOptions {
  readonly homeserverUrl: string;
  readonly asToken: string;
  readonly serverName: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  readonly log?: (msg: string, meta?: Record<string, unknown>) => void;
  /** 可选注入睡眠，便于测试重试节奏；缺省固定 200ms。 */
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface DmRoomPrimitives {
  createDirect(input: { creatorMxid: string; inviteMxid: string }): Promise<{ roomId: string }>;
  invite(input: { roomId: string; senderMxid: string; targetMxid: string }): Promise<'invited' | 'already'>;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const RETRY_DELAY_MS = 200;
const ERROR_TEXT_LIMIT = 200;

type InviteVerdict = 'invited' | 'already' | 'retry' | 'fail';

export function createDmRoomPrimitives(options: DmRoomPrimitivesOptions): DmRoomPrimitives {
  const base = options.homeserverUrl.replace(/\/$/, '');
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const log = options.log;

  async function postJson(path: string, body: Record<string, unknown>, senderMxid: string): Promise<Response> {
    let res: Response;
    try {
      res = await doFetch(`${base}${path}?user_id=${encodeURIComponent(senderMxid)}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${options.asToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new Error(`${path} -> network ${(err as Error).message}`);
    }
    return res;
  }

  function classifyInvite(res: Response, text: string): InviteVerdict {
    if (res.ok) return 'invited';
    // 已邀请 / 已在房不算失败。
    if (res.status === 403 && text.includes('already')) return 'already';
    if (res.status === 400 && (text.includes('already') || text.includes('M_BAD_STATE'))) return 'already';
    // 限流 / 服务端错误：按一次重试处理。
    if (res.status === 429 || res.status >= 500) return 'retry';
    return 'fail';
  }

  function resolveAgentMxid(raw: string, role: string): string {
    if (!raw) throw new Error(`${role} 缺失（agent 身份必须显式传入）`);
    return resolveSenderMxid(raw, options.serverName, raw);
  }

  return {
    async createDirect(input) {
      const creator = resolveAgentMxid(input.creatorMxid, 'creatorMxid');
      if (!input.inviteMxid) throw new Error('inviteMxid 缺失');

      const body: Record<string, unknown> = {
        preset: 'trusted_private_chat',
        is_direct: true,
        visibility: 'private',
        invite: [input.inviteMxid],
        creation_content: { 'm.federate': false },
      };
      const res = await postJson('/_matrix/client/v3/createRoom', body, creator);
      if (!res.ok) {
        const text = await res.text();
        throw new Error(`createRoom -> ${res.status} ${text.slice(0, ERROR_TEXT_LIMIT)}`);
      }
      const json = (await res.json()) as Record<string, unknown>;
      const roomId = typeof json['room_id'] === 'string' ? json['room_id'] : '';
      if (!roomId) throw new Error('createRoom -> 响应缺少 room_id');
      // 创建者（agent 虚拟用户）由 Synapse 自动 join，不需要额外 join 调用。
      log?.('dm-room.create', { creatorMxid: creator, inviteMxid: input.inviteMxid, roomId });
      return { roomId };
    },

    async invite(input) {
      const sender = resolveAgentMxid(input.senderMxid, 'senderMxid');
      if (!input.targetMxid) throw new Error('targetMxid 缺失');
      if (!input.roomId) throw new Error('roomId 缺失');

      const path = `/_matrix/client/v3/rooms/${encodeURIComponent(input.roomId)}/invite`;
      const body: Record<string, unknown> = { user_id: input.targetMxid };

      for (let attempt = 0; attempt < 2; attempt += 1) {
        const res = await postJson(path, body, sender);
        const text = await res.text();
        const verdict = classifyInvite(res, text);
        if (verdict === 'invited') {
          log?.('dm-room.invite', {
            roomId: input.roomId,
            senderMxid: sender,
            targetMxid: input.targetMxid,
            result: 'invited',
          });
          return 'invited';
        }
        if (verdict === 'already') return 'already';
        if (verdict === 'retry' && attempt === 0) {
          await sleep(RETRY_DELAY_MS);
          continue;
        }
        throw new Error(`invite ${input.roomId} -> ${res.status} ${text.slice(0, ERROR_TEXT_LIMIT)}`);
      }
      throw new Error('invite -> 重试耗尽');
    },
  };
}

/** `DmMatrixLookup` 生产实现的选项：只读 Matrix，不碰网关表。 */
export interface DmMatrixLookupOptions {
  readonly homeserverUrl: string;
  readonly asToken: string;
  readonly serverName: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  readonly log?: (msg: string, meta?: Record<string, unknown>) => void;
  /** `joined_rooms` 兜底最多复核多少个房间，缺省 20（每个房间一次 joined_members）。 */
  readonly fallbackRoomLimit?: number;
}

const LOOKUP_TIMEOUT_MS = 5_000;
const DEFAULT_FALLBACK_ROOM_LIMIT = 20;

interface Reply {
  readonly status: number;
  readonly json: unknown;
  readonly text: string;
}

/**
 * 向 Matrix 求证「agent 与目标是否已有 1:1 私聊」（`DmMatrixLookup` 生产实现）。
 *
 * 取证顺序：
 * 1. `m.direct` account data —— 客户端登记的私聊清单，登记在后的房间优先；
 * 2. `joined_rooms` 兜底 —— 房间当前**恰好两人**（agent + 目标）才算 1:1，
 *    并读 `m.room.member` 的 `is_direct` 标记作为强信号（有的客户端不写，只记告警）。
 *
 * `m.direct` 会过期，所以命中后仍用 `joined_members` 复核目标当前是否真在房里，
 * 返回值因此是 `{ roomId, targetInRoom }` 而不是裸 roomId —— 上层据此决定要不要补邀请。
 * 两者都查不到 → `null`；网络/服务端错误直接抛出，由 dm-service 记 warn 后按「无结论」处理
 * （无结论一律不邀请、也不据此复用）。
 */
export function createDmMatrixLookup(options: DmMatrixLookupOptions): DmMatrixLookup {
  const base = options.homeserverUrl.replace(/\/$/, '');
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? LOOKUP_TIMEOUT_MS;
  const fallbackRoomLimit = options.fallbackRoomLimit ?? DEFAULT_FALLBACK_ROOM_LIMIT;
  const log = options.log;

  async function get(path: string, actorMxid: string): Promise<Reply> {
    const sep = path.includes('?') ? '&' : '?';
    let res: Response;
    try {
      res = await doFetch(`${base}${path}${sep}user_id=${encodeURIComponent(actorMxid)}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${options.asToken}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new Error(`lookup ${path} -> network ${(err as Error).message}`);
    }
    const text = await res.text();
    if (!res.ok) return { status: res.status, json: undefined, text };
    if (text.length === 0) return { status: res.status, json: {}, text };
    try {
      return { status: res.status, json: JSON.parse(text), text };
    } catch {
      throw new Error(`lookup ${path} -> 响应不是 JSON`);
    }
  }

  function fail(what: string, path: string, reply: Reply): never {
    throw new Error(`lookup ${what} ${path} -> ${reply.status} ${reply.text.slice(0, ERROR_TEXT_LIMIT)}`);
  }

  /** agent 账号的 `m.direct`：`{ "@target:hs": ["!room:hs", ...] }`；从未设置 → null。 */
  async function readDirectMap(agentMxid: string): Promise<Record<string, readonly string[]> | null> {
    const path = `/_matrix/client/v3/user/${encodeURIComponent(agentMxid)}/account_data/m.direct`;
    const reply = await get(path, agentMxid);
    if (reply.status === 404) return null; // M_NOT_FOUND：这个账号没设过 m.direct
    if (reply.status < 200 || reply.status >= 300) fail('m.direct', agentMxid, reply);
    const map: Record<string, readonly string[]> = {};
    const body = (reply.json as Record<string, unknown> | undefined) ?? {};
    for (const [mxid, rooms] of Object.entries(body)) {
      if (!Array.isArray(rooms)) continue;
      const ids = rooms.filter((item): item is string => typeof item === 'string' && item.startsWith('!'));
      if (ids.length > 0) map[mxid] = ids;
    }
    return map;
  }

  async function readJoinedRoomIds(agentMxid: string): Promise<readonly string[]> {
    const reply = await get('/_matrix/client/v3/joined_rooms', agentMxid);
    if (reply.status < 200 || reply.status >= 300) fail('joined_rooms', agentMxid, reply);
    const list = (reply.json as { joined_rooms?: unknown } | undefined)?.joined_rooms;
    return Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string' && item.length > 0) : [];
  }

  /** 房间当前已加入成员；agent 不在房 / 房间不存在（403/404）→ null。 */
  async function joinedMembers(roomId: string, agentMxid: string): Promise<readonly string[] | null> {
    const path = `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/joined_members`;
    const reply = await get(path, agentMxid);
    if (reply.status === 403 || reply.status === 404) return null;
    if (reply.status < 200 || reply.status >= 300) fail('joined_members', roomId, reply);
    const joined = (reply.json as { joined?: Record<string, unknown> } | undefined)?.joined ?? {};
    return Object.keys(joined);
  }

  /** `is_direct` 标记：邀请时写进 member 事件，目标或 agent 任一置 true 即认。 */
  async function hasDirectFlag(roomId: string, agentMxid: string, targetMxid: string): Promise<boolean> {
    for (const who of [targetMxid, agentMxid]) {
      const path = `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/m.room.member/${encodeURIComponent(who)}`;
      const reply = await get(path, agentMxid);
      if (reply.status < 200 || reply.status >= 300) continue;
      if ((reply.json as { is_direct?: unknown } | undefined)?.is_direct === true) return true;
    }
    return false;
  }

  /**
   * 复核一间候选房：
   * - agent 必须真在房里（否则这间房已经不能用来发消息）；
   * - 成员超过两人 → 已经是群，不再当私聊；
   * - 目标在房 → `targetInRoom: true`；不在房时 `m.direct` 登记的房仍可复用
   *   （`allowAbsentTarget`，由上层决定补邀请），`joined_rooms` 兜底则必须目标在房。
   */
  async function hitIn(
    roomId: string,
    agentMxid: string,
    targetMxid: string,
    allowAbsentTarget: boolean,
  ): Promise<DmDirectRoomHit | null> {
    const members = await joinedMembers(roomId, agentMxid);
    if (!members || !members.includes(agentMxid)) return null;
    if (members.length > 2) return null;
    if (members.includes(targetMxid)) return { roomId, targetInRoom: true };
    return allowAbsentTarget ? { roomId, targetInRoom: false } : null;
  }

  return {
    async findDirectRoom({ agentMxid, targetMxid }) {
      if (!agentMxid) throw new Error('agentMxid 缺失');
      if (!targetMxid) throw new Error('targetMxid 缺失');
      // 只允许本 homeserver 的 @dsh-* 账号发起求证（与建房/发送同一安全边界）。
      const agent = resolveSenderMxid(agentMxid, options.serverName, agentMxid);

      // 1) m.direct：登记在后的房间优先（客户端把最新追加在尾部）。
      const registered = (await readDirectMap(agent))?.[targetMxid] ?? [];
      for (const roomId of [...registered].reverse()) {
        const hit = await hitIn(roomId, agent, targetMxid, true);
        if (!hit) continue;
        log?.('dm-lookup.m-direct', { roomId, targetMxid, targetInRoom: hit.targetInRoom });
        return hit;
      }

      // 2) joined_rooms 兜底：只有「当前恰好两人」的房间才可能是私聊。
      const tried = new Set(registered);
      let fallback: DmDirectRoomHit | null = null;
      let checked = 0;
      for (const roomId of await readJoinedRoomIds(agent)) {
        if (tried.has(roomId)) continue;
        if (checked >= fallbackRoomLimit) break;
        checked += 1;
        const hit = await hitIn(roomId, agent, targetMxid, false);
        if (!hit) continue;
        if (await hasDirectFlag(roomId, agent, targetMxid)) {
          log?.('dm-lookup.joined-rooms', { roomId, targetMxid });
          return hit;
        }
        // 两人房本身就是 1:1；缺 is_direct 只记告警，不让客户端差异变成「另起一间」。
        log?.('dm-lookup.direct-flag-missing', { roomId, targetMxid });
        fallback = fallback ?? hit;
      }
      if (fallback) {
        log?.('dm-lookup.fallback', { roomId: fallback.roomId, targetMxid });
        return fallback;
      }
      return null;
    },
  };
}
