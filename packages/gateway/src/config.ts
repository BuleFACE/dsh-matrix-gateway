/**
 * 网关配置。
 *
 * 所有值来自环境变量；缺关键项时 fail-closed 拒绝启动（不降级放行）。
 */
export interface GatewayConfig {
  readonly matrix: {
    readonly homeserverUrl: string;
    readonly serverName: string;
    readonly asToken: string;
    readonly hsToken: string;
    readonly senderLocalpart: string;
  };
  readonly http: { readonly host: string; readonly port: number };
  readonly bus: {
    readonly natsUrl: string;
    /** 四个共享点共用这一个前缀：publish、stream subjects、consumer filter、建流脚本。 */
    readonly eventPrefix: string;
    readonly orgId: string;
    readonly inboundTtlSeconds: number;
  };
  readonly platform: {
    readonly baseUrl: string;
    readonly internalToken: string;
    readonly c7Token: string;
    readonly c7OrgId: string;
  };
  readonly pg: { readonly url: string; readonly schema: string };
  readonly behavior: {
    readonly shortWindow: { readonly min: number; readonly mode: number; readonly max: number };
    readonly hardCap: { readonly min: number; readonly max: number };
    readonly maxPerBucket: number;
    readonly waitMedianMs: number;
    readonly waitSigma: number;
    readonly waitClampMinMs: number;
    readonly waitClampMaxMs: number;
  };
  readonly agents: readonly AgentSpec[];
}

export interface AgentSpec {
  readonly id: string;
  readonly localpart: string;
  readonly displayName: string;
  readonly avatar?: string;
  readonly preset: string;
  readonly rooms: readonly string[];
  readonly trigger: readonly ('mention' | 'dm')[];
  readonly concurrency: number;
}

/**
 * TODO(MG-02): 读环境变量 + agents.yaml，校验必填、校验 preset id 合法。
 * 注意：MATRIX_AS_TOKEN 等不得出现在日志里。
 */
export function loadConfig(_env: NodeJS.ProcessEnv): GatewayConfig {
  throw new Error('TODO(MG-02): loadConfig');
}
