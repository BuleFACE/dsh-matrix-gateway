# DSH Matrix 网关 · 进度台账

> 跨会话接力靠这份文件。每轮：读「当前状态」→ 做「下一步」第一条 → 绿了提交 → 回来改这里。

更新时间：2026-12-10 18:10 (CST)

## 当前状态

**状态：MG-09 代码收口，真机（C 档）待验** — 分支 `batch/mg-09`，PR **#65**（指 `batch/mg-08`，未合并，等验收）。

> 2026-12-10：MG-09（IM 主动消息壳 im-mcp）落地，见下方「MG-09」节。MG-06/07/08 的结论不变。

> 2026-12-07：MG-06（C7 出站切换）已开工，见下方「MG-06」节；MG-00～MG-05 的 42/42 收口记录不变。
>
> 2026-12-08：交接快照已同步 `main`（tag `handoff-2026-12-08`，代码基线 `3d12126`）；README 与 `docs/08-交接手册.md` 已补齐。C7 正向仍待平台引擎，MG-06 不标 DONE。

- 分支 `main`，最近提交：`da2692f`（#1 契约定稿）、`8eab585`（收口）、`d793a27`（#11 性能测试）
- 测试：**247 passed / 25 spec**，`npm run typecheck` 干净
- GitHub 未关 issue：**0 条**
- 已关闭：MG-00 I1–I4、MG-01 I1–I8、MG-02 I1–I9、MG-03 I1–I5、MG-04 I1–I6、MG-05 I1–I5、6 条 tracking `#37–#42`；共 42 条

### 链路现状（真机跑通 ✅）

```
Matrix 事务 → http.ts → app.ts(房间事实/判定/幂等/合并/映射) → NATS ORG_EVENTS
   → im-bridge 消费 → platform.turn(NDJSON) → normalizeEvent
   → parseDsl → splitLongSegments → Dispatcher → MatrixSender(按 agent 身份代发)
                                        ↘ wait 段挂起 → 到期补投 / 用户追问撤销
```

- `scripts/e2e.sh`：一键（容器检查 → 健康 → `scripts/e2e.mjs`），2026-12-06 真机跑通，7s 收到回复
- `scripts/recover-test.sh <roomId> <userId>`：真机验证重投幂等 / 重启 / 撤回（直接 PUT 网关 AS 事务入口，重复同一事务）
- `scripts/file-test.sh <roomId> <userId>`：真机验证文件入站（m.file 事务）+ 出站三分支（附件/链接/降级，容器内跑 `filecheck.mjs`）
- `scripts/reconcile-test.sh`：真机验证 C7 游标续传（三次进程：首次 5 事件 → 重启 0 新 → 新 turn 只补 5）
- `deploy/k8s/`：ARM64 k3s 清单（base）+ 测试机叠加层；`node deploy/k8s/validate.mjs` 192 项自检；真机 k3s 已部署验证（Pod Ready、NodePort healthz 200）
- `deploy/offline/`：离线包（7z 分卷 + SHA256 + install/verify/uninstall）；`node deploy/offline/validate.mjs` 101 项自检；测试机整链演练通过（分卷校验、解包、导入、安装、healthz 200、幂等重装、卸载）
- `docs/05-安全评审.md`：token / ACL / 注入面 / 部署面评审；高危项已修复（AS token 出仓并轮换、房间 ACL、媒体 SSRF/令牌外发），真机验证群/私聊 ACL 与旧令牌失效
- `docs/06-运维手册.md`：值班版运行手册（分诊、巡检、启停发布、10 类故障、备份恢复、token 轮换、已知限制）；现场核对了容器/端口/消费者/库表基线，#36 已关
- `packages/behavior/test/timers.spec.ts`：#10 定时器边界（1ms 短窗/硬顶、100 桶并发、dispose、flushAll 门控、WaitController、Dispatcher pause），11 条；结束均断言 `clock.pending()=0`
- `packages/behavior/test/perf.spec.ts`：#11 性能（1000 桶 × 1 条并发 flush，预热 + 3 轮取中位数 <200ms），单测整段 20ms，计时器全部清零
- 对账语义：`outbound_cursor` 只前进（handler 成功才提交）；每页带稳定 `deliveryKey = c7:<sessionId>:<cursor>`，`OutboundPipeline` 据此派生 Matrix `txnId`，重放同页 Synapse 去重；`resyncRequired` 走 `onResync` 显式标记
- 幂等三层：网关 `processed_events`（Matrix event_id）→ im-bridge `run:<eventId>` 收据（NATS 重投只执行一次，成功才落）→ 出站 `txnId` ULID
- `deploy/docker/Dockerfile`：多阶段（deps/build/runtime），镜像 **233MB**，运行镜像只带 dist + prod 依赖，`USER node`
- 测试机部署：compose project `dsh-mg`，文件 `/home/raticat/dsh-mg/deploy/compose/docker-compose.yaml`，`.env` 在**同目录**（含 4 个 token + MATRIX_SERVER_NAME/MATRIX_HS_URL；源码重解包后必须重传）

