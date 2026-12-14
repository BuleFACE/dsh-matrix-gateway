/**
 * 网关内部 HTTP 客户端（红线 S4：本包不持 Homeserver/AS 凭据、不直连 Matrix
 *  Homeserver，只回连网关内部端口，不读取任何 Homeserver 侧环境变量）。
 *
 * 只走网关内部路由（B40-G06 起工具面只剩 2 个，旧 4 条 im-mcp 专用调用已删）：
 *   POST /internal/im/send            { agentId, to, type, content }
 *   POST /internal/im/media/upload    { agentId, filename, mime, contentBase64 }
 *   POST /internal/im/media/download  { agentId, mxc }
 *
 * 入参不含 roomId：房间由网关按 `to` 解析/复用（智能体只说"发给谁"）。
 */

/** type 枚举（以 issue #82 评论 7682859103 的最终裁决为准）。 */
export const IM_MESSAGE_TYPES = ['text', 'form', 'chart', 'code', 'html', 'file'] as const;
export type ImMessageType = (typeof IM_MESSAGE_TYPES)[number];

export interface ImSendRequest {
  /** 收件人（Matrix 用户 ID，形如 `@alice:hs`）；房间由网关管。 */
  readonly to: readonly string[];
  readonly type: ImMessageType;
  readonly content: Record<string, unknown>;
  /**
   * B40-G08：本批消息的**发起人**（当前对话者 MXID）。
   * 由智能体从会话的【对话者】段取原值；网关侧会校验它确实是该 agent 的已知对话者。
   */
  readonly fromMxid?: string;
}

export interface ImSendItemResult {
  readonly targetMxid: string;
  readonly status: 'sent' | 'failed';
  readonly roomId?: string;
  readonly eventId?: string;
  readonly created?: boolean;
  readonly code?: string;
  readonly message?: string;
}

export interface ImSendResult {
  readonly agentId: string;
  readonly type: ImMessageType;
  readonly items: readonly ImSendItemResult[];
}

export interface MediaUploadRequest {
  readonly filename: string;
  readonly mime: string;
  readonly contentBase64: string;
}

export interface MediaUploadResult {
  readonly mxc: string;
  readonly sizeBytes: number;
  readonly mime: string;
  readonly filename: string;
}

export interface MediaDownloadResult {
  readonly mxc: string;
  readonly mime: string;
  readonly sizeBytes: number;
  readonly filename?: string;
  /** 仅 `text/*` 带正文。 */
  readonly text?: string;
  readonly contentBase64: string;
  readonly truncated: boolean;
}

/** 网关端口抽象，便于协议层单测注入 fake 实现。 */
export interface GatewayPort {
  sendRich(input: ImSendRequest): Promise<ImSendResult>;
  uploadMedia(input: MediaUploadRequest): Promise<MediaUploadResult>;
  downloadMedia(mxc: string): Promise<MediaDownloadResult>;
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

  sendRich(input: ImSendRequest): Promise<ImSendResult> {
    return this.post<ImSendResult>('/internal/im/send', {
      agentId: this.agentId,
      to: input.to,
      type: input.type,
      content: input.content,
      // 缺省不传该键：无发起人的旧行为逐字不变（网关侧 batch 不落 outreach）。
      ...(input.fromMxid === undefined ? {} : { fromMxid: input.fromMxid }),
    });
  }

  uploadMedia(input: MediaUploadRequest): Promise<MediaUploadResult> {
    return this.post<MediaUploadResult>('/internal/im/media/upload', {
      agentId: this.agentId,
      filename: input.filename,
      mime: input.mime,
      contentBase64: input.contentBase64,
    });
  }

  downloadMedia(mxc: string): Promise<MediaDownloadResult> {
    return this.post<MediaDownloadResult>('/internal/im/media/download', {
      agentId: this.agentId,
      mxc,
    });
  }

  private post<T>(path: string, body: Record<string, unknown>): Promise<T> {
    return this.request<T>(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  private async request<T>(path: string, init: RequestInit): Promise<T> {
    let res: Response;
    try {
      res = await this.doFetch(`${this.baseUrl}${path}`, {
        ...init,
        headers: { ...(init.headers ?? {}), 'X-Internal-Token': this.token },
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
