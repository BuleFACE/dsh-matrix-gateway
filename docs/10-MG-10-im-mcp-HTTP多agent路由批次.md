# MG-10 · im-mcp 单进程 Streamable HTTP + 按路径区分 agent

> 2026-12-10 开工，分支 `batch/mg-10`（基线 `batch/mg-09@65b572a`），PR 指 `batch/mg-09`。
> 批负责人只做拆单、派单、评审、合并、验收；issue 负责人只改自己文件范围，且**不执行任何 git 命令**（统一由批负责人提交）。
> 本文件是**冻结契约**：接口形状、错误码、环境变量、模块导出以本文为准；实现与本文冲突时先改本文再改码。

## 1. 目标与边界

MG-09 把主动消息壳做成「单实例 stdio、进程级 `AGENT_ID`、一 agent 一进程」。MG-10 把它改成**单进程承载多个 agent**：

- 传输：官方 `@modelcontextprotocol/sdk` 的 `StreamableHTTPServerTransport`，`node:http` 承载，进程只开一个 HTTP 端口（默认 9003）；
- 路由：`POST|GET|DELETE /mcp/:agentId` + `GET /healthz`；
- **agentId 只从 URL 路径取**，一个进程服务多个 agent，不要求一 agent 一容器；
- 会话与身份绑定：`Mcp-Session-Id` 一旦创建即与 path 里的 `agentId` 绑定，跨 path 复用一律拒绝；
- 回连网关沿用 MG-09 现成内部接口（`POST /internal/im/dm/ensure`、`POST /internal/im/messages`），**网关 DM 逻辑一行不改**。

### 本批明确不做（硬边界）

| 不做 | 原因 |
|---|---|
| per-agent token / per-agent 端口 / per-agent 容器 | 用户本轮只拍最小口径；残余风险写进 §7 |
| DSH agent preset 接线、`dsh-sdk-app` profile 渲染 | 属 B32/后续批次 |
| per-agent allowlist（每 agent 一套 `IM_DM_ALLOWLIST`） | 网关仍只有全局 `IM_DM_ALLOWLIST` |
| 生产动态 DM ACL（`identity_map` 判定） | MG-09 遗留项 |
| 镜像构建与推送 | PR 阶段不构建；批次收口后由 Main 构建 |
| 改 PR #65 / 合并 `batch/mg-09` | 基线只读 |
| 改入站链路（AS 事务 → NATS → im-bridge → platform）、`OUTBOUND_MODE`、触发判定 | 与本批无关 |
| stdio 入口下线 | `src/main.ts` 原样保留给单测与回退，不纳入部署 |

## 2. 安全红线（逐条可核查）

| # | 红线 | 落实点 |
|---|---|---|
| H1 | agent 身份只能来自 URL 路径，绝不来自工具参数 | 工具参数继续拒绝 `agent_id`/`agentId`/`sender`/`senderMxid`（多传忽略并 warn）；网关侧只按 `agentId` 查 `GW_AGENTS` |
| H2 | 会话与身份强绑定 | session 表记录 `sessionId → agentId`；跨 path 复用 → `404 SESSION_AGENT_MISMATCH`，且**不把请求交给该 agent 的 transport** |
| H3 | 未知 agent 不可用 | agentId 不在 `IM_MCP_AGENTS` → `404 AGENT_NOT_FOUND`，不建会话、不打网关 |
| H4 | 本包不持 AS 凭据、不直连 Synapse | 只依赖 `GW_INTERNAL_URL` + `GW_INTERNAL_TOKEN`；代码里不出现 `/_matrix/` |
| H5 | 端口最小暴露 | 容器内监听 `0.0.0.0:9003`，compose 只发布 `127.0.0.1:9003:9003`；该服务**只挂 `dsh-net`、不挂 `matrix-net`、不给 AS token** |
| H6 | 输入有上限 | JSON body 上限 64 KiB（`IM_MCP_MAX_BODY_BYTES`），超限 413；`text` 上限沿用 `IM_MCP_MAX_CHARS`（默认 4000） |
| H7 | 不做通用代理 | 只三条 `/mcp/:agentId` 路由 + `/healthz`，其余 404；不做任意路径转发 |
| H8 | 结果不变形 | 工具返回仍是 `content:[{type:'text',text:<JSON>}], isError`，网关错误码原样透传 |

## 3. 冻结契约

### 3.1 HTTP 路由表

| 方法 | 路径 | 说明 | 成功 |
|---|---|---|---|
| POST | `/mcp/:agentId` | JSON-RPC（`initialize` 或带 `Mcp-Session-Id` 的后续请求） | 200，`enableJsonResponse=false` 时为 SSE 流；`initialize` 成功时响应头带 `Mcp-Session-Id` |
| GET | `/mcp/:agentId` | 打开该会话的 SSE 下行流（必须带 `Mcp-Session-Id`） | 200，`Content-Type: text/event-stream` |
| DELETE | `/mcp/:agentId` | 终止会话（必须带 `Mcp-Session-Id`） | 200，空体；会话从表中移除 |
| GET | `/healthz` | 存活探针 | 200 `{"ok":true,"service":"im-mcp","agents":[...],"sessions":<n>}` |

