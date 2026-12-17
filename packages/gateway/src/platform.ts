/**
 * 平台内部接口客户端。
 *
 * - POST /internal/sessions            { userId, sessionId?, resume?, metadata? } → { sessionId, cwd }
 * - POST /internal/sessions/:id/turns  NDJSON，逐行 EngineEvent
 * - DELETE /internal/sessions/:id?reason=
 *
 * 鉴权：X-Internal-Token。
 */
import type { InboundReplyContext } from './bus.js';

/** turns 的可选附加字段：缺省＝body 与旧版逐字一致（只有 `{text}`）。 */
export interface TurnOptions {
  /** B40-G08：这条消息是对哪批 im_send 出站的回复。 */
  readonly replyContext?: InboundReplyContext;
}

export interface PlatformClientOptions {
  readonly baseUrl: string;
  readonly internalToken: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

export interface OpenSessionInput {
  readonly userId: string;
  readonly sessionId?: string;
  readonly resume?: boolean;
  /** 允许空串：preset 未定时不传这个字段。 */
  readonly preset?: string;
  /**
   * B37.5-G09：说话人的显示名（信封 `matrix.senderDisplayName` 原样下递）。
   * 与 `userId` 同级、**不进** `metadata`；缺省/空串＝不带该键（body 与旧版逐字一致）。
   */
  readonly speakerDisplayName?: string;
}

export interface OpenSessionResult {
  readonly sessionId: string;
  readonly cwd: string;
}

export class SessionBusyError extends Error {
  constructor(readonly sessionId: string) {
    super(`SESSION_BUSY ${sessionId}`);
    this.name = 'SessionBusyError';
  }
}

export class PlatformClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly doFetch: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: PlatformClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, '');
    this.token = options.internalToken;
    this.doFetch = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  private headers(): Record<string, string> {
    return { 'Content-Type': 'application/json', 'X-Internal-Token': this.token };
  }

  async openSession(input: OpenSessionInput): Promise<OpenSessionResult> {
    const body: Record<string, unknown> = { userId: input.userId };
    // B37.5-G09：说话人显示名与 userId 同级下递；没有就完全不带这个键。
    if (input.speakerDisplayName) body['speakerDisplayName'] = input.speakerDisplayName;
    if (input.sessionId) body['sessionId'] = input.sessionId;
    if (input.resume) body['resume'] = true;
    if (input.preset) body['metadata'] = { agentPreset: input.preset };

    const res = await this.doFetch(`${this.baseUrl}/internal/sessions`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`openSession ${res.status} ${await res.text()}`);
    const parsed = (await res.json()) as { sessionId?: string; cwd?: string };
    if (!parsed.sessionId) throw new Error('openSession 返回缺 sessionId');
    return { sessionId: parsed.sessionId, cwd: parsed.cwd ?? '' };
  }

  /**
   * 发起一轮，逐行消费 NDJSON。流正常结束即视为完成。
   * 409 抛 SessionBusyError，交给上层 nak 重投。
   *
   * `options.replyContext` 有值时才进 body（B40-G08）；无值时 `{text}` 与旧版逐字一致。
   */
  async turn(
    sessionId: string,
    text: string,
    onEvent?: (event: Record<string, unknown>) => void,
    options?: TurnOptions,
  ): Promise<void> {
    const body: Record<string, unknown> = { text };
    if (options?.replyContext) body['replyContext'] = options.replyContext;
    const res = await this.doFetch(`${this.baseUrl}/internal/sessions/${encodeURIComponent(sessionId)}/turns`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (res.status === 409) throw new SessionBusyError(sessionId);
    if (!res.ok || !res.body) throw new Error(`turn ${res.status} ${await res.text()}`);

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          onEvent?.(JSON.parse(trimmed) as Record<string, unknown>);
        } catch {
          // 非 JSON 行（心跳）忽略
        }
      }
    }
    const last = buffer.trim();
    if (last) {
      try {
        onEvent?.(JSON.parse(last) as Record<string, unknown>);
      } catch {
        /* ignore */
      }
    }
  }

  async deleteSession(sessionId: string, reason = 'gateway'): Promise<void> {
    await this.doFetch(
      `${this.baseUrl}/internal/sessions/${encodeURIComponent(sessionId)}?reason=${encodeURIComponent(reason)}`,
      { method: 'DELETE', headers: this.headers(), signal: AbortSignal.timeout(this.timeoutMs) },
    );
  }
}
