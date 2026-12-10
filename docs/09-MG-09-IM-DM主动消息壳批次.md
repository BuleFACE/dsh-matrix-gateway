# MG-09 · IM 主动消息壳（im-mcp）最小可演示版

> 2026-12-10 开工，分支 `batch/mg-09`（基线 `batch/mg-08@decb718`），PR 指 `batch/mg-08`。
> 批负责人只做拆单、派单、评审、合并、验收；issue 负责人只改自己文件范围。
> 本文件是**冻结契约**：issue 里所有接口形状、错误码、表结构、环境变量以本文为准；实现与本文冲突时先改本文再改码。

## 1. 目标与边界

目标：在网关外新增 `im-mcp` 壳，让智能体能以**自身身份**主动给白名单用户发 Matrix 私聊（DM）：
能创建或复用 DM 房间、能发文本消息；收消息链路完全不动（仍走 AS 事务 → NATS → im-bridge → platform）。

最小可演示版本（MVP）范围：

- 单 agent（默认 `dsh-pilot`），MCP 单实例绑定一个 `AGENT_ID`；
- 只做文本 DM，单条 ≤ 4000 字符；
- 只给白名单 `target_mxid` 发；创建或复用 DM 房间；
- 不做：文件、群聊、多 agent、用户目录同步、跨域联邦、自动开户、消息回执/已读、主动消息落 NATS。

非目标（本批明确不做）：入站新通道、平台侧改动、C7/NDJSON 语义改动、镜像构建（PR 阶段不构建，真机构建另开）。

## 2. 安全红线（逐条可核查）

| # | 红线 | 落实点 |
|---|---|---|
| S1 | 目标必须白名单校验，非白名单 403 **且不建房** | 校验在 `createRoom` 之前；单测断言 fake Synapse 未收到 `createRoom` |
| S2 | agent 身份只能来自服务端配置，不能信模型参数 | MCP 只认 `AGENT_ID` 环境变量；工具参数不收 `agent_id`/`sender`，多传一律忽略并 warn；网关侧只按 `agentId` 查 `GW_AGENTS` 得到 localpart |
| S3 | 禁止模型指定任意房间/用户（SEC-12 的口子） | 网关内部接口只接受 `targetMxid`，不接受 `roomId`；发消息前必过白名单；`roomId` 由 `dm_room_map` 给出 |
| S4 | MCP 不持 AS token、不直连 Synapse | `im-mcp` 只依赖 `GW_INTERNAL_URL` + `GW_INTERNAL_TOKEN`；代码里不出现任何 `/_matrix/` 路径 |
| S5 | 内部端口最小暴露 | 独立端口 `GW_INTERNAL_PORT`，仅 `X-Internal-Token`（常量时间比较）；只三条路由，其余 404；compose 只发布到 `127.0.0.1` |
| S6 | 不做通用 Matrix 代理 | 路由白名单写死，无「按路径转发」能力 |
| S7 | 审计留痕 | 成功 `im.dm.proactive`、建房 `im.dm.ensure`、拒绝 `im.dm.denied` 三类写 `audit_log`，detail 不含正文 |
| S8 | 同域、非同 agent | 目标 server 必须等于 `MATRIX_SERVER_NAME`（否则 403 跨域不支持）；目标 localpart 不得以 `dsh-` 开头（防 agent 互相串联） |

## 3. 冻结契约

### 3.1 数据表 `dm_room_map`

```sql
CREATE TABLE IF NOT EXISTS matrix_gw.dm_room_map (
  agent_id     text NOT NULL,
  target_mxid  text NOT NULL,
  room_id      text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (agent_id, target_mxid)
);
CREATE UNIQUE INDEX IF NOT EXISTS dm_room_map_room_idx ON matrix_gw.dm_room_map (room_id);
```

Store 增量（`packages/gateway/src/store.ts`，内存与 PG 两套实现都要有）：

