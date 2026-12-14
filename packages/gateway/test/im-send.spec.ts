import { describe, expect, it, vi } from 'vitest';
import type { DmService } from '../src/dm-service.js';
import type { MediaTransport } from '../src/files.js';
import {
  createImSendService,
  IM_FILE_MAX_BYTES,
  IM_TEXT_MAX_CHARS,
  ImSendError,
  buildMessageContent,
  parseMxc,
  type ImSendService,
} from '../src/im-send.js';
import type { MatrixSender } from '../src/matrix.js';

interface Fixture {
  readonly service: ImSendService;
  readonly ensureDm: ReturnType<typeof vi.fn>;
  readonly sendContent: ReturnType<typeof vi.fn>;
  readonly media: {
    sizeOf: ReturnType<typeof vi.fn>;
    download: ReturnType<typeof vi.fn>;
    upload: ReturnType<typeof vi.fn>;
    sendFile: ReturnType<typeof vi.fn>;
    sendText: ReturnType<typeof vi.fn>;
  };
}

function makeFixture(overrides: { ensureFails?: Set<string>; sendFails?: Set<string> } = {}): Fixture {
  const ensureDm = vi.fn(async ({ agentId, targetMxid }: { agentId: string; targetMxid: string }) => {
    if (overrides.ensureFails?.has(targetMxid)) {
      throw Object.assign(new Error('TARGET_NOT_ALLOWED'), { code: 'TARGET_NOT_ALLOWED', status: 403 });
    }
    return { agentId, targetMxid, roomId: `!dm-${targetMxid.replace(/[^a-z0-9]/gi, '')}:hs`, created: false };
  });
  const sendContent = vi.fn(async ({ roomId }: { roomId: string }) => {
    if (overrides.sendFails?.has(roomId)) throw new Error('matrix 502 upstream down');
    return { eventId: `$ev-${roomId}` };
  });
  const media = {
    sizeOf: vi.fn(async () => 4),
    download: vi.fn(async () => ({ data: new TextEncoder().encode('hi!!'), mime: 'text/plain', size: 4 })),
    upload: vi.fn(async () => 'mxc://hs/uploaded'),
    sendFile: vi.fn(async () => undefined),
    sendText: vi.fn(async () => undefined),
  };
  const service = createImSendService({
    dm: { ensureDm } as unknown as Pick<DmService, 'ensureDm'>,
    sender: { sendContent } as unknown as Pick<MatrixSender, 'sendContent'>,
    media: media as unknown as MediaTransport,
    agents: [{ id: 'dsh-pilot', localpart: 'dsh-pilot' }],
    serverName: 'hs',
    maxChars: 4000,
    log: () => {},
  });
  return { service, ensureDm, sendContent, media };
}

async function codeOf(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ImSendError);
    return (err as ImSendError).code;
  }
  throw new Error('expected throw');
}

const CHART = {
  type: 'bar',
  title: '各部门本月工单量',
  unit: '单',
  labels: ['销售部', '研发部'],
  series: [{ name: '工单量', data: [500, 450] }],
};

