import { createServer, type Server } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  IM_FILE_MAX_BYTES,
  isImMessageType,
  type ImMessageType,
  type ImSendResult,
  type MediaDownloadResult,
  type MediaUploadResult,
} from './im-send.js';
import type { NotifyBatchInput, NotifyBatchResult, NotifyStatusResult } from './notify-service.js';

/**
 * 网关内部 HTTP 端口（IM DM 主动消息壳 + 通知回执 + 富消息/媒体）。
 *
 * 契约见 docs/09-MG-09-IM-DM主动消息壳批次.md §3.2 与 MG-12 / B40-G06 派单：
 * - 仅白名单路由，不做任何按路径转发的通用代理；
 * - 旧三条路由（healthz / dm/ensure / messages）行为与错误码保持不变；
 * - 新增 POST /internal/im/notify 与 GET /internal/im/notify/:batchId；
 * - B40-G06 新增 POST /internal/im/send（统一富消息，单条，含 type/content）、
 *   POST /internal/im/media/upload、POST /internal/im/media/download；
 * - 令牌由调用方注入，本模块不读取任何环境变量。
 */

export interface InternalHandlers {
  ensureDm(input: {
    agentId: string;
    targetMxid: string;
  }): Promise<{ agentId: string; targetMxid: string; roomId: string; created: boolean }>;
  sendMessage(input: {
    agentId: string;
    targetMxid: string;
    text: string;
    txnId?: string;
  }): Promise<{
    agentId: string;
    targetMxid: string;
    roomId: string;
    eventId: string;
    created: boolean;
    textLength: number;
  }>;
  /** MG-12：批量通知；未接线时调用会 500，不影响旧路由。 */
  notifyBatch?(input: NotifyBatchInput): Promise<NotifyBatchResult>;
  /** MG-12：按 batch 查询回执；agentId 只允许查自己的批次。 */
  getNotifyStatus?(input: { agentId: string; batchId: string }): Promise<NotifyStatusResult>;
  /**
   * B40-G06：统一富消息发送（text/form/chart/code/html/file），
   * 房间由 handler 侧按 `to` 解析/复用，入参不含 roomId。
   */
  sendRich?(input: {
    agentId: string;
    to: readonly string[];
    type: ImMessageType;
    content: Record<string, unknown>;
    /** B40-G08：可选发起人；缺省＝旧调用方，行为不变。 */
    fromMxid?: string;
  }): Promise<ImSendResult>;
  /** B40-G06：媒体上传（入参是内容本身，不是本地路径）。 */
  mediaUpload?(input: {
    agentId: string;
    filename: string;
    mime: string;
    data: Uint8Array;
  }): Promise<MediaUploadResult>;
  /** B40-G06：媒体下载（1 MiB 上限由 handler 侧判定）。 */
  mediaDownload?(input: { agentId: string; mxc: string }): Promise<MediaDownloadResult>;
}

export interface InternalApiError {
  code: string;
  status: number;
  message?: string;
  detail?: Record<string, unknown>;
}

export interface InternalServerOptions {
  host: string;
  port: number;
  token: string;
  handlers: InternalHandlers;
  /** 旧路由请求体上限，缺省 64 KiB。 */
  maxBodyBytes?: number;
  /** notify 路由请求体上限，缺省 512 KiB（20 × 4000 中文字节约 240 KB）。 */
  notifyMaxBodyBytes?: number;
  /** 媒体上传请求体上限（base64 膨胀 ≈ 4/3），缺省 2 MiB。 */
  mediaMaxBodyBytes?: number;
  log?: (msg: string, meta?: Record<string, unknown>) => void;
}

/** 鸭子类型判定：存在 string code 与 number status。 */
export function isInternalApiError(err: unknown): err is InternalApiError {
  return (
    typeof err === 'object' &&
    err !== null &&
    typeof (err as InternalApiError).code === 'string' &&
    typeof (err as InternalApiError).status === 'number'
  );
}

const DEFAULT_MAX_BODY_BYTES = 64 * 1024;
const DEFAULT_NOTIFY_MAX_BODY_BYTES = 512 * 1024;
const DEFAULT_MEDIA_MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_MESSAGE_CHARS = 200;
/** 单次 send 的收件人上限（与 im-mcp 侧一致，网关侧再拦一次）。 */
const MAX_SEND_TARGETS = 20;

