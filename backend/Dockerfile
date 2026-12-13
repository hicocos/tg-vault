FROM node:24-alpine@sha256:ebfe2f90462722a7a4de65e91990e97fe0d401c70e0e762c5b53302f905ec1c1 AS dependencies

WORKDIR /app

# Native dependencies may not ship prebuilt binaries for every supported architecture.
RUN apk add --no-cache python3 make g++

COPY package*.json ./
RUN npm ci

# 编译和生产依赖共享一次安装。仅修改源码时可以复用裁剪后的依赖层。
FROM dependencies AS production-deps
RUN npm prune --omit=dev --offline --ignore-scripts --no-audit --no-fund

FROM dependencies AS builder
COPY . .
RUN npm run build


# Production stage
FROM node:24-alpine@sha256:ebfe2f90462722a7a4de65e91990e97fe0d401c70e0e762c5b53302f905ec1c1

ARG SOURCE_REVISION=unknown
ARG SOURCE_VERSION=worktree
ARG SOURCE_URL=https://github.com/hicocos/tg-vault
LABEL org.opencontainers.image.revision=$SOURCE_REVISION \
      org.opencontainers.image.version=$SOURCE_VERSION \
      org.opencontainers.image.source=$SOURCE_URL

WORKDIR /app

# sharp 自带 linuxmusl 的 libvips。运行时只保留媒体命令和健康检查工具。
RUN apk add --no-cache ffmpeg ca-certificates curl \
    && mkdir -p /data/uploads /data/thumbnails /data/previews \
    && chown -R node:node /app /data

COPY --chown=node:node package*.json ./
COPY --from=production-deps --chown=node:node /app/node_modules ./node_modules
# npm run build 已同步并核对数据库快照和迁移文件。
COPY --from=builder --chown=node:node /app/dist ./dist
COPY --chown=node:node scripts/runtime-supervisor.mjs ./runtime-supervisor.mjs

USER node

EXPOSE 51947

CMD ["node", "runtime-supervisor.mjs"]
