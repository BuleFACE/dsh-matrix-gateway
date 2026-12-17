/**
 * 零依赖 MCP stdio 服务（行分隔 JSON-RPC 2.0，契约 §3.6）。
 *
 * - stdout 只走协议报文；所有日志一律 stderr。
 * - 通知（无 id）一律不回包；未知方法 -32601；坏 JSON -32700（id:null）。
 * - 工具参数不收 agent_id / sender：agent 身份只来自服务端 AGENT_ID，
 *   多传的保留参数被忽略并记 stderr 警告（红线 S2）。
 *
 * B40-G06：工具面从 4 个旧工具收敛成 **2 个**（`im_send` / `im_files`），
 * 删除 `im_open_dm` / `im_send_message` / `im_notify_batch` / `im_notification_status`
 * （不留兼容别名）。智能体只说"发给谁 + type"，房间由网关管。
 */

import {
  GatewayApiError,
  GatewayUnreachableError,
  IM_MESSAGE_TYPES,
  type GatewayPort,
  type ImMessageType,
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

/** `type:'text'` 的字数上限（只约束 text；其它 type 受网关 body 上限约束）。 */
export const TEXT_MAX_CHARS = 20;
/** `im_files` 单次上传/下载的字节上限（1 MiB，窄于网关 10MB 文件阈值）。 */
export const IM_FILES_MAX_BYTES = 1024 * 1024;
/**
 * base64 字符串长度上限（解码前先拦）：1 MiB 内容编出来是 4*ceil(n/3) 个字符，
 * 约 1.33 MiB；超过这个长度的字符串一律先拒，避免为了判断大小而先解码爆内存。
 */
export const IM_FILES_MAX_BASE64_CHARS = Math.ceil(IM_FILES_MAX_BYTES / 3) * 4;
/** 单次 `im_send` 的收件人上限。 */
export const IM_MAX_TARGETS = 20;

const MXC_RE = /^mxc:\/\/[^/\s?#\\]+\/[^/\s?#\\]+$/;

export const TOOL_DEFS: ReadonlyArray<{
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}> = [
  {
    name: 'im_send',
    description:
      '把一条消息发给「谁」——只填收件人 to 与消息类型 type，房间由网关自己解析/复用，不传房间号。' +
      'type 决定 content 形状：text（纯文本，≤20 字，可含 emoji）、form（可填写表单）、chart（柱/折线/饼图）、' +
      'code（代码块）、html（富文本/图标按钮）、file（已存在的 mxc 文件引用，按 mime 走 m.image/m.file）。' +
      '一次调用给 to 里每人各发 1 条；要发多条请多次调用。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        to: {
          type: 'array',
          description: '收件人 Matrix 用户 ID（如 @alice:hs），1-20 人；房间由网关管',
          items: { type: 'string' },
          minItems: 1,
          maxItems: IM_MAX_TARGETS,
        },
        type: {
          type: 'string',
          enum: [...IM_MESSAGE_TYPES],
          description: '消息类型：text / form / chart / code / html / file',
        },
        content: {
          type: 'object',
          description:
            '按 type 决定的载荷：text {text}；form {id,title,description?,fields:[{name,label,type:"text"|"select",options?,required}]}；' +
            'chart {type:"bar"|"line"|"pie",title,unit?,labels:[],series:[{name,data:[]}]}；code {language?,code}；' +
            'html {html}；file {mxc,filename?,mime?,sizeBytes?}',
        },
        fromMxid: {
          type: 'string',
          description:
            '必填：**当前对话者**的 Matrix 用户 ID（形如 @alice:hs）。' +
            '从系统提示的【对话者】段里取 MXID 原值，不要自己编、不要填显示名、不要留空。' +
            '网关用它记录本批消息的发起人，对方回执据此转回给你。',
        },
      },
      required: ['to', 'type', 'content', 'fromMxid'],
    },
  },
  {
    name: 'im_files',
    description:
      '文件收发合一。upload：把文件内容本身（base64 或纯文本，≤1 MiB）上传成 mxc 引用——不接受本地路径；' +
      'download：按 mxc:// 取回内容（text/* 回正文，其余回 base64 与元信息，上限 1 MiB）。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        direction: { type: 'string', enum: ['upload', 'download'], description: 'upload 或 download' },
        mxc: { type: 'string', description: 'download 必填：mxc://server/mediaId' },
        filename: { type: 'string', description: 'upload 必填：文件名（不含路径）' },
        mime: { type: 'string', description: 'upload：MIME 类型，缺省 application/octet-stream' },
        contentBase64: { type: 'string', description: 'upload：文件内容 base64（与 contentText 二选一）' },
        contentText: { type: 'string', description: 'upload：文本内容 UTF-8（与 contentBase64 二选一）' },
      },
      required: ['direction'],
    },
  },
];

