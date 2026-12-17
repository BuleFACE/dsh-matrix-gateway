import { describe, expect, it } from 'vitest';
import { normalizeEvent, parseSseChunk, RunAggregator } from '../src/outbound.js';

describe('RunAggregator', () => {
  it('三个 delta 拼成一句话，RUN_FINISHED 交出', () => {
    const agg = new RunAggregator();
    agg.push({ type: 'RUN_STARTED', runId: 'r1' });
    agg.push({ type: 'TEXT_MESSAGE_START', messageId: 'm1' });
    agg.push({ type: 'TEXT_MESSAGE_CONTENT', delta: '你' });
    agg.push({ type: 'TEXT_MESSAGE_CONTENT', delta: '好' });
    agg.push({ type: 'TEXT_MESSAGE_CONTENT', delta: '呀' });
    const done = agg.push({ type: 'RUN_FINISHED', runId: 'r1' });
    expect(done).toEqual({ done: true, text: '你好呀', runId: 'r1' });
  });

  it('工具/步骤/状态事件不阻塞', () => {
    const agg = new RunAggregator();
    agg.push({ type: 'RUN_STARTED', runId: 'r2' });
    expect(agg.push({ type: 'TOOL_CALL_START' }).done).toBe(false);
    expect(agg.push({ type: 'STEP_STARTED' }).done).toBe(false);
    expect(agg.push({ type: 'STATE_DELTA' }).done).toBe(false);
    agg.push({ type: 'TEXT_MESSAGE_CONTENT', delta: 'ok' });
    expect(agg.push({ type: 'RUN_FINISHED', runId: 'r2' })).toEqual({ done: true, text: 'ok', runId: 'r2' });
  });

  it('RUN_ERROR 带错误信息收口', () => {
    const agg = new RunAggregator();
    agg.push({ type: 'RUN_STARTED', runId: 'r3' });
    agg.push({ type: 'TEXT_MESSAGE_CONTENT', delta: '半句' });
    const done = agg.push({ type: 'RUN_ERROR', message: 'engine down' });
    expect(done).toEqual({ done: true, text: '半句', runId: 'r3', error: 'engine down' });
  });

  it('新 run 开始会清空上一段文本', () => {
    const agg = new RunAggregator();
    agg.push({ type: 'RUN_STARTED', runId: 'a' });
    agg.push({ type: 'TEXT_MESSAGE_CONTENT', delta: '旧' });
    agg.push({ type: 'RUN_STARTED', runId: 'b' });
    agg.push({ type: 'TEXT_MESSAGE_CONTENT', delta: '新' });
    expect(agg.push({ type: 'RUN_FINISHED', runId: 'b' })).toEqual({ done: true, text: '新', runId: 'b' });
  });

  it('B34-FIND-01: kind=thinking 的 delta 不拼进正文（兜底）', () => {
    const agg = new RunAggregator();
    agg.push({ type: 'RUN_STARTED', runId: 't1' });
    agg.push({ type: 'TEXT_MESSAGE_CONTENT', delta: 'The user asks in Chinese...', kind: 'thinking' });
    agg.push({ type: 'TEXT_MESSAGE_CONTENT', delta: '2', kind: 'text' });
    expect(agg.push({ type: 'RUN_FINISHED', runId: 't1' })).toEqual({ done: true, text: '2', runId: 't1' });
  });
});

describe('normalizeEvent · 思维链隔离（B34-FIND-01）', () => {
  it('stream.delta + kind=thinking 降级为 CUSTOM，不进正文', () => {
    const e = normalizeEvent({ type: 'stream.delta', text: '模型内心推理', kind: 'thinking' });
    expect(e.type).toBe('CUSTOM');
    expect(e['delta']).toBeUndefined();
  });

  it('stream.delta + kind=text 正常转成 TEXT_MESSAGE_CONTENT', () => {
    const e = normalizeEvent({ type: 'stream.delta', text: '正文回答', kind: 'text' });
    expect(e.type).toBe('TEXT_MESSAGE_CONTENT');
    expect(e.delta).toBe('正文回答');
  });

  it('stream.delta 无 kind 时保持旧行为（按正文处理，不回归）', () => {
    const e = normalizeEvent({ type: 'stream.delta', text: '老客户端' });
    expect(e.type).toBe('TEXT_MESSAGE_CONTENT');
    expect(e.delta).toBe('老客户端');
  });

  it('端到端：thinking 与 text 混合流只交出正文', () => {
    const events = [
      { type: 'stream.delta', text: '先想一想…', kind: 'thinking' },
      { type: 'stream.delta', text: '答案', kind: 'text' },
    ];
    const agg = new RunAggregator();
    agg.push(normalizeEvent({ type: 'session.opened' }));
    for (const ev of events) agg.push(normalizeEvent(ev));
    const done = agg.push(normalizeEvent({ type: 'stream.done', text: '答案' }));
    expect(done).toMatchObject({ done: true, text: '答案' });
  });
});

