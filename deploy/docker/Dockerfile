# MG-05 会重写为多阶段构建。当前版本仅保证骨架可构建。
FROM node:24-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production \
    NPM_CONFIG_UPDATE_NOTIFIER=false

COPY package.json ./
COPY packages ./packages
RUN npm install --no-audit --no-fund

COPY . .

# Node 24 原生支持 TS 类型剥离，骨架阶段直接跑源码。
# TODO(MG-05): 改为 tsc 构建 + 仅拷贝 dist 与生产依赖。
CMD ["node", "packages/gateway/src/main.ts"]
