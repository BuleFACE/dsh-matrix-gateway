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

### 1. MG-02-I1 配置层 + I4 触发判定（纯逻辑，先做）

- `packages/gateway/src/config.ts`：环境变量读取 + fail-closed（缺 token 直接抛）
- `packages/gateway/src/trigger.ts`：7 条触发规则 + 单测
- 补齐 `test/config.spec.ts`、`test/trigger.spec.ts`

### 2. MG-02-I2 事务接入与幂等

- `gateway/src/http.ts`：PUT `/_matrix/app/v1/transactions/:txnId`，校验 `hs_token`
- `gateway/src/store.ts` + `schema.sql`（已有）：`processed_events` 幂等
- 返回 `{}` 必须在 10s 内，重活异步

### 3. MG-02-I3 虚拟用户供给

- `identity.ts`：`register`（AS 身份）、`profile`、`join`
- 注意 Synapse 注册限流，失败要退避重试

### 4. MG-02-I5–I9

会话映射 → 入站信封 → im-bridge 消费者 → C7 出站 → 渲染。

### 5. MG-03 之后

端到端脚本、错误/取消/审计、生产化。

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
