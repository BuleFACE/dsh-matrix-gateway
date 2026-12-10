import { createServer, type Server } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';

/**
 * 网关内部 HTTP 端口（IM DM 主动消息壳）。
 *
 * 契约见 docs/09-MG-09-IM-DM主动消息壳批次.md §3.2：
 * 仅三条白名单路由，不做任何按路径转发的通用代理；业务由注入的 handlers 完成。
 * 令牌由调用方注入，本模块不读取任何环境变量。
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
  /** 请求体上限，缺省 64 KiB。 */
  maxBodyBytes?: number;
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
const MAX_ERROR_MESSAGE_CHARS = 200;

type Route = 'healthz' | 'ensure' | 'messages';

const ROUTES: Readonly<Record<string, Route>> = {
  'GET /internal/im/healthz': 'healthz',
  'POST /internal/im/dm/ensure': 'ensure',
  'POST /internal/im/messages': 'messages',
};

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
        reject(new Error('body_too_large'));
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

function asObject(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function createInternalServer(options: InternalServerOptions): {
  server: Server;
  close(): Promise<void>;
} {
  const limit = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const log =
    options.log ?? ((msg: string, meta?: Record<string, unknown>) => console.log('[internal-http]', msg, meta ?? {}));

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const started = Date.now();
    const url = new URL(req.url ?? '/', 'http://localhost');
    const routeKey = `${req.method ?? 'GET'} ${url.pathname}`;
    const route = ROUTES[routeKey];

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
      if (!route) {
        status = 404;
        sendError(res, 404, 'NOT_FOUND');
        finish();
        return;
      }

      if (route !== 'healthz') {
        const presented = req.headers['x-internal-token'];
        const token = typeof presented === 'string' ? presented : undefined;
        if (!token || !timingSafeEqual(token, options.token)) {
          status = 401;
          sendError(res, 401, 'UNAUTHORIZED');
          finish();
          return;
        }
      }

      if (route === 'healthz') {
        status = 200;
        sendJson(res, 200, { ok: true, service: 'im-internal' });
        finish();
        return;
      }

      let raw: string;
      try {
        raw = await readBody(req, limit);
      } catch (err) {
        const tooLarge = (err as Error).message === 'body_too_large';
        status = tooLarge ? 413 : 400;
        sendError(res, status, tooLarge ? 'PAYLOAD_TOO_LARGE' : 'INVALID_INPUT');
        finish();
        return;
      }

      let parsed: unknown;
      try {
        parsed = raw ? (JSON.parse(raw) as unknown) : {};
      } catch {
        status = 400;
        sendError(res, 400, 'INVALID_INPUT');
        finish();
        return;
      }

      const body = asObject(parsed);
      if (!body) {
        status = 400;
        sendError(res, 400, 'INVALID_INPUT');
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

      if (route === 'ensure') {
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
      if (isInternalApiError(err)) {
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