请求头约定（沿用 MCP 规范，由 SDK transport 强校验）：

- POST 必须 `Content-Type: application/json` 且 `Accept` 同时包含 `application/json` 与 `text/event-stream`，否则 415 / 406；
- 后续请求（POST/GET/DELETE）必须带 `Mcp-Session-Id`。

### 3.2 状态码与错误码

错误体一律 `{"error":{"code":"<CODE>","message":"<msg>"}}`（本包自身拒绝）；协议层/传输层错误由 SDK 回标准 JSON-RPC error，不改造。

| 状态 | code | 触发 |
|---|---|---|
| 400 | `SESSION_REQUIRED` | 无 `Mcp-Session-Id` 且 body 不是单个 `initialize` 请求 |
| 400 | `INVALID_INPUT` | body 不是合法 JSON 对象 / 缺 `method` |
| 404 | `AGENT_NOT_FOUND` | `:agentId` 不在 `IM_MCP_AGENTS` |
| 404 | `SESSION_NOT_FOUND` | 带了 `Mcp-Session-Id` 但会话表里没有（含已 DELETE） |
| 404 | `SESSION_AGENT_MISMATCH` | 会话存在但绑定的 agentId ≠ 路径 agentId |
| 404 | `NOT_FOUND` | 其它路径 |
| 405 | `METHOD_NOT_ALLOWED` | `/mcp/:agentId` 上用 POST/GET/DELETE 以外的方法（响应带 `Allow`） |
| 413 | `PAYLOAD_TOO_LARGE` | body 超过 `IM_MCP_MAX_BODY_BYTES` |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | POST 的 `Content-Type` 不是 `application/json` |
| 406 | `NOT_ACCEPTABLE` | POST 的 `Accept` 不同时含 `application/json` 与 `text/event-stream` |

### 3.3 环境变量

| 变量 | 必填 | 默认 | 说明 |
|---|---|---|---|
| `GW_INTERNAL_TOKEN` | 是 | — | 缺失 stderr 报错、退出码 2 |
| `GW_INTERNAL_URL` | 否 | `http://matrix-gateway:9002` | 网关内部端口 |
| `IM_MCP_AGENTS` | 否 | `dsh-pilot` | 逗号分隔允许的 agentId 白名单（大小写敏感、逐项 trim、去空项） |
| `IM_MCP_MAX_CHARS` | 否 | `4000` | 单条文本上限 |
| `IM_MCP_MAX_BODY_BYTES` | 否 | `65536` | JSON body 上限 |
| `IM_MCP_HOST` | 否 | `0.0.0.0` | 容器内监听地址 |
| `IM_MCP_PORT` | 否 | `9003` | 监听端口（`0` = 随机，测试用） |

`AGENT_ID` 在 HTTP 形态下**不再读取**（仅 stdio 入口 `main.ts` 仍用）。

### 3.4 模块与导出（文件所有权即接口边界）

```ts
// packages/im-mcp/src/mcp.ts —— 传输无关核（既有能力，本批只加导出，不改行为）
export const TOOL_DEFS: readonly { name: string; description: string; inputSchema: Record<string, unknown> }[];
export interface ToolCallResult { content: Array<{ type: 'text'; text: string }>; isError: boolean }
export function invokeTool(params: unknown, opts: McpServerOptions): Promise<ToolCallResult>;
export async function runServer(opts, input, output): Promise<void>;   // stdio 入口，行为不变

// packages/im-mcp/src/http-server.ts —— 本批新增，HTTP 传输与会话绑定
export interface ImMcpHttpOptions {
  readonly agents: readonly string[];                       // 允许的 agentId（空数组 = 全部拒绝）
  readonly maxChars: number;
  readonly maxBodyBytes?: number;                           // 默认 65536
  readonly gatewayFor: (agentId: string) => GatewayPort;     // 每 agent 一个端口实例（生产侧缓存）
  readonly jsonResponse?: boolean;                          // 默认 false（POST 走 SSE）
  readonly host?: string;                                   // 默认 '0.0.0.0'
  readonly port?: number;                                   // 默认 9003；0 = 随机
  readonly log?: (msg: string, meta?: Record<string, unknown>) => void;
  readonly sessionIdFactory?: () => string;                 // 默认 randomUUID（测试可注入）
}
export interface ImMcpHttpServer {
  readonly server: import('node:http').Server;
  readonly port: number;                                    // listen() 之后的实际端口
  readonly sessions: ReadonlyMap<string, { readonly agentId: string }>;  // 只读诊断视图
  listen(): Promise<void>;
  close(): Promise<void>;                                   // 幂等：关全部 transport/server 再关 HTTP
}
export function createImMcpHttpServer(opts: ImMcpHttpOptions): ImMcpHttpServer;

// packages/im-mcp/src/http.ts —— 进程入口（读环境变量 → create → listen → SIGTERM/SIGINT 优雅关）
// packages/im-mcp/src/index.ts —— 追加导出 http-server 的公开符号
```

