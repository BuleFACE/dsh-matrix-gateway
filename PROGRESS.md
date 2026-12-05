# DSH Matrix 网关 · 进度台账

> 跨会话接力靠这份文件。每轮：读「当前状态」→ 做「下一步」第一条 → 绿了提交 → 回来改这里。

更新时间：2026-12-06 06:31 (CST)

## 当前状态

- 分支 `main`，最近提交：`91d216a`（等待挂起）、`b726bd0`（e2e 脚本）、`dfef41f`（bridge 进程装配）、`ed1f69c`（分桶+切分）
- 测试：**161 passed / 17 spec**，`npm run typecheck` 干净
- GitHub 未关 issue：**22 条**（6 条 tracking + 16 条子 issue）
- 已关闭：MG-01 的 I1–I6、MG-02 的 I1–I9 全部（12–19）、#20 #21 #22 #23

### 链路现状（代码级已闭环）

```
Matrix 事务 → http.ts → app.ts(判定/幂等/合并/映射) → NATS 信封
   → im-bridge 消费 → platform.turn(NDJSON) → RunAggregator
   → parseDsl → splitLongSegments → Dispatcher → MatrixSender(AS 代发)
                                        ↘ wait 段挂起 → 到期补投 / 用户追问撤销
```

- `packages/gateway`：config/trigger/bus/nats/http/store/platform/identity/matrix/app/outbound-pipeline 全部实现
- `packages/im-bridge`：`ImBridge.handle` + `BridgeRunner` + `startBridge` 独立进程装配
- `deploy/compose/docker-compose.yaml`：`im-bridge` 服务已挂双网络、env 补齐（含 MATRIX_AS_TOKEN / C7 / PG）
- `scripts/e2e.mjs`：建临时房间 → 发消息 → 轮询回复，退出码判定（未在真机跑过）

## 环境已做的变更（测试机 192.168.66.10）

- `platform-core` 注入 6 个 `DSH__C7__*`（备份 `docker-compose.yml.bak-1206`），`/agui/snapshot` 已从 404 → 401
- Synapse 挂 AS：`/home/raticat/matrix/synapse-data/registration.yaml`；`homeserver.yaml` 追加 `app_service_config_files`（备份 `.bak-1206`）
- AS 命名空间独占已验证：`dsh-probe` 注册返回 `M_EXCLUSIVE`

## 下一步（按序做，一条一轮）

1. **#25 MG-03-I5**：`deploy/compose/e2e.sh` 一键脚本（检查容器 → 调 scripts/e2e.mjs → 汇总日志）；顺带把 `scripts/e2e.mjs` 在真机跑通
2. **#24 MG-03-I4**：恢复与幂等端到端（重启网关后同 event_id 不重复执行、断线重投不双发）
3. **MG-04**：
   - #26 超时回执与错误渲染
   - #27 取消（线程内"取消"→ DELETE /internal/sessions/:id）
   - #28 审计落库与查询脚本（`audit_log` 表已在 schema.sql）
   - #29 文件入站与出站（10MB 阈值、mxc 下载上传）
   - #30 断线对账（C7 cursor 续传，outbound_cursor 表已有）
   - #31 指标与结构化日志
4. **MG-05**：
   - #32 Dockerfile 多阶段构建（现在是骨架，直接 node 跑 .ts）
   - #33 k8s 清单（ARM64、双网络策略）
   - #34 离线包与 7z 分卷
   - #35 安全评审
   - #36 运维手册
5. **收口**：docs/05 issue 索引状态列同步 → 关 6 条 tracking → PROGRESS 标 DONE → 提示用户删定时任务

## 数值口径（未拍板）

判据 11 短窗均值 700–800 与三角分布 600/750/1200 均值 850 冲突。代码按 mode=750 实现，测试断言 800–900。建议众数降 550（均值 783），**等用户拍板**，不要自行改契约。#1 保持 open。

## 关键约束

- preset 留空：`AgentSpec.preset === ''` 时 `openSession` 不传 `metadata`
- 出站复用 C7，不写 NATS 消费者
- 入站 subject：`dsh.org.<org>.business.im-inbound`；新流必须 `allow_msg_ttl`
- 网关与 im-bridge 都挂 `matrix-net` + `dsh-b30_dsh-net`
- 分支保护开不了（私有免费仓库 403），已在 docs/03 记录
- 定时任务最小间隔 3600 秒

## 工具

| 用途 | 命令 |
| --- | --- |
| 推送 | `powershell -NoProfile -File .work\push.ps1` |
| 列 issue | `$env:NODE_OPTIONS='--use-system-ca'; node .work\list-issues.mjs` |
| 评论 | `node .work\gh.mjs comment <n> <file>` |
| 关 issue | `node .work\gh.mjs close <n>` |
| 批量关 | `node .work\batch-close.mjs`（改完 items 再跑） |
| VM 执行 | `python C:\Users\MR\AppData\Local\Temp\mm_vm.py "命令"` |

## 踩过的坑

- 注册模板 `namespaces.users[].regex` 必须用单引号，双引号会让 Synapse YAML 解析崩
- `git push` 的 stderr 会被 `$ErrorActionPreference='Stop'` 当致命错误，push.ps1 已改 `Continue` + 判 `$LASTEXITCODE`
- Node 调 `api.github.com` 必须 `NODE_OPTIONS=--use-system-ca`
- PowerShell 双引号字符串里的 `\n` 是字面量，改多行代码要用 Edit 工具，别用 Replace
- `Rng` 是函数 `rng()`，不是对象方法
- `.work/lock` 残留：先确认没有 node 进程再删
