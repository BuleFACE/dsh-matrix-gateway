import { createCryptoRng } from '@dsh-matrix/behavior';
import { createServer } from 'node:http';
import { GatewayApp, createMatrixSenderProfile } from './app.js';
import type { InboundEnvelope } from './bus.js';
import { describeConfig, loadConfig, type GatewayConfig } from './config.js';
import { createDmMatrixLookup, createDmRoomPrimitives } from './dm-room.js';
import {
  createDmService,
  type DmAgentSpecLike,
  type DmService,
  type DmServiceDeps,
} from './dm-service.js';
import { createAppServiceServer } from './http.js';
import { createMatrixMediaTransport } from './files.js';
import { createImSendService, type ImSendService } from './im-send.js';
import { createInternalServer } from './internal-http.js';
import { ensureConfiguredIdentities } from './identity.js';
import { MatrixSender } from './matrix.js';
import { Metrics } from './metrics.js';
import { createNatsPublisher } from './nats.js';
import { createNotifyService, type NotifyService } from './notify-service.js';
import { createOutreachBatchService, type OutreachBatchService } from './outreach-batch.js';
import { PlatformClient } from './platform.js';
import { createMatrixRoomDirectory } from './room.js';
import { createPgStore } from './store.js';

export type { GatewayConfig, AgentSpec } from './config.js';
export { loadConfig, describeConfig, loadConfig as default } from './config.js';
export type { TriggerInput, TriggerDecision } from './trigger.js';
export { evaluateTrigger, buildSessionKey } from './trigger.js';
export type { InboundEnvelope, InboundReplyContext, Publisher } from './bus.js';
export { inboundSubject, buildInboundEnvelope, publishHeaders } from './bus.js';
export type { AgUiEvent, AgUiEventType, C7ClientOptions } from './outbound.js';
export { C7Stream, normalizeEvent, RunAggregator } from './outbound.js';
export type { MatrixEvent, MatrixTransaction } from './http.js';
export { createAppServiceServer } from './http.js';
export type { SessionRow, Store, NotifyTaskRow, NotifyTaskKind, NotifyTaskStatus, CreateNotifyTaskInput } from './store.js';
export { createMemoryStore, createPgStore, sessionMapKey } from './store.js';
export { PlatformClient, SessionBusyError } from './platform.js';
export { createMatrixRoomDirectory, type RoomDirectory, type RoomFacts } from './room.js';
export { ensureConfiguredIdentities, ensureUser, joinRoom } from './identity.js';
export { createNatsPublisher } from './nats.js';
export { Metrics, type LabelValues } from './metrics.js';
export { MatrixSender, type MatrixSenderOptions, type SendMessageInput, type ReactInput } from './matrix.js';
export {
  createInternalServer,
  isInternalApiError,
  type InternalApiError,
  type InternalHandlers,
} from './internal-http.js';
export {
  createDmService,
  parseDmAllowlist,
  DmError,
  type DmServiceDeps,
  type DmService,
} from './dm-service.js';
export {
  createNotifyService,
  NotifyError,
  truncateCodePoints,
  NOTIFY_MAX_TARGETS,
  NOTIFY_DEFAULT_TTL_HOURS,
  NOTIFY_MAX_TTL_HOURS,
  NOTIFY_REPLY_TEXT_LIMIT,
  type NotifyService,
  type NotifyServiceDeps,
  type NotifyBatchInput,
  type NotifyBatchResult,
  type NotifyStatusResult,
} from './notify-service.js';
export { createDmRoomPrimitives, createDmMatrixLookup, type DmRoomPrimitives, type DmMatrixLookupOptions } from './dm-room.js';
export {
  createOutreachBatchService,
  newOutreachBatchId,
  type OutreachBatchService,
  type OutreachBatchDeps,
  type OutreachRecordInput,
} from './outreach-batch.js';
export type { TurnOptions } from './platform.js';
export { AS_LOCALPART, assertAsLocalpart, resolveSenderMxid } from './mxid.js';
export {
  OutboundPipeline,
  splitLongSegments,
  stableTxnId,
  MESSAGE_LIMIT,
  type DeliverOptions,
  type OutboundPipelineDeps,
  type OutboundTarget,
  type DeliverResult,
} from './outbound-pipeline.js';
export {
  C7FatalError,
  OutboundReconciler,
  createC7DeltaSource,
  parseDeltaPage,
  type C7DeltaPage,
  type C7DeltaSource,
  type C7DeltaSourceOptions,
  type C7Tail,
  type CatchUpResult,
  type OutboundReconcilerDeps,
  type ReconcileHandler,
  type ReconcilePage,
} from './reconcile.js';
export { GatewayApp, createMatrixSenderProfile, type SenderProfileDirectory } from './app.js';
export {
  FILE_THRESHOLD_BYTES,
  FileDeliverer,
  FileTooLargeError,
  attachmentHint,
  composeTurnText,
  createMatrixMediaTransport,
  formatBytes,
  parseMatrixAttachments,
  type DeliverableFile,
  type FileDelivery,
  type FileTarget,
  type MediaTransport,
} from './files.js';

