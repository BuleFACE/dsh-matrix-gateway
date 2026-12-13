import { describe, expect, it } from 'vitest';
import { describeConfig, loadConfig } from '../src/config.js';

const base = {
  MATRIX_SERVER_NAME: '192.168.66.10',
  MATRIX_AS_TOKEN: 'as-token-value',
  MATRIX_HS_TOKEN: 'hs-token-value',
  PLATFORM_INTERNAL_TOKEN: 'platform-token',
  C7_INTERNAL_TOKEN: 'c7-token',
  GW_PG_URL: 'postgres://dsh:pw@postgres:5432/dsh?sslmode=disable',
};

describe('fail-closed', () => {
  it('缺 MATRIX_SERVER_NAME 直接抛', () => {
    const env = { ...base } as Record<string, string>;
    delete env['MATRIX_SERVER_NAME'];
    expect(() => loadConfig(env)).toThrow(/MATRIX_SERVER_NAME/);
  });

  it('缺 AS token 直接抛', () => {
    const env = { ...base } as Record<string, string>;
    delete env['MATRIX_AS_TOKEN'];
    expect(() => loadConfig(env)).toThrow(/MATRIX_AS_TOKEN/);
  });

  it('缺 C7 token 直接抛（不允许降级）', () => {
    const env = { ...base } as Record<string, string>;
    delete env['C7_INTERNAL_TOKEN'];
    expect(() => loadConfig(env)).toThrow(/C7_INTERNAL_TOKEN/);
  });

  it('缺 PG 直接抛', () => {
    const env = { ...base } as Record<string, string>;
    delete env['GW_PG_URL'];
    expect(() => loadConfig(env)).toThrow(/GW_PG_URL/);
  });
});

describe('默认值与覆盖', () => {
  it('最小配置能起来，默认前缀 dsh.org', () => {
    const c = loadConfig(base);
    expect(c.bus.eventPrefix).toBe('dsh.org');
    expect(c.bus.orgId).toBe('corp');
    expect(c.http.port).toBe(9000);
    // B37-I05 有意变更默认值（用户拍板）：600/750/1200 → 1800/2000/2200。别"还原"成 1200。
    expect(c.behavior.shortWindow).toEqual({ min: 1800, mode: 2000, max: 2200 });
  });

  it('环境变量覆盖前缀与端口', () => {
    const c = loadConfig({ ...base, DSH_EVENT_PREFIX: 'dsh.test', GATEWAY_PORT: '9100' });
    expect(c.bus.eventPrefix).toBe('dsh.test');
    expect(c.http.port).toBe(9100);
  });

  it('短窗区间非法时报错', () => {
    // 默认 max 已由 1200 上调到 2200，原 '2000' 不再越界；这里把 max 压到 1900 保持同一越界语义，
    // 原用例的取值与断言（toThrow 同一正则）一字未改。
    expect(() => loadConfig({ ...base, SHORT_WINDOW_MODE_MS: '2000', SHORT_WINDOW_MAX_MS: '1900' })).toThrow(
      /min<=mode<=max/,
    );
  });
});

describe('agents', () => {
  it('未配置时给一个默认 agent，preset 为空串', () => {
    const c = loadConfig(base);
    expect(c.agents).toHaveLength(1);
    expect(c.agents[0]?.id).toBe('dsh-pilot');
    expect(c.agents[0]?.preset).toBe('');
  });

  it('GW_AGENTS 正常解析', () => {
    const agents = [{ id: 'dsh-a', localpart: 'dsh-a', displayName: '小A', preset: '', rooms: ['!r1:x'] }];
    const c = loadConfig({ ...base, GW_AGENTS: JSON.stringify(agents) });
    expect(c.agents[0]?.displayName).toBe('小A');
    expect(c.agents[0]?.trigger).toEqual(['mention', 'dm']);
  });

  it('非法 JSON 报错', () => {
    expect(() => loadConfig({ ...base, GW_AGENTS: '{oops' })).toThrow(/GW_AGENTS/);
  });

  it('localpart 非法报错', () => {
    const agents = [{ id: 'bad', localpart: 'has space' }];
    expect(() => loadConfig({ ...base, GW_AGENTS: JSON.stringify(agents) })).toThrow(/localpart/);
  });

  it('id 重复报错', () => {
    const agents = [{ id: 'x', localpart: 'dsh-x' }, { id: 'x', localpart: 'dsh-y' }];
    expect(() => loadConfig({ ...base, GW_AGENTS: JSON.stringify(agents) })).toThrow(/重复/);
  });

  it('localpart 必须落在 @dsh-* 命名空间', () => {
    const agents = [{ id: 'alice', localpart: 'alice' }];
    expect(() => loadConfig({ ...base, GW_AGENTS: JSON.stringify(agents) })).toThrow(/localpart/);
  });
});

describe('出站模式 OUTBOUND_MODE', () => {
  it('未设置时默认 ndjson', () => {
    const c = loadConfig(base);
    expect(c.platform.outboundMode).toBe('ndjson');
  });

  it('显式设置 c7 时解析为 c7', () => {
    const c = loadConfig({ ...base, OUTBOUND_MODE: 'c7' });
    expect(c.platform.outboundMode).toBe('c7');
  });

  it('值带前后空格时 trim 后判定', () => {
    const c = loadConfig({ ...base, OUTBOUND_MODE: ' ndjson ' });
    expect(c.platform.outboundMode).toBe('ndjson');
  });

  it.each(['C7', 'sse', '1'])('非法值 %s fail-closed 抛错，报错带变量名', (bad) => {
    const env = { ...base, OUTBOUND_MODE: bad } as Record<string, string>;
    expect(() => loadConfig(env)).toThrow(/OUTBOUND_MODE/);
  });
});

