# Architecture

How mono-talk is put together, where the pieces live, and which behaviours are
deliberate. Start with the [README](../README.md) for the overview.

## Status

| Area | Status |
| --- | --- |
| Bun workspaces monorepo (`apps/api`, `apps/web`, `packages/shared`) | done |
| Elysia API with `GET /healthz`, typed env config, SQLite + Drizzle + baseline migration | done |
| React 19 PWA shell (Tailwind 4, static web app manifest), ru/en UI strings | done |
| Docker Compose: api, web/nginx, livekit; healthchecks and memory limits | done |
| Google OAuth, sessions, rooms, LiveKit tokens, hands-free client audio | done |
| Image publishing to GHCR (`sha-<commit>` + `latest` tags), registry pull on deploy | done |
| nginx HTTP server + commented `stream`/`ssl_preread` block for TURN on 443 | prepared |

## Stack

- Bun workspaces, Bun 1.4 (pinned in CI and images).
- `apps/api`: Bun + [Elysia](https://elysiajs.com) + TypeScript, SQLite through
  `bun:sqlite` and Drizzle ORM.
- `apps/web`: React 19 + Vite + TypeScript + Tailwind 4; the web app manifest is
  a static file and there is no PWA plugin or service worker.
- `packages/shared`: wire types and configuration names used by both apps.
- Runtime: nginx serves the built static files, proxies `/api` to the API and
  proxies `/rtc` (WebSocket) to LiveKit. The join response hands the browser
  only the websocket origin; `livekit-client` appends `/rtc` itself. The API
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
.github/workflows/ ci.yml (checks, image publish), deploy.yml (manual deploy),
                   codeql.yml + security.yml (code scanning and audit)
docs/              this documentation
```

## Request and media path

1. The browser loads the PWA from nginx.
2. Auth calls go to `/api/*`, which nginx forwards to `api:3000` with the `/api`
   prefix stripped.
3. Joining a room returns a LiveKit token plus the websocket origin only;
   `livekit-client` builds `wss://<APP_ORIGIN>/rtc` from it.
4. nginx proxies `/rtc` to `livekit:7880` over the compose network, so browsers
   never reach the signalling port directly.
5. Media uses the published WebRTC transports (7881/tcp fallback, 7882/udp mux).
6. LiveKit sends webhooks to `<APP_ORIGIN>/api/livekit/webhook`, signed with the
   configured key; rooms are created only by the API.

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

## Related

- [Development](development.md) - setup, commands, tests.
- [Configuration](configuration.md) - environment variables and dev login.
- [Deployment](deployment.md) - Compose stack, images, VPS checklist.
