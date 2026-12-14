/**
 * B37.5-G11：出站消息 body 开头多余空行。
 *
 * 现场症状（内网）：管家每条消息的 Matrix `body` 前面多一个空行。
 *
 * 真实拼接点**不是** `chunkText`（那只在正文 >4000 字符时才走）：
 * 短消息一路是 `RunAggregator.text` → `parseDsl` → `normalize()` → `Dispatcher`
 * → `sendMessage({ text })`，而 `normalize()` 首部过去只裁 `[ \t]`、尾部裁 `\s`，
 * 于是模型输出以空行开头时，段首 `\n` 原样进了 Matrix `body`。
 *
 * 这里从 `OutboundPipeline.deliver` 端到端断言「实际发给 Matrix 的 text」，
 * 不直接测 `parseDsl`（那是 behavior 包的用例职责）。
 */
import { createFakeClock, createSeededRng } from '@dsh-matrix/behavior';
import { describe, expect, it } from 'vitest';
import type { InboundEnvelope } from '../src/bus.js';
import type { AgUiEvent } from '../src/outbound.js';
import { OutboundPipeline, type OutboundTarget } from '../src/outbound-pipeline.js';

function envelope(overrides: Partial<InboundEnvelope> = {}): InboundEnvelope {
  const now = Date.now();
  return {
    schemaVersion: '1.0',
    kind: 'im.inbound',
    orgId: 'corp',
    eventId: '$e1',
    traceId: '$e1',
    sessionId: 'im-dm-0123456789abcdef0123456789abcdef',
    userId: '@alice:hs',
    subjectRef: 'agent:pilot',
    matrix: { eventId: '$e1', roomId: '!dm:hs', threadRoot: '', senderMxid: '@alice:hs' },
    text: '在吗',
    occurredAt: new Date(now).toISOString(),
    deadline: new Date(now + 300_000).toISOString(),
    ...overrides,
  };
}

/** 收到的事件正文按顺序记下来，等价于 Matrix content.body。 */
function stubTarget() {
  const sent: string[] = [];
  const target: OutboundTarget = {
    async sendMessage(input) {
      sent.push(input.text);
      return { eventId: `$m${sent.length}` };
    },
    async setTyping() {},
    async react() {},
  };
  return { target, sent };
}

async function deliverText(text: string): Promise<string[]> {
  const clock = createFakeClock(0);
  const { target, sent } = stubTarget();
  const pipeline = new OutboundPipeline({
    sender: target,
    rng: createSeededRng(5),
    clock,
    sleep: async (ms) => clock.advance(ms),
  });
  const events: AgUiEvent[] = [
    { type: 'RUN_STARTED', runId: 'r1' },
    { type: 'TEXT_MESSAGE_CONTENT', delta: text },
    { type: 'RUN_FINISHED', runId: 'r1' },
  ];
  await pipeline.deliver(envelope(), events);
  return sent;
}

describe('出站 body 前导空行（B37.5-G11）', () => {
  it('前导空行的正文：出站 body 无前导换行', async () => {
    const sent = await deliverText('\n\n第一段正文');
    expect(sent).toEqual(['第一段正文']);
    expect(sent[0]?.startsWith('\n')).toBe(false);
  });

  it('前导空行 + 多段 :: ：每段首部都干净', async () => {
    const sent = await deliverText('\n\n:: 第一段\n::  \n\n第二段');
    expect(sent).toEqual(['第一段', '第二段']);
  });

  it('form 类型 body（```lt-form 开头）不被误裁', async () => {
    const form = '```lt-form\n{"id":"f1","title":"确认","fields":[{"name":"ok","label":"可以吗","type":"text"}]}\n```';
    expect(await deliverText(form)).toEqual([form]);
    // 前面带空行时只裁空行，payload 逐字不动
    expect(await deliverText('\n\n' + form)).toEqual([form]);
  });

  it('code 类型 body（```js 开头）不被误裁', async () => {
    const code = '```js\nconsole.log(1)\n```';
    expect(await deliverText(code)).toEqual([code]);
    expect(await deliverText('\n\n' + code)).toEqual([code]);
  });

  it('段中间的换行原样保留', async () => {
    expect(await deliverText('\n\n第一行\n第二行')).toEqual(['第一行\n第二行']);
  });

  it('正文中间的空行不被裁（只裁首尾）', async () => {
    expect(await deliverText('\n\n第一段\n\n第二段')).toEqual(['第一段\n\n第二段']);
  });
});
