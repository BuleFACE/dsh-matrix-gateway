/**
 * im-mcp HTTP 形态进程入口（契约 §3.3–§3.5）。
 *
 * 读环境变量 → createImMcpHttpServer → listen() → 接 SIGTERM/SIGINT 优雅关闭。
 *
 * 红线：
 * - 不持 AS/HS 凭据，不读取任何 Homeserver 侧环境变量（H4）；
 * - agentId 只来自 URL 路径，本入口不读 AGENT_ID（HTTP 形态已废弃该变量）；
 * - 日志一律走注入的 log / stderr，不使用 console。
 */

import { GatewayClient, type GatewayPort } from './gateway-client.js';
import { createImMcpHttpServer, type ImMcpHttpServer } from './http-server.js';

const DEFAULT_GW_URL = 'http://matrix-gateway:9002';
const DEFAULT_AGENT = 'dsh-pilot';
const DEFAULT_MAX_CHARS = 4000;
const DEFAULT_MAX_BODY_BYTES = 65_536;
const DEFAULT_HOST = '0.0.0.0';
const DEFAULT_PORT = 9003;
const GATEWAY_TIMEOUT_MS = 20_000;

function requireEnv(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key];
  if (value === undefined || value.trim() === '') {
    process.stderr.write(`[im-mcp-http] missing required env: ${key}\n`);
    process.exit(2);
  }
  return value.trim();
}

/** 逗号分隔白名单：逐项 trim、去空项（契约 §3.3）。 */
function parseAgents(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function parseIntEnv(raw: string | undefined, fallback: number, min: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw.trim());
  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
}

async function start(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const token = requireEnv(env, 'GW_INTERNAL_TOKEN');
  const baseUrl = env['GW_INTERNAL_URL']?.trim() || DEFAULT_GW_URL;
  const agents = parseAgents(env['IM_MCP_AGENTS']);
  const effectiveAgents = agents.length > 0 ? agents : [DEFAULT_AGENT];
  const maxChars = parseIntEnv(env['IM_MCP_MAX_CHARS'], DEFAULT_MAX_CHARS, 1);
  const maxBodyBytes = parseIntEnv(env['IM_MCP_MAX_BODY_BYTES'], DEFAULT_MAX_BODY_BYTES, 1);
  const host = env['IM_MCP_HOST']?.trim() || DEFAULT_HOST;
  const port = parseIntEnv(env['IM_MCP_PORT'], DEFAULT_PORT, 0);

  const log = (msg: string, meta?: Record<string, unknown>): void => {
    process.stderr.write(`[im-mcp-http] ${msg}${meta ? ` ${JSON.stringify(meta)}` : ''}\n`);
  };

  // gatewayFor：每 agent 缓存一个 GatewayClient 实例，同 agent 的多个会话共享（§3.5）。
  const clients = new Map<string, GatewayPort>();
  const gatewayFor = (agentId: string): GatewayPort => {
    let client = clients.get(agentId);
    if (client === undefined) {
      client = new GatewayClient({ baseUrl, token, agentId, timeoutMs: GATEWAY_TIMEOUT_MS });
      clients.set(agentId, client);
    }
    return client;
  };

  const server: ImMcpHttpServer = createImMcpHttpServer({
    agents: effectiveAgents,
    maxChars,
    maxBodyBytes,
    gatewayFor,
    host,
    port,
    log,
  });

  await server.listen();
  log('listening', { host, port: server.port, agents: effectiveAgents });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    // 重复信号：不再等待关闭，直接退出码 1。
    if (shuttingDown) {
      process.exit(1);
    }
    shuttingDown = true;
    log('shutdown requested', { signal });
    try {
      await server.close();
      process.exit(0);
    } catch (err) {
      log('close failed', { error: err instanceof Error ? err.message : String(err) });
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
}

void start().then(
  () => {
    // 正常运行期间由信号处理器决定退出；此处无动作。
  },
  (err: unknown) => {
    process.stderr.write(
      `[im-mcp-http] fatal: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  },
);
