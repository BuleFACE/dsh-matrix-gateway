# MG-10 回执：im-mcp 单进程 Streamable HTTP + 按路径区分 agent

日期：2026-12-10（CST）
分支：`batch/mg-10`，基线 `batch/mg-09` / `65b572a`（= PR #65 head）
PR：指 `batch/mg-09`，**未合并、未动 PR #65、PR 阶段不构建镜像**
契约：`docs/10-MG-10-im-mcp-HTTP多agent路由批次.md`（随本 PR 入仓，§3 为冻结契约）

范围：`packages/im-mcp` 从「单实例 stdio + 进程级 `AGENT_ID`」扩出「单进程 Streamable HTTP + 按 URL 路径区分 agent」；网关 DM 逻辑、入站链路、`OUTBOUND_MODE`、触发判定一律未动。

## 1. 交付物

| 项 | 位置 |
|---|---|
| 冻结契约 + issue 表 + DAG | `docs/10-MG-10-im-mcp-HTTP多agent路由批次.md` |
| HTTP 传输与会话绑定 | `packages/im-mcp/src/http-server.ts`（新，400 行） |
| 进程入口 | `packages/im-mcp/src/http.ts`（新，120 行） |
| 传输无核导出 | `packages/im-mcp/src/mcp.ts`（仅加 `TOOL_DEFS` / `invokeTool` / `ToolCallResult`，stdio 行为未动）、`src/index.ts`（追加导出） |
| 依赖 | `packages/im-mcp/package.json` + `package-lock.json`：`@modelcontextprotocol/sdk` 固定 `1.20.2` |
| 部署 | `deploy/compose/docker-compose.yaml`（新增 `im-mcp-http`）、`deploy/compose/.env.example`、`deploy/docker/Dockerfile`（EXPOSE 9003 + 注释） |
| 测试 | `packages/im-mcp/test/http-isolation.spec.ts`（新，443 行 / 14 例） |
| 安全与运维 | `docs/05-安全评审.md`（SEC-21 + §9.5）、`docs/06-运维手册.md`（§5.13 分诊、§7.7 配置、附录 A、已知限制 #22–#24） |

提交（一 issue 一 commit）：

```text
f7d3472 [MG-10-I4] 两 agent 隔离测试 14 例：同目标 MXID 断言两路 agentId、跨 URL session 拒绝且不派发
738a61a [MG-10-I5] 安全评审补 SEC-21/§9.5 路径即账号选择；运维手册补 §5.13 分诊与 §7.7 配置项
5e59f04 [MG-10-I3] 进程入口与部署接线：http.ts 入口 + compose 只绑 127.0.0.1:9003
0bcf8e3 [MG-10-I2] HTTP 传输核心：单进程 Streamable HTTP，路径即 agent，会话与身份强绑定
f3cb616 [MG-10-I1] 冻结契约：单进程 Streamable HTTP + 路径区分 agent；SDK 依赖固定 1.20.2
```

改动规模（不含本回执与台账）：14 个文件、+2512 / −25，其中测试 443 行、契约 178 行。

## 2. 链路（实装形状）

```text
MCP 宿主（任意支持 Streamable HTTP 的客户端 / b30 网关侧）
   │  POST/GET/DELETE  http://127.0.0.1:9003/mcp/<agentId>
   │  Mcp-Session-Id: <会话>
   ▼
im-mcp-http（单进程，node:http + StreamableHTTPServerTransport）
   ├─ 路由：/mcp/:agentId（POST/GET/DELETE）、/healthz；其余 404（不做代理）
   ├─ 身份：只取路径 :agentId → 不在 IM_MCP_AGENTS 即 404，不建会话不打网关
   ├─ 会话：sessionId → agentId 落进程内表；跨 path 复用 → 404 SESSION_AGENT_MISMATCH（不转交 transport）
   └─ 网关端口：每 agent 缓存一个 GatewayClient
         │  POST /internal/im/dm/ensure   {agentId,targetMxid}
         │  POST /internal/im/messages    {agentId,targetMxid,text,txnId}
         ▼  X-Internal-Token（网关 9002，MG-09 原样）
   网关内部端口 → dm-service（白名单/同域/非同 agent/4000/审计）→ dm_room_map + Synapse
```

部署形态：`im-mcp-http` 复用同一镜像（`command: node packages/im-mcp/dist/http.js`），**只挂 `dsh-net`、不挂 `matrix-net`、不持 AS/HS token**，端口只发布 `127.0.0.1:9003:9003`。

## 3. 验收

### A 档：单测 / 集成（✅ 本机取得）

- `npm run typecheck`：零报错。
- `npx vitest run`：**36 文件 / 413 例全绿**（基线 35 文件 / 399 例，新增 14 例，无回归）。
- 新增 14 例（`http-isolation.spec.ts`，真 HTTP + 假网关记录器，纯内置 `fetch`）：