## 环境已做的变更（测试机 192.168.66.10）

- **2026-12-06 13:10 AS/HS token 已轮换**（#35）：Synapse `registration.yaml` 与 `dsh-mg/.env` 同步更新，重启 Synapse + 重建网关；验证旧 AS 401、新 AS 200；旧 HS 403、新 HS 200。旧值失效
- **2026-12-06 13:20 网关镜像重建**（#35 代码）：`dsh-matrix-gateway:dev` 233MB，测试机 `dsh-mg` compose 已 `--force-recreate` 网关与 im-bridge
- `dsh-mg/.env` 新增 `GW_PG_URL`（compose 不再硬编码）
- `platform-core` 注入 6 个 `DSH__C7__*`（备份 `docker-compose.yml.bak-1206`），`/agui/snapshot` 已从 404 → 401
- **2026-12-06 10:30 复核**：平台 compose 在 10:05 被改回 `dsh-bridge` 且 C7 六项全丢（C7_DISABLED）。已在 `dsh-b30/deploy/compose` 重新补上六项（备份 `docker-compose.yml.bak-mg-c7`），`C7_INTERNAL_TOKEN` 从网关容器同步进 `.env`，重启 platform-core 后 C7 恢复（快照 404 变 SESSION_NOT_FOUND，属正常）
- **2026-12-06 14:05 复核**：`/agui/snapshot` 仍 401「无效的 C7 内部令牌」，`C7_INTERNAL_TOKEN` 与平台 `DSH__C7__INTERNALTOKEN` 未对齐；主链路 NDJSON 不依赖 C7，普通回复不受影响。已写入 `docs/06` 已知限制
- 平台引擎适配器现在是 `dsh-bridge` 且无 `DEEPSEEK_*` 凭据：能跑通链路但 turn 报 `Invalid URL`，e2e 收到的是错误回执（属环境，不是网关回归）。要恢复成功回复需切回 mock（备份 `docker-compose.yml.bak-mg-mock`）
- `platform-core` **引擎适配器临时切 `mock`**（`DSH__ENGINE__ADAPTER: "mock"`，备份 `docker-compose.yml.bak-mg-mock`）：原 `dsh-bridge` 缺模型端点，turn 报 `INITIALIZE_FAILED: Invalid URL`。接真实引擎时切回
- Synapse 挂 AS：`/home/raticat/matrix/synapse-data/registration.yaml`；`homeserver.yaml` 追加 `app_service_config_files`（备份 `.bak-1206`）
- **AS token（2026-12-06 已轮换）**：真值只在 `.work/vm.env`（不入仓）与测试机 `/home/raticat/dsh-mg/deploy/compose/.env`；Synapse 侧在 `/home/raticat/matrix/synapse-data/registration.yaml`。旧值随 2026-12-06 轮换作废
- AS 命名空间独占：注册 `dsh-probe` 返回 `M_EXCLUSIVE`；e2e 用户必须用非 `dsh-` 前缀
- platform-core 内部令牌（`DSH__ARCHIVE__INTERNALTOKEN`）：真值见 `.work/vm.env` 与测试机 `dsh-b30/deploy/compose/.env`，不入仓
- **测试机 k3s**：单节点 `raticat`（v1.36.5+k3s1，amd64，containerd），kubectl 在 `/usr/local/bin/kubectl`；网关镜像已 `docker save` + `sudo k3s ctr images import` 成 `docker.io/library/dsh-matrix-gateway:dev`。k8s 验证用的 `dsh-mg-test` 命名空间已删干净，`dsh-mg` 生产命名空间未创建

## 下一步

**MG-06（C7 出站切换）已开工（2026-12-07）**，按 `docs/07-C7出站切换批次.md` 执行。

1. 批负责人拆单/派单：I1～I8 一人一 issue，文件所有权互斥。
2. 先并行 I1、I2、I3；I4 → I5 → I6 → I7 → I8。
3. 测试机 192.168.66.10 上对齐 C7 token，跑 c7 模式 e2e；NDJSON 回滚开关必须实测。
4. MG-06 回执已写回本文件；结论为「代码收口，真机正向受阻」（见下方 MG-06 节），未标 DONE。
5. ARM64、离线包、模型接入仍按原计划后置，不混入本批。

