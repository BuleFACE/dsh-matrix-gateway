# dsh-matrix-gateway

DSH 智能体的**聊天网关仓**：Matrix / Element IM 网关及周边包（gateway、im-bridge、behavior、im-mcp、message-session、room-sense）。让智能体像同事一样待在 IM 里：被 @ 或私聊就醒，能聊、能接活、能回复。

> **交接快照**：`main` / tag `handoff-2026-12-08`
> **当前口径**：MG-06 代码收口，C7 真机正向待平台引擎；日常出站默认 `ndjson`。

## 现在能做什么

- Matrix 入站：AppService 事务接收、触发判定、去重、编辑/撤回过滤、房间 ACL。
- 连续消息合并：同一个人的短消息按时间窗合并成一次 turn。
- 会话映射：私聊、线程、群内首次 @ 各自落到稳定的平台 session。
- 平台执行：通过 NATS `ORG_EVENTS` 把任务交给 `im-bridge`，再调 `platform-core` 的 turn 接口。
- 出站投递：结果按 DSL 分条、带拟人延迟、用智能体自己的 Matrix 身份发回房间。
- 状态与运维：PostgreSQL 存幂等、会话映射、C7 游标、审计；带健康检查、e2e/恢复/对账脚本。
- 出站双模式：`OUTBOUND_MODE=ndjson|c7`，默认 `ndjson`；`c7` 代码已完成，可切回 `ndjson` 回滚。

## 当前状态（交接必须知道）

| 项 | 状态 |
|---|---|
| 入站、合并、会话映射 | 已完成，测试机跑通 |
| NDJSON 出站 | 已完成，测试机 e2e 收到 mock 回复 |
| C7 出站代码 | 已完成，单测 28 文件 / 289 例全绿，`tsc --noEmit` 干净 |
| C7 真机正向 | **未通过**：平台当前用进程内 `mock`，不向 `DSH_SESSIONS` 出事件，C7 投影为空；跟踪 issue #59 |
| 真实模型 | 未接；测试机平台仍是 mock |
| ARM64 / 麒麟 | 未验收，等机器到位后攒批做 |
| 整栈离线包 | 未打；当前只有网关 + im-bridge 的离线脚本 |
| 多副本 / HA | 不支持；网关和 bridge 必须单副本 |
| 文件投递 | `FileDeliverer` 未接平台 deliverable |
| C7 tail / 启动全量补偿 | 未做，首版只做 `catchUp` |

## 架构

```
Element
  │ Matrix Client-Server API
  ▼
Synapse
  │ AppService 事务
  ▼
matrix-gateway ── 触发判定 / 合并 / 会话映射 / 幂等 / 审计
  │ publish  dsh.org.<org>.business.im-inbound
  ▼
NATS ORG_EVENTS
  │ durable consumer
  ▼
im-bridge ── POST /internal/sessions/:id/turns
  │
  ▼
platform-core ──► engine-bridge ──► dsh-runtime / 模型
  │
  └── 结果回传：
      ├─ ndjson（默认）：turn 响应逐行返回，bridge 聚合后投递
      └─ c7（可选）：C7 只读投影，按 snapshot/cursor catch-up 后投递
```

网关不执行模型、不存文件、不做多机器人路由；它负责“把 IM 消息变成平台任务，再把结果变回 IM 消息”。

## 仓库结构

```
packages/behavior        纯行为层：合并器 / DSL 解析 / 等待控制 / 投递调度（零 Matrix 依赖）
packages/gateway         Matrix AppService 接入、触发、会话映射、出站聚合、PG 状态
packages/im-bridge       NATS 消费者、平台 turn 调用、C7 catch-up 适配
packages/im-mcp          IM 主动消息壳（MCP 工具面）；仅接入 compose（im-mcp-http 服务），deploy/k8s 无对应清单
packages/message-session 骨架包：消息会话归属 / 标识 / 状态记录（实现归落地工作清单批次）
packages/room-sense      骨架包：Matrix 房间与智能体之间的命令形态翻译中介（非推理型场务智能体；设计见 dsh-design 组件规格）
deploy/                  Compose、k8s、Synapse 注册模板、NATS 建流、离线包脚本
docs/                    架构、行为契约、联调、安全、运维、批次、交接手册
scripts/                 e2e、恢复、对账、审计查询、验收脚本
```

