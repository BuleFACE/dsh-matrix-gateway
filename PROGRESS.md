# 进度台账

> 给每一个接手的人（或下一个 agent）：只读这一页就能继续，不要从头重来。
> 每完成一项，改「当前状态」和「下一步」，再提交。

更新时间：2026-12-06 05:55

## 一句话

`dsh-matrix-gateway`：DSH 智能体的 Matrix/Element 网关，AppService 接入 + NATS 事件 + C7 出站。独立开发，不占 DSH 主线。

## 当前状态

| 批次 | 状态 | 说明 |
|---|---|---|
| MG-00 环境与契约 | **进行中** | I1 完成；I2 数值待拍板；I3 模板已交付；I4 环境前置**未做** |
| MG-01 行为层 | **基本完成** | I1–I6 已实现，68 个测试全绿，含 13 条验收判据 |
| MG-02 链路层 | 未开始 | 依赖 I4（C7 打开 + Synapse 挂注册） |
| MG-03 集成 | 未开始 | |
| MG-04 可用性 | 未开始 | |
| MG-05 生产化 | 未开始 | |

已完成提交：
- `0896a82` 仓库骨架、契约、CI
- `a5fb910` LF 统一
- `6baafd4` 文档与门禁
- 待提交：behavior 层全部实现 + 测试

## 下一步（按顺序）

### 1. 提交行为层（立刻做）

```powershell
cd D:\DoubaoRepo\dsh-matrix-gateway
npm run typecheck
npm test
git add -A
git commit -m "[MG-01-I1..I6] 行为层实现：RNG/DSL/合并器/等待/调度 + 13 条验收判据"
powershell -File .work\push.ps1
```

### 2. MG-00-I4 环境前置（阻塞 MG-02）

目标机：`192.168.66.10`，用户 `raticat`，密码见 `~/.dsh-secrets/creds.env`（VM_SSH_PASS），本机已知值也记录在 `.work/vm.env`。

要做两件事：

**a) 打开 C7**：编辑 `/home/raticat/dsh-b30/deploy/compose/docker-compose.yml`，在 `platform-core.environment` 下加：

```yaml
DSH__C7__ENABLED: "true"
DSH__C7__INTERNALTOKEN: "<随机 32 hex>"
DSH__C7__ORGID: "corp"
DSH__C7__NATS__URL: "nats://nats:4222"
DSH__C7__NATS__STREAM: "DSH_SESSIONS"
DSH__C7__NATS__SUBJECTPREFIX: "dsh.session"
```

然后 `docker compose up -d platform-core`，验收：

```bash
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3100/v1/sessions/probe/agui/snapshot
# 期望 401（原来是 404）
```

**b) 挂 AppService 注册**：

```bash
node scripts/gen-registration.mjs --id dsh-matrix-gateway \
  --url http://matrix-gateway:9000 --sender-localpart dsh-gateway \
  --server-name 192.168.66.10 --out deploy/matrix/registration.yaml
scp deploy/matrix/registration.yaml raticat@192.168.66.10:/home/raticat/matrix/synapse-data/
# VM 上：备份 homeserver.yaml，加 app_service_config_files: [/data/registration.yaml]
docker restart matrix-synapse
docker logs --tail 100 matrix-synapse | grep -i appservice
```

注意：重启前先 `df -h /`（剩 25G）；`url` 必须是 Synapse 容器能解析的服务名。

### 3. MG-02 链路层

按 issue #12–#20。先读 `packages/gateway/src/*.ts` 的 TODO 骨架，逐个填。

关键接口（已核实）：
- `POST /internal/sessions`，Header `X-Internal-Token`，body `{userId, sessionId?, resume?, metadata?:{agentPreset}}` → `{sessionId, cwd}`
- `POST /internal/sessions/:id/turns` → NDJSON 事件流；409 `SESSION_BUSY`
- `GET /v1/sessions/:sid/agui/stream`，Header `X-Internal-Token`（C7 独立令牌）
- NATS：`dsh.org.<org>.business.im-inbound`，信封见 docs/01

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
