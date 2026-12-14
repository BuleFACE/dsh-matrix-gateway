import { type Clock, Merger, type MergedTurn, type Rng, systemClock } from '@dsh-matrix/behavior';
import {
  buildInboundEnvelope,
  inboundSubject,
  type InboundEnvelope,
  type InboundReplyContext,
  type Publisher,
} from './bus.js';
import type { AgentSpec, GatewayConfig } from './config.js';
import { composeTurnText, parseMatrixAttachments } from './files.js';
import type { MatrixEvent } from './http.js';
import type { NotifyService } from './notify-service.js';
import type { OutreachBatchService } from './outreach-batch.js';
import type { PlatformClient } from './platform.js';
import type { RoomDirectory, RoomFacts } from './room.js';
import { agentMxid, bodyMentionedAgents, eligibleAgents, mentionedAgents, uniqueDmAgent } from './routing.js';
import { buildSessionKey, evaluateTrigger, isOwnNamespaceSender } from './trigger.js';
import { sessionMapKey, type Store } from './store.js';

/**
 * 入站编排：事务 → 触发判定 → 幂等 → 短窗合并 → 会话映射 → 总线。
 * 出站（C7 → DSL → 投递）在下一层接线，这里只负责把 turn 送进总线。
 *
 * 合并桶按 (orgId, senderId) 分（v3 契约），senderId 里编入 agent：
 * 同一个用户在同一个房间分别 @ 不同智能体时，不能合成一个 turn。
 */
export interface GatewayAppDeps {
  readonly config: GatewayConfig;
  readonly store: Store;
  readonly publisher: Publisher;
  readonly platform: PlatformClient;
  /** 房间事实（私聊/成员）查询；触发判定不猜房间类型。 */
  readonly roomDirectory: RoomDirectory;
  readonly rng: Rng;
  readonly clock?: Clock;
  readonly log?: (msg: string, meta?: Record<string, unknown>) => void;
  readonly metrics?: { inc(name: string, labels?: Record<string, string>, delta?: number): void };
  /** MG-12：通知回执打标；未接线时不影响入站链路。 */
  readonly notify?: Pick<NotifyService, 'markReplied'>;
  /**
   * B40-G08：outreach batch 回执认领；未接线时信封不带 `replyContext`
   * （行为与 G08 之前逐字一致）。
   */
  readonly outreach?: Pick<OutreachBatchService, 'claimReply'>;
  /**
   * B37.5-G09：发送者显示名查询（生产用 `createMatrixSenderProfile`，带进程内缓存）。
   * 未接线 / 取不到 ⇒ 信封不带 `matrix.senderDisplayName`（行为与 G09 之前逐字一致）。
   */
  readonly senderProfiles?: SenderProfileDirectory;
}

/** 按 mxid 查显示名；查不到返回 undefined（**不**用 mxid/localpart 兜底）。 */
export interface SenderProfileDirectory {
  displayName(mxid: string): Promise<string | undefined>;
}

export interface MatrixSenderProfileOptions {
  readonly baseUrl: string;
  readonly asToken: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  /** 正缓存时长：名字不常改，10 分钟足够，避免每条消息打一次 profile。 */
  readonly ttlMs?: number;
  /** 负缓存时长：比正缓存短，profile 后补能自愈。 */
  readonly failureTtlMs?: number;
  readonly maxEntries?: number;
  readonly now?: () => number;
  readonly log?: (msg: string, meta?: Record<string, unknown>) => void;
}

/**
 * B37.5-G09：生产者——查 Synapse `GET /_matrix/client/v3/profile/{mxid}` 的 `displayname`。
 *
 * - profile 是公开接口，**不带** `user_id`（`room.ts` 的 joined_members 需要用户上下文，
 *   这里不需要；AS 也不能冒充 `@dsh-*` 命名空间以外的真人）；
 * - 进程内按 mxid 缓存（正/负都缓存），否则每条入站消息都要打一次 HS；
 * - 任何异常都降级成「取不到」，绝不阻断入站链路。
 */
