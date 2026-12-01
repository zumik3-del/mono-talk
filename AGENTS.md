# mono-talk

Android-first, browser-based hands-free voice chat for group rides (10–15
riders, motorcycle/monowheel, no app install). The microphone opens and closes
from a local voice-activity detector; rooms, tokens and media are LiveKit. The
UI ships in Russian and English from day one.

## 1. Stack & toolchain

- Bun 1.3+ workspaces (CI and images pin 1.4.2): `apps/api`, `apps/web`,
  `packages/shared`.
- `apps/api` — Elysia + TypeScript, SQLite via `bun:sqlite` + Drizzle;
  migrations in `apps/api/drizzle`.
- `apps/web` — React 19 + Vite + Tailwind 4; static web manifest, **no service
  worker**; `livekit-client` on the client; nginx serves the build and proxies
  `/api` and `/rtc`.
- `packages/shared` — wire types, response schemas and config names used by
  both apps.
- Local run: `bun install`, `bun run migrate`, `bun run dev` (API on :3000,
  Vite on :5173).
- Everything must fit 1 vCPU / 1 GB: no Postgres, Redis or monitoring stack in
  runtime images.

## 2. Verification commands

- typecheck: `bun run typecheck` (strict, no `any`)
- tests: `bun test` (749 tests / 63 files at the 2026-12 baseline)
- build: `bun run build`
- compose: `cp .env.example .env` then `docker compose -f docker-compose.yml
  config -q` and again with `-f docker-compose.build.yml`
- e2e: `LIVEKIT_SERVER_BIN=/path/to/livekit-server bun run --cwd apps/web e2e`
  — needs a real `livekit-server` binary and `bunx --bun playwright install
  chromium`. Run once per batch for UI/call changes, not per commit.

## 3. Code conventions

- Screens live in `apps/web/src/screens`; reusable visual elements in
  `apps/web/src/components/ui` (Button, IconButton, Card, Callout, Badge,
  Avatar, FormField, EmptyState, ResultCard, Dialog). A new element is added
  there and reused, never re-styled inline in a screen.
- Colour comes only from semantic tokens in `apps/web/src/theme/`. Raw Tailwind
  palette classes (`slate-*`, `emerald-*`, …) are banned by
  `apps/web/test/theme-palette-gate.test.ts`. A second theme is a token set plus
  the single switch point, never hard-coded colours.
- User-visible strings go to `apps/web/src/i18n/messages/{ru,en}.ts`; both files
  keep the same keys (parity test).
- API routes validate input and output against `packages/shared/src/contract.ts`;
  a response that breaks its schema becomes `500 INTERNAL`.
- Strict TypeScript everywhere; no `any`, no `@ts-ignore` without a stated
  reason.
- No service worker and no PWA plugin: a deploy must never serve a stale cached
  bundle.
- Never commit secrets — configuration is env-only, `.env.example` lists names
  and rules without values.

## 4. Testing setup + gotchas

- Unit tests: `apps/api/test/*.test.ts`, `apps/web/test/*.test.ts(x)`. E2E lives
  in `apps/web/e2e/` and is excluded from `bun test` by `bunfig.toml`.
- E2E stubs the HTTP API per page (`apps/web/e2e/api-routes.ts`) and runs a real
  LiveKit with fake media devices, so no OAuth credentials and no API process
  are needed.
- Bun loads every test file before running any and `mock.module` is
  process-wide: a mock in one file leaks into another. Scope assertions to what
  the file owns, restore mocks, never rely on file order.
- Web tests use `apps/web/test/helpers/web-sandbox.ts`; its `/me` stub keeps
  unit tests backend-free.
- The i18n parity, theme-token and palette-gate tests fail on drift rather than
  on behaviour.

## 5. Branching & hosting

- GitHub `zumik3-del/mono-talk`. `main` is the release branch; work happens on
  feature branches and lands through a pull request. The user merges — agents
  open the PR, report the URL and stop.
- Commits: conventional prefix (`feat(web):`, `fix(api):`, `test(web):`,
  `merge:`, `docs:`) with the tracker task id in parentheses, e.g.
  `fix(api): bound LiveKit calls (#1234)`.
- CI (`.github/workflows/ci.yml`) runs install, typecheck, test, build and both
  compose checks; keep it green before asking for a merge. Images publish to
  GHCR as `sha-<commit>`; `deploy.yml` is manual.

## 6. Memory conventions

- Pass `cwd` (this repository) to every SynaptoMind call: the project scope is
  resolved from it.
- Tracker project `mono-talk` in ziptask; artifacts project `mono-talk` in
  `authelia/artifacts` (Forgejo). Design records live under `mono-talk/adr/`.
- Long-form documents are artifacts, never files in this repo; the repo keeps
  README, code comments and the artifacts' links.

## 7. Known pitfalls

- The service worker is retired on purpose: `/sw.js` must answer 404, stale
  registrations and caches are cleared on load. Do not add `vite-plugin-pwa`,
  `registerSW` or a worker file.
- Firefox Android suspends the page when the screen turns off and the call drops
  (`PEER_CONNECTION_DISCONNECTED`). Screen-off behaviour is an open product
  decision, not a silent bug fix.
- Two-device echo is unresolved: separate acoustic echo from an audio-path
  problem before touching the transmit code.
- LAN HTTPS only works if the browser trusts the internal CA; Firefox
  DNS-over-HTTPS can bypass local DNS and break the local host name.
- LiveKit keys in `livekit.yaml` must match `LIVEKIT_API_KEY` /
  `LIVEKIT_API_SECRET`; a mismatch surfaces as token failures, not a clear
  connection error.
- The API refuses dev-login pairs without https `APP_ORIGIN` and a long enough
  `SESSION_IP_SALT`, and refuses them under `NODE_ENV=production`.

## 8. Delegation map

Roles are defined in the global `AGENTS.md`; project delta only:

- `developer` + `tester` + `reviewer` for UI, theme and call-path work.
- `devops` for `docker-compose*.yml`, `deploy/`, nginx and CI changes.
- `docwriter` for README/`docs/` and artifact formatting.
- `analyst` specifications become `kind=plan` artifacts in
  `authelia/artifacts` with the tracker task id in front matter.

## 9. Workspace & communication

- Code → this repo; task state → ziptask project `mono-talk`; durable pointers →
  SynaptoMind with `cwd`; long-form documents → Forgejo artifacts under
  `mono-talk/`.
- This file is public: no secrets, credentials, account names, internal
  hostnames or LAN addresses belong in it (or anywhere in the repository).
