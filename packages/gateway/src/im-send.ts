/**
 * B40-G06：im-mcp「2 工具」背后的网关侧实现。
 *
 * 智能体只说「发给谁 + type + content」，**房间由网关管**：
 * 本模块对 `to` 里每个人先 `ensureDm`（复用已有 DM，没有才建），再发 1 条；
 * 入参**不含 roomId**，MCP 面也不出现 Matrix 词汇。
 *
 * type → content（以 issue #82 评论 7682859103 的 Element 实测样例为准）：
 * - text  → `m.text`，body = 原文（≤20 字）
 * - form  → `m.text`，body = "```lt-form\n" + JSON + "\n```"
 * - chart → `m.text`，body = "```lt-chart\n" + JSON + "\n```"
 * - code  → `m.text`，body = "```<language>\n" + code + "\n```"
 * - html  → `m.text` + `format:"org.matrix.custom.html"` + `formatted_body`
 * - file  → `m.file` / `m.image`（按 mime），url 为 mxc://
 *
 * 富消息（form/chart/code）**不需要自定义事件类型**：就是普通 m.text 里一段
 * 带语言标记的代码块，接收方 Element 自己解析。
 *
 * 媒体：上传/下载复用 `files.ts` 已导出的 `createMatrixMediaTransport`（不改该文件）；
 * 本桶上限 1 MiB（MCP 返回值是给模型看上下文的，窄于网关 10MB 文件阈值）。
 *
 * B40-G08：入参多一个**可选** `fromMxid`（本次出站的发起人，模型传）。网关只放行
 * 「该 agent 在 `dm_room_map` 里有 DM 记录」的人（见 `outreach-batch.ts`），并在发出后
 * 逐条落 `kind='outreach'` 的 batch 行，供目标回话时挂 `replyContext`。
 */
import { randomUUID } from 'node:crypto';
import { DM_MXID_RE, type DmService } from './dm-service.js';
import { FileTooLargeError, formatBytes, type MediaTransport } from './files.js';
import type { MatrixSender } from './matrix.js';
import { newOutreachBatchId, type OutreachBatchService } from './outreach-batch.js';
import type { Store } from './store.js';

/** `type:'text'` 的字数上限（只约束 text；form/chart/code/html/file 不设此限）。 */
export const IM_TEXT_MAX_CHARS = 20;
/** 媒体本桶上限：1 MiB（上传与下载同口径）。 */
export const IM_FILE_MAX_BYTES = 1024 * 1024;
/** 单次 `im_send` 的收件人上限。 */
export const IM_MAX_TARGETS = 20;
/** 单个 content 里的结构性上限（防呆，不是业务阈值）。 */
export const IM_FORM_MAX_FIELDS = 50;
export const IM_CHART_MAX_LABELS = 100;
export const IM_CHART_MAX_SERIES = 20;

export const IM_MESSAGE_TYPES = ['text', 'form', 'chart', 'code', 'html', 'file'] as const;
export type ImMessageType = (typeof IM_MESSAGE_TYPES)[number];

export function isImMessageType(value: unknown): value is ImMessageType {
  return typeof value === 'string' && (IM_MESSAGE_TYPES as readonly string[]).includes(value);
}

export interface ImSendRequest {
  readonly agentId: string;
  readonly to: readonly string[];
  readonly type: ImMessageType;
  readonly content: Record<string, unknown>;
  /**
   * B40-G08：本次出站的发起人（模型从会话【对话者】段知道当前是谁，由它传）。
   *
   * 网关**必须**校验：只有该 agent 在 `dm_room_map` 里有 DM 记录的人才放行，
   * 否则拒 `FROM_NOT_ALLOWED` 且不发送。缺省＝不记发起人（回话时不带 replyContext）。
   */
  readonly fromMxid?: string;
}

export interface ImSendItem {
  readonly targetMxid: string;
  readonly status: 'sent' | 'failed';
  readonly roomId?: string;
  readonly eventId?: string;
  readonly created?: boolean;
  readonly code?: string;
  readonly message?: string;
}

export interface ImSendResult {
  readonly agentId: string;
  readonly type: ImMessageType;
  readonly items: readonly ImSendItem[];
  /**
   * B40-G08：本次出站落的 batch（`notify_task` 里 `kind='outreach'` 的一组行）。
   * 只在装配了 outreach 记录器时出现；`items` 语义不变。
   */
  readonly batchId?: string;
}

export interface MediaUploadInput {
  readonly agentId: string;
  readonly filename: string;
  readonly mime: string;
  readonly data: Uint8Array;
}

