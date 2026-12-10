# MG-09 回执：IM 主动消息壳 im-mcp（最小可演示版）

日期：2026-12-10（CST）
分支：`batch/mg-09`，基线 `batch/mg-08` / `decb718`
PR：https://github.com/BuleFACE/dsh-matrix-gateway/pull/65（目标 `batch/mg-08`，**未合并，等用户验收**）
契约：`docs/09-MG-09-IM-DM主动消息壳批次.md`（随本 PR 入仓，§3 为冻结契约）

范围：新增 `packages/im-mcp` 与网关内部端口（`internal-http.ts` / `dm-service.ts` / `dm-room.ts` / `dm_room_map`），改 `config.ts`/`index.ts`/`store.ts`/`schema.sql`/compose/Dockerfile/安全与运维文档。
**不动**入站链路（AS 事务 → NATS → im-bridge → platform）、不动 `OUTBOUND_MODE` 语义、不动触发判定、不碰平台侧。

## 1. 交付物

| 项 | 位置 |
|---|---|
| 冻结契约 + issue 表 + DAG | `docs/09-MG-09-IM-DM主动消息壳批次.md` |
| 存储层 `dm_room_map` | `packages/gateway/src/schema.sql`、`store.ts` |
| 内部端口 HTTP 层 | `packages/gateway/src/internal-http.ts` |
| DM 房间原语 | `packages/gateway/src/dm-room.ts` |
| DM 服务编排 | `packages/gateway/src/dm-service.ts` |
| 配置与装配 | `packages/gateway/src/config.ts`、`index.ts` |
| MCP 壳（stdio，零依赖） | `packages/im-mcp/**` |
| 回环联调 + demo | `packages/gateway/test/im-dm.integration.spec.ts`、`scripts/im-dm-demo.mjs`、`scripts/im-dm-demo.sh` |
| 安全评审 | `docs/05-安全评审.md` SEC-12 改判 + SEC-20 + §9 |
| 运维手册 | `docs/06-运维手册.md` §7.6 配置/启停、§5.12 分诊、审计 SQL、已知限制 17–21 |

提交（一 issue 一 commit）：

```text
8366df1 [MG-09-I8] 回环联调：真 HTTP+真 MCP 子进程+假 Synapse 集成测试 7 例 + demo 脚本（loopback/real）
c316307 [MG-09-I9] 安全评审补 SEC-20 主动消息面 + 运维手册补配置/分诊/巡检
b804b5d [MG-09-I6] 配置与装配：GW_INTERNAL_* / IM_DM_ALLOWLIST / 内部端口启停 + compose 回环映射
bdbdaf7 [MG-09-I7] im-mcp 包：零依赖 MCP stdio（im_open_dm/im_send_message）+ 镜像接线
407c2f7 [MG-09-I5] DM 服务编排：白名单/同域/非同 agent/4000 上限 + 复用不建房 + 三类审计
829388b [MG-09-I4] DM 房间原语：createRoom(is_direct) + invite 幂等补发
d814a58 [MG-09-I3] 内部端口 HTTP 层：X-Internal-Token + 三条白名单路由 + 64KiB 上限
e85e380 [MG-09-I2] dm_room_map 存储层：表/唯一索引 + getDmRoom/putDmRoom（内存与 PG 一致）
76b6e03 [MG-09] 契约与批次文档：IM 主动消息壳最小版（内部 API/dm_room_map/白名单/MCP）
```

改动规模：30 个文件、+4064 / −11（含测试 1500+ 行与文档）。

## 2. 链路（实装形状）

```text
MCP 宿主 ──stdio JSON-RPC──► im-mcp（单实例绑定 AGENT_ID）
                              │  POST /internal/im/dm/ensure   {agentId,targetMxid}
                              │  POST /internal/im/messages    {agentId,targetMxid,text,txnId}
                              ▼  X-Internal-Token（:9002，独立端口）
                        网关内部端口（internal-http.ts）
                              ▼
                        dm-service（白名单/同域/非同 agent/4000/审计）
                     ┌────────┴─────────┐
              dm_room_map(PG)      dm-room 原语 + MatrixSender
                     │                  │  createRoom(is_direct) / invite
                     ▼                  ▼
               复用/落地映射        Synapse（AS 身份 @dsh-pilot）
```

入站不变：用户在该 DM 房间回复 → AS 事务 → NATS → im-bridge → platform → 既有 `OutboundPipeline` 原房间投递；房间成员恰为 2 人且含 agent，既有 `trigger` 判 DM，仍是同一 agent。

## 3. 与契约的差异（已在批次文档回填的以回填为准）

