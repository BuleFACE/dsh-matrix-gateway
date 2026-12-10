/**
 * 网关内部 HTTP 客户端（红线 S4：本包不持 Homeserver/AS 凭据、不直连 Matrix
 *  Homeserver，只回连网关内部端口，不读取任何 Homeserver 侧环境变量）。
 *
 * 只走两条内部路由（契约 §3.2）：
 *   POST /internal/im/dm/ensure   { agentId, targetMxid }
 *   POST /internal/im/messages    { agentId, targetMxid, text, txnId? }
 */

export interface EnsureDmResult {
  readonly agentId: string;
  readonly targetMxid: string;
  readonly roomId: string;
  readonly created: boolean;
}

export interface SendMessageResult {
  readonly agentId: string;
  readonly targetMxid: string;
  readonly roomId: string;
  readonly eventId: string;
  readonly created: boolean;
  readonly textLength: number;
}

/** 网关端口抽象，便于协议层单测注入 fake 实现。 */
export interface GatewayPort {
  ensureDm(targetMxid: string): Promise<EnsureDmResult>;
  sendMessage(targetMxid: string, text: string, txnId: string): Promise<SendMessageResult>;
}

/** 网关业务错误：错误码与 HTTP 状态原样透传。 */
export class GatewayApiError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = 'GatewayApiError';
    this.code = code;
    this.status = status;
  }
}

/** 网络层错误（含超时、DNS、连接拒绝）。 */
export class GatewayUnreachableError extends Error {
  readonly code = 'GATEWAY_UNREACHABLE';

  constructor(cause: Error) {
    super(`gateway unreachable: ${cause.message}`);
    this.name = 'GatewayUnreachableError';
    this.cause = cause;
  }
}

export interface GatewayClientOptions {
  readonly baseUrl: string;
  readonly token: string;
  readonly agentId: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

export class GatewayClient implements GatewayPort {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly agentId: string;
  private readonly doFetch: typeof fetch;
  readonly timeoutMs: number;

  constructor(options: GatewayClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, '');
    this.token = options.token;
    this.agentId = options.agentId;
    this.doFetch = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 20_000;
  }

  ensureDm(targetMxid: string): Promise<EnsureDmResult> {
    return this.post<EnsureDmResult>('/internal/im/dm/ensure', {
      agentId: this.agentId,
      targetMxid,
    });
  }

  sendMessage(targetMxid: string, text: string, txnId: string): Promise<SendMessageResult> {
    return this.post<SendMessageResult>('/internal/im/messages', {
      agentId: this.agentId,
      targetMxid,
      text,
      txnId,
    });
  }

  private async post<T extends EnsureDmResult | SendMessageResult>(
    path: string,
    body: Record<string, unknown>,
  ): Promise<T> {
    let res: Response;
    try {
      res = await this.doFetch(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Internal-Token': this.token },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (cause) {
      throw new GatewayUnreachableError(cause instanceof Error ? cause : new Error(String(cause)));
    }

    if (!res.ok) {
      const raw = await res.text();
      let code = 'GATEWAY_ERROR';
      let message = raw.trim() || `HTTP ${res.status}`;
      try {
        const parsed = JSON.parse(raw) as { error?: { code?: unknown; message?: unknown } };
        const err = parsed?.error;
        if (err && typeof err.code === 'string') code = err.code;
        if (err && typeof err.message === 'string' && err.message) message = err.message;
      } catch {
        // 网关未返回 JSON 错误体：保留原始报文作为 message
      }
      throw new GatewayApiError(code, res.status, message);
    }

    return (await res.json()) as T;
  }
}
