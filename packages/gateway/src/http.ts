import { createServer, type Server } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';

/**
 * Matrix AppService 事务入口。
 *
 * 契约（Synapse → AS）：
 *   PUT /_matrix/app/v1/transactions/:txnId?access_token=<hs_token>
 *   Authorization: Bearer <hs_token> 亦可
 *   10 秒内返回 {}；重活异步，不能阻塞 Synapse。
 *
 * 幂等：txnId 与事件 event_id 双层去重由上层 store 负责。
 */
export interface MatrixEvent {
  readonly event_id: string;
  readonly room_id: string;
  readonly sender: string;
  readonly type: string;
  readonly content: Record<string, unknown>;
  readonly origin_server_ts?: number;
  readonly unsigned?: Record<string, unknown>;
}

export interface MatrixTransaction {
  readonly events?: readonly MatrixEvent[];
}

export interface AppServiceServerOptions {
  readonly host: string;
  readonly port: number;
  readonly hsToken: string;
  /** 事务级回调；抛错只记录，不影响响应。 */
  readonly onTransaction: (txnId: string, events: readonly MatrixEvent[]) => void | Promise<void>;
  /** 健康检查路径，缺省 /healthz。 */
  readonly healthPath?: string;
  /** 请求体上限，缺省 2 MiB。 */
  readonly maxBodyBytes?: number;
}

const TXN_PATH = /^\/_matrix\/app\/v1\/transactions\/([^/]+)$/;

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
        // 不 destroy：先让上层把 413 写出去，剩余数据丢弃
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

function tokenFrom(req: IncomingMessage, url: URL): string | undefined {
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ')) return auth.slice('Bearer '.length).trim();
  const q = url.searchParams.get('access_token');
  return q ?? undefined;
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function createAppServiceServer(options: AppServiceServerOptions): Server {
  const healthPath = options.healthPath ?? '/healthz';
  const limit = options.maxBodyBytes ?? 2 * 1024 * 1024;

  return createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://localhost');

    if (req.method === 'GET' && url.pathname === healthPath) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'matrix-gateway' }));
      return;
    }

    const match = TXN_PATH.exec(url.pathname);
    if (!match || req.method !== 'PUT') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ errcode: 'M_NOT_FOUND' }));
      return;
    }

    const token = tokenFrom(req, url);
    if (!token || !timingSafeEqual(token, options.hsToken)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ errcode: 'M_FORBIDDEN', error: 'bad hs_token' }));
      return;
    }

    let body: MatrixTransaction;
    try {
      const raw = await readBody(req, limit);
      body = raw ? (JSON.parse(raw) as MatrixTransaction) : {};
    } catch (err) {
      const tooLarge = (err as Error).message === 'body_too_large';
      res.writeHead(tooLarge ? 413 : 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ errcode: tooLarge ? 'M_TOO_LARGE' : 'M_BAD_JSON' }));
      return;
    }

    // 先回 {}，再异步处理：Synapse 只等 10 秒，重活不能占它
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');

    const txnId = decodeURIComponent(match[1] ?? '');
    const events = Array.isArray(body.events) ? body.events : [];
    setImmediate(() => {
      Promise.resolve(options.onTransaction(txnId, events)).catch((err) => {
        console.error('[http] 事务处理失败', txnId, (err as Error).message);
      });
    });
  });
}
