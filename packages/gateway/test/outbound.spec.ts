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

describe('normalizeEvent · runId 映射（B35-I07）', () => {
  it('stream.delta 无 runId 字段时用 turnId 顶替', () => {
    const e = normalizeEvent({ type: 'stream.delta', sessionId: 's1', turnId: 't-42', text: '正文', kind: 'text' });
    expect(e.runId).toBe('t-42');
    expect(e.delta).toBe('正文');
  });

  it('同时有 runId 与 turnId 时以 runId 为准', () => {
    const e = normalizeEvent({ type: 'stream.delta', turnId: 't-42', runId: 'r-7', text: 'x', kind: 'text' });
    expect(e.runId).toBe('r-7');
  });

  it('stream.done → RUN_FINISHED 带非空 runId', () => {
    const e = normalizeEvent({ type: 'stream.done', sessionId: 's1', turnId: 't-42', text: '答案', finishReason: 'stop' });
    expect(e.type).toBe('RUN_FINISHED');
    expect(e.runId).toBe('t-42');
  });

  it('端到端：ndjson 一轮流完，RUN_FINISHED 交出的是 turnId 而不是空串', () => {
    const agg = new RunAggregator();
    agg.push(normalizeEvent({ type: 'session.opened', sessionId: 's1', engineRef: 'e1' }));
    agg.push(normalizeEvent({ type: 'turn.started', sessionId: 's1', turnId: 't-42' }));
    agg.push(normalizeEvent({ type: 'stream.delta', sessionId: 's1', turnId: 't-42', text: '先想一想', kind: 'thinking' }));
    agg.push(normalizeEvent({ type: 'stream.delta', sessionId: 's1', turnId: 't-42', text: '答案', kind: 'text' }));
    const done = agg.push(normalizeEvent({ type: 'stream.done', sessionId: 's1', turnId: 't-42', text: '答案', finishReason: 'stop' }));
    expect(done).toEqual({ done: true, text: '答案', runId: 't-42' });
  });

  it('两个标识都没有时 runId 留空（自决边界①：允许为空）', () => {
    const e = normalizeEvent({ type: 'stream.done', sessionId: 's1', text: '答案', finishReason: 'stop' });
    expect(e.runId).toBeUndefined();
  });
});

describe('stream.done 兜底分支 · 思考链（B35-I07）', () => {
  it('契约断言：stream.done 的 text 无 kind 标记，按纯正文直通（当前平台真实结构）', () => {
    // 平台 EngineEvent.stream.done 只有 text/finishReason/usage，无 kind 字段；
    // 这条用例把该契约钉住，结构一变（多出 kind）就会红。
    const raw = { type: 'stream.done', sessionId: 's1', turnId: 't-1', text: '最终答案', finishReason: 'stop' };
    expect(Object.keys(raw)).not.toContain('kind');
    const e = normalizeEvent(raw);
    expect(e.type).toBe('RUN_FINISHED');
    expect(e['text']).toBe('最终答案');
  });

  it('stream.done 若被标成 kind=thinking，裸 text 不得进正文', () => {
    const e = normalizeEvent({ type: 'stream.done', turnId: 't-1', text: '模型内心推理', kind: 'thinking' });
    expect(e.type).toBe('RUN_FINISHED');
    expect(e['text']).toBe('');
  });

  it('端到端：stream.done 带思考链标记时只交出 delta 拼出的正文', () => {
    const agg = new RunAggregator();
    agg.push(normalizeEvent({ type: 'session.opened', sessionId: 's1' }));
    agg.push(normalizeEvent({ type: 'stream.delta', turnId: 't-1', text: '答案', kind: 'text' }));
    const done = agg.push(normalizeEvent({ type: 'stream.done', turnId: 't-1', text: '模型内心推理', thinking: true }));
    expect(done).toEqual({ done: true, text: '答案', runId: 't-1' });
  });

  it('聚合器兜底：绕过 normalizeEvent 的 thinking 标记也不采用 event.text', () => {
    const agg = new RunAggregator();
    agg.push({ type: 'RUN_STARTED', runId: 'r1' });
    agg.push({ type: 'TEXT_MESSAGE_CONTENT', delta: '正文' });
    const done = agg.push({ type: 'RUN_FINISHED', runId: 'r1', text: '模型内心推理', kind: 'thinking' });
    expect(done).toEqual({ done: true, text: '正文', runId: 'r1' });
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
