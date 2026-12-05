# DSH Matrix 网关 · 进度台账

> 跨会话接力靠这份文件。每轮：读「当前状态」→ 做「下一步」第一条 → 绿了提交 → 回来改这里。

更新时间：2026-12-06 06:10 (CST)

## 当前状态

- 分支 `main`，最近提交：`671d033`（im-bridge 消费者）、`93356e9`（网关主体）、`255d8cb`（AS 事务入口）
- 测试：**158 passed / 17 spec**，`npm run typecheck` 干净
- **MG-00** 契约、仓库、CI、issue 上板全部完成（#1 数值矛盾仍待拍板）
- **MG-01** 行为层全部完成（I1–I6 关闭；I7 定时器边界、I8 性能压测未做，当前 158 测试里已覆盖 dispose/flushAll）
- **MG-02** 代码完成度 ~90%：
  - `config` / `trigger` / `bus` / `store` / `platform` / `identity` / `http` / `nats` 全部实现并测过
  - `app.ts` 入站编排：事务 → 幂等 → 判定 → 短窗合并 → 会话映射 → 发 NATS 信封
  - `im-bridge`：`ImBridge.handle` + `BridgeRunner`（订阅、ack/nak、busy 延迟重投、过期跳过）
  - `matrix.ts`：AS 身份代发消息 / typing / reaction（线程用 `m.relates_to.rel_type=m.thread`）
  - `outbound-pipeline.ts`：run 事件 → 聚合 → DSL → Dispatcher 分条投递，遇 wait 停下报告
  - **未做**：#20 渲染细节（长文本切分、markdown 降级）、#21 线程 sessionKey（当前只有 DM 桶）
- **MG-03/04/05** 未开始

## 环境已做的变更（测试机 192.168.66.10）

- `platform-core` 注入 6 个 `DSH__C7__*` 变量（备份 `docker-compose.yml.bak-1206`），`/agui/snapshot` 已从 404 → 401
- Synapse 挂 AS：`/home/raticat/matrix/synapse-data/registration.yaml`，`homeserver.yaml` 追加 `app_service_config_files`（备份 `.bak-1206`）
- AS 命名空间独占已验证：`dsh-probe` 注册返回 `M_EXCLUSIVE`

## 下一步（按序做，一条一轮）

1. **MG-03-I2 / #22 已实现，待接线**：把 `OutboundPipeline` 接进 `BridgeRunner.onRun`，需要一个 `MatrixSender` 实例（compose 里补 `GW_AGENTS`、`MATRIX_SENDER_LOCALPART`）→ 让链路真闭环。
2. **#20 渲染与线程回复**：长文本按 4000 字切分、线程内回复保持 threadRoot、失败重试后回执。
3. **#21 线程 sessionKey**：`im-th-<hash>` 与 DM 分开建桶（`buildSessionKey('th', roomId+root, agentId)`）。
4. **MG-03-I1 / #21 端到端**：compose 一键脚本 `deploy/compose/e2e.sh`，跑「发消息 → 收回复」。
5. **MG-03-I3/4/5**：#23 等待追问、#24 恢复幂等、#25 验收脚本。
6. **MG-04** #26–#31（错误/取消/审计/文件/对账/指标）。
7. **MG-05** #32–#36（Dockerfile、k8s、离线包、安全、手册）。
8. 全部关闭后：把 6 条 tracking issue 关掉，`PROGRESS.md` 标记 DONE，提示用户删定时任务。

## 数值口径（未拍板）

判据 11 短窗均值 700–800 与三角分布 600/750/1200 均值 850 冲突。代码按 mode=750 实现，测试断言 800–900。建议众数降 550（均值 783），**等用户拍板**，不要自行改契约。

## 关键约束

- preset 留空：`AgentSpec.preset === ''` 时 `openSession` 不传 `metadata`
- 出站复用 C7，不写 NATS 消费者
- 入站 subject：`dsh.org.<org>.business.im-inbound`；新流必须 `allow_msg_ttl`
- 网关双挂 `matrix-net` + `dsh-b30_dsh-net`
- 分支保护开不了（私有免费仓库 403），已在 docs/03 记录
- 定时任务最小间隔 3600 秒（`*/1` 被拒）

## 工具

| 用途 | 命令 |
| --- | --- |
| 推送 | `powershell -NoProfile -File .work\push.ps1` |
| 列 issue | `$env:NODE_OPTIONS='--use-system-ca'; node .work\list-issues.mjs` |
| 评论 | `node .work\gh.mjs comment <n> <file>` |
| 关 issue | `node .work\gh.mjs close <n>` |
| 打标签 | `node .work\gh.mjs label <n> area:matrix,type:feature` |
| VM 执行 | `python C:\Users\MR\AppData\Local\Temp\mm_vm.py "命令"` |

## 踩过的坑

- 注册模板 `namespaces.users[].regex` 必须用单引号，双引号会让 Synapse YAML 解析崩
- `git push` 的 stderr 会被 `$ErrorActionPreference='Stop'` 当致命错误，push.ps1 已改 `Continue` + 判 `$LASTEXITCODE`
- Node 调 `api.github.com` 必须 `NODE_OPTIONS=--use-system-ca`（内网自签证书）
- `.work/lock` 残留：先确认没有 node 进程再删
