import { describe, expect, it } from 'vitest';
import type { AgentSpec } from '../src/config.js';
import {
  agentMxid,
  bodyMentionedAgents,
  bodyMentionsLocalpart,
  eligibleAgents,
  mentionUserIds,
  mentionedAgents,
  uniqueDmAgent,
} from '../src/routing.js';

const HS = '192.168.66.10';
const agents: AgentSpec[] = [
  {
    id: 'dsh-pilot',
    localpart: 'dsh-pilot',
    displayName: '小豆',
    preset: '',
    rooms: [],
    trigger: ['mention', 'dm'],
    concurrency: 2,
  },
  {
    id: 'dsh-coder',
    localpart: 'dsh-coder',
    displayName: '小码',
    preset: '',
    rooms: [],
    trigger: ['mention', 'dm'],
    concurrency: 2,
  },
  {
    id: 'dsh-ops',
    localpart: 'dsh-ops',
    displayName: '小运',
    preset: '',
    rooms: ['!ops:hs'],
    trigger: ['mention', 'dm'],
    concurrency: 2,
  },
];

describe('多智能体路由纯函数', () => {
  it('m.mentions 精确匹配完整 mxid，不匹配 trailing 字符', () => {
    const content = { 'm.mentions': { user_ids: ['@dsh-coder:192.168.66.10', '@dsh-pilot2:192.168.66.10'] } };
    expect(mentionUserIds(content)).toEqual(['@dsh-coder:192.168.66.10', '@dsh-pilot2:192.168.66.10']);
    expect(mentionedAgents(content, agents, HS).map((a) => a.id)).toEqual(['dsh-coder']);
  });

  it('多命中保持 GW_AGENTS 顺序', () => {
    const content = {
      'm.mentions': { user_ids: ['@dsh-ops:192.168.66.10', '@dsh-coder:192.168.66.10'] },
    };
    expect(mentionedAgents(content, agents, HS).map((a) => a.id)).toEqual(['dsh-coder', 'dsh-ops']);
  });

  it('body @localpart 有词边界，@dsh-pilot2 不吃 @dsh-pilot', () => {
    expect(bodyMentionsLocalpart('@dsh-pilot 你好', 'dsh-pilot')).toBe(true);
    expect(bodyMentionsLocalpart('请 @dsh-pilot，谢谢', 'dsh-pilot')).toBe(true);
    expect(bodyMentionsLocalpart('@dsh-pilot2 你好', 'dsh-pilot')).toBe(false);
    expect(bodyMentionsLocalpart('x@dsh-pilot 你好', 'dsh-pilot')).toBe(false);
    expect(bodyMentionedAgents({ body: '@dsh-pilot @dsh-coder' }, agents).map((a) => a.id)).toEqual([
      'dsh-pilot',
      'dsh-coder',
    ]);
  });

  it('rooms 为空表示不限；非空只允许列出的房间', () => {
    expect(eligibleAgents(agents, '!any:hs').map((a) => a.id)).toEqual(['dsh-pilot', 'dsh-coder']);
    expect(eligibleAgents(agents, '!ops:hs').map((a) => a.id)).toEqual(['dsh-pilot', 'dsh-coder', 'dsh-ops']);
  });

  it('私聊唯一 @dsh-* 成员；成员数不是 2 或命中多个时返回 undefined', () => {
    expect(uniqueDmAgent(['@alice:192.168.66.10', '@dsh-coder:192.168.66.10'], '@alice:192.168.66.10', agents, HS)?.id).toBe(
      'dsh-coder',
    );
    expect(
      uniqueDmAgent(
        ['@alice:192.168.66.10', '@dsh-pilot:192.168.66.10', '@dsh-coder:192.168.66.10'],
        '@alice:192.168.66.10',
        agents,
        HS,
      ),
    ).toBeUndefined();
    expect(uniqueDmAgent(['@alice:192.168.66.10', '@bob:192.168.66.10'], '@alice:192.168.66.10', agents, HS)).toBeUndefined();
    expect(
      uniqueDmAgent(['@alice:192.168.66.10', '@dsh-unknown:192.168.66.10'], '@alice:192.168.66.10', agents, HS),
    ).toBeUndefined();
  });

  it('agentMxid 使用当前 homeserver', () => {
    expect(agentMxid(agents[0]!, HS)).toBe('@dsh-pilot:192.168.66.10');
  });
});
