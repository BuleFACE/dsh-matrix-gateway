/**
 * MG-10 传输与路由核心：单进程 Streamable HTTP + 按 URL 路径区分 agent（契约 §3）。
 *
 * - 只依赖 node:http 自建 server；MCP 协议走官方 SDK 的 StreamableHTTPServerTransport。
 * - agentId 只来自 URL 路径；会话与 agentId 强绑定，跨 path 复用一律拒绝（红线 H2/H3）。
 * - 本包自身拒绝时返回契约 §3.2 的错误码；协议层/传输层错误由 SDK 回标准 JSON-RPC error。
 * - 日志一律走注入的 log（默认 stderr），不使用 console；代码内不出现任何 Homeserver 路径。
 */

import { randomUUID } from 'node:crypto';
import {
  createServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import { invokeTool, TOOL_DEFS, type McpServerOptions } from './mcp.js';
import type { GatewayPort } from './gateway-client.js';

/** 允许的方法（405 的 Allow 头口径，契约 §3.1）。 */
const ALLOWED_METHODS = ['POST', 'GET', 'DELETE'] as const;

const DEFAULT_MAX_BODY_BYTES = 65_536;
const DEFAULT_HOST = '0.0.0.0';
const DEFAULT_PORT = 9003;

export interface ImMcpHttpOptions {
  /** 允许的 agentId 白名单（空数组 = 全部拒绝）；大小写敏感。 */
  readonly agents: readonly string[];
  /** 单条文本上限（沿用 stdio 口径）。 */
  readonly maxChars: number;
  /** JSON body 上限，默认 65536。 */
  readonly maxBodyBytes?: number;
  /** 按 agentId 取网关端口实例（生产侧负责缓存）。 */
  readonly gatewayFor: (agentId: string) => GatewayPort;
  /** true = POST 回 JSON；默认 false（SSE 流）。 */
  readonly jsonResponse?: boolean;
  /** 监听地址，默认 0.0.0.0。 */
  readonly host?: string;
  /** 监听端口，默认 9003；0 = 随机端口（测试用）。 */
  readonly port?: number;
  /** 日志注入；缺省写 stderr。 */
  readonly log?: (msg: string, meta?: Record<string, unknown>) => void;
  /** 会话 ID 生成器，默认 randomUUID（测试可注入）。 */
  readonly sessionIdFactory?: () => string;
}

export interface ImMcpHttpServer {
  readonly server: HttpServer;
  /** listen() 之后的实际端口（随机端口时回填）。 */
  readonly port: number;
  /** 只读诊断视图：sessionId → 绑定的 agentId。 */
  readonly sessions: ReadonlyMap<string, { readonly agentId: string }>;
  listen(): Promise<void>;
  /** 幂等：先关全部会话的 transport/server，再关 HTTP。 */
  close(): Promise<void>;
}

interface SessionEntry {
  readonly agentId: string;
  readonly server: Server;
  readonly transport: StreamableHTTPServerTransport;
}

function contentTypeIsJson(req: IncomingMessage): boolean {
  const header = req.headers['content-type'];
  if (typeof header !== 'string') return false;
  const media = header.split(';')[0]?.trim().toLowerCase() ?? '';
  return media === 'application/json';
}

function acceptAllowsJsonAndSse(req: IncomingMessage): boolean {
  const header = req.headers['accept'];
  if (typeof header !== 'string') return false;
  const parts = header.split(',').map((p) => p.trim().toLowerCase());
  return parts.includes('application/json') && parts.includes('text/event-stream');
}

function readBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<{ readonly data: Buffer } | { readonly tooLarge: true }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (result: { readonly data: Buffer } | { readonly tooLarge: true }): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        // 暂停消费但不拆 socket：413 响应要先能送达客户端，连接在响应 finish 后再销毁。
        req.pause();
        finish({ tooLarge: true });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => finish({ data: Buffer.concat(chunks) }));
    req.on('error', () => finish({ data: Buffer.concat(chunks) }));
  });
}

/**
 * 413 必须送达客户端：带 `Connection: close`，socket 等响应 finish 之后再销毁，
 * 不能在写响应前 `req.destroy()`（否则客户端拿到 fetch failed）。
 */
function writePayloadTooLarge(
  req: IncomingMessage,
  res: ServerResponse,
  maxBytes: number,
): void {
  res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
  res.end(
    JSON.stringify({ error: { code: 'PAYLOAD_TOO_LARGE', message: `body exceeds ${maxBytes} bytes` } }),
  );
  res.once('finish', () => req.destroy());
}

