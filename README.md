# dsh-matrix-gateway

DSH 智能体的 Matrix / Element IM 网关。让智能体像同事一样待在 IM 里：被 @ 或私聊就醒，能聊、能接活、能交付。

独立并行开发，**不占用 DSH 主线 B30/B31 的任何批次与代码**。

## 是什么

```
Element ──> Synapse ──AppService 事务──> 本网关 ──> NATS ORG_EVENTS ──> im-bridge
                                            │                              │
                                            └── C7 AG-UI SSE <── platform-core <── 引擎
```

四段链路：

1. 入站：Synapse 把事件推给网关，网关判定触发、按时间窗合并、拼成 turn。
2. 执行：`im-bridge` 消费 NATS 信封，调平台 `POST /internal/sessions/:id/turns`。
3. 出站：网关订阅 C7 的 `agui/stream`，把结果按 DSL 分条、带拟人延迟投递回房间。
4. 状态：网关自己的 PG schema 存幂等、映射、游标、审计。

## 不是什么

- 不做语义判断（不读标点、不判断"话说完了没有"）——判断权在管家（模型）。
- 不做多机器人路由、不做已读回执、不做文件存储与转码。
- 不修改 DSH 主线仓库的任何既有包。

## 仓库结构

```
packages/behavior    纯行为层：合并器 / DSL 解析 / 等待控制 / 投递调度（零 Matrix 依赖，可注入 RNG）
packages/gateway     Matrix AppService 接入、触发判定、会话映射、出站聚合、状态存储
packages/im-bridge   NATS 消费者，把信封变成平台 turn
deploy/              compose、Synapse 注册模板、NATS 建流脚本
docs/                架构、行为契约 v3、批次与角色、联调手册
```

## 快速开始（骨架阶段）

```bash
npm install
npm run typecheck
npm test
```

## 文档

| 文档 | 内容 |
|---|---|
| [docs/01-架构.md](docs/01-架构.md) | 链路、组件、接口、现场参数 |
| [docs/02-行为契约-v3.md](docs/02-行为契约-v3.md) | 输入合并 / 等待追问 / 分条投递 / 随机化，含 Matrix 映射 |
| [docs/03-批次与角色.md](docs/03-批次与角色.md) | MG-00～MG-05 批次、批负责人与 issue 负责人职责 |
| [docs/04-联调手册.md](docs/04-联调手册.md) | 测试 VM 起停、C7 开关、Synapse 注册 |
| [docs/05-issue索引.md](docs/05-issue索引.md) | 42 条 issue 与批次跟踪的编号索引 |

## 看板与派工

- Issue 看板：<https://github.com/BuleFACE/dsh-matrix-gateway/issues>
- Milestone：MG-00 ～ MG-05，一批一个出口条件
- 每一批一条 `[MG-0N] … 批次跟踪` issue（`role:batch-lead`），子 issue 挂 `role:issue-owner`
- 批负责人只拆单、改单、验收、合并；issue 负责人只改自己 glob 内的文件

## 纪律

- 一 issue ≤0.5 人日，文件所有权互斥，依赖成 DAG。
- 批负责人只拆单、验收、合并，不改业务代码。
- PR 阶段不构建镜像；镜像只在批次头手动触发。
- 台账与回执随 PR 入仓。
