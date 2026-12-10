import { createServer, type Server } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { NotifyBatchInput, NotifyBatchResult, NotifyStatusResult } from './notify-service.js';

/**
 * 网关内部 HTTP 端口（IM DM 主动消息壳 + 通知回执）。
 *
 * 契约见 docs/09-MG-09-IM-DM主动消息壳批次.md §3.2 与 MG-12 派单：
 * - 仅白名单路由，不做任何按路径转发的通用代理；
 * - 旧三条路由（healthz / dm/ensure / messages）行为与错误码保持不变；
 * - 新增 POST /internal/im/notify 与 GET /internal/im/notify/:batchId；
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
const MAX_ERROR_MESSAGE_CHARS = 200;

type Route = 'healthz' | 'ensure' | 'messages' | 'notify' | 'notifyStatus';

interface MatchedRoute {
  readonly route: Route;
  readonly batchId?: string;
}

const ROUTES: Readonly<Record<string, Route>> = {
  'GET /internal/im/healthz': 'healthz',
  'POST /internal/im/dm/ensure': 'ensure',
  'POST /internal/im/messages': 'messages',
  'POST /internal/im/notify': 'notify',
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

export function createInternalServer(options: InternalServerOptions): {
  server: Server;
  close(): Promise<void>;
} {
  const limit = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const notifyLimit = options.notifyMaxBodyBytes ?? DEFAULT_NOTIFY_MAX_BODY_BYTES;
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

      const bodyLimit = matched.route === 'notify' ? notifyLimit : limit;
      const body = await readJsonBody(req, bodyLimit);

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