| # | 断言点 |
|---|---|
| 1 | **两 agent 隔离（核心）**：`/mcp/dsh-pilot` 与 `/mcp/dsh-ops` 各 initialize + `tools/call`，发往**同一** `@alice:hs`；网关记录 agentId 严格等于 `['dsh-pilot','dsh-ops']` |
| 2 | pilot 的 session 打 `/mcp/dsh-ops` → 404 `SESSION_AGENT_MISMATCH`，且**网关零新增调用**（未转交 transport） |
| 3 | `/mcp/nope` → 404 `AGENT_NOT_FOUND`，会话表为 0、网关零调用 |
| 4 | 参数塞 `agent_id:'evil'` / `sender` → 200 且网关仍记 `dsh-pilot`，记录里无 `evil` |
| 5 | `/healthz`：`ok=true`、`agents` 两个值、`sessions` 随建会话增长 |
| 6 | DELETE 后旧 session → 404 `SESSION_NOT_FOUND`，会话表清空 |
| 7-12 | `SESSION_REQUIRED` / `INVALID_INPUT`（坏 JSON、数组 body）/ 413（错误体可读）/ 415 / 406 / 405+`Allow` / 非路由路径 404（`/internal/im/healthz`、`/mcp`、`/mcp/a/b`） |
| 13 | `jsonResponse=false`：initialize 回 `text/event-stream` + `mcp-session-id`，流内含 `serverInfo` |
| 14 | 网关 403 → `isError=true` 且 `error.code === 'TARGET_NOT_ALLOWED'` 原样透传 |

### B 档：回环（✅ 本机取得，编译产物 + 真 HTTP）

用**生产 tsc 产物**（`tsc -p tsconfig.build.json` + `prepare-runtime.mjs`，即镜像内同一条构建链）直接跑 `node packages/im-mcp/dist/http.js`：

```text
GET  /healthz                    → 200 {"ok":true,"service":"im-mcp","agents":["dsh-pilot","dsh-ops"],"sessions":0}
POST /mcp/dsh-ops initialize      → 200 + mcp-session-id: be710d92-…  （SSE 帧 data 含 serverInfo）
POST /mcp/nope   initialize      → 404
SIGTERM                          → exit 0（日志：shutdown requested {"signal":"SIGTERM"}）
```

网关侧是假实现（未连真网关/真 Synapse），故 B 档只证明「传输层 + 会话 + 身份 + 部署入口」可用。

### C 档：真机（❌ 本轮未取得）

本执行环境无 docker、无到 `192.168.66.10` 的通路，**真机未验**。可复制步骤（在测试机仓库根执行）：

```bash
# 1) 起栈（镜像由 Main 构建后本地导入，tag 见 deploy/releases/latest.yaml）
docker compose -p dsh-mg -f deploy/compose/docker-compose.yaml up -d matrix-gateway im-mcp-http
docker compose -p dsh-mg ps im-mcp-http
curl -s http://127.0.0.1:9003/healthz; echo   # 期望 200 + agents 含 dsh-pilot,dsh-ops

# 2) 两个 agent 各发一条到同一个 Element 用户（同一 MXID，注意 Accept 两个值都要给）
INIT='"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"1"}}'
SID=$(curl -s -D - -o /dev/null -X POST http://127.0.0.1:9003/mcp/dsh-pilot \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d "{$INIT}" | awk 'tolower($1)=="mcp-session-id:"{print $2}' | tr -d '\r')
curl -s -X POST http://127.0.0.1:9003/mcp/dsh-pilot -H "Mcp-Session-Id: $SID" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"im_send_message","arguments":{"target_mxid":"@alice:matrix.example.internal","text":"from pilot"}}}'
# 对 dsh-ops 重复一遍（新 initialize 拿新 SID，不要复用 pilot 的）

# 3) 判据
#   3.1 Element 目标用户收到两条 DM（两个房间或两个 agent 各自房间），发送者分别 @dsh-pilot / @dsh-ops
#   3.2 复用 pilot 的 SID 打 /mcp/dsh-ops → 404 SESSION_AGENT_MISMATCH（跨 URL 拒绝）
#   3.3 curl /mcp/nope → 404 AGENT_NOT_FOUND
#   3.4 psql "$GW_PG_URL" -c "SELECT agent_id, target_mxid, room_id FROM matrix_gw.dm_room_map;"
#       两行，agent_id 分别为 dsh-pilot / dsh-ops（说明网关侧确实按两个身份各建/复用房间）
#   3.5 psql "$GW_PG_URL" -c "SELECT action, agent_id, detail FROM matrix_gw.audit_log
#       WHERE action LIKE 'im.dm.%' ORDER BY at DESC LIMIT 10;"  两条 im.dm.proactive
```