type ToolHandler = (
  args: Record<string, unknown>,
  opts: McpServerOptions,
) => Promise<Record<string, unknown>>;

// 封闭查表：Map 不命中原型链，constructor / toString / __proto__ 等一律走 UNKNOWN_TOOL。
const HANDLERS = new Map<string, ToolHandler>([
  ['im_send', imSend],
  ['im_files', imFiles],
]);

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isImMessageType(value: unknown): value is ImMessageType {
  return typeof value === 'string' && (IM_MESSAGE_TYPES as readonly string[]).includes(value);
}

function warnReserved(args: Record<string, unknown>, opts: McpServerOptions): void {
  for (const key of RESERVED_ARGS) {
    if (Object.prototype.hasOwnProperty.call(args, key)) {
      opts.log?.('ignored reserved tool argument', { key });
    }
  }
}

/** `to`：1-20 个非空 mxid 形态字符串，去重（保持顺序）。 */
function parseTargets(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > IM_MAX_TARGETS) {
    throw new McpHandlerError('INVALID_INPUT', `to must be an array of 1-${IM_MAX_TARGETS} items`);
  }
  const targets: string[] = [];
  for (const item of raw) {
    const target = nonEmptyString(item);
    if (target === null) throw new McpHandlerError('INVALID_INPUT', 'each to item must be a non-empty string');
    // 智能体不传房间号：!room:hs 之类在这里就拒，避免与 mxid 混淆。
    if (!target.startsWith('@')) {
      throw new McpHandlerError('INVALID_INPUT', 'each to item must be a Matrix user id like @alice:hs');
    }
    targets.push(target.trim());
  }
  return [...new Set(targets)];
}

/** mxc 形态校验（与网关侧同口径；不合规时不打网关）。 */
function parseMxcArg(raw: unknown): string {
  const mxc = nonEmptyString(raw);
  if (mxc === null || !MXC_RE.test(mxc)) {
    throw new McpHandlerError('MXC_INVALID', 'mxc must look like mxc://server/mediaId');
  }
  const lower = mxc.toLowerCase();
  if (lower.includes('%2e') || lower.includes('%2f') || lower.includes('%5c') || mxc.includes('..')) {
    throw new McpHandlerError('MXC_INVALID', 'mxc must not contain path traversal');
  }
  return mxc;
}

