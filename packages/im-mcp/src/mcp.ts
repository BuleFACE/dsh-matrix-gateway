/**
 * 零依赖 MCP stdio 服务（行分隔 JSON-RPC 2.0，契约 §3.6）。
 *
 * - stdout 只走协议报文；所有日志一律 stderr。
 * - 通知（无 id）一律不回包；未知方法 -32601；坏 JSON -32700（id:null）。
 * - 工具参数不收 agent_id / sender：agent 身份只来自服务端 AGENT_ID，
 *   多传的保留参数被忽略并记 stderr 警告（红线 S2）。
 */

import { randomUUID } from 'node:crypto';
import {
  GatewayApiError,
  GatewayUnreachableError,
  type GatewayPort,
} from './gateway-client.js';

export interface McpServerOptions {
  readonly agentId: string;
  readonly maxChars: number;
  readonly gateway: GatewayPort;
  readonly log?: (msg: string, meta?: Record<string, unknown>) => void;
}

/** 工具调用结果形状（HTTP 传输层复用，契约 §3.4）。 */
export interface ToolCallResult {
  content: Array<{ type: 'text'; text: string }>;
  isError: boolean;
}

interface OutputLike {
  write(chunk: string): void;
}

type InputLike = AsyncIterable<string | Uint8Array>;

interface RpcRequest {
  readonly jsonrpc?: unknown;
  readonly id?: string | number | null;
  readonly method?: unknown;
  readonly params?: unknown;
}

class RpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
  }
}

class McpHandlerError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'McpHandlerError';
    this.code = code;
  }
}

const RESERVED_ARGS = ['agent_id', 'agentId', 'sender', 'senderMxid'];

export const TOOL_DEFS: ReadonlyArray<{
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}> = [
  {
    name: 'im_open_dm',
    description: '创建或复用与目标 Matrix 用户的私聊（DM）房间；目标必须在服务端白名单内。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        target_mxid: { type: 'string', description: '目标 Matrix 用户 ID，例如 @alice:hs' },
      },
      required: ['target_mxid'],
    },
  },
  {
    name: 'im_send_message',
    description:
      '以本实例绑定的 agent 身份向目标用户发送一条文本 DM；单条不超过 IM_MCP_MAX_CHARS（默认 4000）字符。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        target_mxid: { type: 'string', description: '目标 Matrix 用户 ID，例如 @alice:hs' },
        text: { type: 'string', description: '要发送的文本内容' },
      },
      required: ['target_mxid', 'text'],
    },
  },
];

type ToolHandler = (
  args: Record<string, unknown>,
  opts: McpServerOptions,
) => Promise<Record<string, unknown>>;

// 封闭查表：Map 不命中原型链，constructor / toString / __proto__ 等一律走 UNKNOWN_TOOL。
const HANDLERS = new Map<string, ToolHandler>([
  ['im_open_dm', openDm],
  ['im_send_message', sendMessage],
]);

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function warnReserved(args: Record<string, unknown>, opts: McpServerOptions): void {
  for (const key of RESERVED_ARGS) {
    if (Object.prototype.hasOwnProperty.call(args, key)) {
      opts.log?.('ignored reserved tool argument', { key });
    }
  }
}

async function openDm(
  args: Record<string, unknown>,
  opts: McpServerOptions,
): Promise<Record<string, unknown>> {
  const target = nonEmptyString(args['target_mxid']);
  if (target === null) {
    throw new McpHandlerError('INVALID_INPUT', 'target_mxid must be a non-empty string');
  }
  const res = await opts.gateway.ensureDm(target);
  return { room_id: res.roomId, created: res.created, target_mxid: res.targetMxid || target };
}

async function sendMessage(
  args: Record<string, unknown>,
  opts: McpServerOptions,
): Promise<Record<string, unknown>> {
  const target = nonEmptyString(args['target_mxid']);
  if (target === null) {
    throw new McpHandlerError('INVALID_INPUT', 'target_mxid must be a non-empty string');
  }
  const text = typeof args['text'] === 'string' ? args['text'] : null;
  if (text === null) {
    throw new McpHandlerError('INVALID_INPUT', 'text must be a string');
  }
  if ([...text].length > opts.maxChars) {
    throw new McpHandlerError('TEXT_TOO_LONG', `text exceeds ${opts.maxChars} characters`);
  }
  const txnId = `mcp-${randomUUID()}`;
  const res = await opts.gateway.sendMessage(target, text, txnId);
  return {
    room_id: res.roomId,
    event_id: res.eventId,
    target_mxid: target,
    text_length: res.textLength,
  };
}

