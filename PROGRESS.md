# DSH Matrix 网关 · 进度台账

> 跨会话接力靠这份文件。每轮：读「当前状态」→ 做「下一步」第一条 → 绿了提交 → 回来改这里。

更新时间：2026-12-06 12:35 (CST)

## 当前状态

- 分支 `main`，最近提交：`5af4d50`（#34 离线包）、`6df33e1`（#33 k8s 清单）、`def215a`（#30 C7 游标续传）
- 测试：**213 passed / 21 spec**，`npm run typecheck` 干净
- GitHub 未关 issue：**11 条**（6 tracking + 5 子 issue：`#1 #10 #11 #35 #36`）
- 已关闭：MG-01 I1–I6、MG-02 I1–I9、MG-03 I1–I5、MG-04 I1–I5、MG-05 I1–I3（含 #32 #33 #34）、#20 #21 #22 #23 #25 #26 #27 #28 #31

### 链路现状（真机跑通 ✅）

```
Matrix 事务 → http.ts → app.ts(判定/幂等/合并/映射) → NATS ORG_EVENTS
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
- 对账语义：`outbound_cursor` 只前进（handler 成功才提交）；每页带稳定 `deliveryKey = c7:<sessionId>:<cursor>`，`OutboundPipeline` 据此派生 Matrix `txnId`，重放同页 Synapse 去重；`resyncRequired` 走 `onResync` 显式标记
- 幂等三层：网关 `processed_events`（Matrix event_id）→ im-bridge `run:<eventId>` 收据（NATS 重投只执行一次，成功才落）→ 出站 `txnId` ULID
- `deploy/docker/Dockerfile`：多阶段（deps/build/runtime），镜像 **233MB**，运行镜像只带 dist + prod 依赖，`USER node`
- 测试机部署：compose project `dsh-mg`，文件 `/home/raticat/dsh-mg/deploy/compose/docker-compose.yaml`，`.env` 在**同目录**（含 4 个 token + MATRIX_SERVER_NAME/MATRIX_HS_URL；源码重解包后必须重传）

## 环境已做的变更（测试机 192.168.66.10）

- `platform-core` 注入 6 个 `DSH__C7__*`（备份 `docker-compose.yml.bak-1206`），`/agui/snapshot` 已从 404 → 401
- **2026-12-06 10:30 复核**：平台 compose 在 10:05 被改回 `dsh-bridge` 且 C7 六项全丢（C7_DISABLED）。已在 `dsh-b30/deploy/compose` 重新补上六项（备份 `docker-compose.yml.bak-mg-c7`），`C7_INTERNAL_TOKEN` 从网关容器同步进 `.env`，重启 platform-core 后 C7 恢复（快照 404 变 SESSION_NOT_FOUND，属正常）
- 平台引擎适配器现在是 `dsh-bridge` 且无 `DEEPSEEK_*` 凭据：能跑通链路但 turn 报 `Invalid URL`，e2e 收到的是错误回执（属环境，不是网关回归）。要恢复成功回复需切回 mock（备份 `docker-compose.yml.bak-mg-mock`）
- `platform-core` **引擎适配器临时切 `mock`**（`DSH__ENGINE__ADAPTER: "mock"`，备份 `docker-compose.yml.bak-mg-mock`）：原 `dsh-bridge` 缺模型端点，turn 报 `INITIALIZE_FAILED: Invalid URL`。接真实引擎时切回
- Synapse 挂 AS：`/home/raticat/matrix/synapse-data/registration.yaml`；`homeserver.yaml` 追加 `app_service_config_files`（备份 `.bak-1206`）
- **AS token 实际值（2026-12-06 校验）**：as_token=`19c272a5ec174f59ca58647e246de4fbbba290da1ec067e7505bc87992521191`，hs_token=`771dbb98d872217d73867278ec63270a2cca9f2534ad36e38f8a92a4eb8b6d1f`（早期笔记里的 0cafbf/38165 已失效）
- AS 命名空间独占：注册 `dsh-probe` 返回 `M_EXCLUSIVE`；e2e 用户必须用非 `dsh-` 前缀
- platform-core 内部令牌 = `DSH__ARCHIVE__INTERNALTOKEN` = `0d7047feb296d30b5f0bbf67402a6063`
- **测试机 k3s**：单节点 `raticat`（v1.36.5+k3s1，amd64，containerd），kubectl 在 `/usr/local/bin/kubectl`；网关镜像已 `docker save` + `sudo k3s ctr images import` 成 `docker.io/library/dsh-matrix-gateway:dev`。k8s 验证用的 `dsh-mg-test` 命名空间已删干净，`dsh-mg` 生产命名空间未创建

## 下一步（按序做，一条一轮）

1. **#35 MG-05-I4**：安全评审（token / ACL / 注入面）
2. **#36 MG-05-I5**：运维手册
3. **MG-01 尾巴**：#10 定时器边界（假时钟/并发桶/dispose）、#11 1000 桶并发 flush
4. **收口**：docs/05 issue 索引（无状态列，只核对链接）→ 关 6 条 tracking → PROGRESS 标 DONE → 提示用户删定时任务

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
- **`deploy/matrix/registration.yaml` 带真 token 且已入仓**（测试环境 as/hs token）：安全债，留给 #35 处理（移出仓库 + gitignore + 轮换）
- 离线包真机演练时依赖都在宿主机 docker：临时加 egress 全放行策略才能跑通；生产清单仍按 namespaceSelector
