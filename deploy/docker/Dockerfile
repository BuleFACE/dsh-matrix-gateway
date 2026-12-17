# dsh-matrix-gateway 运行镜像（MG-05-I1）
#
# 三阶段：
#   deps    只装依赖（全量，typecheck/build 需要 typescript）
#   build   typecheck → tsc 编译到 dist → 搬进各包 dist/ 并改 package.json 入口 → prune dev 依赖
#   runtime 只带编译产物与 production 依赖，非 root 运行
#
# 为什么编译而不是直接跑 .ts：Node 24 的类型剥离不做 .js → .ts 的说明符解析，
# 源码里 `import './app.js'` 在只有 .ts 的目录里会 ERR_MODULE_NOT_FOUND。
#
# 同一镜像供多个进程使用：
#   gateway   默认 CMD：node packages/gateway/dist/main.js
#   im-bridge compose 里 command 覆盖：node packages/im-bridge/dist/main.js
#   im-mcp    stdio MCP 壳，command 覆盖：node packages/im-mcp/dist/main.js
#   im-mcp    HTTP 形态，command 覆盖：node packages/im-mcp/dist/http.js
#
# im-mcp stdio 手工启动（挂到 dsh 网络上，由宿主/网关经 stdio 拉起）：
#   docker run -i --rm --network <dsh-net> \
#     -e AGENT_ID -e GW_INTERNAL_URL -e GW_INTERNAL_TOKEN \
#     <image> node packages/im-mcp/dist/main.js
#
# im-mcp HTTP 形态手工启动（只发布回环 9003，路径即 agent）：
#   docker run -p 127.0.0.1:9003:9003 -e GW_INTERNAL_URL -e GW_INTERNAL_TOKEN -e IM_MCP_AGENTS \
#     <image> node packages/im-mcp/dist/http.js
#
# 构建（在仓库根目录）：
#   docker build -f deploy/docker/Dockerfile -t dsh-matrix-gateway:dev .

ARG NODE_IMAGE=node:24-bookworm-slim
ARG NPM_REGISTRY=https://registry.npmmirror.com

FROM ${NODE_IMAGE} AS deps
WORKDIR /app
ENV NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false
COPY package.json package-lock.json ./
COPY packages/behavior/package.json packages/behavior/package.json
COPY packages/gateway/package.json packages/gateway/package.json
COPY packages/im-bridge/package.json packages/im-bridge/package.json
COPY packages/im-mcp/package.json packages/im-mcp/package.json
RUN npm ci --registry=${NPM_REGISTRY}

FROM deps AS build
COPY tsconfig.base.json tsconfig.json tsconfig.build.json ./
COPY deploy/docker/prepare-runtime.mjs deploy/docker/prepare-runtime.mjs
COPY packages ./packages
RUN npm run typecheck \
 && npx tsc -p tsconfig.build.json \
 && node deploy/docker/prepare-runtime.mjs \
 && npm prune --omit=dev

FROM ${NODE_IMAGE} AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    NPM_CONFIG_UPDATE_NOTIFIER=false
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages/behavior/package.json packages/behavior/package.json
COPY --from=build /app/packages/behavior/dist packages/behavior/dist
COPY --from=build /app/packages/gateway/package.json packages/gateway/package.json
COPY --from=build /app/packages/gateway/dist packages/gateway/dist
# 建表脚本随产物走：createPgStore 启动时读它做幂等 DDL
COPY --from=build /app/packages/gateway/src/schema.sql packages/gateway/dist/schema.sql
COPY --from=build /app/packages/im-bridge/package.json packages/im-bridge/package.json
COPY --from=build /app/packages/im-bridge/dist packages/im-bridge/dist
COPY --from=build /app/packages/im-mcp/package.json packages/im-mcp/package.json
COPY --from=build /app/packages/im-mcp/dist packages/im-mcp/dist

USER node
# 9000 gateway 业务端口；9001 im-bridge NATS 出站；9002 网关内部端口（im-mcp 回连）；
# 9003 im-mcp HTTP 形态端口（与 9002 区分，勿混）。
EXPOSE 9000 9001 9002 9003
CMD ["node", "packages/gateway/dist/main.js"]
