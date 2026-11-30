# syntax=docker/dockerfile:1.7
# Runtime image for the Elysia API: one Bun bundle, no dev dependencies and no
# build tooling (1 vCPU / 1 GB VPS budget).

FROM oven/bun:1.4.2-alpine AS build
WORKDIR /app

# Install from the lockfile only, so the dependency layer is cached until the
# lockfile changes. Every workspace manifest is required for the install.
COPY package.json bun.lock ./
COPY apps/api/package.json ./apps/api/package.json
COPY apps/web/package.json ./apps/web/package.json
COPY packages/shared/package.json ./packages/shared/package.json
RUN bun install --frozen-lockfile

COPY tsconfig.base.json ./
COPY packages/shared ./packages/shared
COPY apps/api ./apps/api
RUN cd apps/api && bun run build

FROM oven/bun:1.4.2-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    DATABASE_PATH=/data/mono-talk.db

COPY --from=build /app/apps/api/dist ./dist
COPY --from=build /app/apps/api/drizzle ./drizzle
COPY apps/api/docker-entrypoint.sh ./docker-entrypoint.sh

RUN mkdir -p /data \
    && chmod +x ./docker-entrypoint.sh \
    && chown -R bun:bun /app /data

USER bun
EXPOSE 3000

# The healthcheck lives in docker-compose.yml, next to the other services.
ENTRYPOINT ["./docker-entrypoint.sh"]