| # | 差异 | 处理 |
|---|---|---|
| 1 | 契约 §3.3 漏登记网关侧正文上限 `IM_DM_MAX_CHARS`（代码默认 4000） | **已回填 §3.3**；im-mcp 侧另有客户端预检 `IM_MCP_MAX_CHARS` |
| 2 | `POST /internal/im/messages` 响应额外回 `txnId`（契约只列 `textLength`） | 追加字段，供排查与幂等对账；MCP 对外出参仍按契约四项，不含 txnId |
| 3 | 错误体可带 `error.detail`（契约 §3.2 只列 code/message） | 用于 502 带 `upstreamStatus`、`TEXT_TOO_LONG` 带 `limit`/`length` |
| 4 | MCP 未知工具 `UNKNOWN_TOOL`、参数类型错 `INVALID_INPUT`（契约 §3.6 未定义） | 走 `isError:true`，不改两条工具的冻结形状 |
| 5 | `dm-room` 原语多一个可选 `sleep?` 注入 | 仅测试重试节奏，缺省 200ms，与 `identity.ts` 写法一致 |
| 6 | 工具表由对象字面量改封闭 `Map` | 评审发现原型链键（`constructor`/`__proto__`）可被 `tools/call` 命中，已修 + 2 例回归 |

## 4. 红线核对（含落点与对应用例）

| 红线 | 落点 | 用例 |
|---|---|---|
| S1 非白名单 403 **且不建房** | `dm-service.resolveAgent()` 先于 `ensureRoom()` | `dm-service.spec.ts`：`TARGET_NOT_ALLOWED` 时 `createDirect` 调用 0 次 |
| S2 身份只来自配置 | `mcp.ts` `RESERVED_ARGS`+`warnReserved`；`gateway-client` 用实例 `agentId` | `protocol.spec.ts`：多传 `agent_id`/`sender` 被忽略且请求体不含；`im-dm.integration`：`AGENT_ID=dsh-ghost` → `UNKNOWN_AGENT` |
| S3 不接受模型指定房间 | `internal-http.ts` 只解析 `agentId/targetMxid/text/txnId` | `internal-http.spec.ts`：多传字段忽略 |
| S4 MCP 不持 AS token | `packages/im-mcp/**` 无 `/_matrix/`、无 `MATRIX_*` | `grep -r "_matrix/\|MATRIX_AS_TOKEN\|MATRIX_HS_URL" packages/im-mcp/src` → 仅注释与 `RESERVED_ARGS` 命中 |
| S5 内部端口最小暴露 | 独立 9002；`timingSafeEqual`；未设 token 不监听；compose `127.0.0.1:9002:9002` | `internal-http.spec.ts` 401 三例；`config.spec.ts` 默认 `token undefined`、短 token 启动失败 |
| S6 无通用代理 | `ROUTES` 三条写死，其余 404 | `internal-http.spec.ts` 未知路径/方法 404 |
| S7 审计不落正文 | `dm-service` 三类 action，detail 仅元数据 | `dm-service.spec.ts` 三类齐全；loopback 场景 7 断言 proactive detail 不含正文 |
| S8 同域、禁 agent→agent | `resolveAgent()` | `dm-service.spec.ts`：`CROSS_DOMAIN_TARGET`、`TARGET_IS_AGENT` |

## 5. A/B 档证据（本机原始输出）

### 5.1 静态与单测

```text
$ PATH=/opt/nodejs/24/bin:$PATH npm run typecheck
> dsh-matrix-gateway@0.1.0 typecheck
> tsc -p tsconfig.json
TYPECHECK_EXIT=0

$ npx vitest run
 Test Files  35 passed (35)
      Tests  399 passed (399)
   Start at  17:54:28
   Duration  19.66s
```

基线为 29 文件 / 314 例；本批新增 spec：`dm-room.spec.ts`(14)、`internal-http.spec.ts`(14)、`dm-service.spec.ts`(18)、`im-mcp/test/gateway-client.spec.ts`(5)、`im-mcp/test/protocol.spec.ts`(15)、`im-dm.integration.spec.ts`(7)，另在 `store.spec.ts`、`config.spec.ts` 追加用例。

远端 CI（`.github/workflows/ci.yml`，只跑 install/typecheck/lint/test，**不构建镜像**）：

```text
check-run  verify  completed  success   （commit a4df074）
```

### 5.2 回环集成测试（真实 HTTP + 真实 MCP 子进程 + 假 Synapse）

```text
$ npx vitest run packages/gateway/test/im-dm.integration.spec.ts
 Test Files  1 passed (1)
      Tests  7 passed (7)
  Duration  1.97s
```