```ts
export interface DmRoomRow { readonly agentId: string; readonly targetMxid: string; readonly roomId: string; }
getDmRoom(agentId: string, targetMxid: string): Promise<DmRoomRow | null>;
putDmRoom(row: DmRoomRow): Promise<void>;   // ON CONFLICT (agent_id,target_mxid) DO UPDATE SET room_id, updated_at
listDmRooms?(): Promise<readonly DmRoomRow[]>;  // 仅内存实现，测试与排查用
```

### 3.2 网关内部 HTTP 接口

监听：`GATEWAY_HOST:${GW_INTERNAL_PORT}`（默认 `9002`）。**未设置 `GW_INTERNAL_TOKEN` 时不启动内部端口**（fail-closed，只打一条日志），保证未启用部署行为不变。

鉴权：除 `GET /internal/im/healthz` 外，全部要求头部 `X-Internal-Token: <GW_INTERNAL_TOKEN>`，常量时间比较；缺失/不符 → `401 {"error":{"code":"UNAUTHORIZED"}}`。

| 方法 | 路径 | 请求体 | 200 响应 |
|---|---|---|---|
| GET | `/internal/im/healthz` | — | `{"ok":true,"service":"im-internal"}` |
| POST | `/internal/im/dm/ensure` | `{"agentId":"dsh-pilot","targetMxid":"@u:hs"}` | `{"agentId","targetMxid","roomId","created":bool}` |
| POST | `/internal/im/messages` | `{"agentId","targetMxid","text","txnId"?}` | `{"agentId","targetMxid","roomId","eventId","created":bool,"textLength":number}` |

其它路径/方法一律 `404 {"error":{"code":"NOT_FOUND"}}`；请求体上限 64 KiB（超出 413 `PAYLOAD_TOO_LARGE`）；坏 JSON 400 `INVALID_INPUT`。

错误码（HTTP 状态 → `error.code`）：

| 状态 | code | 触发 | 是否建房 |
|---|---|---|---|
| 400 | `INVALID_INPUT` | 缺字段/类型不对/agentId 为空 | 否 |
| 401 | `UNAUTHORIZED` | 令牌缺失或不符 | 否 |
| 403 | `TARGET_NOT_ALLOWED` | 目标不在 `IM_DM_ALLOWLIST`（含白名单为空） | **否** |
| 403 | `CROSS_DOMAIN_TARGET` | 目标 server ≠ `MATRIX_SERVER_NAME` | 否 |
| 403 | `TARGET_IS_AGENT` | 目标 localpart 以 `dsh-` 开头 | 否 |
| 404 | `UNKNOWN_AGENT` | `agentId` 不在 `GW_AGENTS` | 否 |
| 400 | `TEXT_EMPTY` | 正文 trim 后为空 | 否 |
| 400 | `TEXT_TOO_LONG` | 码点长度 > 4000（`[...text].length`） | 否 |
| 502 | `MATRIX_UPSTREAM_FAILED` | createRoom/invite/send 失败，detail 带 `upstreamStatus` | 可能已建（见 3.4 顺序） |

错误体统一 `{"error":{"code":"...","message":"..."}}`，`message` 不含 token、不含正文。

### 3.3 环境变量

| 变量 | 归属 | 默认 | 说明 |
|---|---|---|---|
| `GW_INTERNAL_PORT` | gateway | `9002` | 内部端口；未设 `GW_INTERNAL_TOKEN` 则不监听 |
| `GW_INTERNAL_TOKEN` | gateway + im-mcp | 无（必填才启用） | 内部令牌，≥24 字符，禁止与 AS/HS/platform token 复用 |
| `IM_DM_ALLOWLIST` | gateway | 空 = 全拒 | 完整 mxid 列表，逗号或空白分隔；非法项启动即失败 |
| `IM_DM_MAX_CHARS` | gateway | `4000` | 网关侧正文码点上限（服务端复核；im-mcp 侧另有客户端预检 `IM_MCP_MAX_CHARS`） |
| `AGENT_ID` | im-mcp | 无（必填） | MCP 实例绑定的 agent；启动时校验存在于网关 `GW_AGENTS`（由 ensure 调用返回 404 兜底） |
| `GW_INTERNAL_URL` | im-mcp | `http://matrix-gateway:9002` | 网关内部地址 |
| `IM_MCP_MAX_CHARS` | im-mcp | `4000` | 客户端预检上限，服务端仍按 4000 复核 |

