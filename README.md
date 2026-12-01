# Mono Talk

[![CI](https://github.com/zumik3-del/mono-talk/actions/workflows/ci.yml/badge.svg)](https://github.com/zumik3-del/mono-talk/actions/workflows/ci.yml)
[![CodeQL](https://github.com/zumik3-del/mono-talk/actions/workflows/codeql.yml/badge.svg)](https://github.com/zumik3-del/mono-talk/actions/workflows/codeql.yml)
[![Security Audit](https://github.com/zumik3-del/mono-talk/actions/workflows/security.yml/badge.svg)](https://github.com/zumik3-del/mono-talk/actions/workflows/security.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Bun](https://img.shields.io/badge/bun-runtime-%23000000?logo=bun)](https://bun.sh)

Hands-free voice chat for group motorcycle and monowheel rides. Riders open a
link, join a room and talk with the phone in a pocket or a helmet mount - no app
install, no push-to-talk button, no screen taps.

Built for a cheap 1 vCPU / 1 GB server: one Bun API, one static PWA behind
nginx, one LiveKit SFU. SQLite only - no Postgres, Redis or monitoring stack.

## What it does

- **Rooms for a ride.** LiveKit tokens are minted by the API; the browser joins
  signalling through nginx, so the SFU port is never exposed.
- **Hands-free by default.** The microphone is published muted and opened by a
  local voice-activity detector - the rider speaks, nothing else to press.
- **Google sign-in.** OAuth with server-side sessions, plus an allowlist managed
  from an admin screen.
- **Bilingual UI.** Russian and English strings with a type-checked key union
  and no i18n library.
- **Deployable as images.** CI publishes `api` and `web` to GHCR; the VPS pulls
  a tag and never builds.

| Area | Status |
| --- | --- |
| Bun workspaces monorepo, Elysia API, SQLite + Drizzle, baseline migration | done |
| React 19 PWA (Tailwind 4, static manifest, no service worker), ru/en UI | done |
| Google OAuth, sessions, allowlist admin, rooms and LiveKit tokens | done |
| Hands-free VAD client audio and the active-speaker UI | done |
| Docker Compose stack with healthchecks, GHCR publishing, manual deploy | done |
| TURN on 443 through the nginx `stream` block | prepared |

## Quick start

```sh
bun install
bun run migrate        # creates ./data/mono-talk.db
bun run dev            # API on :3000, web on :5173
```

Open <http://127.0.0.1:5173>. The API reads its environment from the shell;
`.env.example` is the annotated reference. Without Docker the app never needs
LiveKit or `NODE_ENV`, and the dev login (`DEV_LOGIN_*`) lets you sign in before
Google OAuth is configured.

Verify a change with `bun run typecheck`, `bun test` and `bun run build`; the
hands-free e2e runs against a real LiveKit binary and Chromium.

## Documentation

| Document | Contents |
| --- | --- |
| [Architecture](docs/architecture.md) | Stack, layout, request and media path, deliberate behaviours |
| [Development](docs/development.md) | Local setup, commands, unit and e2e tests |
| [Configuration](docs/configuration.md) | Every environment variable, the dev login, credential guards |
| [Deployment](docs/deployment.md) | Compose stack, GHCR images and tags, VPS checklist, rollback |
| [Contributing](CONTRIBUTING.md) | Conventions, commit format, pull-request flow |
| [Security policy](SECURITY.md) | Supported versions, private vulnerability reporting |
| [Code of conduct](CODE_OF_CONDUCT.md) | Contributor Covenant 2.1 |

## Roadmap

1. TURN on 443 through the nginx `stream` block, TLS and real TURN credentials.
2. Survive a screen-off on Firefox Android, where the page is suspended and the
   call drops - an open product decision.
3. Settle the two-device echo question (acoustic vs audio path).
4. Close out the remaining TODO markers in the admin surfaces.

## Contributing

Pull requests go into `main`, which accepts no direct pushes. See
[CONTRIBUTING.md](CONTRIBUTING.md) for the setup, commit format and review flow;
report vulnerabilities through [SECURITY.md](SECURITY.md), not the issue
tracker.

## License

MIT

Please note that this project is released with a [Contributor Code of Conduct](CODE_OF_CONDUCT.md). By participating in this project you agree to abide by its terms.
