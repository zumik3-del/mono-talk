# Development

Local setup, commands and tests. See the [README](../README.md) for the
overview and [Configuration](configuration.md) for the environment.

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

Without Docker, `bun run dev` runs the API and Vite directly and never needs
LiveKit or `NODE_ENV`.

## Commands

| Command | What it does |
| --- | --- |
| `bun run dev` | API (`bun --watch`) and Vite dev server together |
| `bun run typecheck` | `tsc --noEmit` for every workspace (strict, no `any`) |
| `bun test` | Bun unit tests (API, transmit machine, VAD gate, i18n parity, backoff) |
| `bun run build` | Bundles the API (`apps/api/dist`) and builds the PWA (`apps/web/dist`) |
| `bun run --cwd apps/web e2e` | Playwright hands-free e2e; needs a `livekit-server` binary (`LIVEKIT_SERVER_BIN`) and `bunx --bun playwright install chromium` |
| `bun run migrate` | Applies SQL migrations from `apps/api/drizzle` |
| `bun run --cwd apps/api db:generate` | Generates the next migration after editing `apps/api/src/db/schema.ts` |

## Tests

- Unit tests live in `apps/{api,web}/test/`; e2e specs in `apps/web/e2e/` are
  excluded by `bunfig.toml`.
- Web tests stay backend-free through `test/helpers/web-sandbox.ts`.
- Bun loads every file before running and `mock.module` is process-wide: scope
  assertions, restore mocks, and never depend on file order.

End-to-end:

```sh
bunx --bun playwright install chromium
LIVEKIT_SERVER_BIN=<path-to-livekit-server> bun run --cwd apps/web e2e
```

The e2e stubs only the HTTP API: it runs the real Vite bundle,
`livekit-client`, AudioWorklet and a real LiveKit server, with Chromium's fake
microphone playing a tone/silence fixture.

## Related

- [Architecture](architecture.md) - stack, layout, request and media path.
- [Configuration](configuration.md) - environment variables.
- [CONTRIBUTING](../CONTRIBUTING.md) - conventions and the pull-request flow.