### 3.4 建房与复用顺序（防泄漏、可重试）

1. `getDmRoom(agentId, targetMxid)` 命中 → `created=false`，补发一次 invite（吞掉「已在房/已邀请」类错误），返回。
2. 未命中 → `createRoom`（`is_direct=true`、`preset=trusted_private_chat`、`visibility=private`、`creation_content.m.federate=false`、`invite=[target]`，创建者即 agent 虚拟用户，自动 join）→ **立即** `putDmRoom` → 再补发 invite。
3. invite 失败时 map 已落库：调用方可安全重试，重试走复用分支，不会重复建房。

`createRoom` 用 `POST /_matrix/client/v3/createRoom?user_id=<agentMxid>`；invite 用 `POST /_matrix/client/v3/rooms/{roomId}/invite?user_id=<agentMxid>`，body `{"user_id":"<target>"}`。

### 3.5 审计

`audit_log` 复用既有表，`sender_mxid` 填 agent 的 mxid（`UNKNOWN_AGENT` 场景填 `''`），`room_id` 拒绝场景填 `''`：

| action | 时机 | detail |
|---|---|---|
| `im.dm.ensure` | 建房或复用成功 | `{targetMxid, created}` |
| `im.dm.proactive` | 发送成功 | `{targetMxid, created, eventId, textLength}` |
| `im.dm.denied` | 任一校验拒绝 | `{targetMxid, reason: <code>}` |

### 3.6 MCP 工具（stdio，行分隔 JSON-RPC 2.0）

工具列表固定两个，`inputSchema` 均 `additionalProperties: false`：

| 工具 | 入参 | 成功返回（`content[0].text` 为 JSON 字符串） |
|---|---|---|
| `im_open_dm` | `{"target_mxid": string}` | `{"room_id","created","target_mxid"}` |
| `im_send_message` | `{"target_mxid": string, "text": string}` | `{"room_id","event_id","target_mxid","text_length"}` |

协议要点：`initialize`（回 `protocolVersion`，优先回客户端给的值，缺省 `2024-11-05`；`capabilities.tools`、`serverInfo{name:"dsh-im-mcp"}`）、`notifications/initialized`（无响应）、`tools/list`、`tools/call`、`ping`。业务失败用 `isError:true` + `content[0].text` 带 `{"error":{"code","message"}}`；未知方法 `-32601`；坏 JSON `-32700`。**stdout 只走协议，日志一律 stderr**。

## 4. Issue 清单