链路：假 Synapse（`node:http`，校验每条请求的 `?user_id` 与 `Authorization: Bearer <as token>`）→ 真实 `createInternalServer`+`createDmService`+`createDmRoomPrimitives`+`MatrixSender`+内存 store → 真实 `tsx packages/im-mcp/src/main.ts` stdio 子进程。
覆盖：两工具清单、首次建房参数（`is_direct:true`/`invite:['@alice:hs']`/`preset:'trusted_private_chat'`）、第二次复用同 room 且 createRoom 仍 1 次、发送身份 `@dsh-pilot:hs`（非 alice、非 `dsh-gateway`）、非白名单不建房、4001 字符零请求、外来 agent 404。

### 5.3 demo 脚本（B 档）

```text
$ bash scripts/im-dm-demo.sh --mode=loopback
=== 场景 1：tools/list 仅两个工具，additionalProperties:false
PASS
=== 场景 2：首次 im_open_dm → created:true，createRoom 入参符合契约
[internal-http] request { method: 'POST', path: '/internal/im/dm/ensure', agentId: 'dsh-pilot', targetMxid: '@alice:hs', status: 200, durationMs: 35 }
PASS
=== 场景 3：第二次 im_open_dm → created:false、同一 room_id，不重复建房
[internal-http] request { method: 'POST', path: '/internal/im/dm/ensure', agentId: 'dsh-pilot', targetMxid: '@alice:hs', status: 200, durationMs: 3 }
PASS
=== 场景 4：im_send_message → event_id / text_length 正确，发送身份为 agent 虚拟用户
[internal-http] request { method: 'POST', path: '/internal/im/messages', agentId: 'dsh-pilot', targetMxid: '@alice:hs', status: 200, durationMs: 6 }
PASS
=== 场景 5：非白名单 → TARGET_NOT_ALLOWED，不建房
[internal-http] request { method: 'POST', path: '/internal/im/dm/ensure', status: 403, durationMs: 1 }
PASS
=== 场景 6：4001 字符 → TEXT_TOO_LONG，内部端口无请求
PASS
=== 场景 7：内存 store 仅一行映射；审计三类齐全且 proactive detail 不含正文
PASS
RESULT=PASS（7/7 场景通过）
EXIT=0
```

`--mode=real` 缺变量行为（不用默认值顶替）：

```text
$ bash scripts/im-dm-demo.sh --mode=real
缺少必填环境变量（real 档不提供默认值顶替）：
  - GW_INTERNAL_URL
  - GW_INTERNAL_TOKEN
  - AGENT_ID
  - IM_DM_TARGET
  - IM_DM_DENY_TARGET
EXIT=2
```

## 6. C 档真机：**未取得**（如实记录）

### 6.1 已核实的现场限制

- 本次执行环境是云沙箱 VM（`9.103.22.88`）：**无 docker**（`docker: command not found`），对测试机 `192.168.66.10:22` 的 TCP 探测为 `SSH_CLOSED`，没有该机的 SSH 密钥/别名，也没有该机的 `dsh-mg` compose 目录访问权。
- 因此：Element 用户收 invite → join → 看到消息 → 回复触发同一 agent、网关重启后 `dm_room_map` 仍在、`audit_log` 里 `im.dm.proactive` 实记录，**这四项一条都没在真机上取到**。
- loopback 只是 B 档回环联调，**不能当验收**；单测更不能。

### 6.2 在测试机 `192.168.66.10` 上取得 C 档的完整步骤（照抄可跑）