/** DM 链路装配入参：bootstrap 与用例走同一条装配路径，避免「实现改了、装配没接」。 */
export interface DmAssemblyOptions {
  readonly store: DmServiceDeps['store'];
  readonly matrix: {
    readonly homeserverUrl: string;
    readonly asToken: string;
    readonly serverName: string;
    readonly senderLocalpart: string;
  };
  readonly allowlist: readonly string[];
  readonly agents: readonly DmAgentSpecLike[];
  readonly maxChars?: number;
  readonly newTraceId?: () => string;
  readonly log?: (msg: string, meta?: Record<string, unknown>) => void;
  /** 仅测试注入；生产走全局 fetch。 */
  readonly fetch?: typeof fetch;
}

export interface DmAssembly {
  /** 实际交给 `createDmService` 的依赖；用例据此断言 `lookup` 已接线。 */
  readonly deps: DmServiceDeps;
  readonly service: DmService;
}

/**
 * 生产 DM 装配：真房间原语 + Matrix 求证器 + 发送器一起交给 `createDmService`。
 *
 * `lookup` 必须在这里接线：缺了它，`dm_rooms` 缓存未命中时 dm-service 只能新建房间，
 * 「用户在 Element 里自建私聊 → 网关另起一间」会在生产复现（issue #73）。
 * 用用例断言 `createDmService` 的依赖而不是自己拼对象，正是为了让这种断点在 CI 红。
 */
export function createDmAssembly(options: DmAssemblyOptions): DmAssembly {
  const { homeserverUrl, asToken, serverName, senderLocalpart } = options.matrix;
  const rooms = createDmRoomPrimitives({
    homeserverUrl,
    asToken,
    serverName,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.log ? { log: options.log } : {}),
  });
  const lookup = createDmMatrixLookup({
    homeserverUrl,
    asToken,
    serverName,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.log ? { log: options.log } : {}),
  });
  const sender = new MatrixSender({ baseUrl: homeserverUrl, asToken, serverName, senderLocalpart });

  const deps: DmServiceDeps = {
    store: options.store,
    rooms,
    sender,
    lookup,
    allowlist: options.allowlist,
    serverName,
    agents: options.agents,
    ...(options.maxChars !== undefined ? { maxChars: options.maxChars } : {}),
    ...(options.newTraceId ? { newTraceId: options.newTraceId } : {}),
    ...(options.log ? { log: options.log } : {}),
  };
  return { deps, service: createDmService(deps) };
}

export interface Bootstrapped {
  readonly config: GatewayConfig;
  readonly app: GatewayApp;
  readonly close: () => Promise<void>;
}

