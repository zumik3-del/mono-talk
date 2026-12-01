# mono-talk

Android-first browser voice chat for group rides (10–15): hands-free VAD,
LiveKit media, no app install, ru/en UI.

## Stack
Bun 1.3+ workspaces — `apps/api` (Elysia + SQLite/Drizzle), `apps/web` (React 19
+ Vite + Tailwind 4), `packages/shared` (wire types, response schemas, config
names). nginx serves the build and proxies `/api` and `/rtc`. Target 1 vCPU / 1 GB.

Dev: `bun install && bun run migrate && bun run dev`.

## Verify
- `bun run typecheck` — strict, no `any`
- `bun test` — ~749 unit tests
- `bun run build`
- e2e for UI/call changes: `LIVEKIT_SERVER_BIN=<bin> bun run --cwd apps/web e2e`
  (real LiveKit + Chromium; HTTP API stubbed).

## Conventions
- **No comments in code.** No line, block or JSDoc comments in sources, tests,
  configs or scripts — names, types and structure carry the meaning. The only
  exception is a directive a tool requires (`// @ts-expect-error`,
  `eslint-disable`), and only where removing it breaks the tool.
- Reuse primitives from `apps/web/src/components/ui`; do not restyle inline.
- Colour only via tokens in `apps/web/src/theme/`; raw palette classes fail
  `theme-palette-gate.test.ts`.
- Strings in `i18n/messages/{ru,en}.ts`, identical keys.
- Responses match `packages/shared/src/contract.ts` (breach → `500 INTERNAL`).
- No service worker or PWA plugin: `/sw.js` must 404, stale registrations retire
  on load.
- No secrets: configuration is env-only.

## Tests
- Unit: `apps/{api,web}/test/`; e2e in `apps/web/e2e/` (excluded by `bunfig.toml`).
- Bun loads all files first and `mock.module` is process-wide — scope assertions,
  restore mocks, never depend on file order.
- Web tests stay backend-free via `test/helpers/web-sandbox.ts`.

## Git
GitHub `zumik3-del/mono-talk`; feature branch → PR into `main`; the user merges.
Commits: `type(scope): summary (#task)`, e.g. `fix(api): bound LiveKit calls
(#1234)`. CI runs typecheck, test, build and compose checks — keep it green.

## Workflow
- Tracker project `mono-talk` in ziptask; artifacts project `mono-talk` in
  `authelia/artifacts` (ADRs under `mono-talk/adr/`); SynaptoMind calls pass `cwd`.
- Long-form documents are artifacts, not files in this repo.

## Pitfalls
- Firefox Android suspends the page on screen-off and the call drops; open
  product decision, not a silent fix.
- Two-device echo is unresolved: classify acoustic vs audio-path first.
- LAN HTTPS needs the internal CA trusted; Firefox DoH can bypass local DNS.
- `livekit.yaml` keys must match `LIVEKIT_API_KEY`/`LIVEKIT_API_SECRET`.
- This file is public: no secrets, hostnames or account data.
