/**
 * 虚拟用户供给：用 AppService 身份注册、设资料、拉进房间。
 *
 * Synapse 对 register 有限流，失败按 1s/2s/4s 退避；M_USER_IN_USE 视为成功。
 */
import { assertAsLocalpart, resolveSenderMxid } from './mxid.js';

export interface IdentityOptions {
  readonly homeserverUrl: string;
  readonly asToken: string;
  readonly serverName: string;
  readonly fetch?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface EnsureUserInput {
  readonly localpart: string;
  readonly displayName: string;
  readonly avatarUrl?: string;
}

export interface EnsuredUser {
  readonly mxid: string;
  /** 平台侧用户 id，与 mxid 一一对应。 */
  readonly userId: string;
}

/** identity_map 的一行；agentId 是本网关配置里的稳定标识。 */
export interface IdentityRecord {
  readonly mxid: string;
  readonly agentId: string;
  readonly dshUserId: string;
  readonly displayName?: string;
  readonly enabled?: boolean;
}

export interface IdentitySink {
  putIdentity(row: IdentityRecord): Promise<void>;
}

/** 启动供给需要的最小 agent 字段；GW_AGENTS 的 AgentSpec 结构上兼容。 */
export interface AgentIdentity {
  readonly id: string;
  readonly localpart: string;
  readonly displayName: string;
  readonly avatar?: string;
}

function mxidOf(localpart: string, serverName: string): string {
  return `@${localpart}:${serverName}`;
}

function platformUserIdOf(localpart: string): string {
  return `im-${localpart}`;
}

export async function ensureUser(options: IdentityOptions, input: EnsureUserInput): Promise<EnsuredUser> {
  assertAsLocalpart(input.localpart);
  const doFetch = options.fetch ?? fetch;
  const sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const base = options.homeserverUrl.replace(/\/$/, '');
  const auth = { Authorization: `Bearer ${options.asToken}` };
  const mxid = mxidOf(input.localpart, options.serverName);

  const register = async (): Promise<void> => {
    const body: Record<string, unknown> = {
      type: 'm.login.application_service',
      username: input.localpart,
      displayname: input.displayName,
      inhibit_login: true,
    };
    let lastStatus = 0;
    let lastText = '';
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let res: Response;
      try {
        res = await doFetch(`${base}/_matrix/client/v3/register?kind=user`, {
          method: 'POST',
          headers: { ...auth, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
      } catch (err) {
        throw new Error(`register ${input.localpart} -> network ${(err as Error).message}`);
      }
      if (res.ok) return;
      lastStatus = res.status;
      lastText = await res.text();
      // Synapse 对已存在的 AS 虚拟用户可能返回 409，也可能返回 400 + M_USER_IN_USE；
      // 两者都说明用户已就绪，后续 profile PUT 会做幂等更新。
      if (res.status === 409 || lastText.includes('M_USER_IN_USE')) return;
      if (res.status === 429 || res.status >= 500) {
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      throw new Error(`register ${input.localpart} -> ${res.status} ${lastText.slice(0, 200)}`);
    }
    throw new Error(`register ${input.localpart} -> ${lastStatus} retries exhausted ${lastText.slice(0, 200)}`);
  };

  await register();

  const profile: Array<[string, string]> = [['displayname', input.displayName]];
  if (input.avatarUrl) profile.push(['avatar_url', input.avatarUrl]);
  for (const [key, value] of profile) {
    let res: Response;
    try {
      res = await doFetch(
        `${base}/_matrix/client/v3/profile/${encodeURIComponent(mxid)}/${key}?user_id=${encodeURIComponent(mxid)}`,
        {
          method: 'PUT',
          headers: { ...auth, 'Content-Type': 'application/json' },
          body: JSON.stringify({ [key]: value }),
        },
      );
    } catch (err) {
      throw new Error(`profile ${key} ${input.localpart} -> network ${(err as Error).message}`);
    }
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`profile ${key} ${input.localpart} -> ${res.status} ${text.slice(0, 200)}`);
    }
  }

  return { mxid, userId: platformUserIdOf(input.localpart) };
}

/**
 * 启动时为 GW_AGENTS 的每个 agent 注册/更新资料并落 identity_map。
 * 任一 agent 失败即整体失败（fail-closed），错误里带上 agent、步骤和状态码。
 */
export async function ensureConfiguredIdentities(
  options: IdentityOptions,
  agents: readonly AgentIdentity[],
  sink: IdentitySink,
  log?: (msg: string, meta?: Record<string, unknown>) => void,
): Promise<void> {
  for (const agent of agents) {
    try {
      log?.('身份注册开始', { agentId: agent.id, localpart: agent.localpart });
      const user = await ensureUser(options, {
        localpart: agent.localpart,
        displayName: agent.displayName,
        ...(agent.avatar ? { avatarUrl: agent.avatar } : {}),
      });
      await sink.putIdentity({
        mxid: user.mxid,
        agentId: agent.id,
        dshUserId: user.userId,
        displayName: agent.displayName,
        enabled: true,
      });
      log?.('身份注册完成', { agentId: agent.id, mxid: user.mxid });
    } catch (err) {
      const message = (err as Error).message;
      log?.('身份注册失败', { agentId: agent.id, localpart: agent.localpart, error: message });
      throw new Error(`agent ${agent.id} 身份注册失败：${message}`);
    }
  }
}

/** 把虚拟用户拉进房间；已经在房里不算失败。 */
export async function joinRoom(options: IdentityOptions, mxid: string, roomIdOrAlias: string): Promise<void> {
  if (!mxid) throw new Error('joinRoom 需要 mxid');
  const target = resolveSenderMxid(mxid, options.serverName, mxid);
  const doFetch = options.fetch ?? fetch;
  const base = options.homeserverUrl.replace(/\/$/, '');
  const res = await doFetch(
    `${base}/_matrix/client/v3/join/${encodeURIComponent(roomIdOrAlias)}?user_id=${encodeURIComponent(target)}`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${options.asToken}`, 'Content-Type': 'application/json' },
      body: '{}',
    },
  );
  if (!res.ok) {
    const text = await res.text();
    if (text.includes('M_FORBIDDEN') || text.includes('already')) {
      console.warn('[identity] 入群失败但可继续', mxid, roomIdOrAlias, res.status);
      return;
    }
    throw new Error(`join ${roomIdOrAlias} -> ${res.status} ${text.slice(0, 200)}`);
  }
}
