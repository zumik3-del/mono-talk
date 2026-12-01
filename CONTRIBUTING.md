# Contributing to mono-talk

Thanks for your interest in contributing! This document explains how to get started.

## Code of conduct

This project follows the [Contributor Covenant Code of Conduct](CODE_OF_CONDUCT.md). By participating, you agree to uphold it.

## How to contribute

### Reporting bugs

1. Check [existing issues](https://github.com/zumik3-del/mono-talk/issues) to avoid duplicates.
2. Open a new issue with:
   - Clear title and description
   - Steps to reproduce
   - Expected vs actual behavior
   - Your environment (Bun version, browser and OS, local dev or Docker Compose)

### Suggesting features

Open an issue with the `feature` label. Describe the problem you want to solve and your proposed solution.

### Submitting changes

1. Fork the repo and create a feature branch from `main`.
2. Make your changes following the code conventions below.
3. Run `bun run typecheck`, `bun test` and `bun run build`.
4. For UI or call changes, run the Playwright e2e suite (see below).
5. Open a pull request **against `main`** with a **Conventional Commit title** (see below).
6. PRs are merged with a **merge commit** (never squash) - the PR title becomes the merge-commit subject on `main`.

`main` is protected: it accepts no direct pushes, only pull requests. Maintainer releases and deployment work go through the same PR path.

## Commit convention

This project uses [Conventional Commits](https://www.conventionalcommits.org/). The PR title (used as the merge-commit subject) must follow this format:

```
<type>(<scope>): <description>
```

### Allowed types

| Type | When to use |
|------|-------------|
| `fix` | Bug fix |
| `feat` | New feature |
| `feat!` / `BREAKING CHANGE:` | Breaking change |
| `chore`, `docs`, `refactor`, `test`, `ci`, `build` | Maintenance |

### Scopes

Use the workspace or area you touched: `api`, `web`, `shared`, `ci`, `deploy`, `docs`.

### Examples

- `fix(web): keep the mic open on signal-only reconnects`
- `feat(api): issue LiveKit tokens with a five-minute TTL`
- `test(web): cover the active-speaker indicator`

### Invalid

- `Fixed bug` (not imperative mood)
- `✨ Added feature` (emoji, not conventional)
- `update stuff` (no type prefix)

## Code conventions

- **Reuse primitives** from `apps/web/src/components/ui` - do not restyle inline.
- **Colour only through theme tokens** in `apps/web/src/theme/`; raw palette classes fail `theme-palette-gate.test.ts`.
- **Strings in both locales** - `apps/web/src/i18n/messages/{ru,en}.ts` must have identical keys.
- **Responses match the shared contract** in `packages/shared/src/contract.ts`.
- **No service worker or PWA plugin**: `/sw.js` must stay a 404 and stale registrations retire on load.
- **TypeScript strict, no `any`** unless unavoidable.
- **No secrets in the repo**: configuration is environment-only.
- **ru/en UI strings stay in sync** - identical keys, same meaning, no half-translated screens.

## Project structure

```
apps/
  api/          Elysia HTTP API, SQLite + Drizzle, sessions, LiveKit tokens
  web/          React 19 + Vite + Tailwind 4 client, hands-free VAD audio
packages/
  shared/       Wire types, response schemas, config names
deploy/         nginx and deployment assets
docs/           architecture, development, configuration, deployment
```

## Development setup

```bash
bun install
bun run migrate          # creates ./data/mono-talk.db and applies the baseline
bun run dev              # API on :3000, web on :5173
bun run typecheck        # strict tsc for every workspace
bun test                 # unit tests
bun run build            # bundles the API and builds the PWA
```

End-to-end tests need a real LiveKit binary and Chromium:

```bash
bunx --bun playwright install chromium
LIVEKIT_SERVER_BIN=<path-to-livekit-server> bun run --cwd apps/web e2e
```

## Tests

- Unit tests live in `apps/{api,web}/test/`; e2e specs in `apps/web/e2e/` are excluded by `bunfig.toml`.
- Web tests stay backend-free through `test/helpers/web-sandbox.ts`.
- Bun loads every file before running and `mock.module` is process-wide: scope assertions, restore mocks, and never depend on file order.

## Pull request guidelines

- Keep PRs focused on a single change.
- Reference related issues (e.g., `closes #12`).
- Describe what changed and why.
- Ensure CI passes before requesting review.
