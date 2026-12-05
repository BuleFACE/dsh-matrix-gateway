import { type Clock, Dispatcher, parseDsl, type Rng, type Segment, systemClock } from '@dsh-matrix/behavior';
import type { InboundEnvelope } from './bus.js';
import { RunAggregator, type AgUiEvent, type RunDone } from './outbound.js';

/** 出站需要的 Matrix 能力，由 MatrixSender 或测试桩实现。 */
export interface OutboundTarget {
  sendMessage(input: { roomId: string; text: string; threadRoot?: string }): Promise<{ eventId: string }>;
  setTyping(roomId: string, on: boolean): Promise<void>;
  react(input: { roomId: string; eventId: string; emoji: string }): Promise<void>;
}

export interface OutboundPipelineDeps {
  readonly sender: OutboundTarget;
  readonly rng: Rng;
  readonly clock?: Clock;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log?: (msg: string, meta?: Record<string, unknown>) => void;
}

/** 单条消息上限，超出按段落切开，避免客户端折叠或服务端拒收。 */
export const MESSAGE_LIMIT = 4000;

function chunkText(text: string, limit: number): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit);
    if (cut < limit * 0.5) cut = rest.lastIndexOf('。', limit);
    if (cut < limit * 0.5) cut = limit;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  if (rest.trim()) chunks.push(rest);
  return chunks;
}

/** 把超长 message 段切成多条，其余段原样保留。 */
export function splitLongSegments(segments: readonly Segment[], limit = MESSAGE_LIMIT): Segment[] {
  const out: Segment[] = [];
  for (const segment of segments) {
    if (segment.kind !== 'message' || segment.text.length <= limit) {
      out.push(segment);
      continue;
    }
    for (const chunk of chunkText(segment.text, limit)) out.push({ kind: 'message', text: chunk });
  }
  return out;
}

export interface DeliverResult {
  readonly delivered: number;
  readonly stoppedAtWait: boolean;
  readonly hasWait: boolean;
  readonly error?: string;
}

/**
 * 出站链路：run 事件 → 聚合 → DSL → 分条投递。
 *
 * 等待（::(wait)）只负责停下并报告；真正的"等用户追问"由等待器接管，
 * 这一段留给 MG-03-I3 接线。
 */
export class OutboundPipeline {
  private readonly deps: OutboundPipelineDeps;
  private readonly clock: Clock;

  constructor(deps: OutboundPipelineDeps) {
    this.deps = deps;
    this.clock = deps.clock ?? systemClock();
  }

  async deliver(envelope: InboundEnvelope, events: readonly AgUiEvent[]): Promise<DeliverResult> {
    const aggregator = new RunAggregator();
    let done: RunDone | undefined;
    for (const event of events) {
      const result = aggregator.push(event);
      if (result.done) {
        done = result;
        break;
      }
    }
    if (!done) return { delivered: 0, stoppedAtWait: false, hasWait: false };

    const { roomId, threadRoot } = envelope.matrix;
    const sender = this.deps.sender;

    if (done.error) {
      this.deps.log?.('run 失败，回执错误', { sessionId: envelope.sessionId, error: done.error });
      await sender.sendMessage({ roomId, threadRoot, text: `⚠️ 执行失败：${done.error}` });
      return { delivered: 1, stoppedAtWait: false, hasWait: false, error: done.error };
    }

    const { segments, hasWait, warnings } = parseDsl(done.text);
    if (warnings.length > 0) this.deps.log?.('DSL 告警', { warnings });
    const chunks = splitLongSegments(segments);

    const dispatcher = new Dispatcher({
      rng: this.deps.rng,
      clock: this.clock,
      ...(this.deps.sleep ? { sleep: this.deps.sleep } : {}),
      send: async (payload) => {
        if (payload.kind === 'message') {
          await sender.sendMessage(
            threadRoot ? { roomId, text: payload.text, threadRoot } : { roomId, text: payload.text },
          );
        } else {
          await sender.react({ roomId, eventId: envelope.matrix.eventId, emoji: payload.emoji });
        }
      },
      typing: (_sessionKey, on) => {
        void sender.setTyping(roomId, on).catch(() => {});
      },
    });

    const { sent, stoppedAtWait } = await dispatcher.run(envelope.sessionId, chunks);
    return { delivered: sent, stoppedAtWait, hasWait };
  }
}