describe('internal 端口与 DM 配置', () => {
  it('默认 port=9002、token undefined（不启用）、白名单为空、上限 4000', () => {
    const c = loadConfig(base);
    expect(c.internal.port).toBe(9002);
    expect(c.internal.token).toBeUndefined();
    expect(c.internal.allowlist).toEqual([]);
    expect(c.internal.dmMaxChars).toBe(4000);
  });

  it('设置合法 token（≥24 字符）后原样保留', () => {
    const token = 'internal-token-0123456789abcdef';
    const c = loadConfig({ ...base, GW_INTERNAL_TOKEN: token });
    expect(c.internal.token).toBe(token);
    expect(c.internal.token?.length).toBeGreaterThanOrEqual(24);
  });

  it('短 token（<24 字符）fail-closed 抛错', () => {
    expect(() => loadConfig({ ...base, GW_INTERNAL_TOKEN: 'short-token' })).toThrow(/GW_INTERNAL_TOKEN/);
  });

  it('IM_DM_ALLOWLIST 逗号/空格混排解析为完整 mxid 列表', () => {
    const c = loadConfig({
      ...base,
      IM_DM_ALLOWLIST: '@alice:matrix.example.internal, @bob:matrix.example.internal  @carol:matrix.example.internal',
    });
    expect(c.internal.allowlist).toEqual([
      '@alice:matrix.example.internal',
      '@bob:matrix.example.internal',
      '@carol:matrix.example.internal',
    ]);
  });

  it('非法白名单项启动即失败，错误信息带 IM_DM_ALLOWLIST', () => {
    expect(() => loadConfig({ ...base, IM_DM_ALLOWLIST: 'not-a-mxid' })).toThrow(/IM_DM_ALLOWLIST/);
  });

  it('describeConfig 只透出脱敏快照，不含 token 原文', () => {
    const token = 'internal-token-0123456789abcdef';
    const c = loadConfig({ ...base, GW_INTERNAL_TOKEN: token, IM_DM_ALLOWLIST: '@alice:matrix.example.internal' });
    const view = describeConfig(c);
    const text = JSON.stringify(view);
    expect(text).not.toContain(token);
    const internal = view.internal as Record<string, unknown>;
    expect(internal).toMatchObject({ enabled: true, allowlistCount: 1, port: 9002, dmMaxChars: 4000 });
  });
});

describe('日志脱敏', () => {
  it('describeConfig 不包含任何 token', () => {
    const text = JSON.stringify(describeConfig(loadConfig(base)));
    expect(text).not.toContain('as-token-value');
    expect(text).not.toContain('hs-token-value');
    expect(text).not.toContain('platform-token');
    expect(text).not.toContain('c7-token');
  });

  it('describeConfig 透出出站模式且不含 token 明文', () => {
    const c = loadConfig({ ...base, OUTBOUND_MODE: 'c7' });
    const view = describeConfig(c);
    expect((view.platform as Record<string, unknown>).outboundMode).toBe('c7');
    const text = JSON.stringify(view);
    expect(text).not.toContain('c7-token');
    expect(text).not.toContain('platform-token');
  });
});

describe('B37-I05 P6：分段模式窗口 T2（ESCALATED_WINDOW_MS）', () => {
  it('默认 T1 = 1800/2000/2200（有意变更，原 600/750/1200）、T2 = 3000', () => {
    const c = loadConfig(base);
    expect(c.behavior.shortWindow).toEqual({ min: 1800, mode: 2000, max: 2200 });
    expect(c.behavior.escalatedWindow).toBe(3000);
    // T2 必须显著大于 T1 上限，否则"升窗"没有余量
    expect(c.behavior.escalatedWindow).toBeGreaterThan(c.behavior.shortWindow.max);
  });

  it('显式配置生效', () => {
    const c = loadConfig({ ...base, ESCALATED_WINDOW_MS: '5000' });
    expect(c.behavior.escalatedWindow).toBe(5000);
  });

  it('非正整数 / 非数字 / 小于短窗上限 ⇒ 回落默认，不炸启动', () => {
    for (const bad of ['abc', 'NaN', '0', '-100', '250.5', '', '1999']) {
      const c = loadConfig({ ...base, ESCALATED_WINDOW_MS: bad });
      expect(c.behavior.escalatedWindow, `ESCALATED_WINDOW_MS=${bad}`).toBe(3000);
    }
  });

  it('短窗上限被调大时回落值不低于上限（不许升窗反而变短）', () => {
    const c = loadConfig({
      ...base,
      SHORT_WINDOW_MODE_MS: '2500',
      SHORT_WINDOW_MAX_MS: '3500',
      ESCALATED_WINDOW_MS: '2000',
    });
    expect(c.behavior.shortWindow.max).toBe(3500);
    expect(c.behavior.escalatedWindow).toBe(3500);
  });
});