describe('buildMessageContent：type → Matrix content', () => {
  it('text → m.text 原文', () => {
    expect(buildMessageContent('text', { text: '明天三点开会' })).toEqual({
      content: { msgtype: 'm.text', body: '明天三点开会' },
      bodyLength: 6,
    });
  });

  it(`text 超 ${IM_TEXT_MAX_CHARS} 字 → TEXT_TOO_LONG（其它 type 不受此限）`, () => {
    expect(() => buildMessageContent('text', { text: '一'.repeat(IM_TEXT_MAX_CHARS + 1) })).toThrowError(
      /exceeds/,
    );
    const longCode = buildMessageContent('code', { language: 'ts', code: 'x'.repeat(5000) });
    expect(String(longCode.content['body'])).toContain('x'.repeat(5000));
  });

  it('form → m.text 里的 ```lt-form 代码块，字段被规范化', () => {
    const built = buildMessageContent('form', {
      id: 'visit-approval-form',
      title: '来访人员审批登记',
      description: '请填写',
      fields: [
        { name: 'owner', label: '负责人', type: 'text', required: true },
        { name: 'dept', label: '部门', type: 'select', options: ['销售部', '研发部'] },
      ],
    });
    const body = String(built.content['body']);
    expect(built.content['msgtype']).toBe('m.text');
    expect(body.startsWith('```lt-form\n')).toBe(true);
    expect(body.endsWith('\n```')).toBe(true);
    const payload = JSON.parse(body.slice('```lt-form\n'.length, -'\n```'.length)) as Record<string, unknown>;
    expect(payload).toEqual({
      id: 'visit-approval-form',
      title: '来访人员审批登记',
      description: '请填写',
      fields: [
        { name: 'owner', label: '负责人', type: 'text', required: true },
        { name: 'dept', label: '部门', type: 'select', required: false, options: ['销售部', '研发部'] },
      ],
    });
  });

  it('form 校验：非法字段 type / select 缺 options / 空 fields 都 INVALID_INPUT', () => {
    expect(() =>
      buildMessageContent('form', { id: 'a', title: 'b', fields: [{ name: 'x', label: 'X', type: 'file' }] }),
    ).toThrowError(/text' or 'select/);
    expect(() =>
      buildMessageContent('form', { id: 'a', title: 'b', fields: [{ name: 'x', label: 'X', type: 'select' }] }),
    ).toThrowError(/options/);
    expect(() => buildMessageContent('form', { id: 'a', title: 'b', fields: [] })).toThrowError(/fields/);
  });

  it('chart → m.text 里的 ```lt-chart 代码块，labels/series 对齐', () => {
    const built = buildMessageContent('chart', CHART);
    const body = String(built.content['body']);
    expect(body.startsWith('```lt-chart\n')).toBe(true);
    const payload = JSON.parse(body.slice('```lt-chart\n'.length, -'\n```'.length)) as Record<string, unknown>;
    expect(payload).toEqual(CHART);
  });

  it('chart 校验：series 长度必须等于 labels 长度', () => {
    expect(() =>
      buildMessageContent('chart', { ...CHART, series: [{ name: 'x', data: [1] }] }),
    ).toThrowError(/labels.length/);
  });

  it('code → ```<language> 代码块；language 带反引号/换行直接拒', () => {
    const built = buildMessageContent('code', { language: 'ts', code: 'const a = 1;' });
    expect(built.content).toEqual({ msgtype: 'm.text', body: '```ts\nconst a = 1;\n```' });
    expect(() => buildMessageContent('code', { language: 'ts`\nx', code: 'y' })).toThrowError(/language/);
  });

  it('html → m.text + format + formatted_body，body 是纯文本回退', () => {
    const built = buildMessageContent('html', { html: '<b>你好</b><br>世界' });
    expect(built.content).toEqual({
      msgtype: 'm.text',
      body: '你好\n世界',
      format: 'org.matrix.custom.html',
      formatted_body: '<b>你好</b><br>世界',
    });
  });

  it('file → 按 mime 走 m.image / m.file，url 为 mxc://', () => {
    const image = buildMessageContent('file', {
      mxc: 'mxc://hs/img1',
      filename: 'a.png',
      mime: 'image/png',
      sizeBytes: 1234,
    });
    expect(image.content).toEqual({
      msgtype: 'm.image',
      body: 'a.png',
      filename: 'a.png',
      url: 'mxc://hs/img1',
      info: { mimetype: 'image/png', size: 1234 },
    });

    const file = buildMessageContent('file', { mxc: 'mxc://hs/doc1', mime: 'application/pdf' });
    expect(file.content).toMatchObject({ msgtype: 'm.file', body: 'doc1', url: 'mxc://hs/doc1' });
  });

  it('parseMxc：只认 mxc://server/mediaId；本地路径 / 裸 URL / 穿越一律拒', () => {
    expect(parseMxc('mxc://hs/abc')).toEqual({ server: 'hs', mediaId: 'abc' });
    for (const bad of ['/tmp/a.png', 'http://example.com/a.png', 'mxc://hs/', 'mxc://hs/../x', 'mxc://hs/%2e%2e/x', 'mxc://hs/a?x=1']) {
      expect(() => parseMxc(bad)).toThrowError();
    }
  });
});