export function createImMcpHttpServer(options: ImMcpHttpOptions): ImMcpHttpServer {
  const agents = [...options.agents];
  const maxChars = options.maxChars;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const jsonResponse = options.jsonResponse ?? false;
  const host = options.host ?? DEFAULT_HOST;
  const fallbackPort = options.port ?? DEFAULT_PORT;
  const sessionIdFactory = options.sessionIdFactory ?? ((): string => randomUUID());
  const log =
    options.log ??
    ((msg: string, meta?: Record<string, unknown>): void => {
      process.stderr.write(`[im-mcp-http] ${msg}${meta ? ` ${JSON.stringify(meta)}` : ''}\n`);
    });

  const sessions = new Map<string, SessionEntry>();
  let actualPort = fallbackPort;
  let closing = false;

  function writeError(
    res: ServerResponse,
    status: number,
    code: string,
    message: string,
  ): void {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code, message } }));
  }

  async function destroySession(sessionId: string): Promise<void> {
    const entry = sessions.get(sessionId);
    if (!entry) return;
    sessions.delete(sessionId);
    try {
      await entry.transport.close();
    } catch (err) {
      log('transport close failed', {
        sessionId,
        agentId: entry.agentId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    try {
      await entry.server.close();
    } catch (err) {
      log('server close failed', {
        sessionId,
        agentId: entry.agentId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  function registerHandlers(
    server: Server,
    agentId: string,
    gateway: GatewayPort,
  ): void {
    const agentOpts: McpServerOptions = { agentId, maxChars, gateway, log };
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: TOOL_DEFS as unknown as Tool[],
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const result = await invokeTool(request.params as unknown, agentOpts);
      return result as unknown as CallToolResult;
    });
  }

  async function establishSession(
    agentId: string,
    req: IncomingMessage,
    res: ServerResponse,
    parsedBody: unknown,
  ): Promise<void> {
    const gateway = options.gatewayFor(agentId);
    const server = new Server(
      { name: 'dsh-im-mcp', version: '0.1.0' },
      { capabilities: { tools: {} } },
    );
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: sessionIdFactory,
      enableJsonResponse: jsonResponse,
      onsessioninitialized: (sessionId: string) => {
        sessions.set(sessionId, { agentId, server, transport });
      },
      onsessionclosed: (sessionId: string) => {
        void destroySession(sessionId);
      },
    });
    registerHandlers(server, agentId, gateway);
    await server.connect(transport);
    await transport.handleRequest(req, res, parsedBody);

    // initialize 被 SDK 拒绝：未生成 sessionId、未落表，关闭刚建好的 server/transport，
    // 避免对象泄漏；成功建立会话的路径 sessionId 已落表，行为不变。
    if (transport.sessionId === undefined) {
      log('initialize rejected; discarding unbound session', { agentId });
      try {
        await transport.close();
      } catch (err) {
        log('transport close failed', {
          agentId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      try {
        await server.close();
      } catch (err) {
        log('server close failed', {
          agentId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const segments = url.pathname.split('/').filter((s) => s.length > 0);

    // GET /healthz —— 存活探针（契约 §3.1）。
    if (segments.length === 1 && segments[0] === 'healthz') {
      if (req.method !== 'GET') {
        writeError(res, 404, 'NOT_FOUND', `unsupported path: ${url.pathname}`);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          service: 'im-mcp',
          agents,
          sessions: sessions.size,
        }),
      );
      return;
    }

    // /mcp/:agentId 路由；其余路径 404 NOT_FOUND（红线 H7）。
    if (segments.length !== 2 || segments[0] !== 'mcp') {
      writeError(res, 404, 'NOT_FOUND', `unsupported path: ${url.pathname}`);
      return;
    }
    const agentId = segments[1] ?? '';

    if (!ALLOWED_METHODS.includes(req.method as (typeof ALLOWED_METHODS)[number])) {
      res.writeHead(405, {
        'Content-Type': 'application/json',
        Allow: 'POST, GET, DELETE',
      });
      res.end(JSON.stringify({ error: { code: 'METHOD_NOT_ALLOWED', message: `method ${req.method} not allowed` } }));
      return;
    }

    // 未知 agent：不建会话、不打网关（红线 H3）。
    if (!agents.includes(agentId)) {
      writeError(res, 404, 'AGENT_NOT_FOUND', `unknown agent: ${agentId}`);
      return;
    }

    const sessionHeader = req.headers['mcp-session-id'];
    const sessionId = typeof sessionHeader === 'string' ? sessionHeader : undefined;

    let entry: SessionEntry | undefined;
    if (sessionId !== undefined) {
      entry = sessions.get(sessionId);
      if (!entry) {
        writeError(res, 404, 'SESSION_NOT_FOUND', `session not found: ${sessionId}`);
        return;
      }
      // 会话与身份强绑定：跨 path 复用一律拒绝，且绝不交给该会话的 transport（红线 H2）。
      if (entry.agentId !== agentId) {
        writeError(
          res,
          404,
          'SESSION_AGENT_MISMATCH',
          `session ${sessionId} is bound to ${entry.agentId}, not ${agentId}`,
        );
        return;
      }
    }

    if (req.method === 'POST') {
      if (!contentTypeIsJson(req)) {
        writeError(res, 415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json');
        return;
      }
      if (!acceptAllowsJsonAndSse(req)) {
        writeError(
          res,
          406,
          'NOT_ACCEPTABLE',
          'Accept must include both application/json and text/event-stream',
        );
        return;
      }

      // 声明长度已超限：不读流直接 413（红线 H6）。
      const declaredLengthHeader = req.headers['content-length'];
      const declaredLength =
        typeof declaredLengthHeader === 'string' ? Number(declaredLengthHeader) : NaN;
      if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
        writePayloadTooLarge(req, res, maxBodyBytes);
        return;
      }

      const body = await readBody(req, maxBodyBytes);
      if ('tooLarge' in body) {
        writePayloadTooLarge(req, res, maxBodyBytes);
        return;
      }

      let parsedBody: unknown;
      try {
        parsedBody = JSON.parse(body.data.toString('utf8')) as unknown;
      } catch {
        writeError(res, 400, 'INVALID_INPUT', 'body is not valid JSON');
        return;
      }
      if (parsedBody === null || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
        writeError(res, 400, 'INVALID_INPUT', 'body must be a JSON object');
        return;
      }
      const method = (parsedBody as { method?: unknown }).method;
      if (typeof method !== 'string') {
        writeError(res, 400, 'INVALID_INPUT', 'body must carry a method string');
        return;
      }

      if (sessionId === undefined && method !== 'initialize') {
        writeError(
          res,
          400,
          'SESSION_REQUIRED',
          'Mcp-Session-Id is required unless the request is a single initialize',
        );
        return;
      }

      if (entry) {
        await entry.transport.handleRequest(req, res, parsedBody);
        return;
      }
      await establishSession(agentId, req, res, parsedBody);
      return;
    }

    // GET / DELETE：后续请求必须带会话；会话已在上面查表绑定。
    if (entry) {
      await entry.transport.handleRequest(req, res);
      return;
    }
    writeError(res, 400, 'SESSION_REQUIRED', 'Mcp-Session-Id is required');
  }

  const httpServer = createServer((req, res) => {
    handleRequest(req, res).catch((err: unknown) => {
      log('unhandled http error', {
        method: req.method,
        url: req.url,
        error: err instanceof Error ? err.message : String(err),
      });
      if (!res.headersSent) {
        writeError(res, 500, 'INTERNAL_ERROR', 'internal error');
      } else {
        res.end();
      }
    });
  });

  return {
    server: httpServer,
    get port(): number {
      return actualPort;
    },
    sessions: sessions as ReadonlyMap<string, { readonly agentId: string }>,
    async listen(): Promise<void> {
      await new Promise<void>((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen({ host, port: fallbackPort }, () => {
          const address = httpServer.address();
          if (address !== null && typeof address === 'object') {
            actualPort = address.port;
          }
          resolve();
        });
      });
    },
    async close(): Promise<void> {
      if (closing) return;
      closing = true;
      const entries = [...sessions.values()];
      sessions.clear();
      await Promise.all(
        entries.map(async (entry) => {
          try {
            await entry.transport.close();
          } catch (err) {
            log('transport close failed', {
              agentId: entry.agentId,
              error: err instanceof Error ? err.message : String(err),
            });
          }
          try {
            await entry.server.close();
          } catch (err) {
            log('server close failed', {
              agentId: entry.agentId,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }),
      );
      httpServer.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
      });
    },
  };
}