## MG-09 · IM 主动消息壳 im-mcp（2026-12-10 代码收口，真机待验）

- **目标**：网关外新增 `im-mcp` 壳，单 agent（`dsh-pilot`）以自身身份主动给**白名单**用户发文本 DM，能创建或复用 DM 房间；入站链路完全不动。
- **契约**：`docs/09-MG-09-IM-DM主动消息壳批次.md`（内部 API `/internal/im/dm/ensure`、`/internal/im/messages`，独立端口 `9002` + `X-Internal-Token`；`dm_room_map` 按 `(agent_id,target_mxid)` 复用；MCP 工具 `im_open_dm`/`im_send_message`，单实例绑 `AGENT_ID`）。
- **组织**：I1 契约（批负责人）→ W1 并行 I2/I3/I4 → W2 I5 → W3 并行 I6/I7 → W4 并行 I8/I9 → W5 回执台账与 PR。一 issue 一子智能体、一 commit、文件所有权互斥；批负责人只拆单/评审/合并/验收。
- **代码**：`packages/im-mcp/**`（零依赖 stdio JSON-RPC）、`gateway/src/{internal-http,dm-service,dm-room}.ts`、`store.ts`+`schema.sql`（`dm_room_map`）、`config.ts`/`index.ts`（`GW_INTERNAL_*`、`IM_DM_ALLOWLIST`、`IM_DM_MAX_CHARS`）、compose 只绑 `127.0.0.1:9002`、Dockerfile 接 im-mcp。
- **门禁**：`typecheck` 干净；`npm test` **35 文件 / 399 例全绿**（基线 29/314）；回环集成 `im-dm.integration.spec.ts` 7 例绿；`scripts/im-dm-demo.sh --mode=loopback` → `RESULT=PASS（7/7）`。
- **安全**：`docs/05` SEC-12 改判为「部分收紧」、新增 **SEC-20** 与 §9 主动消息面（控制点 S1–S8 + 6 条残余风险 + 上线前置）；`docs/06` 补 §7.6 配置/启停、§5.12 分诊、审计巡检 SQL。
- **未取得（不标 DONE）**：C 档真机四项（Element invite→join→看到消息→回复触发同一 agent、二次复用同 room、非白名单拒绝、重启后 map 仍在 + `audit_log` 有 `im.dm.proactive`）。本轮执行环境无 docker、到 `192.168.66.10:22` 不通，需按回执 §6.2 在测试机上跑 `scripts/im-dm-demo.sh --mode=real` 并回填。
- **PR**：#65 指 `batch/mg-08`，PR 阶段不构建镜像，未合并。
- **遗留**：k8s 清单未接 9002（生产另开单）；生产需把 demo 的 `rooms=[]`+`trigger=["dm"]` 换成动态 DM ACL；复用分支不做二次成员校验。

## MG-10 · im-mcp 单进程 Streamable HTTP + 按路径区分 agent（2026-12-10 代码收口，真机待验）

- **目标**：把 MG-09 的「单实例 stdio + 进程级 `AGENT_ID`」改成「单进程承载多 agent、URL 路径 `/mcp/:agentId` 即身份」，会话与 agentId 强绑定；网关 DM 逻辑与入站链路一行不改。
- **契约**：`docs/10-MG-10-im-mcp-HTTP多agent路由批次.md`（路由 `POST/GET/DELETE /mcp/:agentId` + `GET /healthz`；错误码 AGENT_NOT_FOUND / SESSION_NOT_FOUND / SESSION_AGENT_MISMATCH / SESSION_REQUIRED / 413 / 415 / 406 / 405；env `GW_INTERNAL_URL` / `GW_INTERNAL_TOKEN` / `IM_MCP_AGENTS` / `IM_MCP_MAX_CHARS` / `IM_MCP_MAX_BODY_BYTES` / `IM_MCP_HOST` / `IM_MCP_PORT`）。
- **组织**：I1 契约+SDK 依赖（批负责人）→ I2 传输核心 → I3 入口与部署接线 → 并行 I4 隔离测试 / I5 安全运维文档 → I6 回执台账与 PR。一 issue 一子智能体、一 commit、文件所有权互斥；批负责人只拆单/评审/合并/验收。
- **代码**：`packages/im-mcp/src/{http-server,http}.ts` 新增；`mcp.ts` 仅加导出（stdio 行为不变）；`@modelcontextprotocol/sdk@1.20.2` 固定；compose 新增 `im-mcp-http`（复用同一镜像、只挂 `dsh-net`、不持 AS/HS token、端口只 `127.0.0.1:9003:9003`）；Dockerfile 仅补 `EXPOSE 9003`。
- **门禁**：`typecheck` 干净；`npm test` **36 文件 / 413 例全绿**（基线 35/399，新增 14 例）；生产构建链（`tsc -p tsconfig.build.json` + `prepare-runtime.mjs`）本机实跑通过，`dist/http.js` 起真 HTTP 冒烟 200。
- **安全**：`docs/05` 新增 SEC-21 与 §9.5（H1–H8 控制点 + 5 条残余风险 + 上线前置）；`docs/06` 新增 §5.13 分诊、§7.7 配置项、附录 A 与已知限制 #22–#24。
- **残余风险（硬口径）**：没有 per-agent token——**任何能访问 9003 的调用方都能用任意已登记 agent 的 URL 发消息**，仅限内网演示；上生产前必须补 per-agent 鉴权（token/mTLS/带认证反代）。
- **未取得（不标 DONE）**：C 档真机（Element 收到两个 agent 各一条、跨 URL 复用被拒、`dm_room_map` 两行、审计两条）本轮未跑，本执行环境无 docker、无到测试机通路；步骤见回执 §3。
- **PR**：指 `batch/mg-09`，PR 阶段不构建镜像，未合并、未动 PR #65。

