import { describe, expect, it } from 'vitest';
import type { MessageSessionId } from '../src/index.js';

describe('message-session 骨架包', () => {
  it('占位类型导出可用', () => {
    const id: MessageSessionId = 'demo-session';
    expect(id).toBe('demo-session');
  });
});
