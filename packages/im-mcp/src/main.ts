/**
 * im-mcp 进程入口：读环境变量、接 process.stdin/process.stdout。
 *
 * 必填：AGENT_ID、GW_INTERNAL_TOKEN；缺失则 stderr 报错并退出码 2。
 * 选填：GW_INTERNAL_URL（默认 http://matrix-gateway:9002）、
 *       IM_MCP_MAX_CHARS（默认 4000）。
 */

import { GatewayClient } from './gateway-client.js';
import { runServer } from './mcp.js';

function requireEnv(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key];
  if (value === undefined || value.trim() === '') {
    process.stderr.write(`[im-mcp] missing required env: ${key}\n`);
    process.exit(2);
  }
  return value.trim();
}

export async function startMcp(
  env: NodeJS.ProcessEnv = process.env,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): Promise<void> {
  const agentId = requireEnv(env, 'AGENT_ID');
  const token = requireEnv(env, 'GW_INTERNAL_TOKEN');
  const baseUrl = env['GW_INTERNAL_URL']?.trim() || 'http://matrix-gateway:9002';
  const parsedMax = Number(env['IM_MCP_MAX_CHARS'] ?? 4000);
  const maxChars = Number.isFinite(parsedMax) && parsedMax > 0 ? parsedMax : 4000;

  const gateway = new GatewayClient({ baseUrl, token, agentId, timeoutMs: 20_000 });
  const log = (msg: string, meta?: Record<string, unknown>): void => {
    process.stderr.write(`[im-mcp] ${msg}${meta ? ` ${JSON.stringify(meta)}` : ''}\n`);
  };

  await runServer({ agentId, maxChars, gateway, log }, input, output);
}

void startMcp().then(
  () => process.exit(0),
  (err: unknown) => {
    process.stderr.write(`[im-mcp] fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  },
);