## 收口记录

- 6 条 tracking `#37–#42` 已关，各 issue 最后一条评论为批次回执。
- `#1` 已定稿并关闭：保留三角分布 `600/750/1200`，判据 11 均值改为 800–900；留言 id `7453620814`。
- `docs/05-issue索引.md` 已标 **42/42 全部关闭**。
- 曾写“众数降到 550”的 `600/550/1200` 不满足 `min ≤ mode`，已废弃；文档与测试注释已更正。

## 数值口径（已拍板）

**决定：方案 A。** 保留三角分布 `min=600 / mode=750 / max=1200`，理论均值 850；判据 11 的均值区间由 700–800 改为 **800–900**。代码、`merger` 默认常量、`rng.spec.ts` 断言均不变。

- 影响：T1 平均约 850ms，与 783ms 方案只差约 67ms，相对模型响应时间可忽略。
- 若未来要更快的合并窗口，再另开契约变更，可选 `550/600/1200`、`600/600/1150` 或 `600/750/1000`（均值均 783.3）。

## 已拍板事项（2026-12-06）

- **演示节奏**：不着急演示；不追赶演示节点，先做环境与内网准备。
- **出站路径**：当前到生产切换前继续 `platform.turn` NDJSON；C7 SSE 后置，待补“会话→房间”装配与 C7 token 对齐。
- **模型接入**：网关不接模型；网关只负责把入站消息发布到 NATS。`im-bridge`/platform 的引擎 adapter 在目标内网配置，当前测试机 mock/错误回执不算网关回归。
- **验收环境**：当前只在 amd64 测试机验证；ARM64/麒麟暂缓，等机器到位后按「ARM64 攒批池」一次性验收，不零散做。
- **离线交付范围**：先只做 gateway + im-bridge；Synapse/Element/NATS/PG/platform-core 现场已有或另做整栈包。
- **安全收口**：共享演示前关闭开放注册、限制 9000 网卡；内部 token/PG 口令排维护窗轮换；C7 401 按出站路径决定是否现在修。
- **FileDeliverer**：演示不含文件则延后接线；要演示文件发送再补平台 deliverable 事件。
- **HA**：首版接受单副本与强杀丢未 flush 的窗口；多副本/持久化等待定时器后续再做。
- **PR/分支保护**：私有免费仓库 403，暂靠人工纪律；不阻塞交付。

## ARM64 攒批池（暂缓，等机器到位一次性做）

- ARM64 镜像构建：arm64 构建机或 `docker buildx --platform linux/arm64`，产出 `dsh-matrix-gateway:<ver>`。
- 麒麟 V10 / k3s ≤1.30 + cgroup v1 真机安装（4.19 内核不能用 k3s 1.36）。
- 目标机跑 `install.sh`、`verify.sh`、`e2e.sh`，确认 Pod Ready、healthz 200、NDJSON 回复。
- 离线包 `--arch arm64` 构建、分卷校验、镜像导入与幂等重装。
- `deploy/k8s` 的 NetworkPolicy、exec 探针、NodePort 在 ARM64 集群复验。
- 以上条目先不零散开工；机器到位后合并成一批，一次验收。

## MG-06 · C7 出站切换（2026-12-07 开工）