/** 严格 base64：不合规返回 null。 */
function decodeBase64Strict(value: string): Buffer | null {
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

/**
 * `im_send`：校验 → 打网关 `/internal/im/send` → 汇总每人结果。
 *
 * 校验全部先于任何网关调用（text 超长时一条都不发）；content 的深层形状由网关
 * 统一校验（同一套规则只 Implement 一次，MCP 面只挡最外层与高频错误）。
 */
async function imSend(
  args: Record<string, unknown>,
  opts: McpServerOptions,
): Promise<Record<string, unknown>> {
  const to = parseTargets(args['to']);
  const type = args['type'];
  if (!isImMessageType(type)) {
    throw new McpHandlerError('INVALID_INPUT', `type must be one of ${IM_MESSAGE_TYPES.join('/')}`);
  }
  const content = args['content'];
  if (!isPlainObject(content)) {
    throw new McpHandlerError('INVALID_INPUT', 'content must be an object');
  }

  if (type === 'text') {
    const text = content['text'];
    if (typeof text !== 'string' || text.trim().length === 0) {
      throw new McpHandlerError('INVALID_INPUT', 'text content must be {text: string}');
    }
    const length = [...text].length;
    if (length > TEXT_MAX_CHARS) {
      throw new McpHandlerError('TEXT_TOO_LONG', `text exceeds ${TEXT_MAX_CHARS} characters`);
    }
  }
  if (type === 'file') {
    parseMxcArg(content['mxc']);
  }

  // B40-G08：发起人由智能体从【对话者】段取；缺省报错而不是静默丢，否则回执无主。
  const fromMxid = nonEmptyString(args['fromMxid']);
  if (fromMxid === null) {
    throw new McpHandlerError(
      'INVALID_INPUT',
      'fromMxid is required: pass the current speaker MXID from the 【对话者】 section (e.g. @alice:hs)',
    );
  }
  if (!fromMxid.startsWith('@')) {
    throw new McpHandlerError('INVALID_INPUT', 'fromMxid must be a Matrix user id like @alice:hs');
  }

  const res = await opts.gateway.sendRich({ to, type, content, fromMxid });
  const sent = res.items.filter((item) => item.status === 'sent').length;
  const failed = res.items.filter((item) => item.status === 'failed');
  if (sent === 0) {
    const first = failed[0];
    throw new McpHandlerError(first?.code ?? 'SEND_FAILED', first?.message ?? 'all targets failed');
  }
  return {
    type: res.type,
    sent,
    failed: failed.length,
    items: res.items.map((item) => ({
      to: item.targetMxid,
      status: item.status,
      ...(item.roomId === undefined ? {} : { room_id: item.roomId }),
      ...(item.eventId === undefined ? {} : { event_id: item.eventId }),
      ...(item.code === undefined ? {} : { code: item.code }),
    })),
  };
}

/**
 * `im_files`：
 * - `upload`：入参是内容本身（`contentBase64` 或 `contentText`），**不是本地路径**
 *   （im-mcp 与引擎跨 ns，读不到对方文件系统）；上限 1 MiB。
 * - `download`：按 mxc 取回；`text/*` 回正文，其余回 base64 + 元信息。
 */
async function imFiles(
  args: Record<string, unknown>,
  opts: McpServerOptions,
): Promise<Record<string, unknown>> {
  const direction = args['direction'];
  if (direction === 'download') {
    const mxc = parseMxcArg(args['mxc']);
    const res = await opts.gateway.downloadMedia(mxc);
    const isText = res.mime.startsWith('text/');
    return {
      direction,
      kind: isText ? 'text' : 'binary',
      mxc: res.mxc,
      mime: res.mime,
      sizeBytes: res.sizeBytes,
      ...(res.filename === undefined ? {} : { filename: res.filename }),
      truncated: res.truncated,
      ...(isText && res.text !== undefined ? { text: res.text } : { contentBase64: res.contentBase64 }),
    };
  }

  if (direction === 'upload') {
    const filename = nonEmptyString(args['filename']);
    if (filename === null) throw new McpHandlerError('INVALID_INPUT', 'filename is required for upload');
    if (filename.includes('/') || filename.includes('\\')) {
      throw new McpHandlerError('INVALID_INPUT', 'filename must be a bare file name (no path)');
    }
    const mimeRaw = args['mime'];
    if (mimeRaw !== undefined && typeof mimeRaw !== 'string') {
      throw new McpHandlerError('INVALID_INPUT', 'mime must be a string');
    }
    const mime = typeof mimeRaw === 'string' && mimeRaw.trim() !== '' ? mimeRaw.trim() : 'application/octet-stream';

    const base64Raw = args['contentBase64'];
    const textRaw = args['contentText'];
    if ((base64Raw === undefined) === (textRaw === undefined)) {
      throw new McpHandlerError('INVALID_INPUT', 'exactly one of contentBase64 / contentText is required');
    }

    let base64: string;
    let sizeBytes: number;
    if (typeof textRaw === 'string') {
      if (textRaw.length === 0) throw new McpHandlerError('INVALID_INPUT', 'contentText must be non-empty');
      sizeBytes = Buffer.byteLength(textRaw, 'utf8');
      base64 = Buffer.from(textRaw, 'utf8').toString('base64');
    } else {
      if (typeof base64Raw !== 'string') {
        throw new McpHandlerError('INVALID_INPUT', 'contentBase64 must be a string');
      }
      // 解码前先按 base64 字符数拦一道：超大字符串不解码、不打网关。
      const compactLength = base64Raw.replace(/\s+/g, '').length;
      if (compactLength > IM_FILES_MAX_BASE64_CHARS) {
        throw new McpHandlerError(
          'TOO_LARGE',
          `contentBase64 length ${compactLength} exceeds ${IM_FILES_MAX_BASE64_CHARS} (decoded limit ${IM_FILES_MAX_BYTES}B)`,
        );
      }
      const decoded = decodeBase64Strict(base64Raw);
      if (decoded === null) throw new McpHandlerError('INVALID_INPUT', 'contentBase64 is not valid base64');
      sizeBytes = decoded.byteLength;
      base64 = decoded.toString('base64');
    }

    if (sizeBytes > IM_FILES_MAX_BYTES) {
      throw new McpHandlerError('TOO_LARGE', `content ${sizeBytes}B exceeds ${IM_FILES_MAX_BYTES}B`);
    }

    const res = await opts.gateway.uploadMedia({ filename, mime, contentBase64: base64 });
    return {
      direction,
      mxc: res.mxc,
      filename: res.filename,
      mime: res.mime,
      sizeBytes: res.sizeBytes,
    };
  }

  throw new McpHandlerError('INVALID_INPUT', "direction must be 'upload' or 'download'");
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