```bash
# 0. 准备（测试机 /home/raticat/dsh-mg）
cd /home/raticat/dsh-mg
# 0.1 取分支源码（或用已解包源码覆盖后重传 .env）
# 0.2 .env 追加（值不要复用 AS/HS/platform token）
#     GW_INTERNAL_TOKEN=$(openssl rand -hex 24)
#     IM_DM_ALLOWLIST=@<你的Element用户localpart>:192.168.66.10
#     IM_DM_MAX_CHARS=4000
# 0.3 df -h 先看根盘（单盘承载 docker+containerd+Harbor，可用 <15% 会驱逐）

# 1. 构建镜像（本批 PR 阶段不构建，需手动）
docker build -f deploy/docker/Dockerfile -t dsh-matrix-gateway:mg09 .

# 2. 起网关（内部端口只绑 127.0.0.1）
docker compose -f deploy/compose/docker-compose.yaml --env-file .env up -d --force-recreate matrix-gateway
docker exec matrix-gateway node -e "fetch('http://127.0.0.1:9002/internal/im/healthz').then(r=>r.text()).then(console.log)"
# 期望：{"ok":true,"service":"im-internal"}

# 3. 起 im-mcp（stdio，用同一镜像；挂到与网关同网络）
docker run -i --rm --network dsh-mg_dsh-net \
  -e AGENT_ID=dsh-pilot \
  -e GW_INTERNAL_URL=http://matrix-gateway:9002 \
  -e GW_INTERNAL_TOKEN=<同上> \
  dsh-matrix-gateway:mg09 node packages/im-mcp/dist/main.js
# 期望：stdin 打 {"jsonrpc":"2.0","id":1,"method":"initialize","params":{}} 有回包

# 4. 一键复验（放行 + 拒绝 + 复用 + 长度 + Element 核对清单）
GW_INTERNAL_URL=http://127.0.0.1:9002 \
GW_INTERNAL_TOKEN=<同上> \
AGENT_ID=dsh-pilot \
IM_DM_TARGET=@<白名单用户>:192.168.66.10 \
IM_DM_DENY_TARGET=@<非白名单用户>:192.168.66.10 \
MATRIX_HS_URL=http://127.0.0.1:8008 MATRIX_AS_TOKEN=<AS token> \
GW_PG_URL=<网关同一个 PG URL> \
bash scripts/im-dm-demo.sh --mode=real
# 期望：场景 1–5 全 PASS，末尾 RESULT=PASS

# 5. 重启后复用（C 档关键项）
docker restart matrix-gateway && sleep 8
#   重跑第 4 步的前两步，必须仍是同一个 room_id 且 created:false

# 6. 审计
psql "$GW_PG_URL" -c "SELECT action, room_id, sender_mxid, detail FROM matrix_gw.audit_log WHERE action LIKE 'im.dm.%' ORDER BY at DESC LIMIT 10;"
psql "$GW_PG_URL" -c "SELECT * FROM matrix_gw.dm_room_map;"

# 7. Element 人工确认（C 档主判据）
#   7.1 目标用户在 Element 看到 @dsh-pilot 的邀请 → 接受加入
#   7.2 加入后能看到第 4 步发出的消息（join 前消息按 Matrix 语义只在房内）
#   7.3 在该 DM 房间直接回复「收到」→ 同一 agent（@dsh-pilot）在同一房间回复
#       （入站走既有 AS→NATS→im-bridge，不需要额外配置）
#   7.4 psql 复查：session_map 里该房间一行、audit_log 有 im.dm.proactive
```

C 档四项判据（真机跑完请回填本节）：
1. Element 收到 invite → join → 看到消息 → 回复能触发同一 agent；
2. 第二次调用复用同一 `room_id`；
3. 非白名单拒绝（403 且无建房）；
4. 网关重启后 `dm_room_map` 仍在、`audit_log` 有 `im.dm.proactive`。

## 7. 遗留与下一步

1. **C 档真机未做**（见 §6），本批按「代码收口、真机待验」结项，不标 DONE。
2. **k8s 清单未接内部端口**：`deploy/k8s/base` 未加 9002 与 `GW_INTERNAL_TOKEN`，生产部署另开单（当前未设 token 时网关行为完全不变，属安全默认）。
3. **PG 真库未跑**：`dm_room_map` 的 DDL 与 `ON CONFLICT` 只在单测里断言 SQL 文本，真库建表/覆盖写由 C 档第 6 步复核。
4. **复用分支不做二次成员校验**：房间成员被人为改动时不纠正，只补发 invite（SEC-20 §9.3-2）。
5. **审计写失败不阻断发送**（SEC-20 §9.3-4），只有日志告警。
6. **生产必须换动态 DM ACL**：demo agent 的 `rooms=[]` + `trigger=["dm"]` 是演示放宽（契约 §8）。
7. 后续可做（不在本批）：文件 DM、群聊、多 agent 路由、消息撤回/已读、MCP 侧重试幂等键透传。

## 8. 复现入口

```bash
cd /home/user/work/mg08 && git checkout batch/mg-09
PATH=/opt/nodejs/24/bin:$PATH npm run typecheck
PATH=/opt/nodejs/24/bin:$PATH npx vitest run
PATH=/opt/nodejs/24/bin:$PATH npx vitest run packages/gateway/test/im-dm.integration.spec.ts
bash scripts/im-dm-demo.sh --mode=loopback
bash scripts/im-dm-demo.sh --mode=real   # 需 §6.2 的环境变量
```

## 9. PR 状态

- PR #65 指向 `batch/mg-08`，**未合并、未打 tag、未构建镜像**（PR 阶段不构建）。
- 回执与本台账随 PR 入仓；合并前请先跑 §6.2 的 C 档并把结果回填 §6。