| ID | 标题 | 文件所有权 | 依赖 | 验收 | 估时 |
|---|---|---|---|---|---|
| I1 | 契约与批次文档 | `docs/09-MG-09-IM-DM主动消息壳批次.md` | — | 契约冻结、issue 表与 DAG 可派单 | 0.3d |
| I2 | `dm_room_map` 存储层 | `packages/gateway/src/schema.sql`、`packages/gateway/src/store.ts`、`packages/gateway/test/store.spec.ts` | — | 与内存两套实现行为一致；重复 put 覆盖 room_id；`buildSchemaSql` 含新表 | 0.3d |
| I3 | 内部端口 HTTP 层 | `packages/gateway/src/internal-http.ts`（新）、`packages/gateway/test/internal-http.spec.ts`（新） | — | 令牌常量时间比较；三条路由 + 404；64KiB 上限；错误码映射与请求体上限 | 0.4d |
| I4 | DM 房间原语 | `packages/gateway/src/dm-room.ts`（新）、`packages/gateway/test/dm-room.spec.ts`（新） | — | createRoom 参数符合 3.4；invite 幂等；403/429 分类正确 | 0.4d |
| I5 | DM 服务编排 | `packages/gateway/src/dm-service.ts`（新）、`packages/gateway/test/dm-service.spec.ts`（新） | I2、I4 | 白名单/同域/非同 agent/4000 上限；复用不建房；顺序与审计符合 3.4/3.5 | 0.5d |
| I6 | 配置、装配与 compose | `packages/gateway/src/config.ts`、`packages/gateway/src/index.ts`、`packages/gateway/test/config.spec.ts`、`deploy/compose/docker-compose.yaml`、`deploy/compose/.env.example` | I3、I5 | 未设内部令牌不监听；设了则监听并接入 service；compose 加变量与 `127.0.0.1:9002` 映射 | 0.4d |
| I7 | `im-mcp` 包与镜像接线 | `packages/im-mcp/**`（新）、`deploy/docker/Dockerfile`、`deploy/docker/prepare-runtime.mjs` | — | 协议见 3.6；无 AS token/`/_matrix/` 引用；镜像内可启动 | 0.5d |
| I8 | 回环联调与 demo 脚本 | `scripts/im-dm-demo.mjs`（新）、`scripts/im-dm-demo.sh`（新）、`packages/gateway/test/im-dm.integration.spec.ts`（新） | I6、I7 | 真实 HTTP + 真实 MCP 子进程 + 假 Synapse 走通；复用/拒绝/长度/重启持久化留真机 | 0.5d |
| I9 | 安全评审与运维补充 | `docs/05-安全评审.md`、`docs/06-运维手册.md` | I6 | SEC-12 口子、白名单运维、令牌轮换、故障分诊写清 | 0.3d |
| I10 | 回执、台账与 PR | `docs/09-MG-09-IM-DM主动消息壳回执.md`（新）、`PROGRESS.md` | 全部 | 真机证据或如实限制；PR 指 `batch/mg-08` | 0.3d |

## 5. DAG 与波次

```text
W1: I2 ─┐
    I3 ─┤
    I4 ─┘
W2:      └─► I5
W3:           ├─► I6 ─┐
              └─► I7 ─┴─► I8
W4:                        └─► I9
W5:                             └─► I10（批负责人）
```

- W1 三条并行；I5 依赖 I2/I4；I6、I7 并行；I8 依赖 I6+I7；I9 依赖 I6。

## 6. 门禁

- 一 issue 一负责人，只改自己文件所有权；越界先改本文再动。
- 每个 issue 合入前：`npm run typecheck` 与 `npm test` 全绿（Node 24：`PATH=/opt/nodejs/24/bin:$PATH`）。
- PR 指 `batch/mg-08`；PR 阶段不构建镜像；回执与台账随 PR 入仓。
- PR 建好不合并，等用户验收。

## 7. 验收三档（回执必须分别标注）

| 档 | 内容 | 本机可做 |
|---|---|---|
| A | 单测 + 集成测试：白名单拒（不建房）、建房、复用同 room、4000 上限、审计三类、内部令牌、MCP 协议 | 是 |
| B | 回环联调：真实内部 HTTP 端口 + 真实 MCP stdio 子进程 + 假 Synapse（`scripts/im-dm-demo.sh --mode=loopback`） | 是 |
| C | 真机（测试机 `192.168.66.10`）：Element 用户收到 invite → join → 看到消息 → 回复触发同一 agent；第二次调用复用同一 `room_id`；非白名单拒绝；网关重启后 map 仍在；`audit_log` 有 `im.dm.proactive` | 需测试栈；本机无通路则如实写限制 |

C 档未取得时，回执必须写「代码收口、真机待验」，不得以 A/B 代替，并附可复制的真机执行步骤。

## 8. 已知口径

- demo agent 的 `rooms=[]` + `trigger=["dm"]` 是**演示放宽**：生产必须换成动态 DM ACL（按 `identity_map` + 白名单判定），本批不改触发判定。
- 入站不变：用户在该 DM 房间回复 → 房间成员恰好 2 人且含 agent → 既有 `trigger` 判 DM → 同一 agent 回复，天然落到同一房间。
- 目标用户 join 前，消息只对 agent 可见（Matrix 语义），Element 端先看到邀请再看到历史，属正常现象；验收按「join 后能看到消息」判定。