describe('ImSendService.send：房间由网关管，入参无 roomId', () => {
  it('对 to 里每人都 ensureDm 一次，再各发 1 条（同一 content）', async () => {
    const f = makeFixture();
    const res = await f.service.send({
      agentId: 'dsh-pilot',
      to: ['@a:hs', '@b:hs', '@a:hs'],
      type: 'text',
      content: { text: 'hi' },
    });

    expect(res.items).toHaveLength(2);
    expect(res.items.every((item) => item.status === 'sent')).toBe(true);
    expect(f.ensureDm).toHaveBeenCalledTimes(2);
    expect(f.ensureDm).toHaveBeenCalledWith({ agentId: 'dsh-pilot', targetMxid: '@a:hs' });
    expect(f.ensureDm).toHaveBeenCalledWith({ agentId: 'dsh-pilot', targetMxid: '@b:hs' });
    expect(f.sendContent).toHaveBeenCalledTimes(2);
    for (const call of f.sendContent.mock.calls) {
      const input = call[0] as { roomId: string; content: Record<string, unknown>; sender: string };
      expect(input.roomId).toBeTypeOf('string');
      expect(input.content).toEqual({ msgtype: 'm.text', body: 'hi' });
      // 以 agent 自己的虚拟用户发出（不是请求里带的 sender）
      expect(input.sender).toBe('@dsh-pilot:hs');
    }
  });

  it('text 超长：一条都不发（全有或全无）', async () => {
    const f = makeFixture();
    const code = await codeOf(() =>
      f.service.send({
        agentId: 'dsh-pilot',
        to: ['@a:hs', '@b:hs'],
        type: 'text',
        content: { text: '一'.repeat(IM_TEXT_MAX_CHARS + 1) },
      }),
    );
    expect(code).toBe('TEXT_TOO_LONG');
    expect(f.ensureDm).not.toHaveBeenCalled();
    expect(f.sendContent).not.toHaveBeenCalled();
  });

  it('非 text 正文超过 body 上限 → CONTENT_TOO_LONG（不是 TEXT_TOO_LONG）', async () => {
    const service = createImSendService({
      dm: { ensureDm: vi.fn() } as unknown as Pick<DmService, 'ensureDm'>,
      sender: { sendContent: vi.fn() } as unknown as Pick<MatrixSender, 'sendContent'>,
      media: {} as MediaTransport,
      agents: [{ id: 'dsh-pilot', localpart: 'dsh-pilot' }],
      serverName: 'hs',
      maxChars: 30,
      log: () => {},
    });
    const code = await codeOf(() =>
      service.send({
        agentId: 'dsh-pilot',
        to: ['@a:hs'],
        type: 'code',
        content: { language: 'ts', code: 'x'.repeat(100) },
      }),
    );
    expect(code).toBe('CONTENT_TOO_LONG');
  });

  it('未知 agent → UNKNOWN_AGENT（不发消息）', async () => {
    const f = makeFixture();
    const code = await codeOf(() =>
      f.service.send({ agentId: 'nope', to: ['@a:hs'], type: 'text', content: { text: 'hi' } }),
    );
    expect(code).toBe('UNKNOWN_AGENT');
    expect(f.sendContent).not.toHaveBeenCalled();
  });

  it('单点失败不回滚：一个人失败另一个照发，失败带 code', async () => {
    const f = makeFixture({ ensureFails: new Set(['@blocked:hs']) });
    const res = await f.service.send({
      agentId: 'dsh-pilot',
      to: ['@ok:hs', '@blocked:hs'],
      type: 'text',
      content: { text: 'hi' },
    });
    expect(res.items).toEqual([
      {
        targetMxid: '@ok:hs',
        status: 'sent',
        roomId: '!dm-okhs:hs',
        eventId: '$ev-!dm-okhs:hs',
        created: false,
      },
      { targetMxid: '@blocked:hs', status: 'failed', code: 'TARGET_NOT_ALLOWED', message: 'TARGET_NOT_ALLOWED' },
    ]);
  });

  it('全员失败且同一原因 → 原始错误码透出（不是笼统 SEND_FAILED）', async () => {
    const f = makeFixture({ ensureFails: new Set(['@a:hs']) });
    const code = await codeOf(() =>
      f.service.send({ agentId: 'dsh-pilot', to: ['@a:hs'], type: 'text', content: { text: 'hi' } }),
    );
    expect(code).toBe('TARGET_NOT_ALLOWED');
  });

  it('全员失败但原因不同 → SEND_FAILED 502', async () => {
    const f = makeFixture({ ensureFails: new Set(['@blocked:hs']), sendFails: new Set(['!dm-okhs:hs']) });
    const code = await codeOf(() =>
      f.service.send({
        agentId: 'dsh-pilot',
        to: ['@ok:hs', '@blocked:hs'],
        type: 'text',
        content: { text: 'hi' },
      }),
    );
    expect(code).toBe('SEND_FAILED');
  });
});