- **目标**：出站主链路从 `platform.turn` NDJSON 切到 C7 AG-UI 投影，保留 NDJSON 回滚。
- **决策**：`platform.turn` 仍做触发；C7 只读结果；首版先 `catchUp` 后投递，不做 `tail` 逐字流；首次切用 snapshot/当前游标做基线；`OUTBOUND_MODE=ndjson|c7` 开关，默认 `ndjson`；测试机 token 批次内对齐；启动全量补偿、ARM64、离线包、模型接入均后置。
- **组织**：批负责人只拆单/派单/评审/合并/验收；I1～I8 一人一 issue，文件所有权见批次文档。
- **批次文档**：`docs/07-C7出站切换批次.md`（issue 表、DAG、门禁、验收）。
- **收口条件**：`typecheck` + `test` 绿；测试机 c7 模式 e2e 有回复；`outbound_cursor` 前进；重启后不重复；`OUTBOUND_MODE=ndjson` 可回滚。
- **拆单核对（2026-12-07，批负责人）**：原表 I3/I4 与仓库已有 `RunAggregator`/`OutboundReconciler` 重复，I5/I6 文件所有权错位，I6 漏 compose 清单。已改单，见 `docs/07` §4.1；派单以 §4.1 为准。核对结论：`reconcile.ts`(delta+catchUp+游标+deliveryKey)、`outbound-pipeline.ts`(稳定 txnId)、`store.ts`(outbound_cursor) 全部现成，I2/I3/I4 只补缺口，不重写。
- **派单波次**：W1 = I1/I2/I3 并行；W2 = I4；W3 = I5；W4 = I6；W5 = I7（真机）；W6 = I8。每个 issue 一分支 `issue/mg-06-Ix` → PR 指 `batch/mg-06`。
- **收口结论（2026-12-07）**：**代码收口，真机正向受阻（外部前置：平台侧引擎）**；本批不标 DONE。
- **代码**：I1–I6 + I9 已全部 squash 合并进 `batch/mg-06`；单测 28 文件 / 289 例全绿；`tsc --noEmit` 干净。
- **真机通过项**：token/通路对齐、模式切换（c7/ndjson）、回滚、验收脚本交付四项通过。
- **未取得项**：c7 正向（收到回复 + 游标前进 + 重启不重复）未取得。根因：平台侧 `platform-core` 现为进程内 `mock` 适配器，不经 `engine-bridge` → NATS `DSH_SESSIONS` 无事件 → C7 投影恒空（`events count=0`）；mock 回复走真实入站路径可收到 Matrix 文本，但不进 C7 投影。
- **跟踪**：GitHub issue #59（`[MG-06-I10]`）。解除条件：平台侧接一个经 `engine-bridge` 出事件的引擎（内网千问或桥接型 mock profile），或经同意的 fixture 事件；再接 c7 正向验收。
- **证据指针**：PR #51–#58、#60；issue #43–#49、#57、#59；现场备份 `~/dsh-b30/deploy/compose/docker-compose.yml.bak-mg-dshbridge`；现场状态 adapter=mock、出站模式 ndjson。
- **fixture 补充验收（2026-12-08）**：投合成 canonical 事件（只投专用会话、只追加、平台保持 mock）后，`snapshot → catchUp → 投递` 整链真机跑通——`mock-25` 单 run（seq 0–4）投影 7 条 AG-UI、`canonicalSequence=4`/`resyncRequired=false`、游标 0→7、Matrix 回执 `C7ONE-565-R1`；`mock-21` 六 run（seq 0–29）投影 42 条、游标 3→42（turn 内只到 3，下一轮补齐到 42，符合设计）。**口径不变：代码收口、真机正向待平台引擎，MG-06 不标 DONE，#59 继续挂。** 两条观察已入 `docs/07` §6.1：①平台 mock store 要求本会话首条 canonical `sequence=0`（从 1 起编号永久 `catch-up 未补齐`）；②同页多 run 的 txnId 冲突只落首条，桥重启后积压补齐会命中，建议另立单。事件区间：NATS `DSH_SESSIONS` stream seq 223–317（95 条，保留未删，仅 `dsh.session.mock-*.event`）；跑完已恢复 `OUTBOUND_MODE=ndjson` 并清掉 fixture 会话行。



## MG-07 · 多智能体路由 + AppService 身份注册（2026-12-10）

