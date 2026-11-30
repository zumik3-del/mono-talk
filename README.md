# Mono Talk

Android-first push-to-talk voice for group motorcycle/monowheel rides:
a browser PWA, no app install. This repository currently contains a **runnable
skeleton** - project layout, health endpoint, PWA shell and the deployment
topology - with no voice features yet.

## What exists / what does not

| Area | Status |
| --- | --- |
| Bun workspaces monorepo (`apps/api`, `apps/web`, `packages/shared`) | done |
| Elysia API with `GET /healthz`, typed env config, SQLite + Drizzle + baseline migration | done |
| React 19 PWA shell (Tailwind 4, manifest, service worker), ru/en UI strings | done |
| Docker Compose: api, web/nginx, livekit; healthchecks and memory limits | done |
| nginx HTTP server + commented `stream`/`ssl_preread` block for TURN on 443 | prepared |
| Google OAuth, sessions, rooms, LiveKit tokens, client audio | **not implemented** (typed stubs + TODOs) |
| Image publishing to GHCR (`sha-<commit>` + `latest` tags), registry pull on deploy | done |

## Stack

- Bun workspaces, Bun 1.4 (pinned in CI and images).
- `apps/api`: Bun + [Elysia](https://elysiajs.com) + TypeScript, SQLite through
  `bun:sqlite` and Drizzle ORM.
- `apps/web`: React 19 + Vite + TypeScript + Tailwind 4 + `vite-plugin-pwa`.
- `packages/shared`: wire types and configuration names used by both apps.
- Runtime: nginx serves the built static files, proxies `/api` to the API and
  proxies `/rtc` (WebSocket) to LiveKit. The API creates rooms, mints join
  tokens and receives LiveKit webhooks.

Everything is sized for a 1 vCPU / 1 GB VPS: no Postgres, Redis, monitoring
stack or build tooling in runtime images.

## Layout

```
apps/api/          Elysia API, config, Drizzle schema + migrations, Dockerfile
apps/web/          React PWA, nginx config, Dockerfile
packages/shared/   Shared TypeScript types (API responses, config keys)
deploy/livekit/    livekit.yaml template + entrypoint that renders it at start
docker-compose.yml base stack (GHCR images, no build context) + build overlay
.github/workflows/ ci.yml (checks, image publish), deploy.yml (manual deploy)
```

## Requirements

- [Bun](https://bun.sh) 1.3+ (CI and images use 1.4.2).
- Docker Engine 27+ with the Compose v2 plugin - deployment only.

## Local development

```sh
bun install
bun run migrate        # creates ./data/mono-talk.db and applies the baseline
bun run dev            # API on :3000, web on :5173
```

- API: <http://127.0.0.1:3000/healthz>
- Web: <http://127.0.0.1:5173> (Vite proxies `/api/*` to the API and strips the
  `/api` prefix, mirroring nginx)
- The API reads its environment from the shell; a local `.env` is optional
  (`cp .env.example .env` and load it with your shell or `bun --env-file`).

### Commands

| Command | What it does |
| --- | --- |
| `bun run dev` | API (`bun --watch`) and Vite dev server together |
| `bun run typecheck` | `tsc --noEmit` for every workspace (strict, no `any`) |
| `bun test` | Bun test runner; currently covers `GET /healthz` |
| `bun run build` | Bundles the API (`apps/api/dist`) and builds the PWA (`apps/web/dist`) |
| `bun run migrate` | Applies SQL migrations from `apps/api/drizzle` |
| `bun run --cwd apps/api db:generate` | Generates the next migration after editing `apps/api/src/db/schema.ts` |

## Configuration

Environment variables are read by the API (names exported from
`packages/shared/src/config.ts`):

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | Bind address |
| `PORT` | `3000` | API port |
| `DATABASE_PATH` | `./data/mono-talk.db` | SQLite file (`/data/mono-talk.db` in Compose) |
| `LOG_LEVEL` | `info` | `debug` \| `info` \| `warn` \| `error` |
| `LIVEKIT_URL` | - | Server URL for API-to-LiveKit calls (required, no default) |
| `LIVEKIT_API_KEY` | - | LiveKit key; also signs room webhooks |
| `LIVEKIT_API_SECRET` | - | LiveKit secret (32+ chars in production) |

Compose-level variables live in `.env` (see `.env.example`): `NODE_ENV`,
`HTTP_PORT`, `MONO_TALK_TAG`, `LOG_LEVEL`, `LIVEKIT_URL`, `LIVEKIT_API_KEY`,
`LIVEKIT_API_SECRET`. `NODE_ENV` is passed to both the `api` and `livekit`
containers and defaults to `production`; only `development` lets the
development LiveKit credentials start.

`LIVEKIT_API_KEY=devkey` / `LIVEKIT_API_SECRET=secret` are **local development
values**; in production both the API and the LiveKit container refuse them (and
the container also refuses a secret shorter than 32 characters), so replace them
(and set `LIVEKIT_URL` explicitly) before exposing the server.

## Docker Compose

The base `docker-compose.yml` pulls prebuilt images from GHCR and carries **no
build context**: the VPS pulls, it never builds.

| Service | Image | Ports | Memory limit |
| --- | --- | --- | --- |
| `web` | `ghcr.io/zumik3-del/mono-talk-web:${MONO_TALK_TAG}` | `${HTTP_PORT:-80}` -> 80 | 64M |
| `api` | `ghcr.io/zumik3-del/mono-talk-api:${MONO_TALK_TAG}` | internal 3000 | 150M |
| `livekit` | `livekit/livekit-server:v1.13.11` | 7881/tcp, 7882/udp (7880 internal only) | 350M |

`MONO_TALK_TAG` selects the image tag (default `latest`).
`MONO_TALK_IMAGE_PREFIX` (default `ghcr.io/zumik3-del`) changes the owner.

**Local development** builds from this checkout through the overlay:

```sh
cp .env.example .env
docker compose -f docker-compose.yml -f docker-compose.build.yml up --build
```

`docker-compose.build.yml` adds the `apps/api` and `apps/web` build contexts and
retags the results as `mono-talk-api:${MONO_TALK_TAG}` /
`mono-talk-web:${MONO_TALK_TAG}`, so a local build never shadows a pulled GHCR
image. It is not an automatic `docker-compose.override.yml` on purpose: a
production host must never start building because the file is in the checkout.

**Server** (pull-only):

```sh
cp .env.example .env   # real secrets; MONO_TALK_TAG=sha-<commit> or latest
docker compose pull
docker compose up -d
```

- `web` serves the PWA, proxies `/api/` to `api:3000` and proxies `/rtc` (the
  LiveKit signalling WebSocket) to `livekit:7880` over the compose network.
- `api` runs migrations on start (`apps/api/docker-entrypoint.sh`) and keeps
  SQLite in the `api-data` volume.
- `livekit` runs from `deploy/livekit/livekit.yaml`, a template rendered at
  container start with `LIVEKIT_API_KEY` and `APP_ORIGIN`: server keys come
  from `LIVEKIT_KEYS`, and the rendered `webhook` block points at
  `<APP_ORIGIN>/api/livekit/webhook` with the same key (LiveKit does not expand
  env vars in its YAML). Rooms are only created by the API (`auto_create:
  false`), and the browser reaches signalling at `wss://<APP_ORIGIN>/rtc`,
  proxied by nginx.
- Only the WebRTC media transport is published: 7881/tcp (TCP fallback) and
  7882/udp (UDP mux). Signalling on 7880 stays on the compose network; browsers
  reach it through nginx.
- `NODE_ENV` is passed to both `api` and `livekit` from `.env` and defaults to
  `production`. In production the API and the container start-up script refuse
  the development key/secret (`deploy/livekit/entrypoint.sh`, mirroring the API
  guard), so `cp .env.example .env && docker compose up` cannot start a
  reachable SFU with publicly known keys.
- All services have healthchecks and restart policies.

To run the whole stack locally with the development credentials, copy
`.env.example` to `.env`, set `NODE_ENV=development` and use the overlay
command above; that is the only configuration in which `devkey` / `secret`
start. Without Docker, `bun run dev` runs the API and Vite directly and never
needs LiveKit or `NODE_ENV`.

### Publishing images (CI)

`.github/workflows/ci.yml` has an `images` job that runs only on a push to
`main` or a `v*` tag, after the checks pass. It builds `linux/amd64` images for
`apps/api` and `apps/web` with Buildx (layer cache in the Actions cache) and
pushes them with the workflow `GITHUB_TOKEN` (job permission `packages: write`,
no PAT needed for publishing):

| Image | Tags |
| --- | --- |
| `ghcr.io/<owner>/mono-talk-api` | `sha-<full commit sha>`, `latest`, and `1.2.3` for a `v1.2.3` tag |
| `ghcr.io/<owner>/mono-talk-web` | `sha-<full commit sha>`, `latest`, and `1.2.3` for a `v1.2.3` tag |

`<owner>` is the repository owner at build time; the compose default is
`ghcr.io/zumik3-del`. The same workflow runs `docker compose config` against
`.env.example` to prove the compose file interpolates, references the GHCR
images and carries no build context.

New GHCR packages are private by default. Either make the two packages public
in the package settings, or give the host `read:packages` credentials (see
below).

## Deployment prerequisites

1. VPS with 1 vCPU / 1 GB, Docker Engine + Compose v2 installed.
2. The repository checkout on the VPS (e.g. `/opt/mono-talk`), with a `.env`
   containing real secrets, and the `deploy/livekit/` files present (they are
   bind-mounted into the livekit container). The checkout supplies the compose
   file only - images come from GHCR. The workflow does not update that
   checkout, so it must already contain the compose file naming the GHCR
   images; an outdated one fails at pull instead of starting the old names.
3. A GHCR credential with `read:packages` on the host if the packages are
   private: `printf '%s' "$TOKEN" | docker login ghcr.io -u <user>
   --password-stdin` (the deploy workflow does this itself from the
   `GHCR_PULL_USER` / `GHCR_PULL_TOKEN` secrets; a manual login survives for
   `docker compose pull` run by hand).
4. DNS for the app domain, ports 80 open; 443 (TLS + TURN) and 7881/tcp +
   7882/udp are needed before voice works - see the commented nginx `stream`
   block. Those are the only ports the stack publishes; 7880 (signalling) is
   never reachable from outside the compose network.

GitHub Actions secrets for the deploy workflow (manual `workflow_dispatch`):

| Secret | Meaning |
| --- | --- |
| `DEPLOY_HOST` | VPS hostname or IP |
| `DEPLOY_USER` | SSH user with Docker access |
| `DEPLOY_SSH_KEY` | Private key for that user |
| `DEPLOY_PATH` | Directory containing `docker-compose.yml` |
| `GHCR_PULL_USER` | GitHub user that owns the token below |
| `GHCR_PULL_TOKEN` | Classic PAT with `read:packages` (nothing else) for pulling the private images |

The deploy logs the host into `ghcr.io` (the token is fed on stdin, never in
argv), pulls `api` and `web` for the requested tag and verifies both images are
present before `docker compose up -d`; a failed pull stops the run with the
old containers still serving.

`workflow_dispatch` input `image_tag` selects the `MONO_TALK_TAG` to deploy.
Deploy `latest` for routine releases, or a `sha-<commit>` tag for a pinned
build.

**Rollback:** re-run the Deploy workflow with the previous `sha-<commit>` tag.
The sha tag is immutable, the VPS only pulls, and
`docker compose up -d --remove-orphans` replaces the containers from that
image. Nothing has to be rebuilt or checked out.

## Notes

- UI strings live only in `apps/web/src/i18n/messages/{ru,en}.ts`; `en.ts`
  defines the key union, so a missing translation is a type error. There is no
  i18n library.
- PWA installation requires HTTPS (or localhost); the service worker is
  generated by `vite-plugin-pwa` at build time and is never cached by nginx.
- TODO markers in the code mark the next features: Google OAuth and sessions,
  room CRUD, LiveKit token issuance, the push-to-talk control, and enabling
  TURN on 443.

## Roadmap

1. Google OAuth + sessions and the `participants`/`rooms` schema.
2. LiveKit token issuance and room callbacks; wire the client.
3. Push-to-talk audio pipeline (Opus 16-24 kbps, DTX) and active-speaker UI.
4. TURN on 443 through the nginx `stream` block, TLS and real TURN credentials.