type Route = 'healthz' | 'ensure' | 'messages' | 'notify' | 'notifyStatus' | 'imSend' | 'mediaUpload' | 'mediaDownload';

interface MatchedRoute {
  readonly route: Route;
  readonly batchId?: string;
}

const ROUTES: Readonly<Record<string, Route>> = {
  'GET /internal/im/healthz': 'healthz',
  'POST /internal/im/dm/ensure': 'ensure',
  'POST /internal/im/messages': 'messages',
  'POST /internal/im/notify': 'notify',
  'POST /internal/im/send': 'imSend',
  'POST /internal/im/media/upload': 'mediaUpload',
  'POST /internal/im/media/download': 'mediaDownload',
};

const NOTIFY_STATUS_PATH = /^\/internal\/im\/notify\/([^/]+)$/;

function matchRoute(method: string, pathname: string): MatchedRoute | undefined {
  const exact = ROUTES[`${method} ${pathname}`];
  if (exact) return { route: exact };

  if (method !== 'GET') return undefined;
  const matched = NOTIFY_STATUS_PATH.exec(pathname);
  if (!matched) return undefined;
  let batchId: string;
  try {
    batchId = decodeURIComponent(matched[1] ?? '');
  } catch {
    return undefined;
  }
  if (batchId.trim().length === 0) return undefined;
  return { route: 'notifyStatus', batchId };
}

class RequestBodyError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status: number) {
    super(code);
    this.name = 'RequestBodyError';
    this.code = code;
    this.status = status;
  }
}

function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let aborted = false;
    req.on('data', (chunk: Buffer) => {
      if (aborted) return;
      size += chunk.length;
      if (size > limit) {
        aborted = true;
        // 不 destroy：先把 413 写出去，剩余数据丢弃
        reject(new RequestBodyError('PAYLOAD_TOO_LARGE', 413));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!aborted) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (!aborted) reject(err);
    });
  });
}