describe('normalizeEvent stream.delta 通道分流', () => {
  it('thinking → CUSTOM，text → TEXT_MESSAGE_CONTENT，聚合结果只有正文', () => {
    const thinking = normalizeEvent({
      type: 'stream.delta',
      kind: 'thinking',
      index: 0,
      text: 'The user is asking a question in Chinese: "用一句话解释什么是 Matrix AppService" ...',
    });
    expect(thinking.type).toBe('CUSTOM');

    const answer = 'Matrix AppService(应用服务)是 Matrix 协议中的一种特殊服务器组件。';
    const text = normalizeEvent({ type: 'stream.delta', kind: 'text', index: 1, text: answer });
    expect(text.type).toBe('TEXT_MESSAGE_CONTENT');
    expect(text.delta).toBe(answer);

    const agg = new RunAggregator();
    agg.push({ type: 'RUN_STARTED', runId: 'r-think' });
    agg.push(thinking);
    agg.push(text);
    expect(agg.push({ type: 'RUN_FINISHED', runId: 'r-think' })).toEqual({
      done: true,
      text: answer,
      runId: 'r-think',
    });
  });

  it('只有 thinking、没有 text：RUN_FINISHED 不产出可投递正文', () => {
    const agg = new RunAggregator();
    agg.push({ type: 'RUN_STARTED', runId: 'r-only-think' });
    agg.push(
      normalizeEvent({
        type: 'stream.delta',
        kind: 'thinking',
        text: '只想了很久，但没有答案。',
      }),
    );
    const done = agg.push(normalizeEvent({ type: 'stream.done', text: '' }));
    expect(done).toMatchObject({ done: true, text: '', runId: 'r-only-think', suppressed: true });
  });

  it('带 kind 但不是 text/thinking：不按位置猜，按 CUSTOM 丢弃', () => {
    const event = normalizeEvent({ type: 'stream.delta', kind: 'tool', text: '别猜' });
    expect(event.type).toBe('CUSTOM');
  });

  it('老格式无 kind：维持当正文的现有行为，不崩', () => {
    const legacy = normalizeEvent({ type: 'stream.delta', delta: '旧格式正文' });
    expect(legacy.type).toBe('TEXT_MESSAGE_CONTENT');
    expect(legacy.delta).toBe('旧格式正文');

    const agg = new RunAggregator();
    agg.push({ type: 'RUN_STARTED', runId: 'r-legacy' });
    agg.push(legacy);
    expect(agg.push({ type: 'RUN_FINISHED', runId: 'r-legacy' })).toEqual({
      done: true,
      text: '旧格式正文',
      runId: 'r-legacy',
    });
  });

  it('stream.done.text 兜底仍是答案，不因空 delta 丢失', () => {
    const agg = new RunAggregator();
    agg.push({ type: 'RUN_STARTED', runId: 'r-done-text' });
    const done = agg.push(normalizeEvent({ type: 'stream.done', text: '只在 done 里的答案' }));
    expect(done).toEqual({ done: true, text: '只在 done 里的答案', runId: 'r-done-text' });
  });

  it('只有标点的正文同样不投递', () => {
    const agg = new RunAggregator();
    agg.push({ type: 'RUN_STARTED', runId: 'r-punct' });
    agg.push({ type: 'TEXT_MESSAGE_CONTENT', delta: '……！？' });
    const done = agg.push({ type: 'RUN_FINISHED', runId: 'r-punct' });
    expect(done).toMatchObject({ done: true, text: '', suppressed: true });
  });
});

describe('parseSseChunk', () => {
  it('解析多帧并保留半帧', () => {
    const raw = 'id: 1\nevent: TEXT\ndata: {"type":"RUN_STARTED"}\n\nid: 2\ndata: {"type":"TEXT_MESSAGE_CONTENT","delta":"x"}\n\nid: 3\ndata: {"ty';
    const { frames, rest } = parseSseChunk(raw);
    expect(frames).toHaveLength(2);
    expect(frames[0]?.id).toBe('1');
    expect(frames[1]?.data).toContain('TEXT_MESSAGE_CONTENT');
    expect(rest).toContain('"ty');
  });

  it('多行 data 用换行拼起来', () => {
    const { frames } = parseSseChunk('data: {"a":1,\ndata: "b":2}\n\n');
    expect(frames[0]?.data).toBe('{"a":1,\n"b":2}');
  });

  it('无 data 的心跳帧被丢弃', () => {
    const { frames } = parseSseChunk(': keep-alive\n\n');
    expect(frames).toHaveLength(0);
  });
});
