import type { AgentSpec } from './config.js';

/**
 * 多智能体路由的纯函数层。
 *
 * 只回答「这条事件可能属于谁」，不查房间成员、不做触发判定。
 * 配置顺序即优先级：同时命中多个 agent 时，调用方取返回数组的第一个。
 */

export function agentMxid(agent: AgentSpec, serverName: string): string {
  return `@${agent.localpart}:${serverName}`;
}

/** rooms 为空表示不限房间；非空时只允许列出的房间（配置即 ACL，不放宽）。 */
export function eligibleAgents(agents: readonly AgentSpec[], roomId: string): AgentSpec[] {
  return agents.filter((agent) => agent.rooms.length === 0 || agent.rooms.includes(roomId));
}

/** 从 m.mentions.user_ids 里取字符串；字段缺失或类型不对时返回空数组。 */
export function mentionUserIds(content: Record<string, unknown>): string[] {
  const mentions = content['m.mentions'];
  if (!mentions || typeof mentions !== 'object') return [];
  const ids = (mentions as Record<string, unknown>)['user_ids'];
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
}

/**
 * 精确匹配 m.mentions.user_ids 与 agent 的完整 mxid。
 * 返回顺序与 GW_AGENTS 一致；调用方负责在长度 > 1 时写审计。
 */
export function mentionedAgents(
  content: Record<string, unknown>,
  agents: readonly AgentSpec[],
  serverName: string,
): AgentSpec[] {
  const ids = mentionUserIds(content);
  if (ids.length === 0) return [];
  return agents.filter((agent) => ids.includes(agentMxid(agent, serverName)));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * body 里的 @localpart 必须带词边界：
 * - 前面不能是 localpart 允许的字符，避免 `x@dsh-pilot` 之类的粘连；
 * - 后面不能是 localpart 允许的字符，避免 `@dsh-pilot2` 误吃 `@dsh-pilot`。
 */
export function bodyMentionsLocalpart(body: string, localpart: string): boolean {
  if (!body || !localpart) return false;
  const re = new RegExp(`(^|[^a-z0-9._=-])@${escapeRegExp(localpart)}(?![a-z0-9._=-])`, 'i');
  return re.test(body);
}

/** 没有 m.mentions 时，按 body 的 @localpart 匹配；顺序仍与 GW_AGENTS 一致。 */
export function bodyMentionedAgents(content: Record<string, unknown>, agents: readonly AgentSpec[]): AgentSpec[] {
  const body = typeof content['body'] === 'string' ? content['body'] : '';
  if (!body) return [];
  return agents.filter((agent) => bodyMentionsLocalpart(body, agent.localpart));
}

/**
 * 私聊房间：除 sender 外恰好一个 @dsh-* 成员时返回该 agent。
 * 成员不是两人、或命中多个/零个 agent 时返回 undefined，由调用方回落并记日志。
 */
export function uniqueDmAgent(
  members: readonly string[],
  senderMxid: string,
  agents: readonly AgentSpec[],
  serverName: string,
): AgentSpec | undefined {
  if (members.length !== 2) return undefined;
  const others = members.filter((member) => member !== senderMxid);
  if (others.length !== 1) return undefined;
  const targetMxid = others[0];
  const matches = agents.filter((agent) => agentMxid(agent, serverName) === targetMxid);
  return matches.length === 1 ? matches[0] : undefined;
}