### 3.5 会话与连接生命周期

- 每个会话一个 `McpServer` + 一个 `StreamableHTTPServerTransport`（`sessionIdGenerator` 用 `sessionIdFactory`）；
- 会话表 `Map<sessionId, { agentId, server, transport }>`；`onsessioninitialized` 落表，`DELETE` 与 `onsessionclosed` 清表并关该会话的 server/transport；
- `GatewayClient` 按 agentId 缓存一个（`gatewayFor` 由入口实现缓存），同一 agent 的多个会话共享；
- `close()` 幂等：先关所有会话，再 `server.close()`，不等待 keep-alive 连接自然超时（用 `server.closeAllConnections?.()`）。

## 4. Issue 表（文件所有权互斥）

| issue | 标题 | 文件所有权 | 依赖 | 估时 |
|---|---|---|---|---|
| I1 | 契约与依赖基线 | `docs/10-MG-10-im-mcp-HTTP多agent路由批次.md`、`docs/05-issue索引.md`、`packages/im-mcp/package.json`、`package-lock.json` | — | 0.2d |
| I2 | HTTP 传输核心（路由/会话绑定/错误码） | `packages/im-mcp/src/http-server.ts`、`packages/im-mcp/src/mcp.ts`、`packages/im-mcp/src/index.ts` | I1 | 0.5d |
| I3 | 进程入口与部署接线 | `packages/im-mcp/src/http.ts`、`deploy/compose/docker-compose.yaml`、`deploy/compose/.env.example`、`deploy/docker/Dockerfile` | I1、I2 | 0.4d |
| I4 | 两 agent 隔离测试 | `packages/im-mcp/test/http-isolation.spec.ts` | I2、I3 | 0.4d |
| I5 | 安全评审与运维补充 | `docs/05-安全评审.md`、`docs/06-运维手册.md` | I2、I3 | 0.3d |
| I6 | 回执、台账与 PR | `docs/10-MG-10-im-mcp-HTTP多agent路由回执.md`、`PROGRESS.md` | I2–I5 | 0.3d |

## 5. DAG 与波次

```text
W1: I1（批负责人）
W2: I2
W3: I3
W4: I4 ─┐
    I5 ─┴─► （并行）
W5: I6（批负责人）
```

- I2 → I3 串行：`http.ts` 依赖 `http-server.ts` 的导出签名，且同目录 typecheck 需整体一致。
- I4/I5 可并行：I4 只碰测试文件，I5 只碰文档。

## 6. 门禁

- 一 issue 一负责人，只改自己文件所有权；越界先改本文再动。
- issue 负责人**不执行 git 命令**；由批负责人按 issue 逐个提交。
- 每个 issue 完成前：`PATH=/opt/nodejs/24/bin:$PATH npm run typecheck` 与 `... npx vitest run` 全绿；既有 35 文件 / 399 例不得回归。
- PR 指 `batch/mg-09`；PR 阶段不构建镜像；回执与台账随 PR 入仓。
- PR 建好不合并、不动 PR #65，等用户验收。

## 7. 残余风险（回执必须原样复述）

1. **路径即账号选择**：本批没有 per-agent token。**任何能访问 9003 的调用方，都能用任意已登记 agent 的 URL 发消息**（网关的白名单/同域/非同 agent 校验仍在，但「用哪个 agent」由调用方挑）。仅限演示内网、端口只绑 `127.0.0.1`，生产前必须补 per-agent 鉴权。
2. 演示侧放宽：`IM_MCP_AGENTS` 默认只含 `dsh-pilot`，compose 演示值加 `dsh-ops`；新增 agent 需同时改网关 `GW_AGENTS`。
3. 会话只存进程内存：重启即失效，客户端需重新 `initialize`（本批不做会话持久化/多副本共享）。
4. SSE 下行流不做事件存储/断点重放（不启用 `eventStore`），断线只能重连重放业务语义由上层负责。
5. 无速率限制、无并发上限；`GatewayClient` 超时沿用 MG-09 的 20s。

## 8. 验收三档（回执必须分别标注）

| 档 | 内容 | 本机可做 |
|---|---|---|
| A | 单测/集成：两 agent 各自 initialize+tools/call 且网关收到的 agentId 正确、跨 URL 复用 session 被拒、未知 agent 404、参数传 `agent_id` 不改身份、`/healthz`、413/415/406/405、DELETE 后失效 | 是 |
| B | 回环联调：真 HTTP 端口 + 假网关（可复用 MG-09 `scripts/im-dm-demo.mjs` 思路另写脚本，或直接用集成测试） | 是（测试内已含真 HTTP） |
| C | 真机（`192.168.66.10`）：compose 起 `im-mcp-http`，`curl` 两个 agent 各发一条到同一 Element 用户，Element 收到两条且发送者分别为 `@dsh-pilot` / `@dsh-ops` | 需测试栈；本机无通路则如实写限制并给可复制步骤 |