describe('ImSendService 媒体：上传/下载（1 MiB 上限，入参是内容不是路径）', () => {
  it('upload 成功回 mxc + sizeBytes', async () => {
    const f = makeFixture();
    const res = await f.service.upload({
      agentId: 'dsh-pilot',
      filename: 'a.txt',
      mime: 'text/plain',
      data: new TextEncoder().encode('abc'),
    });
    expect(res).toEqual({ mxc: 'mxc://hs/uploaded', sizeBytes: 3, mime: 'text/plain', filename: 'a.txt' });
    expect(f.media.upload).toHaveBeenCalledTimes(1);
  });

  it(`upload 超 1 MiB → TOO_LARGE，且不打上游`, async () => {
    const f = makeFixture();
    const code = await codeOf(() =>
      f.service.upload({
        agentId: 'dsh-pilot',
        filename: 'big.bin',
        mime: 'application/octet-stream',
        data: new Uint8Array(IM_FILE_MAX_BYTES + 1),
      }),
    );
    expect(code).toBe('TOO_LARGE');
    expect(f.media.upload).not.toHaveBeenCalled();
  });

  it('upload 空内容 → INVALID_INPUT', async () => {
    const f = makeFixture();
    const code = await codeOf(() =>
      f.service.upload({ agentId: 'dsh-pilot', filename: 'a.txt', mime: 'text/plain', data: new Uint8Array(0) }),
    );
    expect(code).toBe('INVALID_INPUT');
  });

  it('download text/* → 回正文 + base64，truncated=false', async () => {
    const f = makeFixture();
    const res = await f.service.download({ agentId: 'dsh-pilot', mxc: 'mxc://hs/abc' });
    expect(res).toMatchObject({
      mxc: 'mxc://hs/abc',
      mime: 'text/plain',
      sizeBytes: 4,
      text: 'hi!!',
      truncated: false,
    });
    expect(f.media.download).toHaveBeenCalledWith('mxc://hs/abc', IM_FILE_MAX_BYTES);
  });

  it('download 非 text/* 不带 text 字段，只给 base64', async () => {
    const f = makeFixture();
    f.media.download.mockResolvedValueOnce({
      data: new Uint8Array([1, 2, 3]),
      mime: 'image/png',
      size: 3,
    });
    const res = await f.service.download({ agentId: 'dsh-pilot', mxc: 'mxc://hs/img' });
    expect(res.text).toBeUndefined();
    expect(res.contentBase64).toBe(Buffer.from([1, 2, 3]).toString('base64'));
  });

  it('download 声明大小超上限 → TOO_LARGE 且不下载', async () => {
    const f = makeFixture();
    f.media.sizeOf.mockResolvedValueOnce(IM_FILE_MAX_BYTES + 1);
    const code = await codeOf(() => f.service.download({ agentId: 'dsh-pilot', mxc: 'mxc://hs/big' }));
    expect(code).toBe('TOO_LARGE');
    expect(f.media.download).not.toHaveBeenCalled();
  });

  it('download 非法 mxc → MXC_INVALID，零上游请求', async () => {
    const f = makeFixture();
    for (const mxc of ['http://example.com/a', 'mxc://hs/%2e%2e/x', '/tmp/a']) {
      const code = await codeOf(() => f.service.download({ agentId: 'dsh-pilot', mxc }));
      expect(code).toBe('MXC_INVALID');
    }
    expect(f.media.sizeOf).not.toHaveBeenCalled();
    expect(f.media.download).not.toHaveBeenCalled();
  });

  it('download 上游 404 → MEDIA_NOT_FOUND', async () => {
    const f = makeFixture();
    f.media.download.mockRejectedValueOnce(new Error('media 404 not found'));
    const code = await codeOf(() => f.service.download({ agentId: 'dsh-pilot', mxc: 'mxc://hs/gone' }));
    expect(code).toBe('MEDIA_NOT_FOUND');
  });
});