export interface MediaUploadResult {
  readonly mxc: string;
  readonly sizeBytes: number;
  readonly mime: string;
  readonly filename: string;
}

export interface MediaDownloadInput {
  readonly agentId: string;
  readonly mxc: string;
}

export interface MediaDownloadResult {
  readonly mxc: string;
  readonly mime: string;
  readonly sizeBytes: number;
  readonly filename?: string;
  /** 仅 `text/*` 带正文（按 1 MiB 上限截断在下载层完成，超限直接 TOO_LARGE）。 */
  readonly text?: string;
  readonly contentBase64: string;
  readonly truncated: boolean;
}

/** 结构上满足 `InternalApiError`：string code + number status。 */
export class ImSendError extends Error {
  readonly code: string;
  readonly status: number;
  readonly detail?: Record<string, unknown> | undefined;

  constructor(code: string, status: number, message?: string, detail?: Record<string, unknown> | undefined) {
    super(message ?? code);
    this.name = 'ImSendError';
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

export interface ImSendServiceDeps {
  /** 只用 ensureDm：房间解析/复用/新建与白名单校验都在 DmService 内。 */
  readonly dm: Pick<DmService, 'ensureDm'>;
  readonly sender: Pick<MatrixSender, 'sendContent'>;
  readonly media: MediaTransport;
  /** 已知 agent（id → localpart）；发消息的发送者必须是该 agent 自己的虚拟用户。 */
  readonly agents: readonly { readonly id: string; readonly localpart: string }[];
  readonly serverName: string;
  /** 非 text 类正文的 body 上限（沿用 IM_DM_MAX_CHARS）。 */
  readonly maxChars: number;
  readonly newTxnId?: () => string;
  /**
   * B40-G08：发起人校验 + outreach batch 落库。未接线时 `fromMxid` 一律拒绝
   * （无法校验就不放行），且不落 batch、返回值不含 `batchId`。
   */
  readonly outreach?: Pick<OutreachBatchService, 'assertFrom' | 'record'>;
  readonly newBatchId?: () => string;
  /**
   * B37.5-G12：只读 `dm_room_map` 做**诊断**，不参与路由决策。
   *
   * 用途只有一个：本次 `ensureDm` 实际使用的房间与「该用户最近一次与智能体交互的房间」
   * 不一致（或干脆没有记录）时，打一条 `im-send.room-mismatch` warn。
   * 现场事故（回执发进用户已本地删除的旧房，`status=sent` 却"收不到"）排查了十几分钟，
   * 有了这条 warn 下次 30 秒可判。**不阻断发送**，返回结构不变。
   *
   * 未接线 = 不打这条 warn，行为与接线前逐字一致。
   */
  readonly store?: Pick<Store, 'getDmRoom'>;
  readonly log?: (msg: string, meta?: Record<string, unknown>) => void;
}

export interface ImSendService {
  send(input: ImSendRequest): Promise<ImSendResult>;
  upload(input: MediaUploadInput): Promise<MediaUploadResult>;
  download(input: MediaDownloadInput): Promise<MediaDownloadResult>;
}

/** `mxc://<server>/<mediaId>`；不接受 http(s)、本地路径、查询串与编码穿越。 */
const MXC_RE = /^mxc:\/\/[^/\s?#\\]+\/[^/\s?#\\]+$/;

function invalid(message: string): never {
  throw new ImSendError('INVALID_INPUT', 400, message);
}

function nonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) invalid(`${field} must be a non-empty string`);
  return value;
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') invalid(`${field} must be a string`);
  return value;
}

function codePoints(text: string): number {
  return [...text].length;
}

/** 校验并返回 mxc 的 server 与 mediaId；任何不合规形态都在打上游前拒绝。 */
export function parseMxc(mxc: unknown): { server: string; mediaId: string } {
  if (typeof mxc !== 'string') throw new ImSendError('MXC_INVALID', 400, 'mxc must be a string');
  const raw = mxc.trim();
  if (!MXC_RE.test(raw)) throw new ImSendError('MXC_INVALID', 400, 'mxc must look like mxc://server/mediaId');
  const rest = raw.slice('mxc://'.length);
  const slash = rest.indexOf('/');
  const server = rest.slice(0, slash);
  const mediaId = rest.slice(slash + 1);
  // 路径穿越（含编码形态）：`.`/`..` 段、%2e%2f 一律拒绝。
  const lower = raw.toLowerCase();
  if (
    server === '.' ||
    server === '..' ||
    mediaId === '.' ||
    mediaId === '..' ||
    lower.includes('%2e') ||
    lower.includes('%2f') ||
    lower.includes('%5c')
  ) {
    throw new ImSendError('MXC_INVALID', 400, 'mxc must not contain path traversal');
  }
  return { server, mediaId };
}

interface NormalizedFormField {
  readonly name: string;
  readonly label: string;
  readonly type: 'text' | 'select';
  readonly required: boolean;
  readonly options?: readonly string[];
}

function normalizeFormFields(raw: unknown): NormalizedFormField[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > IM_FORM_MAX_FIELDS) {
    invalid(`form.fields must be an array of 1-${IM_FORM_MAX_FIELDS} items`);
  }
  const fields: NormalizedFormField[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) invalid('each form field must be an object');
    const field = item as Record<string, unknown>;
    const name = nonEmpty(field['name'], 'form field name');
    const label = nonEmpty(field['label'], 'form field label');
    const type = field['type'];
    if (type !== 'text' && type !== 'select') invalid("form field type must be 'text' or 'select'");
    const requiredRaw = field['required'];
    if (requiredRaw !== undefined && typeof requiredRaw !== 'boolean') invalid('form field required must be a boolean');
    const required = requiredRaw === true;
    if (type === 'select') {
      const options = field['options'];
      if (!Array.isArray(options) || options.length === 0) invalid('select form field needs a non-empty options array');
      const cleaned = options.map((option) => nonEmpty(option, 'form option'));
      fields.push({ name, label, type, required, options: cleaned });
      continue;
    }
    if (field['options'] !== undefined) invalid("only select form fields may carry options");
    fields.push({ name, label, type, required });
  }
  return fields;
}