- **状态**：代码、单测、测试机真机业务验收通过；ARM64 镜像已推 ACR；PR #63 已创建（待合并）。
- **分支**：`batch/mg-07`，基于 `batch/mg-06` / `9126968`；PR #63 → `batch/mg-06`；台账与回执随 PR 入仓。
- **根因**：`app.ts:58` 改前 `agentForRoom` 在 `rooms: []` 时无条件回落 `agents[0]`，随后只用 pilot 的 mxid 比对 `m.mentions`，`@dsh-coder`/`@dsh-ops` 必判 `no_mention`；合并桶又缺 agentId。`identity.ts` register 缺 `type: m.login.application_service`（400）、profile 缺 `?user_id=`（403）、profile 失败只 warn、启动不调 `ensureUser`，`identity_map` 长期 0 行。
- **改动**：新增 `routing.ts`（mention 精确 mxid → body `@localpart` 词边界 → 私聊唯一 `@dsh-*` 成员 → 配置首个回落）；多命中按 `GW_AGENTS` 顺序取首个并写 `agent.route.multi_mention_ignored`；合并桶加 agentId；自激过滤前移；`room.ts` 暴露 `joined_members`；`identity.ts` 补 register type/409 幂等/profile `user_id`/fail-closed/`ensureConfiguredIdentities`；`store.ts`+`schema.sql` 落 `identity_map.agent_id`；bootstrap 启动供给；release.yml 改 QEMU+Buildx 双架构；新增 `lint`（strict tsc，不引入 ESLint）。
- **测试**：`npm run typecheck`、`npm run lint`、`npm test -- --exclude '.work/**'` 全绿（29 files / 308 tests）。
- **真机验收（测试机 192.168.66.10，真实 Synapse + mock 平台）**：三 agent 同群分别 @ 三个都回，session_map 三行不同 session（`mock-25/27/29`）；私聊 @dsh-coder 只有 coder 回（`mock-31`），pilot 不回；单消息双 @ 只 pilot 回（`mock-33`），审计 `agent.route.multi_mention_ignored` 记录 ignored `["dsh-coder"]`；重启网关无 400/403，identity_map 仍 3 行。原始输出见 `docs/08-MG-07-路由与身份修复回执.md`。
- **ARM64 镜像**：`dsh-agent/dsh-matrix-gateway-test:mg07-arm64-1`，digest `sha256:0577739b0c30bb55b38978f834e0b83d73c3be2376ca960f841dc0d193267580`，架构 `arm64/linux`；buildx 首次带 attestation 被 ACR 拒绝，补 `--provenance=false --sbom=false` 后成功，release.yml 已同步。
- **未覆盖**：ARM64 集群 `8.130.172.199` 因无可用 SSH/kubeconfig 未接入；真机验收在测试机 amd64 compose 完成。平台为 mock，验收路由/身份/session/audit，不代表模型质量。
- **红线核对**：未改 im-bridge 出站、NATS subject、`OUTBOUND_MODE` 语义、GW_AGENTS schema、Matrix 协议层；未引入新依赖；`rooms: []` 仍为不限房间。

## MG-08 · 出站正文剥离思维链（2026-12-10）

