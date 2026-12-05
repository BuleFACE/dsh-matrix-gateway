import { createCryptoRng } from '@dsh-matrix/behavior';
import { GatewayApp } from './app.js';
import type { InboundEnvelope } from './bus.js';
import { describeConfig, loadConfig, type GatewayConfig } from './config.js';
import { createAppServiceServer } from './http.js';
import { createNatsPublisher } from './nats.js';
import { PlatformClient } from './platform.js';
import { createPgStore } from './store.js';

export type { GatewayConfig, AgentSpec } from './config.js';
export { loadConfig, describeConfig, loadConfig as default } from './config.js';
export type { TriggerInput, TriggerDecision } from './trigger.js';
export { evaluateTrigger, buildSessionKey } from './trigger.js';
export type { InboundEnvelope } from './bus.js';
export { inboundSubject, buildInboundEnvelope, publishHeaders } from './bus.js';
export type { AgUiEvent, AgUiEventType, C7ClientOptions } from './outbound.js';
export { C7Stream, RunAggregator } from './outbound.js';
export type { MatrixEvent, MatrixTransaction } from './http.js';
export { createAppServiceServer } from './http.js';
export type { SessionRow, Store } from './store.js';
export { createMemoryStore, createPgStore, sessionMapKey } from './store.js';
export { PlatformClient, SessionBusyError } from './platform.js';
export { ensureUser, joinRoom } from './identity.js';
export { createNatsPublisher } from './nats.js';
export { MatrixSender, type MatrixSenderOptions, type SendMessageInput, type ReactInput } from './matrix.js';
export {
  OutboundPipeline,
  splitLongSegments,
  MESSAGE_LIMIT,
  type OutboundPipelineDeps,
  type OutboundTarget,
  type DeliverResult,
} from './outbound-pipeline.js';
export { GatewayApp } from './app.js';

export interface Bootstrapped {
  readonly config: GatewayConfig;
  readonly app: GatewayApp;
  readonly close: () => Promise<void>;
}

/** 装配整条入站链路并开始监听。 */
export async function bootstrap(env: NodeJS.ProcessEnv = process.env): Promise<Bootstrapped> {
  const config = loadConfig(env);
  console.log('[gateway] 启动', JSON.stringify(describeConfig(config)));

  const store = await createPgStore(config.pg.url, config.pg.schema);
  const publisher = await createNatsPublisher(config.bus.natsUrl, { name: 'matrix-gateway' });
  const platform = new PlatformClient({
    baseUrl: config.platform.baseUrl,
    internalToken: config.platform.internalToken,
  });

  const app = new GatewayApp({
    config,
    store,
    publisher,
    platform,
    rng: createCryptoRng(),
    log: (msg, meta) => console.log(`[gateway] ${msg}`, meta ? JSON.stringify(meta) : ''),
  });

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
      await app.close();
      await publisher.close();
      await store.close();
    },
  };
}

export type { InboundEnvelope as InboundEnvelopeType };