interface NormalizedChartSeries {
  readonly name: string;
  readonly data: readonly number[];
}

function normalizeChart(content: Record<string, unknown>): {
  type: 'bar' | 'line' | 'pie';
  title: string;
  unit?: string;
  labels: readonly string[];
  series: readonly NormalizedChartSeries[];
} {
  const type = content['type'];
  if (type !== 'bar' && type !== 'line' && type !== 'pie') invalid("chart.type must be 'bar', 'line' or 'pie'");
  const title = nonEmpty(content['title'], 'chart.title');
  const unit = optionalString(content['unit'], 'chart.unit');
  const labels = content['labels'];
  if (!Array.isArray(labels) || labels.length === 0 || labels.length > IM_CHART_MAX_LABELS) {
    invalid(`chart.labels must be an array of 1-${IM_CHART_MAX_LABELS} items`);
  }
  const cleanedLabels = labels.map((label) => nonEmpty(label, 'chart label'));
  const seriesRaw = content['series'];
  if (!Array.isArray(seriesRaw) || seriesRaw.length === 0 || seriesRaw.length > IM_CHART_MAX_SERIES) {
    invalid(`chart.series must be an array of 1-${IM_CHART_MAX_SERIES} items`);
  }
  const series: NormalizedChartSeries[] = [];
  for (const item of seriesRaw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) invalid('each chart series must be an object');
    const entry = item as Record<string, unknown>;
    const name = nonEmpty(entry['name'], 'chart series name');
    const data = entry['data'];
    if (!Array.isArray(data) || data.length !== cleanedLabels.length) {
      invalid('each chart series data must be an array whose length equals labels.length');
    }
    const numbers = data.map((value) => {
      if (typeof value !== 'number' || !Number.isFinite(value)) invalid('chart series data must be finite numbers');
      return value;
    });
    series.push({ name, data: numbers });
  }
  return { type, title, ...(unit === undefined ? {} : { unit }), labels: cleanedLabels, series };
}