/** 装配整条入站链路并开始监听。 */
export async function bootstrap(env: NodeJS.ProcessEnv = process.env): Promise<Bootstrapped> {
  const config = loadConfig(env);
  const log = (msg: string, meta?: Record<string, unknown>): void =>
    console.log(`[gateway] ${msg}`, meta ? JSON.stringify(meta) : '');
  log('启动', describeConfig(config));

  const store = await createPgStore(config.pg.url, config.pg.schema);
  try {
    // 启动即把 GW_AGENTS 的虚拟用户补齐；任一失败直接拒绝启动，避免带病接流量。
    await ensureConfiguredIdentities(
      {
        homeserverUrl: config.matrix.homeserverUrl,
        asToken: config.matrix.asToken,
        serverName: config.matrix.serverName,
      },
      config.agents,
      store,
      log,
    );
  } catch (err) {
    await store.close();
    throw err;
  }

  const publisher = await createNatsPublisher(config.bus.natsUrl, { name: 'matrix-gateway' });
  const platform = new PlatformClient({
    baseUrl: config.platform.baseUrl,
    internalToken: config.platform.internalToken,
  });
  const metrics = new Metrics();
  const roomDirectory = createMatrixRoomDirectory({
    baseUrl: config.matrix.homeserverUrl,
    asToken: config.matrix.asToken,
    log,
  });
  // B37.5-G09：显示名查询（进程内缓存）。不在这里接线，信封就永远没有 senderDisplayName。
  const senderProfiles = createMatrixSenderProfile({
    baseUrl: config.matrix.homeserverUrl,
    asToken: config.matrix.asToken,
    log,
  });

  // 内部端口与通知服务只在显式配置 GW_INTERNAL_TOKEN 时创建；不启用时链路保持旧行为。
  let dm: DmService | undefined;
  let notifyService: NotifyService | undefined;
  let imSend: ImSendService | undefined;
  let outreach: OutreachBatchService | undefined;
  if (config.internal.token !== undefined) {
    dm = createDmAssembly({
      store,
      matrix: {
        homeserverUrl: config.matrix.homeserverUrl,
        asToken: config.matrix.asToken,
        serverName: config.matrix.serverName,
        senderLocalpart: config.matrix.senderLocalpart,
      },
      allowlist: config.internal.allowlist,
      agents: config.agents,
      maxChars: config.internal.dmMaxChars,
      log,
    }).service;
    notifyService = createNotifyService({
      store,
      dm,
      agents: config.agents,
      maxChars: config.internal.dmMaxChars,
      log,
    });
    // B40-G08：im_send 的出站 batch 与回执认领（与 notify 共用 notify_task，kind 区分）。
    outreach = createOutreachBatchService({ store, log });
    // B40-G06：富消息发送 + 媒体收发。房间仍由 dm.ensureDm 解析（入参无 roomId）；
    // 媒体复用 files.ts 已导出的 transport（10MB 阈值与附件解析不改）。
    imSend = createImSendService({
      dm,
      sender: new MatrixSender({
        baseUrl: config.matrix.homeserverUrl,
        asToken: config.matrix.asToken,
        serverName: config.matrix.serverName,
        senderLocalpart: config.matrix.senderLocalpart,
      }),
      media: createMatrixMediaTransport({
        baseUrl: config.matrix.homeserverUrl,
        asToken: config.matrix.asToken,
        serverName: config.matrix.serverName,
        senderLocalpart: config.matrix.senderLocalpart,
      }),
      agents: config.agents,
      serverName: config.matrix.serverName,
      maxChars: config.internal.dmMaxChars,
      outreach,
      store,
      log,
    });
  }

  const app = new GatewayApp({
    config,
    store,
    publisher,
    platform,
    roomDirectory,
    senderProfiles,
    rng: createCryptoRng(),
    log,
    metrics,
    ...(notifyService ? { notify: notifyService } : {}),
    ...(outreach ? { outreach } : {}),
  });

  // /metrics 单独一个端口，不污染 AS 事务入口
  const metricsServer = createServer((req, res) => {
    if (req.url === '/metrics') {
      res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' });
      res.end(metrics.render());
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const metricsPort = Number(env['GW_METRICS_PORT'] ?? 9001);
  await new Promise<void>((resolve) => metricsServer.listen(metricsPort, '0.0.0.0', () => resolve()));
  console.log(`[gateway] 指标监听 :${metricsPort}/metrics`);

  // 内部 DM 端口：仅在显式配置 GW_INTERNAL_TOKEN 时启用；未设置 fail-closed 不监听。
  let internal: ReturnType<typeof createInternalServer> | undefined;
  if (config.internal.token !== undefined) {
    const internalDm = dm;
    const internalNotify = notifyService;
    const internalSend = imSend;
    if (!internalDm || !internalNotify || !internalSend) throw new Error('内部服务未初始化');
    internal = createInternalServer({
      host: config.http.host,
      port: config.internal.port,
      token: config.internal.token,
      handlers: {
        ensureDm: (input) => internalDm.ensureDm(input),
        sendMessage: (input) => internalDm.sendMessage(input),
        notifyBatch: (input) => internalNotify.notifyBatch(input),
        getNotifyStatus: (input) => internalNotify.getStatus(input),
        sendRich: (input) => internalSend.send(input),
        mediaUpload: (input) => internalSend.upload(input),
        mediaDownload: (input) => internalSend.download(input),
      },
      log,
    });
    try {
      await new Promise<void>((resolve, reject) => {
        internal!.server.once('error', reject);
        internal!.server.listen(config.internal.port, config.http.host, () => resolve());
      });
    } catch (err) {
      await internal.close().catch(() => undefined);
      throw err;
    }
    console.log(`[gateway] 内部端口监听 :${config.internal.port}`);
  } else {
    console.log('[gateway] 内部端口未启用（缺 GW_INTERNAL_TOKEN）');
  }

  const server = createAppServiceServer({
    host: config.http.host,
    port: config.http.port,
    hsToken: config.matrix.hsToken,
    onTransaction: (txnId, events) => app.handleTransaction(txnId, events),
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.http.port, config.http.host, () => resolve());
  });
  console.log(`[gateway] 事务入口监听 ${config.http.host}:${config.http.port}`);

  return {
    config,
    app,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (internal) await internal.close();
      await new Promise<void>((resolve) => metricsServer.close(() => resolve()));
      await app.close();
      await publisher.close();
      await store.close();
    },
  };
}

export type { InboundEnvelope as InboundEnvelopeType };

export {
  C7SessionMissingError,
  createC7SnapshotClient,
  type C7Snapshot,
  type C7SnapshotClient,
  type C7SnapshotClientOptions,
} from './c7-snapshot.js';
export { C7RunSplitter, type C7RunDone, type SplitterCtx } from './c7-runs.js';
