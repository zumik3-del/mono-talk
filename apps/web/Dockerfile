# syntax=docker/dockerfile:1.7
# Builds the React PWA and serves it from nginx, which also proxies /api to the
# API container. nginx is the only web runtime dependency.

FROM oven/bun:1.4.2-alpine AS build
WORKDIR /app

COPY package.json bun.lock ./
COPY apps/api/package.json ./apps/api/package.json
COPY apps/web/package.json ./apps/web/package.json
COPY packages/shared/package.json ./packages/shared/package.json
RUN bun install --frozen-lockfile

COPY tsconfig.base.json ./
COPY packages/shared ./packages/shared
COPY apps/web ./apps/web
# VITE_API_BASE_URL intentionally keeps its "/api" default: nginx serves the
# app and the API from the same origin.
RUN cd apps/web && bun run build

FROM nginx:1.29-alpine AS runtime
# Static assets only: no Bun/Node toolchain in the runtime image.
COPY apps/web/nginx/nginx.conf /etc/nginx/nginx.conf
COPY --from=build /app/apps/web/dist /usr/share/nginx/html

EXPOSE 80