async function readJsonBody(req: IncomingMessage, limit: number): Promise<Record<string, unknown>> {
  let raw: string;
  try {
    raw = await readBody(req, limit);
  } catch (err) {
    if (err instanceof RequestBodyError) throw err;
    // 与旧实现一致：读流失败按 400 处理，不升级成 500。
    throw new RequestBodyError('INVALID_INPUT', 400);
  }
  let parsed: unknown;
  try {
    parsed = raw ? (JSON.parse(raw) as unknown) : {};
  } catch {
    throw new RequestBodyError('INVALID_INPUT', 400);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new RequestBodyError('INVALID_INPUT', 400);
  }
  return parsed as Record<string, unknown>;
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function sendError(
  res: ServerResponse,
  status: number,
  code: string,
  message?: string,
  detail?: Record<string, unknown>,
): void {
  const error: Record<string, unknown> = { code };
  if (message !== undefined) error.message = message;
  if (detail !== undefined) error.detail = detail;
  sendJson(res, status, { error });
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** base64 字符数上限（解码前拦，防内存爆）：1 MiB 内容约 1.33 MiB 字符。 */
const MEDIA_MAX_BASE64_CHARS = Math.ceil(IM_FILE_MAX_BYTES / 3) * 4;

/** 严格 base64 解码：不合规返回 null（Node 的 Buffer.from 过于宽松）。 */
function decodeBase64(value: string): Buffer | null {
  const compact = value.replace(/\s+/g, '');
  if (compact.length === 0 || compact.length % 4 !== 0) return null;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) return null;
  let buf: Buffer;
  try {
    buf = Buffer.from(compact, 'base64');
  } catch {
    return null;
  }
  if (buf.length === 0) return null;
  if (buf.toString('base64').replace(/=+$/, '') !== compact.replace(/=+$/, '')) return null;
  return buf;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function createInternalServer(options: InternalServerOptions): {
  server: Server;
  close(): Promise<void>;
} {
  const limit = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const notifyLimit = options.notifyMaxBodyBytes ?? DEFAULT_NOTIFY_MAX_BODY_BYTES;
  const mediaLimit = options.mediaMaxBodyBytes ?? DEFAULT_MEDIA_MAX_BODY_BYTES;
  const log =
    options.log ?? ((msg: string, meta?: Record<string, unknown>) => console.log('[internal-http]', msg, meta ?? {}));

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const started = Date.now();
    const url = new URL(req.url ?? '/', 'http://localhost');
    const matched = matchRoute(req.method ?? 'GET', url.pathname);

    const meta: Record<string, unknown> = { method: req.method ?? '', path: url.pathname };
    let status = 404;

    const finish = (): void => {
      meta.status = status;
      meta.durationMs = Date.now() - started;
      // 只记 method/path/status/durationMs 与 handler 返回的 agentId/targetMxid；
      // 不打印正文、不打印令牌。
      log('request', meta);
    };

    try {
      if (!matched) {
        status = 404;
        sendError(res, 404, 'NOT_FOUND');
        finish();
        return;
      }

      if (matched.route !== 'healthz') {
        const presented = req.headers['x-internal-token'];
        const token = typeof presented === 'string' ? presented : undefined;
        if (!token || !timingSafeEqual(token, options.token)) {
          status = 401;
          sendError(res, 401, 'UNAUTHORIZED');
          finish();
          return;
        }
      }

      if (matched.route === 'healthz') {
        status = 200;
        sendJson(res, 200, { ok: true, service: 'im-internal' });
        finish();
        return;
      }

      if (matched.route === 'notifyStatus') {
        const agentId = url.searchParams.get('agentId')?.trim() ?? '';
        if (!agentId) {
          status = 400;
          sendError(res, 400, 'INVALID_INPUT');
          finish();
          return;
        }
        if (!options.handlers.getNotifyStatus) throw new Error('notify status handler not configured');
        const result = await options.handlers.getNotifyStatus({ agentId, batchId: matched.batchId ?? '' });
        meta.agentId = agentId;
        meta.batchId = result.batchId;
        status = 200;
        sendJson(res, 200, result);
        finish();
        return;
      }

      const bodyLimit =
        matched.route === 'notify'
          ? notifyLimit
          : matched.route === 'imSend'
            ? notifyLimit
            : matched.route === 'mediaUpload'
              ? mediaLimit
              : limit;
      const body = await readJsonBody(req, bodyLimit);

      if (matched.route === 'imSend') {
        const agentId = body.agentId;
        const to = body.to;
        const type = body.type;
        const content = body.content;
        // B40-G08：可选发起人；给了就必须是非空字符串（是否可信由 im-send 侧查库判定）。
        const fromMxid = body.fromMxid;
        if (
          !isNonEmptyString(agentId) ||
          !Array.isArray(to) ||
          to.length === 0 ||
          to.length > MAX_SEND_TARGETS ||
          !to.every((item) => isNonEmptyString(item)) ||
          !isImMessageType(type) ||
          !isPlainObject(content) ||
          (fromMxid !== undefined && !isNonEmptyString(fromMxid))
        ) {
          status = 400;
          sendError(res, 400, 'INVALID_INPUT');
          finish();
          return;
        }
        if (!options.handlers.sendRich) throw new Error('sendRich handler not configured');
        const result = await options.handlers.sendRich({
          agentId,
          to: to as string[],
          type,
          content,
          ...(fromMxid === undefined ? {} : { fromMxid }),
        });
        meta.agentId = agentId;
        meta.targets = result.items.length;
        status = 200;
        sendJson(res, 200, result);
        finish();
        return;
      }

      if (matched.route === 'mediaUpload') {
        const agentId = body.agentId;
        const filename = body.filename;
        const mime = body.mime;
        const contentBase64 = body.contentBase64;
        if (
          !isNonEmptyString(agentId) ||
          !isNonEmptyString(filename) ||
          !isNonEmptyString(mime) ||
          typeof contentBase64 !== 'string'
        ) {
          status = 400;
          sendError(res, 400, 'INVALID_INPUT');
          finish();
          return;
        }
        // 解码前先按字符数拦：超大 base64 不解码，直接 413 TOO_LARGE。
        if (contentBase64.replace(/\s+/g, '').length > MEDIA_MAX_BASE64_CHARS) {
          status = 413;
          sendError(res, 413, 'TOO_LARGE', `contentBase64 exceeds ${MEDIA_MAX_BASE64_CHARS} characters`, {
            limit: IM_FILE_MAX_BYTES,
            maxBase64Chars: MEDIA_MAX_BASE64_CHARS,
          });
          finish();
          return;
        }
        const data = decodeBase64(contentBase64);
        if (data === null) {
          status = 400;
          sendError(res, 400, 'INVALID_INPUT', 'contentBase64 is not valid base64');
          finish();
          return;
        }
        if (!options.handlers.mediaUpload) throw new Error('mediaUpload handler not configured');
        const result = await options.handlers.mediaUpload({ agentId, filename, mime, data });
        meta.agentId = agentId;
        status = 200;
        sendJson(res, 200, result);
        finish();
        return;
      }

      if (matched.route === 'mediaDownload') {
        const agentId = body.agentId;
        const mxc = body.mxc;
        if (!isNonEmptyString(agentId) || !isNonEmptyString(mxc)) {
          status = 400;
          sendError(res, 400, 'INVALID_INPUT');
          finish();
          return;
        }
        if (!options.handlers.mediaDownload) throw new Error('mediaDownload handler not configured');
        const result = await options.handlers.mediaDownload({ agentId, mxc });
        meta.agentId = agentId;
        status = 200;
        sendJson(res, 200, result);
        finish();
        return;
      }

      if (matched.route === 'notify') {
        const agentId = body.agentId;
        const targets = body.targets;
        const text = body.text;
        const ttlHours = body.ttlHours;
        const tag = body.tag;
        if (
          !isNonEmptyString(agentId) ||
          !Array.isArray(targets) ||
          !targets.every((item) => typeof item === 'string') ||
          typeof text !== 'string' ||
          (ttlHours !== undefined && (typeof ttlHours !== 'number' || !Number.isFinite(ttlHours))) ||
          (tag !== undefined && typeof tag !== 'string')
        ) {
          status = 400;
          sendError(res, 400, 'INVALID_INPUT');
          finish();
          return;
        }
        if (!options.handlers.notifyBatch) throw new Error('notify handler not configured');
        const result = await options.handlers.notifyBatch({
          agentId,
          targets,
          text,
          ...(ttlHours === undefined ? {} : { ttlHours }),
          ...(tag === undefined ? {} : { tag }),
        });
        meta.agentId = agentId;
        meta.batchId = result.batchId;
        status = 200;
        sendJson(res, 200, result);
        finish();
        return;
      }

      const agentId = body.agentId;
      const targetMxid = body.targetMxid;
      if (!isNonEmptyString(agentId) || !isNonEmptyString(targetMxid)) {
        status = 400;
        sendError(res, 400, 'INVALID_INPUT');
        finish();
        return;
      }

      if (matched.route === 'ensure') {
        const result = await options.handlers.ensureDm({ agentId, targetMxid });
        meta.agentId = result.agentId;
        meta.targetMxid = result.targetMxid;
        status = 200;
        sendJson(res, 200, result);
        finish();
        return;
      }

      const text = body.text;
      if (typeof text !== 'string') {
        status = 400;
        sendError(res, 400, 'INVALID_INPUT');
        finish();
        return;
      }
      const txnIdRaw = body.txnId;
      if (txnIdRaw !== undefined && typeof txnIdRaw !== 'string') {
        status = 400;
        sendError(res, 400, 'INVALID_INPUT');
        finish();
        return;
      }

      const result = await options.handlers.sendMessage({
        agentId,
        targetMxid,
        text,
        ...(txnIdRaw === undefined ? {} : { txnId: txnIdRaw }),
      });
      meta.agentId = result.agentId;
      meta.targetMxid = result.targetMxid;
      status = 200;
      sendJson(res, 200, result);
      finish();
    } catch (err) {
      if (err instanceof RequestBodyError) {
        status = err.status;
        sendError(res, err.status, err.code);
      } else if (isInternalApiError(err)) {
        status = err.status;
        sendError(res, err.status, err.code, err.message, err.detail);
      } else {
        status = 500;
        const safe = String(err instanceof Error ? err.message : err ?? '').slice(0, MAX_ERROR_MESSAGE_CHARS);
        sendError(res, 500, 'INTERNAL_ERROR', safe || 'internal error');
      }
      finish();
    }
  });

  return {
    server,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