function mapError(err: unknown): { code: string; message: string } {
  if (err instanceof GatewayApiError) return { code: err.code, message: err.message };
  if (err instanceof GatewayUnreachableError) return { code: err.code, message: err.message };
  if (err instanceof McpHandlerError) return { code: err.code, message: err.message };
  return { code: 'INTERNAL_ERROR', message: err instanceof Error ? err.message : String(err) };
}

function errorCallResult(code: string, message: string): Record<string, unknown> {
  return {
    content: [{ type: 'text', text: JSON.stringify({ error: { code, message } }) }],
    isError: true,
  };
}

async function callTool(params: unknown, opts: McpServerOptions): Promise<Record<string, unknown>> {
  const p = (params ?? {}) as { name?: unknown; arguments?: unknown };
  const name = typeof p.name === 'string' ? p.name : '';
  const handler = HANDLERS.get(name);
  if (!handler) return errorCallResult('UNKNOWN_TOOL', `unknown tool: ${name}`);

  const args = (p.arguments ?? {}) as Record<string, unknown>;
  warnReserved(args, opts);

  try {
    const payload = await handler(args, opts);
    return { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: false };
  } catch (err) {
    const mapped = mapError(err);
    return errorCallResult(mapped.code, mapped.message);
  }
}

/**
 * 传输无关的工具调用入口（HTTP 传输层复用，契约 §3.4）。
 * 结果形状与 stdio 口径一致：`content:[{type:'text',text:<JSON>}]` + `isError`，
 * 网关错误码原样透传。
 */
export async function invokeTool(
  params: unknown,
  opts: McpServerOptions,
): Promise<ToolCallResult> {
  const result = await callTool(params, opts);
  return result as unknown as ToolCallResult;
}

async function dispatch(
  method: string,
  params: unknown,
  opts: McpServerOptions,
): Promise<unknown> {
  switch (method) {
    case 'initialize': {
      const p = (params ?? {}) as { protocolVersion?: unknown };
      const protocolVersion =
        typeof p.protocolVersion === 'string' && p.protocolVersion !== ''
          ? p.protocolVersion
          : '2024-11-05';
      return {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'dsh-im-mcp', version: '0.1.0' },
      };
    }
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: TOOL_DEFS };
    case 'tools/call':
      return callTool(params, opts);
    default:
      throw new RpcError(-32601, `Method not found: ${method}`);
  }
}

function write(output: OutputLike, message: Record<string, unknown>): void {
  output.write(`${JSON.stringify(message)}\n`);
}

async function handleLine(
  line: string,
  output: OutputLike,
  opts: McpServerOptions,
): Promise<void> {
  let req: RpcRequest;
  try {
    req = JSON.parse(line) as RpcRequest;
  } catch {
    write(output, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }

  if (req === null || typeof req !== 'object' || typeof req.method !== 'string') {
    write(output, {
      jsonrpc: '2.0',
      id: req && typeof req === 'object' ? (req.id ?? null) : null,
      error: { code: -32600, message: 'Invalid Request' },
    });
    return;
  }

  // 通知（无 id）：一律不回包。
  if (req.id === undefined) return;

  let result: unknown;
  try {
    result = await dispatch(req.method, req.params, opts);
  } catch (err) {
    if (err instanceof RpcError) {
      write(output, { jsonrpc: '2.0', id: req.id, error: { code: err.code, message: err.message } });
    } else {
      opts.log?.('internal error', {
        method: req.method,
        error: err instanceof Error ? err.message : String(err),
      });
      write(output, { jsonrpc: '2.0', id: req.id, error: { code: -32603, message: 'Internal error' } });
    }
    return;
  }

  write(output, { jsonrpc: '2.0', id: req.id, result });
}

/**
 * 跑协议主循环。input 结束（stdin EOF）后 resolve，由入口决定退出码。
 */
export async function runServer(
  opts: McpServerOptions,
  input: InputLike,
  output: OutputLike,
): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of input) {
    buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (line.trim() !== '') await handleLine(line, output, opts);
    }
  }
  if (buffer.trim() !== '') await handleLine(buffer, output, opts);
}
