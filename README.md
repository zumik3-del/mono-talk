# Mono Talk

[![CI](https://github.com/zumik3-del/mono-talk/actions/workflows/ci.yml/badge.svg)](https://github.com/zumik3-del/mono-talk/actions/workflows/ci.yml)
[![CodeQL](https://github.com/zumik3-del/mono-talk/actions/workflows/codeql.yml/badge.svg)](https://github.com/zumik3-del/mono-talk/actions/workflows/codeql.yml)
[![Security Audit](https://github.com/zumik3-del/mono-talk/actions/workflows/security.yml/badge.svg)](https://github.com/zumik3-del/mono-talk/actions/workflows/security.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Bun](https://img.shields.io/badge/bun-runtime-%23000000?logo=bun)](https://bun.sh)

Android-first hands-free voice for group motorcycle/monowheel rides:
a browser PWA, no app install. This repository currently contains a runnable
application - Google OAuth and sessions, rooms with LiveKit tokens, and a
hands-free client that publishes the microphone muted and opens it from a
local voice-activity detector.

## What exists / what does not

| Area | Status |
| --- | --- |
| Bun workspaces monorepo (`apps/api`, `apps/web`, `packages/shared`) | done |
| Elysia API with `GET /healthz`, typed env config, SQLite + Drizzle + baseline migration | done |
| React 19 PWA shell (Tailwind 4, static web app manifest), ru/en UI strings | done |
| Docker Compose: api, web/nginx, livekit; healthchecks and memory limits | done |
| nginx HTTP server + commented `stream`/`ssl_preread` block for TURN on 443 | prepared |
| Google OAuth, sessions, rooms, LiveKit tokens, hands-free client audio | done |
| Image publishing to GHCR (`sha-<commit>` + `latest` tags), registry pull on deploy | done |

## Stack

- Bun workspaces, Bun 1.4 (pinned in CI and images).
- `apps/api`: Bun + [Elysia](https://elysiajs.com) + TypeScript, SQLite through
  `bun:sqlite` and Drizzle ORM.
- `apps/web`: React 19 + Vite + TypeScript + Tailwind 4; the web app manifest is
  a static file and there is no PWA plugin or service worker.
- `packages/shared`: wire types and configuration names used by both apps.
- Runtime: nginx serves the built static files, proxies `/api` to the API and
  proxies `/rtc` (WebSocket) to LiveKit. The join response hands the browser
  only the websocket origin; livekit-client appends `/rtc` itself. The API
  creates rooms, mints join tokens and receives LiveKit webhooks.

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
| `bun test` | Bun unit tests (API, transmit machine, VAD gate, i18n parity, backoff) |
| `bun run build` | Bundles the API (`apps/api/dist`) and builds the PWA (`apps/web/dist`) |
| `bun run --cwd apps/web e2e` | Playwright hands-free e2e; needs a `livekit-server` binary (`LIVEKIT_SERVER_BIN`) and `bunx --bun playwright install chromium` |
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
| `DEV_LOGIN_EMAIL` | - | Test-only local login email; non-production, set with the password |
| `DEV_LOGIN_PASSWORD` | - | Test-only local login password; non-production, set with the email |
| `DEV_LOGIN_SECOND_EMAIL` | - | Optional second test-only login email; non-production, set with its password |
| `DEV_LOGIN_SECOND_PASSWORD` | - | Optional second test-only login password; non-production, set with its email |

`DEV_LOGIN_EMAIL` / `DEV_LOGIN_PASSWORD` enable a local email/password login
(`POST /auth/dev-login`) so a fresh deployment can be tested in a browser before
Google OAuth is configured. Each pair is exact: a login succeeds only for the
configured email (matched after the normal trim/lowercase normalisation) with
that pair's password, so the shared password does not mint a user for any other
address. Set both variables of a pair or neither; the API refuses to start when
either is present with `NODE_ENV=production`. Each email must also be on the
allowlist (use `ADMIN_EMAIL`, which is bootstrapped at start, or add it through
the admin screen), and the login uses the normal session, CSRF and rate-limit
paths.

Because a dev-login pair turns the deployment into a reachable password login,
enabling any pair also makes the API refuse to start unless `APP_ORIGIN` is
https and `SESSION_IP_SALT` is at least 32 characters - regardless of
`NODE_ENV`. This keeps the development defaults out of a public test instance
that does not set `NODE_ENV=production`. The LiveKit production assertion still
follows `NODE_ENV` only: a local host may run the test login without LiveKit, so
on a publicly reachable host that uses the test login, review `LIVEKIT_URL`,
`LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET` by hand (the documented production
rules in `.env.example` apply).

`DEV_LOGIN_SECOND_EMAIL` / `DEV_LOGIN_SECOND_PASSWORD` add an optional second
account under the same rules. It exists for two-device testing: LiveKit identity
is the user id, so a real two-party call needs two distinct users. Omit it for
the single-account case; `GET /auth/methods` reports `local: true` when any pair
is configured.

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
  The join response gives the browser only the websocket origin
  (`wss://<APP_ORIGIN>`); livekit-client appends `/rtc`, so nginx sees exactly
  one `/rtc` prefix.
- `api` runs migrations on start (`apps/api/docker-entrypoint.sh`) and keeps
  SQLite in the `api-data` volume.
- `livekit` runs from `deploy/livekit/livekit.yaml`, a template rendered at
  container start with `LIVEKIT_API_KEY` and `APP_ORIGIN`: server keys come
  from `LIVEKIT_KEYS`, and the rendered `webhook` block points at
  `<APP_ORIGIN>/api/livekit/webhook` with the same key (LiveKit does not expand
  env vars in its YAML). Rooms are only created by the API (`auto_create:
  false`), and the browser reaches signalling at `wss://<APP_ORIGIN>/rtc`,
  built by livekit-client from the origin-only URL in the join response and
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
- The hands-free e2e stubs only the HTTP API: it runs the real Vite bundle,
  `livekit-client`, AudioWorklet and a real LiveKit server, with Chromium's
  fake microphone playing a tone/silence fixture.
- PWA installation requires HTTPS (or localhost). The web app manifest is a
  static file (`apps/web/public/manifest.webmanifest`) and the build emits no
  service worker; nginx answers `/sw.js` with 404, and `src/main.tsx` retires
  stale registrations and caches on load.
- TODO markers in the code mark the next features: TURN on 443, the deploy
  workflow and the remaining admin surfaces. The in-call audio path is
  hands-free: there is no push-to-talk control and no talk-mode toggle.

## Roadmap

1. Google OAuth + sessions and the `participants`/`rooms` schema.
2. LiveKit token issuance and room callbacks; wire the client.
3. Hands-free VAD audio pipeline (Opus ~24 kbps, DTX and RED) and the
   active-speaker UI.
4. TURN on 443 through the nginx `stream` block, TLS and real TURN credentials.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for the development setup, conventions
and pull-request rules. Security issues go through [SECURITY.md](SECURITY.md),
not the public issue tracker.

## License

MIT

Please note that this project is released with a [Contributor Code of Conduct](CODE_OF_CONDUCT.md). By participating in this project you agree to abide by its terms.
