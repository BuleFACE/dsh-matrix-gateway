# AGENTS

本仓是 DSH 的聊天网关仓（gateway / im-bridge / behavior / im-mcp / message-session / room-sense）。以下是不看代码容易踩的规则。

## 包与类型

- npm workspaces；新包放 `packages/<name>`，包名统一 `@dsh-matrix/<name>`。
- 包内**不另起 tsconfig**，类型检查走根 `tsconfig.json`（`packages/*/src/**`、`packages/*/test/**`）。
- 骨架包允许只占位导出；没有行为时放占位 spec，保证 `npm test` 有归属。

## CI 与镜像

- 两道门：`npm run typecheck`（tsc）+ `npm test`（vitest，`--passWithNoTests`）；新包必须两者通过。
- 镜像**只在批次头手动触发 `release.yml`**，推 `-test` 仓库名；PR 阶段、本仓日常改动**不构建镜像**。

## 边界（已知坑）

- 网关与 im-bridge 只能**单副本**；多副本会重复开窗、重复回复。
- 出站双模式 `ndjson`（默认）/ `c7`；切 `c7` 前先读 `docs/07-C7出站切换批次.md` 的回滚段。
- 不修改 dsh-design 仓内组件规格；room-sense 的设计、组织 / 管家 / 成员信息来源以 dsh-design 契约为准。
- im-mcp 仅接入 compose（`im-mcp-http` 服务），`deploy/k8s` 目前无对应清单。
