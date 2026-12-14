/**
 * Matrix 客户端发送器：以 AS 身份代发消息。
 *
 * 所有请求走 `?user_id=` 指定虚拟用户，服务端凭 AS token 授权。
 */
import { assertAsLocalpart, resolveSenderMxid } from './mxid.js';

export interface MatrixSenderOptions {
  readonly baseUrl: string;
  readonly asToken: string;
  readonly serverName: string;
  readonly senderLocalpart: string;
  readonly fetch?: typeof fetch;
  readonly txnId?: () => string;
  readonly timeoutMs?: number;
}

export interface SendMessageInput {
  readonly roomId: string;
  /** 纯文本正文。**必填且语义不变**：content 缺省时就是 `{msgtype:'m.text', body:text}`。 */
  readonly text: string;
  readonly threadRoot?: string;
  /** 以哪个虚拟用户发（localpart 或完整 mxid）；缺省用 senderLocalpart。 */
  readonly sender?: string;
  /** 幂等事务号；重放同一业务步骤时必须传同一个，服务端只落一条。语义不变。 */
  readonly txnId?: string;
  /**
   * B40-G06 的**纯加法**可选覆盖：存在时用它作为 `m.room.message` 的完整 content
   * （富消息的 `format`/`formatted_body` 与文件的 `m.file`/`m.image` 只能这样表达）。
   * 缺省 ⇒ 行为与之前**逐字一致**；`text`/`txnId` 的必填性与语义都不动。
   */
  readonly content?: Record<string, unknown>;
}

export interface SendContentInput {
  readonly roomId: string;
  readonly content: Record<string, unknown>;
  readonly sender?: string;
  readonly txnId?: string;
}

export interface ReactInput {
  readonly roomId: string;
  readonly eventId: string;
  readonly emoji: string;
  readonly sender?: string;
  readonly txnId?: string;
}

export class MatrixSender {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly userId: string;
  private readonly serverName: string;
  private readonly doFetch: typeof fetch;
  private readonly txnId: () => string;
  private readonly timeoutMs: number;

  constructor(options: MatrixSenderOptions) {
    assertAsLocalpart(options.senderLocalpart);
    this.baseUrl = options.baseUrl.replace(/\/$/, '');
    this.token = options.asToken;
    this.serverName = options.serverName;
    this.userId = `@${options.senderLocalpart}:${options.serverName}`;
    this.doFetch = options.fetch ?? fetch;
    this.txnId = options.txnId ?? (() => crypto.randomUUID());
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  private userFor(sender?: string): string {
    return resolveSenderMxid(sender, this.serverName, this.userId);
  }

  private async put(path: string, body: unknown, sender?: string): Promise<Record<string, unknown>> {
    const sep = path.includes('?') ? '&' : '?';
    const res = await this.doFetch(`${this.baseUrl}${path}${sep}user_id=${encodeURIComponent(this.userFor(sender))}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`matrix ${res.status} ${(await res.text()).slice(0, 200)}`);
    return (await res.json()) as Record<string, unknown>;
  }

  async sendMessage(input: SendMessageInput): Promise<{ eventId: string }> {
    if (input.content !== undefined) {
      return this.sendContent({
        roomId: input.roomId,
        content: input.content,
        ...(input.sender === undefined ? {} : { sender: input.sender }),
        ...(input.txnId === undefined ? {} : { txnId: input.txnId }),
      });
    }
    const body: Record<string, unknown> = { msgtype: 'm.text', body: input.text };
    if (input.threadRoot) {
      body['m.relates_to'] = { rel_type: 'm.thread', event_id: input.threadRoot };
    }
    const res = await this.put(
      `/_matrix/client/v3/rooms/${encodeURIComponent(input.roomId)}/send/m.room.message/${input.txnId ?? this.txnId()}`,
      body,
      input.sender,
    );
    return { eventId: String(res['event_id'] ?? '') };
  }

  /**
   * 直接发一条完整 content 的 `m.room.message`（B40-G06 富消息 / 文件）；
   * 与 `sendMessage` 同一端点、同一鉴权方式，只是不覆写 content。
   * 既有 `sendMessage` 的纯文本行为一字未变。
   */
  async sendContent(input: SendContentInput): Promise<{ eventId: string }> {
    const res = await this.put(
      `/_matrix/client/v3/rooms/${encodeURIComponent(input.roomId)}/send/m.room.message/${input.txnId ?? this.txnId()}`,
      input.content,
      input.sender,
    );
    return { eventId: String(res['event_id'] ?? '') };
  }

  async setTyping(roomId: string, on: boolean, sender?: string): Promise<void> {
    await this.put(
      `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/typing/${encodeURIComponent(this.userFor(sender))}`,
      { typing: on, timeout: on ? 5_000 : 0 },
      sender,
    );
  }

  async react(input: ReactInput): Promise<void> {
    await this.put(
      `/_matrix/client/v3/rooms/${encodeURIComponent(input.roomId)}/send/m.reaction/${input.txnId ?? this.txnId()}`,
      { 'm.relates_to': { rel_type: 'm.annotation', event_id: input.eventId, key: input.emoji } },
      input.sender,
    );
  }
}
