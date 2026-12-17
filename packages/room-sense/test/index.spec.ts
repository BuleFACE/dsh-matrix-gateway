import { describe, expect, it } from 'vitest';
import type { RoomSenseChannel } from '../src/index.js';

describe('room-sense 骨架包', () => {
  it('占位类型导出可用', () => {
    const channel: RoomSenseChannel = '!room:example.org';
    expect(channel).toBe('!room:example.org');
  });
});
