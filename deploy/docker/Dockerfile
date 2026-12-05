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
# 同一镜像供两个进程使用：
#   gateway   默认 CMD：node packages/gateway/dist/main.js
#   im-bridge compose 里 command 覆盖：node packages/im-bridge/dist/main.js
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

USER node
EXPOSE 9000 9001
CMD ["node", "packages/gateway/dist/main.js"]