- **状态**：代码、单测、真实模型 Matrix 主判据、六条回归中可复现部分通过；ARM64 镜像已推 ACR；PR #64（目标 `batch/mg-07`）。
- **分支**：`batch/mg-08`，基于 `batch/mg-07` / `fa53a65`；代码 commit `7c1c9fd`，回执与台账随后入仓。
- **根因**：`outbound.ts:92-102` 改前 `normalizeEvent()` 对所有 `stream.delta` 一律映射 `TEXT_MESSAGE_CONTENT`，`:97-100` 只取 `text`/`delta`，不看 `kind`；`RunAggregator.push()` `:120-129` 无条件 `this.text += event.delta`，`RUN_FINISHED` 直接交出。平台 NDJSON 已分 `kind=thinking`（index 0）和 `kind=text`（index 1），网关把两段粘成 1360 字。
- **改动**：新增 `deltaChannel()`（`kind`/`channel`/`channel_kind`，保留 present）、`isThinkingChannel()`（thinking/reasoning/thought/analysis）；`normalizeEvent()` 对 `stream.delta`/`TEXT_MESSAGE_CONTENT` 有通道字段时 thinking→`CUSTOM`、非 text→`CUSTOM`+debug、text 才进正文；无通道字段老格式维持正文并 debug，不按位置猜。`RunDone.suppressed`；`hasDeliverableText()` Unicode 字母/数字/表情；`RUN_FINISHED` 保留 `this.text || event.text` 兜底，空/空白/纯标点返回 `text:'' + suppressed:true` 并 warn。
- **测试**：`npm run typecheck`、`npm run lint`、`npm test` 全绿（29 files / 314 tests；`outbound.spec.ts` 13 tests）。原始输出见 `docs/08-MG-08-出站思维链分流回执.md`。
- **真机主判据（测试机 192.168.66.10，真实 `platform-core + engine-bridge + ark-shim`，模型 `glm-5-3-flash-260828`）**：房间 `!RIQKCsd4IhVmswr7sMUcFecmzShj1aCsxnrcPAO2BAg`，回复 `$cVxXjExnxrlrmqDMNUIC-zNgl5fuhNlBQq7zueZINgU`，正文 139 字，`contains_reasoning_markers=false`，`RESULT=PASS`，端到端 12104ms。正文 delta 在 `+4532.2ms`，thinking delta 在 `+4520.5ms`；正文不含 thinking。
- **只有思考**：直接 `/turns` 6 行，仅两条 `kind=thinking`，`stream.done.text=""`、`finishReason=tool_calls`；真实 Matrix 房间 `!nC7CpZf3FpWMipCZT5AKJPefQCapzO9UStdzfrrzYhM` `pilot_message_count=0`；im-bridge 原始日志 `[outbound] RUN_FINISHED 正文为空或仅标点，跳过投递 { runId: '', textLength: 0 }`。
- **六条回归**：DM coder 4025ms、群聊 pilot/coder/ops 6037/6030/16080ms、双 @ 只 pilot 6033ms，均 PASS；短消息合并两条 300ms 内只回一条 `body="收到\n收到"`；重启网关后同房间同用户仍回复，`session_map` 一行 `s-x5gyut15`；`identity_map` 3 行。
- **ARM64**：`dsh-agent/dsh-matrix-gateway-test:mg08-arm64-1`，单架构 OCI manifest，digest `sha256:19e96bdfdbd530ea692d4cb3006907f3b966ea43c353caaf7c93a481d445128f`，config `architecture=arm64/os=linux`；QEMU 下 `node --version` 返回 `v24.24.0`。
- **未覆盖**：任务点名 `qwen4-35b-a3b` 在 ARK 返回 `InvalidEndpointOrModel.NotFound`，实际用 `glm-5-3-flash-260828` 同契约验证；ARM64 集群 `8.130.172.199` 无可用 SSH 凭据/kubeconfig，未在该集群部署；测试机仍临时使用 `dsh-matrix-gateway:mg08`，旧 `dev` 容器已 stop，port-forward 13100 仍在运行。
- **红线核对**：只改 `outbound.ts` 与其单测；未改 im-bridge NATS 消费/投递时序、`OUTBOUND_MODE` 语义、平台归档、shim 映射；未引入新依赖。

## 关键约束

- preset 留空：`AgentSpec.preset === ''` 时 `openSession` 不传 `metadata`
- 出站最终复用 C7、不写 NATS 消费者；演示阶段先走 `platform.turn` NDJSON，C7 SSE 待接主链路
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
| VM 传文件 | `python C:\Users\MR\AppData\Local\Temp\mm_put.py <本地> <远端>` |
| 重新部署 | 本地 `git archive` 打包 → 上传 → VM 上 `rm -rf ~/dsh-mg && tar xzf` → `docker build -f deploy/docker/Dockerfile -t dsh-matrix-gateway:dev .` → 重传 `.env` → `docker compose -p dsh-mg up -d` |
| 一键验收 | VM 上 `cd ~/dsh-mg && bash scripts/e2e.sh` |
| 恢复/撤回验证 | VM 上 `bash scripts/recover-test.sh <roomId> <userId>`（需先有一次 e2e 产出房间） |
| 文件收发验证 | VM 上 `bash scripts/file-test.sh <roomId> <userId>`（入站 m.file + 出站三分支） |
| C7 对账验证 | VM 上 `bash scripts/reconcile-test.sh`（自建会话跑两轮，三次进程验证续传） |
| k8s 清单自检 | `node deploy/k8s/validate.mjs`（192 项，纯 Node 无依赖） |
| k8s 渲染 | `kubectl kustomize deploy/k8s/base`（或在 VM 上 `kubectl kustomize deploy/k8s/overlays/test-k3s`） |
| k8s 真机验证 | VM 上 `kubectl apply -k deploy/k8s/overlays/test-k3s`，NodePort `30900/healthz`；完事 `kubectl delete -k` 同一路径 |
| 离线包自检 | `node deploy/offline/validate.mjs`（101 项） |
| 离线包构建 | 构建机 `bash deploy/offline/build-offline.sh --version <ver> --image <ref> --arch arm64 --volume 512m` |
| 离线包安装 | 目标机 `bash scripts/install.sh --config config.env --secrets secrets.env`（在解包目录里） |

## 踩过的坑