## 五分钟本地校验

要求 Node.js 24+（见 `.nvmrc`）和 npm。

```bash
npm ci
npm run typecheck
npm test
```

只跑单测不需要 Matrix、NATS、PG、platform-core。完整联调需要这些外部依赖，见 [docs/04-联调手册.md](docs/04-联调手册.md)。

## 关键配置

复制 [deploy/compose/.env.example](deploy/compose/.env.example) 为同目录 `.env`，至少填：

| 变量 | 作用 |
|---|---|
| `MATRIX_SERVER_NAME` | Synapse 的 `server_name`，必须完全一致 |
| `MATRIX_HS_URL` | 网关/桥访问 Synapse 的地址 |
| `MATRIX_AS_TOKEN` / `MATRIX_HS_TOKEN` | AppService 双向令牌 |
| `PLATFORM_URL` / `PLATFORM_INTERNAL_TOKEN` | platform-core 地址与内部令牌 |
| `C7_INTERNAL_TOKEN` | C7 独立令牌；当前配置必填，缺失会 fail-closed 启动失败 |
| `OUTBOUND_MODE` | `ndjson`（默认）或 `c7` |
| `GW_PG_URL` | 网关自己的 PostgreSQL schema |
| `NATS_URL` | NATS 地址，默认 `nats://nats:4222` |
| `GW_AGENTS` | 智能体清单 JSON；不填则用 `dsh-pilot` 默认值 |

真实 token 只放 `.env` / Secret，不进仓库。

## 部署

**Compose（测试环境）**

```bash
cd deploy/compose
cp .env.example .env
# 编辑 .env，填 token 和地址
docker compose -p dsh-mg up -d --build
```

前提：Synapse、NATS、PostgreSQL、platform-core 已存在，且 `matrix-net`、`dsh-b30_dsh-net` 两个 external network 已创建。详细步骤见 [docs/04-联调手册.md](docs/04-联调手册.md) 和 [docs/06-运维手册.md](docs/06-运维手册.md)。

**k8s / 离线**

- k8s：见 [deploy/k8s/README.md](deploy/k8s/README.md)
- 离线包：见 [deploy/offline/README.md](deploy/offline/README.md)（目前只覆盖网关 + im-bridge，不是整栈包）

## 先读哪几份

| 顺序 | 文档 | 用途 |
|---|---|---|
| 1 | [docs/08-交接手册.md](docs/08-交接手册.md) | 接手第一天、边界、验收、已知坑 |
| 2 | [docs/01-架构.md](docs/01-架构.md) | 链路、组件、接口、现场参数 |
| 3 | [docs/02-行为契约-v3.md](docs/02-行为契约-v3.md) | 合并、等待、分条、随机化 |
| 4 | [docs/04-联调手册.md](docs/04-联调手册.md) | 测试机起停、C7 开关、Synapse 注册 |
| 5 | [docs/05-安全评审.md](docs/05-安全评审.md) | 安全边界、token、SSRF、审计 |
| 6 | [docs/06-运维手册.md](docs/06-运维手册.md) | 值班分诊、发布回滚、故障处置 |
| 7 | [docs/07-C7出站切换批次.md](docs/07-C7出站切换批次.md) | MG-06 拆单、验收与收口结论 |

## 交接边界

- 不修改 DSH 主线仓库的既有包；本仓库独立开发。
- 不把 C7 当消息总线：C7 是平台侧的只读投影，触发仍走 `platform.turn`。
- 网关和 bridge 只能单副本；多副本会重复开窗、重复回复。
- 测试机上的 `mock` 回复只证明链路通，不等于真实模型验收。
- 当前默认出站是 `ndjson`；切 `c7` 前先读 [docs/07-C7出站切换批次.md](docs/07-C7出站切换批次.md) 的回滚段。
