/**
 * DM 房间原语：以 AppService 身份创建私聊房间、补发邀请。
 *
 * 只做协议层动作：白名单校验、`dm_room_map` 落库、审计留痕均由服务层编排。
 * agent 身份（creator / sender）只来自入参，不做任何隐式默认；
 * 入参 mxid 必须属于本 homeserver 的 `@dsh-*` 命名空间，跨域冒名在发请求前拒绝。
 */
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