C 档四项判据（跑完回填本节）：① Element 收到两条且发送者不同；② 跨 URL 复用被拒；③ 未知 agent 404；④ `dm_room_map` 两行、`audit_log` 两条 `im.dm.proactive`。

## 4. 可构建镜像性（供 Main 构建前核对）

- 依赖一致：`npm ci --dry-run` 通过（锁文件与 `packages/im-mcp/package.json` 一致，`@modelcontextprotocol/sdk@1.20.2` 已锁）。
- 生产构建链本机已实跑：`tsc -p tsconfig.build.json` → `deploy/docker/prepare-runtime.mjs` → 产物含 `packages/im-mcp/dist/{http,http-server,mcp,gateway-client,main}.js`，`package.json` 入口改指 `dist/index.js`。
- 运行阶段 `npm prune --omit=dev` 后 SDK 仍是生产依赖（写在 `packages/im-mcp/package.json` 的 `dependencies`），镜像内 `node packages/im-mcp/dist/http.js` 即 compose 的 command。
- Dockerfile 仅新增 `EXPOSE 9003` 与注释；构建阶段（deps/build）**未改**；PR 阶段不构建镜像。
- 结论：**可构建镜像**（本机无 docker，未实跑 `docker build`；构建与推送由 Main 执行）。

## 5. 残余风险（如实记录，与契约 §7 一致）

1. **路径即账号选择**：没有 per-agent token。**任何能访问 9003 的调用方，都能用任意已登记 agent 的 URL 发消息**（网关的白名单/同域/非同 agent 校验仍在，但「用哪个 agent」由调用方挑）。仅限内网演示、端口只绑 `127.0.0.1`。
2. 演示侧放宽：`IM_MCP_AGENTS` 默认只 `dsh-pilot`，compose 演示值加 `dsh-ops`；新增 agent 需同时改网关 `GW_AGENTS`。
3. 会话只存进程内存：重启即失效，客户端要重新 `initialize`（无持久化、无多副本共享）。
4. SSE 无 `eventStore`/断点重放：断线只能重连，重放语义由上层负责。
5. 无速率限制、无并发上限；网关调用超时沿用 MG-09 的 20s。
6. 失败 initialize 的对象回收只覆盖「transport 正常返回但未拿到 sessionId」路径；若 `handleRequest` 自身抛异常，新建的 Server/Transport 交由外层 500 处理、未额外兜底关闭（概率路径，已在 review 记录）。

## 6. 本批明确不做（核对用）

per-agent token / per-agent 端口或容器 / DSH agent preset 接线 / per-agent allowlist / 生产动态 DM ACL / 镜像发布 / B32 立项 / 改 PR #65 / 合并 `batch/mg-09` / 改网关 DM 逻辑 / 改入站链路 / stdio 入口下线（`src/main.ts` 原样保留，不纳入部署）。

## 7. 复现入口

```bash
cd /home/user/work/mg08 && git checkout batch/mg-10
PATH=/opt/nodejs/24/bin:$PATH npm run typecheck
PATH=/opt/nodejs/24/bin:$PATH npx vitest run
PATH=/opt/nodejs/24/bin:$PATH npx vitest run packages/im-mcp/test/http-isolation.spec.ts
# 生产构建链自检（产物 dist/ 已在 .gitignore）
PATH=/opt/nodejs/24/bin:$PATH npx tsc -p tsconfig.build.json && PATH=/opt/nodejs/24/bin:$PATH node deploy/docker/prepare-runtime.mjs
GW_INTERNAL_TOKEN=dummy IM_MCP_PORT=19003 IM_MCP_AGENTS=dsh-pilot PATH=/opt/nodejs/24/bin:$PATH node packages/im-mcp/dist/http.js
curl -s http://127.0.0.1:19003/healthz
```

## 8. PR 与 CI

- PR 指 `batch/mg-09`；**未合并**，未动 PR #65，未打 tag，未构建/推送镜像。
- PR：[#66](https://github.com/BuleFACE/dsh-matrix-gateway/pull/66)（head `batch/mg-10` → base `batch/mg-09`）。
- 远端 CI（`ci.yml`：install → typecheck → lint → test）：**verify = success**。
  - push 事件：[run 48567133575](https://github.com/BuleFACE/dsh-matrix-gateway/actions/runs/48567133575)（2026-12-10T14:23:16Z → 14:23:46Z）
  - PR 事件：[run 48567161158](https://github.com/BuleFACE/dsh-matrix-gateway/actions/runs/48567161158)（14:23:25Z → 14:23:58Z）
- PR 阶段不构建镜像；镜像由 Main 在合并验收后构建。
