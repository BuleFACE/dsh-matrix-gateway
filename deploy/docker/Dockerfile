# dsh-matrix-gateway 运行镜像（MG-05-I1）
#
# 三阶段：
#   deps    只装依赖（全量，typecheck 需要 typescript）
#   build   跑 typecheck → prune 掉 dev 依赖
#   runtime 只带 production 依赖与源码，非 root 运行
#
# 关于"不产 dist"：Node 24 原生剥离 TS 类型（type stripping），
# 运行时可直接跑 .ts；因此不引入 tsc emit + 二次搬运，镜像更小、构建更快。
# 若后续要上更老的 Node，再补 tsconfig.build.json 走 emit。
#
# 同一镜像供两个进程使用：
#   gateway   默认 CMD：node packages/gateway/src/main.ts
#   im-bridge compose 里 command 覆盖：node packages/im-bridge/src/main.ts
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
COPY tsconfig.base.json tsconfig.json ./
COPY packages ./packages
RUN npm run typecheck \
 && npm prune --omit=dev

FROM ${NODE_IMAGE} AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    NPM_CONFIG_UPDATE_NOTIFIER=false
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages/behavior/package.json packages/behavior/package.json
COPY --from=build /app/packages/behavior/src packages/behavior/src
COPY --from=build /app/packages/gateway/package.json packages/gateway/package.json
COPY --from=build /app/packages/gateway/src packages/gateway/src
COPY --from=build /app/packages/im-bridge/package.json packages/im-bridge/package.json
COPY --from=build /app/packages/im-bridge/src packages/im-bridge/src

USER node
EXPOSE 9000 9001
CMD ["node", "packages/gateway/src/main.ts"]
