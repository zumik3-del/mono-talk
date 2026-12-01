# Configuration

Configuration is environment-only: no secrets live in the repository. The API
names come from `packages/shared/src/config.ts`; `.env.example` is the annotated
reference for the Compose stack.

## API

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | Bind address |
| `PORT` | `3000` | API port |
| `DATABASE_PATH` | `./data/mono-talk.db` | SQLite file (`/data/mono-talk.db` in Compose) |
| `LOG_LEVEL` | `info` | `debug` \| `info` \| `warn` \| `error` |
| `NODE_ENV` | - | `production` enables the production assertions below |
| `ADMIN_EMAIL` | - | Account that owns admin rights; bootstrapped at start, required in production |
| `APP_ORIGIN` | - | Public origin of the PWA; used for CSRF origin checks and the LiveKit webhook URL; must be https in production |
| `SESSION_IP_SALT` | - | Salt for hashing session IPs and emails in logs; 32+ characters when the dev login is enabled |
| `GOOGLE_CLIENT_ID` | - | Google OAuth client id; required in production |
| `GOOGLE_CLIENT_SECRET` | - | Google OAuth client secret; required in production |
| `LIVEKIT_URL` | - | Server URL for API-to-LiveKit calls (required, no default) |
| `LIVEKIT_API_KEY` | - | LiveKit key; also signs room webhooks |
| `LIVEKIT_API_SECRET` | - | LiveKit secret (32+ characters in production) |
| `DEV_LOGIN_EMAIL` | - | Test-only local login email; non-production, set with the password |
| `DEV_LOGIN_PASSWORD` | - | Test-only local login password; non-production, set with the email |
| `DEV_LOGIN_SECOND_EMAIL` | - | Optional second test-only login email; non-production, set with its password |
| `DEV_LOGIN_SECOND_PASSWORD` | - | Optional second test-only login password; non-production, set with its email |

## Local test login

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

## Compose-level variables

Compose-level variables live in `.env` (see `.env.example`): `NODE_ENV`,
`HTTP_PORT`, `MONO_TALK_TAG`, `LOG_LEVEL`, `ADMIN_EMAIL`, `APP_ORIGIN`,
`SESSION_IP_SALT`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `LIVEKIT_URL`,
`LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`. `NODE_ENV` is passed to both the `api`
and `livekit` containers and defaults to `production`; only `development` lets
the development LiveKit credentials start.

`LIVEKIT_API_KEY=devkey` / `LIVEKIT_API_SECRET=secret` are **local development
values**; in production both the API and the LiveKit container refuse them (and
the container also refuses a secret shorter than 32 characters), so replace them
(and set `LIVEKIT_URL` explicitly) before exposing the server.

## Related

- [Development](development.md) - local setup and commands.
- [Deployment](deployment.md) - Compose stack and the VPS checklist.