/** 语言标记只允许这类字符：换行/反引号会破出代码块，必须拦。 */
const CODE_LANGUAGE_RE = /^[A-Za-z0-9_+.#-]{1,20}$/;

function htmlToPlainText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export interface BuiltContent {
  readonly content: Record<string, unknown>;
  /** 纯文本类正文的码点数（非 text 类用于 body 上限判定）。 */
  readonly bodyLength: number;
}

/** type + content → Matrix `m.room.message` content（唯一产出点）。 */
export function buildMessageContent(
  type: ImMessageType,
  input: Record<string, unknown>,
): BuiltContent {
  switch (type) {
    case 'text': {
      const text = input['text'];
      if (typeof text !== 'string') invalid('text content must be {text: string}');
      if (text.trim().length === 0) invalid('text content must be non-empty');
      const length = codePoints(text);
      if (length > IM_TEXT_MAX_CHARS) {
        throw new ImSendError('TEXT_TOO_LONG', 400, `text exceeds ${IM_TEXT_MAX_CHARS} characters`, {
          limit: IM_TEXT_MAX_CHARS,
          length,
        });
      }
      return { content: { msgtype: 'm.text', body: text }, bodyLength: length };
    }
    case 'form': {
      const id = nonEmpty(input['id'], 'form.id');
      const title = nonEmpty(input['title'], 'form.title');
      const description = optionalString(input['description'], 'form.description');
      const fields = normalizeFormFields(input['fields']);
      const payload = {
        id,
        title,
        ...(description === undefined ? {} : { description }),
        fields,
      };
      const body = `\`\`\`lt-form\n${JSON.stringify(payload)}\n\`\`\``;
      return { content: { msgtype: 'm.text', body }, bodyLength: codePoints(body) };
    }
    case 'chart': {
      const payload = normalizeChart(input);
      const body = `\`\`\`lt-chart\n${JSON.stringify(payload)}\n\`\`\``;
      return { content: { msgtype: 'm.text', body }, bodyLength: codePoints(body) };
    }
    case 'code': {
      const code = input['code'];
      if (typeof code !== 'string' || code.length === 0) invalid('code content must be {code: string}');
      const languageRaw = input['language'];
      let language = '';
      if (languageRaw !== undefined) {
        if (typeof languageRaw !== 'string' || !CODE_LANGUAGE_RE.test(languageRaw)) {
          invalid('code.language must match [A-Za-z0-9_+.#-]{1,20}');
        }
        language = languageRaw;
      }
      const body = `\`\`\`${language}\n${code}\n\`\`\``;
      return { content: { msgtype: 'm.text', body }, bodyLength: codePoints(body) };
    }
    case 'html': {
      const html = input['html'];
      if (typeof html !== 'string' || html.trim().length === 0) invalid('html content must be {html: string}');
      const plain = htmlToPlainText(html);
      return {
        content: {
          msgtype: 'm.text',
          body: plain.length > 0 ? plain : html,
          format: 'org.matrix.custom.html',
          formatted_body: html,
        },
        bodyLength: codePoints(html),
      };
    }
    case 'file': {
      const { server, mediaId } = parseMxc(input['mxc']);
      const filename = optionalString(input['filename'], 'file.filename');
      const mime = optionalString(input['mime'], 'file.mime');
      const sizeRaw = input['sizeBytes'];
      if (sizeRaw !== undefined && (typeof sizeRaw !== 'number' || !Number.isFinite(sizeRaw) || sizeRaw < 0)) {
        invalid('file.sizeBytes must be a non-negative number');
      }
      const name = filename !== undefined && filename.trim().length > 0 ? filename : mediaId;
      const contentType = mime !== undefined && mime.trim().length > 0 ? mime : 'application/octet-stream';
      const msgtype = contentType.startsWith('image/') ? 'm.image' : 'm.file';
      const info: Record<string, unknown> = { mimetype: contentType };
      if (typeof sizeRaw === 'number') info['size'] = sizeRaw;
      return {
        content: {
          msgtype,
          body: name,
          filename: name,
          url: `mxc://${server}/${mediaId}`,
          info,
        },
        bodyLength: codePoints(name),
      };
    }
    default:
      invalid(`unknown type: ${String(type)}`);
  }
}

function errorInfo(err: unknown): { code: string; message: string } {
  const code =
    typeof err === 'object' && err !== null && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : 'INTERNAL_ERROR';
  const raw = err instanceof Error ? err.message : '';
  return { code, message: (raw || code).slice(0, 300) };
}

function mediaUpstreamError(err: unknown): ImSendError {
  if (err instanceof FileTooLargeError) return new ImSendError('TOO_LARGE', 413, err.message);
  const raw = err instanceof Error ? err.message : String(err ?? '');
  const status = /\b(\d{3})\b/.exec(raw)?.[1];
  if (status === '404') return new ImSendError('MEDIA_NOT_FOUND', 404, 'media not found');
  return new ImSendError('UPSTREAM_ERROR', 502, raw.slice(0, 200) || 'media upstream failed');
}

export function createImSendService(deps: ImSendServiceDeps): ImSendService {
  const log = deps.log ?? ((msg: string, meta?: Record<string, unknown>) => console.error('[im-send]', msg, meta ?? {}));
  const txnId = deps.newTxnId ?? ((): string => `im-${randomUUID()}`);

  // B37.5-G12：装配缺少 store ⇒ `im-send.room-mismatch` 诊断在生产**永远不会打**。
  // 这是「测试绿、生产静默」的经典断点（G08 的 outreach 就是同一个形状），所以在这里
  // 于构造时打一次显而易见的话，让运维在启动日志里就能看出诊断没接线。
  // 只报一次：createImSendService 每进程只调一次，构造即一次性事件。
  if (!deps.store) log('im-send.diagnostics-disabled', { missing: 'store', effect: 'im-send.room-mismatch muted' });

  function resolveSenderMxid(agentId: string): string {
    const agent = deps.agents.find((item) => item.id === agentId);
    if (!agent) throw new ImSendError('UNKNOWN_AGENT', 404, 'UNKNOWN_AGENT');
    return `@${agent.localpart}:${deps.serverName}`;
  }

  return {
    async send({ agentId, to, type, content, fromMxid }) {
      if (!isImMessageType(type)) invalid(`type must be one of ${IM_MESSAGE_TYPES.join('/')}`);
      if (!Array.isArray(to) || to.length === 0 || to.length > IM_MAX_TARGETS) {
        invalid(`to must be an array of 1-${IM_MAX_TARGETS} items`);
      }
      const targets: string[] = [];
      for (const item of to) targets.push(nonEmpty(item, 'to item'));
      const uniqueTargets = [...new Set(targets)];

      // 全部校验先于任何发送动作：text 超长一条都不发（全有或全无）。
      const built = buildMessageContent(type, content);
      if (type !== 'text' && built.bodyLength > deps.maxChars) {
        throw new ImSendError('CONTENT_TOO_LONG', 400, `content exceeds ${deps.maxChars} characters`, {
          limit: deps.maxChars,
          length: built.bodyLength,
        });
      }

      const senderMxid = resolveSenderMxid(agentId);

      // B40-G08：发起人校验也在发送之前——batch 记错发起人比不记更糟。
      const from = fromMxid === undefined ? undefined : nonEmpty(fromMxid, 'fromMxid');
      if (from !== undefined) {
        if (!DM_MXID_RE.test(from)) {
          throw new ImSendError('INVALID_INPUT', 400, 'fromMxid must look like @user:server');
        }
        if (!deps.outreach) {
          // 没有校验能力时 fail-closed：不接受一个无法核实的发起人。
          throw new ImSendError('FROM_NOT_ALLOWED', 403, 'FROM_NOT_ALLOWED', { fromMxid: from });
        }
        if (!(await deps.outreach.assertFrom({ agentId, fromMxid: from }))) {
          throw new ImSendError('FROM_NOT_ALLOWED', 403, 'FROM_NOT_ALLOWED', { fromMxid: from });
        }
      }

      const batchId = deps.outreach ? (deps.newBatchId?.() ?? newOutreachBatchId()) : undefined;
      const requestText = typeof built.content['body'] === 'string' ? built.content['body'] : '';

      const items: ImSendItem[] = [];
      const failures: { code: string; status: number; message: string }[] = [];
      for (const targetMxid of uniqueTargets) {
        let roomId: string | undefined;
        try {
          // 房间由网关管：有则复用、无则建；MCP 面与入参都没有 roomId。
          const room = await deps.dm.ensureDm({ agentId, targetMxid });
          roomId = room.roomId;
          // B37.5-G12：诊断，不阻断——映射房 ≠ 本次发送房（含「映射为空」）时打 warn。
          // 「映射房」现在可能是一间**群聊**（用户最后是在群里 @ 智能体说话的），
          // 那时 ensureDm 复用它，消息就发进群；这条 warn 让这种情形在日志里一眼可见。
          if (deps.store) {
            try {
              const known = await deps.store.getDmRoom(agentId, targetMxid);
              if (known?.roomId !== room.roomId) {
                log('im-send.room-mismatch', {
                  agentId,
                  targetMxid,
                  mappedRoom: known?.roomId,
                  usedRoom: room.roomId,
                  kind: 'outreach',
                });
              }
            } catch {
              // 诊断自身失败不能影响发送（store 挂了也让消息照发）。
            }
          }
          const sent = await deps.sender.sendContent({
            roomId: room.roomId,
            content: built.content,
            sender: senderMxid,
            txnId: txnId(),
          });
          items.push({
            targetMxid,
            status: 'sent',
            roomId: room.roomId,
            eventId: sent.eventId,
            created: room.created,
          });
          // 发出去才落 batch：落库失败不影响这条消息（record 内部吞错）。
          if (batchId !== undefined) {
            await deps.outreach?.record({
              batchId,
              agentId,
              targetMxid,
              roomId: room.roomId,
              requestText,
              eventId: sent.eventId,
              ...(from === undefined ? {} : { fromMxid: from }),
            });
          }
        } catch (err) {
          const info = errorInfo(err);
          log('send.item-failed', { type, targetMxid, error: info.code });
          failures.push({
            ...info,
            status: typeof (err as { status?: unknown }).status === 'number' ? (err as { status: number }).status : 502,
          });
          items.push({
            targetMxid,
            status: 'failed',
            ...(roomId === undefined ? {} : { roomId }),
            code: info.code,
            message: info.message,
          });
        }
      }

      if (items.every((item) => item.status === 'failed')) {
        // 全员失败：只有一个失败原因时原样透出（TARGET_NOT_ALLOWED 之类不能被
        // 笼统的 SEND_FAILED 盖掉），多因才报 SEND_FAILED。
        const first = failures[0];
        const sameReason = first !== undefined && failures.every((item) => item.code === first.code);
        if (first !== undefined && sameReason) {
          throw new ImSendError(first.code, first.status, first.message, {
            items: items.map((item) => ({ targetMxid: item.targetMxid, code: item.code })),
          });
        }
        throw new ImSendError('SEND_FAILED', 502, 'all targets failed', {
          items: items.map((item) => ({ targetMxid: item.targetMxid, code: item.code })),
        });
      }
      return { agentId, type, items, ...(batchId === undefined ? {} : { batchId }) };
    },

    async upload({ agentId, filename, mime, data }) {
      resolveSenderMxid(agentId);
      const name = nonEmpty(filename, 'filename');
      const contentType = nonEmpty(mime, 'mime');
      if (data.byteLength === 0) invalid('uploaded content is empty');
      if (data.byteLength > IM_FILE_MAX_BYTES) {
        throw new ImSendError(
          'TOO_LARGE',
          413,
          `content ${formatBytes(data.byteLength)} exceeds ${formatBytes(IM_FILE_MAX_BYTES)}`,
          { limit: IM_FILE_MAX_BYTES, sizeBytes: data.byteLength },
        );
      }
      let mxc: string;
      try {
        mxc = await deps.media.upload({ data, name, mime: contentType });
      } catch (err) {
        throw mediaUpstreamError(err);
      }
      parseMxc(mxc);
      return { mxc, sizeBytes: data.byteLength, mime: contentType, filename: name };
    },

    async download({ agentId, mxc }) {
      resolveSenderMxid(agentId);
      const { server, mediaId } = parseMxc(mxc);
      const normalized = `mxc://${server}/${mediaId}`;

      // 先问大小：超上限直接 TOO_LARGE（带 sizeBytes），不把整个 body 读进来。
      let declared: number | null = null;
      try {
        declared = await deps.media.sizeOf(normalized);
      } catch {
        declared = null;
      }
      if (declared !== null && declared > IM_FILE_MAX_BYTES) {
        throw new ImSendError(
          'TOO_LARGE',
          413,
          `media ${formatBytes(declared)} exceeds ${formatBytes(IM_FILE_MAX_BYTES)}`,
          { limit: IM_FILE_MAX_BYTES, sizeBytes: declared },
        );
      }

      let downloaded: { data: Uint8Array; mime: string; size: number };
      try {
        downloaded = await deps.media.download(normalized, IM_FILE_MAX_BYTES);
      } catch (err) {
        if (err instanceof FileTooLargeError) {
          throw new ImSendError('TOO_LARGE', 413, err.message, { limit: IM_FILE_MAX_BYTES });
        }
        throw mediaUpstreamError(err);
      }
      if (downloaded.size > IM_FILE_MAX_BYTES) {
        throw new ImSendError('TOO_LARGE', 413, 'media exceeds limit', {
          limit: IM_FILE_MAX_BYTES,
          sizeBytes: downloaded.size,
        });
      }

      const mime = downloaded.mime || 'application/octet-stream';
      const text = mime.startsWith('text/') ? new TextDecoder().decode(downloaded.data) : undefined;
      return {
        mxc: normalized,
        mime,
        sizeBytes: downloaded.size,
        filename: mediaId,
        ...(text === undefined ? {} : { text }),
        contentBase64: Buffer.from(downloaded.data).toString('base64'),
        truncated: false,
      };
    },
  };
}