- 注册模板 `namespaces.users[].regex` 必须用单引号，双引号会让 Synapse YAML 解析崩
- `git push` 的 stderr 会被 `$ErrorActionPreference='Stop'` 当致命错误，push.ps1 已改 `Continue` + 判 `$LASTEXITCODE`
- Node 调 `api.github.com` 必须 `NODE_OPTIONS=--use-system-ca`
- PowerShell 双引号字符串里的 `\n` 是字面量，改多行代码要用 Edit 工具，别用 Replace
- `Rng` 是函数 `rng()`，不是对象方法
- `.work/lock` 残留：先确认没有 node 进程再删
- **Node 24 不支持 `.js → .ts` 说明符解析**：运行镜像必须构建期 tsc 出 `dist`（`tsconfig.build.json` + `deploy/docker/prepare-runtime.mjs`）
- **nats.js 裸 `config` 绑 durable 时 `deliverTo` 不生效**：消费者 pending 永远不推；必须 `consumerOpts()` + `deliverTo`（`packages/im-bridge/src/index.ts`）
- **`@dsh-*` 是自激命名空间**：e2e 测试用户不能用这个前缀，否则网关按 `self` 丢弃
- **AS sender 不在房里**：出站必须以智能体 localpart 发（信封 `agentLocalpart`），用 `@dsh-gateway` 会 `M_FORBIDDEN`
- **platform-core 重启后 session 失效只报 NDJSON error**：bridge 需识别 `已关闭/不存在` 并重开重试
- 测试机 platform-core 目前是 `DSH__ENGINE__ADAPTER=mock`，回复内容是 mock 文本，不代表模型能力
- **AS 事务入口只收 `PUT`**（`/_matrix/app/v1/transactions/:txnId`），POST 一律 404；手动重投要用 PUT
- 网关重启会丢内存短窗（kill -9 场景）：已进 `processed_events` 的消息 Synapse 不会重推，属于已知窗口；优雅停机走 `app.close()` 会 flushAll
- 出站文件：平台还没有 deliverable 事件（mock 引擎不产出），`FileDeliverer` 已就绪待接线；10MB 阈值是契约固定值
- 改完网关代码必须重新 `docker build`，`docker compose up -d` 不会自动重建镜像；验证前先 `docker exec matrix-gateway grep -c <新符号> dist/...` 确认镜像版本
- **kustomize 补丁要带 `metadata.namespace`**：base 资源显式写了 `namespace`，叠加层的 strategic merge patch 不带 namespace 会报 “no matches for Id ... [noNs]”
- **k3s（kube-router）出站 `ipBlock` 对节点自身 IP 不生效**：策略里写 `192.168.66.10/32`，Pod 仍然 ECONNREFUSED；空规则立刻可达。测试叠加层因此整体放开出站，生产用 `namespaceSelector`
- **默认拒绝下别用 httpGet 探针**：kubelet 探针源地址是节点 IP 会被拦；清单统一用容器内 exec + `fetch 127.0.0.1`
- 命名空间开了 `restricted` 后，`kubectl run` 默认参数会被准入拒绝（这是预期，验证时别当成故障）
- C7 投影只活在 platform-core 进程内存：平台重启后旧会话要重新 open 才有投影；NATS 之后的新事件照常进
- 真机脚本里的 C7 检查要用容器内 env（`C7_INTERNAL_TOKEN`），宿主机 curl 拿不到
- **7z 不保留 Unix 可执行位**：离线包里的脚本一律 `bash scripts/xxx.sh` 调，别 `./scripts/xxx.sh`
- **`kubectl apply -k` 会用 base 的默认 ConfigMap 覆盖现场配置**：离线 overlay 用 `$patch: delete` 删掉 base 的 `dsh-mg-config`，由 install.sh 用 `config.env` 生成
- **`deploy/matrix/registration.yaml` 已移出仓库并 gitignore**（#35）：只留 `registration.template.yaml`；生成文件带真 token，禁止入仓。AS token 已于 2026-12-06 轮换
- **Synapse 的 registration.yaml 必须 644**：容器里 Synapse 以非 root 跑，600 会启动失败 `PermissionError: /data/registration.yaml`；改权限后 `docker restart matrix-synapse`
- **查 `joined_members` 不要在 invite/join 事件上查**：幽灵还没进房会 403「Appservice not in room」，负缓存会吃掉紧随其后的首条消息。只对 `m.room.message` 查，失败只缓存 1s
- **媒体外链默认拒绝**：`MATRIX_HS_URL` 只用于 mxc；外部文件下载必须显式配 `externalHostAllowlist`，否则 FileDeliverer 回退成文本链接（这是 #35 的 SSRF 修复）
- **sender 只认 `@dsh-*:<本 homeserver>`**：`mxid.ts` 会拒绝其他命名空间/服务器；NATS 信封里的 `agentLocalpart` 也过这一层
- 离线包真机演练时依赖都在宿主机 docker：临时加 egress 全放行策略才能跑通；生产清单仍按 namespaceSelector
