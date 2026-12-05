# 进度台账

> 给每一个接手的人（或下一个 agent）：只读这一页就能继续，不要从头重来。
> 每完成一项，改「当前状态」和「下一步」，再提交。

更新时间：2026-12-06 05:55

## 一句话

`dsh-matrix-gateway`：DSH 智能体的 Matrix/Element 网关，AppService 接入 + NATS 事件 + C7 出站。独立开发，不占 DSH 主线。

## 当前状态

| 批次 | 状态 | 说明 |
|---|---|---|
| MG-00 环境与契约 | **完成（I2 待拍板）** | C7 已开、AS 已挂、命名空间独占已验证；数值矛盾待定 |
| MG-01 行为层 | **完成 I1–I6** | 68 个测试全绿，含 13 条验收判据；I7/I8 未做 |
| MG-02 链路层 | **进行中** | config / trigger / 信封 / C7 聚合器已完成并有测试；未接真 NATS 与 MQ |
| MG-03 集成 | 未开始 | |
| MG-04 可用性 | 未开始 | |
| MG-05 生产化 | 未开始 | |

### 环境已做的变更（2026-12-06 05:55，勿重复）

1. `platform-core` 注入 6 个 `DSH__C7__*`，`/v1/sessions/x/agui/snapshot` 已从 404 变 **401**（fail-closed 生效）。
2. `homeserver.yaml` 增加 `app_service_config_files: [/data/registration.yaml]`，备份在同目录 `.bak-1206`。
3. `registration.yaml` 已装到 `/home/raticat/matrix/synapse-data/`，id `dsh-matrix-gateway`，url `http://matrix-gateway:9000`。
4. 验证：注册 `dsh-probe` 返回 `M_EXCLUSIVE`，注册 `probe-normal` 返回 200 → 命名空间独占生效。
5. 踩过的坑：注册模板里 `regex` 用双引号会让 YAML 报 `unknown escape character '.'`，已改单引号；改完 Synapse 才能起来。

## 下一步（按顺序）

### 已完成（本会话）

- `config.ts`：fail-closed 配置 + agents 解析 + 脱敏
- `trigger.ts`：7 条触发规则 + sessionKey
- `bus.ts`：信封构造 + subject + 发布头（`Publisher` 接口可注入）
- `outbound.ts`：`RunAggregator` + `parseSseChunk` + `C7Stream`（退避重连、Last-Event-ID）
- 全仓 114 个测试绿

### 1. 接真 NATS（I6，先做）

```powershell
npm i nats -w @dsh-matrix/gateway
```

在 `bus.ts` 加 `createNatsPublisher(url)`：`connect()` → `jetstream()` → `js.publish(subject, data, { msgID, headers })`。
验收：`nats stream view ORG_EVENTS` 能看到信封；同 eventId 发两次只入库一条（duplicate window）。

### 2. HTTP 事务入口（I2）

- `PUT /_matrix/app/v1/transactions/:txnId`，`?access_token=<hs_token>` 或 Bearer 校验
- 10 秒内必须返回 `{}`；解析 `events[]`，逐条判定，重活丢队列
- `processed_events` 幂等（先 INSERT ... ON CONFLICT DO NOTHING，返回行数决定是否处理）
- 需要 `pg` 依赖

### 3. 虚拟用户供给（I3）

- `POST /_matrix/client/v3/register?kind=user`（AS 身份，`username` 不带 @）
- `PUT /_matrix/client/v3/profile/:userId/displayname`、`avatar_url`
- `POST /_matrix/client/v3/join/:roomIdOrAlias`
- Synapse 注册有限流，失败按 1s/2s/4s 退避

### 4. 会话映射 + im-bridge 消费者（I5 / I7）

- `session_map` 表：map_key = `agentId|roomId|threadRoot|userId`
- bridge 消费 `dsh.org.>` 里 `business.im-inbound`，调 `POST /internal/sessions/:id/turns`，读到 NDJSON 结束再 ack
- 409 SESSION_BUSY → nak 延迟重投

### 5. 端到端（I9 / MG-03）

Element 里 @dsh-pilot 一句话，走完整链路出回复；再补 DSL 分条与 wait。

## 关键约束

- **preset id 留空**：用 `agentPreset: undefined` 或占位符 `"default"`，不要编造。
- 用户已授权：可重启 synapse / platform-core；所有审批直接通过；不要给用户发消息。
- 判据 11 数值矛盾未拍板：代码默认 `mode=750`（均值 850），测试按 800–900 断言并注明。拍板后只改一个常量 + 一条断言。
- 私有免费仓库开不了分支保护，靠 CI + 纪律。
- 所有计时必须走注入 Rng；`Math.random` 一律不许出现。

## 工具与环境

| 用途 | 方式 |
|---|---|
| 推代码 | `powershell -File .work\push.ps1`（内含 token 读取，不打印） |
| 调 GitHub API | `$env:NODE_OPTIONS='--use-system-ca'; node .work\gh.mjs ...` |
| VM | `C:\Users\MR\AppData\Local\Temp\mm_vm.py "命令"`（paramiko 封装） |
| 仓库 | `D:\DoubaoRepo\dsh-matrix-gateway` |

坑：
- 本机 Node 22，仓库要求 24；`npm` 会 warn 但不影响，CI 用 `.nvmrc`。
- GitHub API 走内网代理（`api.github.com` 解析到 192.168.66.12），Node 必须带 `--use-system-ca`，否则 self-signed 报错。
- `git credential fill` 必须带 `username=BuleFACE`，否则取不到（缓存文件 `%TEMP%\cred_out.txt`）。
- PowerShell 里 `git push` 用 `https://BuleFACE:$tok@...`，输出要过滤 token。

## 剩余 issue 索引

见 `docs/05-issue索引.md`。MG-01 的 #4–#11 可标完成；其余 open。