export function createMatrixSenderProfile(options: MatrixSenderProfileOptions): SenderProfileDirectory {
  const base = options.baseUrl.replace(/\/$/, '');
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? 3_000;
  const ttlMs = options.ttlMs ?? 600_000;
  const failureTtlMs = options.failureTtlMs ?? 60_000;
  const maxEntries = options.maxEntries ?? 1_000;
  const cache = new Map<string, { name: string | undefined; expiresAt: number }>();

  const remember = (mxid: string, name: string | undefined, ttl: number): void => {
    if (cache.size >= maxEntries) {
      const t = now();
      for (const [k, v] of cache) if (v.expiresAt <= t) cache.delete(k);
      if (cache.size >= maxEntries) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
    }
    cache.set(mxid, { name, expiresAt: now() + ttl });
  };

  return {
    async displayName(mxid) {
      if (!mxid) return undefined;
      const hit = cache.get(mxid);
      if (hit && hit.expiresAt > now()) return hit.name;

      try {
        const res = await doFetch(`${base}/_matrix/client/v3/profile/${encodeURIComponent(mxid)}`, {
          headers: { Authorization: `Bearer ${options.asToken}` },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) {
          // 404（M_NOT_FOUND：这个人没设 displayname）与其他错误一样按「取不到」处理。
          options.log?.('profile 查询未取到显示名', { mxid, status: res.status });
          remember(mxid, undefined, failureTtlMs);
          return undefined;
        }
        const body = (await res.json()) as { displayname?: unknown };
        const raw = typeof body.displayname === 'string' ? body.displayname.trim() : '';
        // 空串等同没有：不写空串进信封。
        if (!raw) {
          remember(mxid, undefined, failureTtlMs);
          return undefined;
        }
        remember(mxid, raw, ttlMs);
        return raw;
      } catch (err) {
        options.log?.('profile 查询失败', { mxid, error: err instanceof Error ? err.message : String(err) });
        remember(mxid, undefined, failureTtlMs);
        return undefined;
      }
    },
  };
}

/**
 * 事件自带的显示名快取：Synapse 的 AS 事务里 `m.room.message` 的 `unsigned`
 * 通常**没有** display_name，所以这只是「若上游给了就用」的机会性来源，不是主路径。
 */
function displayNameHint(event: MatrixEvent): string | undefined {
  const unsigned = event.unsigned;
  if (!unsigned || typeof unsigned !== 'object') return undefined;
  const raw = unsigned['display_name'] ?? unsigned['displayname'];
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

/** 线程/私聊里发这些词即视为取消当前 run。 */
const CANCEL_WORDS = new Set(['取消', '停止', '/cancel', '/stop', 'cancel', 'stop']);

/** 待挂回执上下文的条数上限（只为兜底内存；正常一条消息对应一条）。 */
const REPLY_CONTEXT_MAX_ENTRIES = 1024;

/** B37.5-G09：待挂显示名的条数上限，同上，只为兜底内存。 */
const DISPLAY_NAME_MAX_ENTRIES = 1024;

export class GatewayApp {
  private readonly deps: GatewayAppDeps;
  private readonly clock: Clock;
  private readonly merger: Merger;
  private readonly lastAgent = new Map<string, string>();
  /** B40-G08：event_id → 该事件的回执上下文（turn flush 时取走）。 */
  private readonly replyContexts = new Map<string, InboundReplyContext>();
  /** B37.5-G09：event_id → 事件自带的显示名（flush 时取走；查 profile 的兜底在 onTurn）。 */
  private readonly displayNameHints = new Map<string, string>();

  constructor(deps: GatewayAppDeps) {
    this.deps = deps;
    this.clock = deps.clock ?? systemClock();
    this.merger = new Merger({
      rng: deps.rng,
      clock: this.clock,
      shortWindow: deps.config.behavior.shortWindow,
      escalatedWindow: deps.config.behavior.escalatedWindow,
      hardCap: deps.config.behavior.hardCap,
      maxPerBucket: deps.config.behavior.maxPerBucket,
      // 桶 id 里编了 roomId / threadRoot，这里据此区分 DM 与线程两种会话。
      resolveSessionKey: (orgId, bucketId) => {
        const threadRoot = bucketId.split('\u0000')[2] ?? '';
        return buildSessionKey(threadRoot ? 'thread' : 'dm', `${orgId}|${bucketId}`, 'all');
      },
      onFlush: (turn) => this.onTurn(turn),
    });
  }

  private agentForRoom(roomId: string): AgentSpec | undefined {
    return eligibleAgents(this.deps.config.agents, roomId)[0];
  }

  /**
   * 配置里显式列出的房间视为「智能体已在房」（配置即 ACL，AS 收得到事件就说明在房）；
   * 其余房间查 Synapse，查不到就按不在房处理。
   *
   * needMembers=true 时即使房间在配置里也查一次成员列表：配置只决定 ACL，
   * 私聊目标仍要按真实成员判定。查询失败不改变配置房的 ACL 结论（agentJoined 仍为 true）。
   */
  private async roomFactsFor(roomId: string, agent: AgentSpec, needMembers = false): Promise<RoomFacts> {
    const configured = agent.rooms.includes(roomId);
    if (configured && !needMembers) return { isDirect: false, agentJoined: true };
    const facts = await this.deps.roomDirectory.facts(roomId, agentMxid(agent, this.deps.config.matrix.serverName));
    return configured ? { ...facts, agentJoined: true } : facts;
  }

  /** 记录多命中；被忽略的 agent id 必须入审计，不能静默。 */
  private async recordMultiHit(
    event: MatrixEvent,
    selected: AgentSpec,
    ignored: readonly AgentSpec[],
    source: 'm.mentions' | 'body',
  ): Promise<void> {
    const detail = {
      source,
      selectedAgentId: selected.id,
      ignoredAgentIds: ignored.map((agent) => agent.id),
      roomId: event.room_id,
    };
    this.deps.log?.('多智能体同时命中，按 GW_AGENTS 顺序选择', detail);
    await this.audit({
      traceId: event.event_id,
      matrixEvent: event.event_id,
      agentId: selected.id,
      roomId: event.room_id,
      senderMxid: event.sender,
      action: 'agent.route.multi_mention_ignored',
      detail,
    });
  }

  /**
   * 路由优先级：m.mentions 精确命中 → body @localpart（带词边界）→ 私聊唯一 @dsh-* 成员 → 配置首个。
   * rooms 非空时只从 ACL 允许的 agent 里选，绝不因为多 agent 改动放宽。
   */
  private async routeAgent(
    event: MatrixEvent,
    content: Record<string, unknown>,
  ): Promise<{ agent: AgentSpec; facts: RoomFacts } | undefined> {
    const candidates = eligibleAgents(this.deps.config.agents, event.room_id);
    if (candidates.length === 0) {
      this.deps.log?.('未触发', { eventId: event.event_id, reason: 'room_not_allowed' });
      return undefined;
    }

    const mentioned = mentionedAgents(content, candidates, this.deps.config.matrix.serverName);
    if (mentioned.length > 0) {
      const selected = mentioned[0]!;
      if (mentioned.length > 1) await this.recordMultiHit(event, selected, mentioned.slice(1), 'm.mentions');
      return {
        agent: selected,
        facts: await this.roomFactsFor(event.room_id, selected),
      };
    }

    const byBody = bodyMentionedAgents(content, candidates);
    if (byBody.length > 0) {
      const selected = byBody[0]!;
      if (byBody.length > 1) await this.recordMultiHit(event, selected, byBody.slice(1), 'body');
      return {
        agent: selected,
        facts: await this.roomFactsFor(event.room_id, selected),
      };
    }

    // 没有显式 mention：只有私聊才按成员唯一性选人。群聊会在这里回落到配置首个，
    // 随后 evaluateTrigger 以 no_mention 拒绝，不会误答。
    const checked = await Promise.all(
      candidates.map(async (agent) => ({
        agent,
        facts: await this.roomFactsFor(event.room_id, agent, true),
      })),
    );

    const direct = new Map<string, { agent: AgentSpec; facts: RoomFacts }>();
    for (const item of checked) {
      if (!item.facts.isDirect || !item.facts.members) continue;
      const target = uniqueDmAgent(
        item.facts.members,
        event.sender,
        candidates,
        this.deps.config.matrix.serverName,
      );
      if (target) {
        const targetFacts = checked.find((candidate) => candidate.agent.id === target.id)?.facts ?? item.facts;
        direct.set(target.id, { agent: target, facts: targetFacts });
      }
    }

    if (direct.size === 1) {
      const only = [...direct.values()][0]!;
      this.deps.log?.('私聊路由命中唯一智能体', { roomId: event.room_id, agentId: only.agent.id });
      return only;
    }

    const fallback = checked[0]!;
    const memberSnapshot = checked.map((item) => ({
      agentId: item.agent.id,
      isDirect: item.facts.isDirect,
      members: item.facts.members ?? [],
    }));
    const detail = {
      selectedAgentId: fallback.agent.id,
      candidateAgentIds: candidates.map((agent) => agent.id),
      reason: direct.size === 0 ? 'no_unique_dm_agent' : 'multiple_dm_agents',
      members: memberSnapshot,
    };
    this.deps.log?.('无法判定私聊唯一智能体，回落配置首个', detail);
    await this.audit({
      traceId: event.event_id,
      matrixEvent: event.event_id,
      agentId: fallback.agent.id,
      roomId: event.room_id,
      senderMxid: event.sender,
      action: 'agent.route.dm_fallback',
      detail,
    });
    return fallback;
  }

  /** 审计失败只记日志，不能阻断主流程。 */
  private async audit(entry: Parameters<Store['writeAudit']>[0]): Promise<void> {
    try {
      await this.deps.store.writeAudit(entry);
    } catch (err) {
      this.deps.log?.('审计写入失败', { action: entry.action, error: (err as Error).message });
    }
  }

  /** 通知回执：按房间+回复人打标；失败只记日志，绝不阻断 turn 发布。 */
  private async markNotifyReply(event: MatrixEvent, content: Record<string, unknown>): Promise<void> {
    const body = typeof content['body'] === 'string' ? content['body'] : '';

    if (this.deps.notify) {
      try {
        await this.deps.notify.markReplied({
          roomId: event.room_id,
          targetMxid: event.sender,
          replyText: body,
          replyEventId: event.event_id,
        });
      } catch (err) {
        // 不打印正文；只记事件与错误，供分诊。
        this.deps.log?.('通知回执打标失败', {
          eventId: event.event_id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // B40-G08：这条是不是对「A 的某批 im_send 出站」的回复？命中就记下来，
    // 等这次触发真正 flush 成 turn 时挂到信封上（合并窗口内的多条取最后一条）。
    if (!this.deps.outreach) return;
    try {
      const ctx = await this.deps.outreach.claimReply({
        roomId: event.room_id,
        targetMxid: event.sender,
        replyText: body,
        replyEventId: event.event_id,
      });
      if (ctx) this.rememberReplyContext(event.event_id, ctx);
    } catch (err) {
      // 认领失败（DB 抖动等）只降级成「不带 replyContext」，不阻断 turn。
      this.deps.log?.('回执上下文认领失败', {
        eventId: event.event_id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * 记下「该矩阵事件是一次出站的回执」。按 event_id 存，因为回执打标发生在
   * 合并窗口之前，而信封在 flush 之后才拼；turn.publish 时按 messageIds 取回。
   *
   * 上限只为兜底：没触发/没入队的消息不会进 onTurn，不能让 Map 无限长。
   */
  private rememberReplyContext(eventId: string, ctx: InboundReplyContext): void {
    this.replyContexts.set(eventId, ctx);
    while (this.replyContexts.size > REPLY_CONTEXT_MAX_ENTRIES) {
      const oldest = this.replyContexts.keys().next().value;
      if (oldest === undefined) break;
      this.replyContexts.delete(oldest);
    }
  }

  /** 取回并清掉这次 turn 覆盖到的回执上下文；多条命中时取最后一条（最新）。 */
  private takeReplyContext(messageIds: readonly string[]): InboundReplyContext | undefined {
    let found: InboundReplyContext | undefined;
    for (const id of messageIds) {
      const ctx = this.replyContexts.get(id);
      if (ctx) found = ctx;
      this.replyContexts.delete(id);
    }
    return found;
  }

  /**
   * B37.5-G09：记下事件自带的显示名（若上游给了），供 flush 后的信封取用。
   * 合并窗口内多条取最新一条——与 replyContext 同一套「按 event_id 暂存」的写法。
   */
  private rememberDisplayNameHint(eventId: string, name: string): void {
    this.displayNameHints.set(eventId, name);
    while (this.displayNameHints.size > DISPLAY_NAME_MAX_ENTRIES) {
      const oldest = this.displayNameHints.keys().next().value;
      if (oldest === undefined) break;
      this.displayNameHints.delete(oldest);
    }
  }

  /** 取回并清掉这次 turn 覆盖到的显示名提示；多条命中取最后一条。 */
  private takeDisplayNameHint(messageIds: readonly string[]): string | undefined {
    let found: string | undefined;
    for (const id of messageIds) {
      const name = this.displayNameHints.get(id);
      if (name !== undefined) found = name;
      this.displayNameHints.delete(id);
    }
    return found;
  }

  /**
   * B37.5-G09：显示名解析顺序——事件自带字段 → profile（带缓存）→ 省略该键。
   * 任何失败都降级成 undefined，绝不阻断 turn 发布。
   */
  private async resolveSenderDisplayName(
    messageIds: readonly string[],
    senderMxid: string,
  ): Promise<string | undefined> {
    const hinted = this.takeDisplayNameHint(messageIds);
    if (hinted !== undefined) return hinted;
    if (!this.deps.senderProfiles) return undefined;
    try {
      return await this.deps.senderProfiles.displayName(senderMxid);
    } catch (err) {
      this.deps.log?.('显示名解析失败，信封不带 senderDisplayName', {
        senderMxid,
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  async handleTransaction(_txnId: string, events: readonly MatrixEvent[]): Promise<void> {
    for (const event of events) {
      try {
        await this.handleEvent(event);
      } catch (err) {
        this.deps.log?.('事件处理失败', { eventId: event.event_id, error: (err as Error).message });
      }
    }
  }

  async handleEvent(event: MatrixEvent): Promise<void> {
    const fresh = await this.deps.store.markProcessed({
      eventId: event.event_id,
      roomId: event.room_id,
      senderMxid: event.sender,
    });
    if (!fresh) return;

    const agent = this.agentForRoom(event.room_id);
    if (!agent) {
      this.deps.log?.('未触发', { eventId: event.event_id, reason: 'room_not_allowed' });
      return;
    }

    // 撤回：把还没 flush 的消息从缓冲拿掉；已发出的不动（契约 §6）
    if (event.type === 'm.room.redaction') {
      await this.handleRecall(event, agent);
      return;
    }

    // 只对消息查房间事实：invite/join 阶段幽灵还没进房，查了只会 403 并把负缓存带进首条消息
    if (event.type !== 'm.room.message') {
      this.deps.log?.('未触发', { eventId: event.event_id, reason: 'not_message' });
      return;
    }

    // 自激过滤必须发生在路由/审计之前：智能体自己的回复不应产生 dm_fallback 噪声，
    // 更不应该因为「除 sender 外没有第二个 @dsh-*」而回落。
    if (isOwnNamespaceSender(event.sender)) {
      this.deps.log?.('未触发', { eventId: event.event_id, reason: 'self' });
      return;
    }

    const content = event.content ?? {};
    // 落点必须在 routeAgent 之前：被通知人回「收到」不 @ 智能体也要能打标。
    await this.markNotifyReply(event, content);
    // B37.5-G09：事件自带显示名（若上游给了）先存下来，省一次 profile 查询。
    // 落点同样在 routeAgent 之前：合并窗口内哪条最后到，信封就用谁的显示名。
    const hintedDisplayName = displayNameHint(event);
    if (hintedDisplayName !== undefined) this.rememberDisplayNameHint(event.event_id, hintedDisplayName);
    const relates = content['m.relates_to'];
    const threadRoot =
      relates && typeof relates === 'object' && typeof (relates as Record<string, unknown>)['event_id'] === 'string'
        ? String((relates as Record<string, unknown>)['event_id'])
        : '';

    const routed = await this.routeAgent(event, content);
    if (!routed) return;
    const { agent: routedAgent, facts } = routed;

    const decision = evaluateTrigger({
      eventId: event.event_id,
      roomId: event.room_id,
      senderMxid: event.sender,
      type: event.type,
      content,
      // 私聊只认房间事实：成员恰好两人且含智能体。不能因为 rooms 为空就把群当 DM。
      isDirect: routedAgent.trigger.includes('dm') && facts.isDirect,
      agentMxid: agentMxid(routedAgent, this.deps.config.matrix.serverName),
      agentLocalpart: routedAgent.localpart,
      allowedRooms: routedAgent.rooms,
      alreadyProcessed: false,
      isRoomMember: facts.agentJoined,
    });

    if (!decision.hit) {
      this.deps.log?.('未触发', { eventId: event.event_id, agentId: routedAgent.id, reason: decision.reason });
      return;
    }

    // B40-G08 / B37.5-G10 / B37.5-G12：登记「(agent, 对话者) → 房间里最近一次真正交互的那间」。
    //
    // 语义（G12 改写）：这张表记的不是「私聊房间」，而是**这个人最后在哪个房间跟我说话**——
    // 他删了会话（Element 本地隐藏、人还在房里）之后，回执该回他最后说话的那间，
    // 而不是表里停了几天的旧房。群聊里 @ 我说话同样算「跟我说话」，故不再限定 isDirect。
    //
    // 位置：必须在 `decision.hit === true` **之后**。判定前登记的话，群里某人随便闲聊一句
    // （没 @ 智能体、房间也不在允许列表）也会把映射挪到群里，后续回执/主动消息就发进群了。
    // 只有「我真的要回这条消息」才算一次交互。
    //
    // 保留 `facts.agentJoined`：智能体不在的房间里谈不上「跟我说话」（成员事实查不到/已被踢）。
    //
    // 无条件覆盖（#93 语义不变）：入站触发是「这人现在在哪间房」的**最新事实**，比旧记录权威。
    // `putDmRoom` 是 upsert（有则改 roomId），`known` 只用于日志（overwritten / previousRoomId）。
    if (facts.agentJoined) {
      try {
        const known = await this.deps.store.getDmRoom(routedAgent.id, event.sender);
        await this.deps.store.putDmRoom({
          agentId: routedAgent.id,
          targetMxid: event.sender,
          roomId: event.room_id,
        });
        this.deps.log?.('room.remember-active', {
          agentId: routedAgent.id,
          targetMxid: event.sender,
          roomId: event.room_id,
          direct: facts.isDirect,
          overwritten: known !== null,
          previousRoomId: known?.roomId,
        });
      } catch (err) {
        // 登记失败不影响本次对话，只让后续 fromMxid 校验偏保守（拒）。
        this.deps.log?.('room.remember-active 失败', { error: (err as Error).message });
      }
    }

    const body = typeof content['body'] === 'string' ? content['body'] : '';

    // 取消指令不参与合并：直接终止该会话当前 run
    if (CANCEL_WORDS.has(body.trim().toLowerCase())) {
      const session = await this.deps.store.getSession(
        sessionMapKey(routedAgent.id, event.room_id, threadRoot, event.sender),
      );
      if (session) {
        await this.deps.platform.deleteSession(session.sessionId, 'user-cancel');
        this.deps.log?.('用户取消', { sessionId: session.sessionId });
        await this.audit({
          traceId: event.event_id,
          matrixEvent: event.event_id,
          sessionId: session.sessionId,
          agentId: routedAgent.id,
          roomId: event.room_id,
          senderMxid: event.sender,
          action: 'session.cancelled',
          detail: { word: body.trim() },
        });
      }
      return;
    }

    // 桶 id：发送者 + 房间 + 线程根 + agent，保证不同房间/线程/智能体互不串话
    const bucketId = `${event.sender}\u0000${event.room_id}\u0000${threadRoot}\u0000${routedAgent.id}`;
    this.lastAgent.set(bucketId, routedAgent.id);
    const attachments = parseMatrixAttachments(content);
    this.merger.push({
      orgId: this.deps.config.bus.orgId,
      senderId: bucketId,
      messageId: event.event_id,
      text: body,
      receivedAt: this.clock.now(),
      ...(attachments.length > 0 ? { attachments } : {}),
    });
  }

  /** 撤回事件：content.redacts 是被撤消息的 event_id。 */
  private async handleRecall(event: MatrixEvent, agent: AgentSpec): Promise<void> {
    const content = event.content ?? {};
    const redacts = content['redacts'];
    const target = typeof redacts === 'string' ? redacts : '';
    if (!target) {
      this.deps.log?.('撤回事件缺 redacts', { eventId: event.event_id });
      return;
    }
    const removed = this.merger.removeMessage(this.deps.config.bus.orgId, target);
    // 被撤回的消息不会再 flush 成 turn：顺手丢掉它的回执上下文，别留悬垂项。
    this.replyContexts.delete(target);
    this.deps.log?.('消息撤回', { target, removed });
    await this.audit({
      traceId: event.event_id,
      matrixEvent: event.event_id,
      agentId: agent.id,
      roomId: event.room_id,
      senderMxid: event.sender,
      action: removed ? 'message.recalled' : 'message.recall_missed',
      detail: { redactedEventId: target },
    });
    if (removed) this.deps.metrics?.inc('gateway_messages_recalled_total');
  }

  private async onTurn(turn: MergedTurn): Promise<void> {
    const [senderMxid = turn.senderId, roomId = '', threadRoot = '', agentFromBucket] = turn.senderId.split('\u0000');
    const agentId =
      agentFromBucket ?? this.lastAgent.get(turn.senderId) ?? this.deps.config.agents[0]?.id;
    if (!agentId) return;
    const agent = this.deps.config.agents.find((a) => a.id === agentId);
    const agentLocalpart = agent?.localpart;
    const agentPreset = agent?.preset;

    const mapKey = sessionMapKey(agentId, roomId, threadRoot, senderMxid);
    const replyContext = this.takeReplyContext(turn.messageIds);
    // B37.5-G09：显示名取不到就不带这个键（不写空串、不写 mxid）。
    const senderDisplayName = await this.resolveSenderDisplayName(turn.messageIds, senderMxid);

    let sessionId = (await this.deps.store.getSession(mapKey))?.sessionId;
    if (!sessionId) {
      sessionId = turn.sessionKey;
      await this.deps.store.putSession({
        mapKey,
        sessionId,
        agentId,
        roomId,
        threadRoot,
        userId: senderMxid,
      });
    }

    const envelope: InboundEnvelope = buildInboundEnvelope({
      orgId: turn.orgId,
      eventId: turn.messageIds[0] ?? `evt-${this.clock.now()}`,
      traceId: turn.messageIds[0] ?? `trace-${this.clock.now()}`,
      sessionId,
      userId: senderMxid,
      agentId,
      ...(agentLocalpart ? { agentLocalpart } : {}),
      ...(agentPreset ? { agentPreset } : {}),
      roomId,
      threadRoot,
      senderMxid,
      ...(senderDisplayName ? { senderDisplayName } : {}),
      // 纯文件消息没有正文，给引擎一句纯事实的附件说明
      text: composeTurnText(turn.text, turn.attachments),
      occurredAt: this.clock.now(),
      ttlSeconds: this.deps.config.bus.inboundTtlSeconds,
      ...(replyContext === undefined ? {} : { replyContext }),
      ...(turn.attachments.length > 0
        ? {
            attachments: turn.attachments.map((a) => ({
              mxc: a.uri,
              ...(a.name !== undefined ? { name: a.name } : {}),
              ...(a.sizeBytes !== undefined ? { size: a.sizeBytes } : {}),
              ...(a.mime !== undefined ? { mime: a.mime } : {}),
            })),
          }
        : {}),
    });

    await this.deps.publisher.publish(
      inboundSubject(this.deps.config.bus.eventPrefix, turn.orgId),
      new TextEncoder().encode(JSON.stringify(envelope)),
      { msgId: envelope.eventId, ttlSeconds: this.deps.config.bus.inboundTtlSeconds },
    );

    await this.audit({
      traceId: envelope.traceId,
      matrixEvent: envelope.eventId,
      sessionId,
      agentId,
      roomId,
      senderMxid,
      action: 'turn.published',
      detail: {
        textLength: envelope.text.length,
        messageCount: turn.messageIds.length,
        attachmentCount: turn.attachments.length,
        hasReplyContext: replyContext !== undefined,
      },
    });
    this.deps.metrics?.inc('gateway_turns_published_total');
  }

  /** 停机前把桶里剩的都冲出去。 */
  async close(): Promise<void> {
    await this.merger.flushAll();
    this.merger.dispose();
  }
}
