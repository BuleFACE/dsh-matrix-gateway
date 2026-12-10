import { createCryptoRng } from '@dsh-matrix/behavior';
import { createServer } from 'node:http';
import { GatewayApp } from './app.js';
import type { InboundEnvelope } from './bus.js';
import { describeConfig, loadConfig, type GatewayConfig } from './config.js';
import { createDmRoomPrimitives } from './dm-room.js';
import { createDmService, type DmService } from './dm-service.js';
import { createAppServiceServer } from './http.js';
import { createInternalServer } from './internal-http.js';
import { ensureConfiguredIdentities } from './identity.js';
import { MatrixSender } from './matrix.js';
import { Metrics } from './metrics.js';
import { createNatsPublisher } from './nats.js';
import { createNotifyService, type NotifyService } from './notify-service.js';
import { PlatformClient } from './platform.js';
import { createMatrixRoomDirectory } from './room.js';
import { createPgStore } from './store.js';

export type { GatewayConfig, AgentSpec } from './config.js';
export { loadConfig, describeConfig, loadConfig as default } from './config.js';
export type { TriggerInput, TriggerDecision } from './trigger.js';
export { evaluateTrigger, buildSessionKey } from './trigger.js';
export type { InboundEnvelope, Publisher } from './bus.js';
export { inboundSubject, buildInboundEnvelope, publishHeaders } from './bus.js';
export type { AgUiEvent, AgUiEventType, C7ClientOptions } from './outbound.js';
export { C7Stream, normalizeEvent, RunAggregator } from './outbound.js';
export type { MatrixEvent, MatrixTransaction } from './http.js';
export { createAppServiceServer } from './http.js';
export type { SessionRow, Store, NotifyTaskRow, NotifyTaskStatus, CreateNotifyTaskInput } from './store.js';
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
export { createDmRoomPrimitives, type DmRoomPrimitives } from './dm-room.js';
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
export { GatewayApp } from './app.js';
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

  // 内部端口与通知服务只在显式配置 GW_INTERNAL_TOKEN 时创建；不启用时链路保持旧行为。
  let dm: DmService | undefined;
  let notifyService: NotifyService | undefined;
  if (config.internal.token !== undefined) {
    const rooms = createDmRoomPrimitives({
      homeserverUrl: config.matrix.homeserverUrl,
      asToken: config.matrix.asToken,
      serverName: config.matrix.serverName,
      log,
    });
    const sender = new MatrixSender({
      baseUrl: config.matrix.homeserverUrl,
      asToken: config.matrix.asToken,
      serverName: config.matrix.serverName,
      senderLocalpart: config.matrix.senderLocalpart,
    });
    dm = createDmService({
      store,
      rooms,
      sender,
      allowlist: config.internal.allowlist,
      serverName: config.matrix.serverName,
      agents: config.agents,
      maxChars: config.internal.dmMaxChars,
      log,
    });
    notifyService = createNotifyService({
      store,
      dm,
      agents: config.agents,
      maxChars: config.internal.dmMaxChars,
      log,
    });
  }

  const app = new GatewayApp({
    config,
    store,
    publisher,
    platform,
    roomDirectory,
    rng: createCryptoRng(),
    log,
    metrics,
    ...(notifyService ? { notify: notifyService } : {}),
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
    if (!internalDm || !internalNotify) throw new Error('内部服务未初始化');
    internal = createInternalServer({
      host: config.http.host,
      port: config.internal.port,
      token: config.internal.token,
      handlers: {
        ensureDm: (input) => internalDm.ensureDm(input),
        sendMessage: (input) => internalDm.sendMessage(input),
        notifyBatch: (input) => internalNotify.notifyBatch(input),
        getNotifyStatus: (input) => internalNotify.getStatus(input),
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
