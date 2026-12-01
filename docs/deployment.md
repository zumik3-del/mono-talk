# Deployment

The stack runs on one 1 vCPU / 1 GB VPS: nginx serves the PWA, the API holds
SQLite, and LiveKit carries the media. Images come from GHCR; the host pulls,
it never builds.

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

### Local stack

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

To run the whole stack locally with the development credentials, set
`NODE_ENV=development` in `.env`; that is the only configuration in which
`devkey` / `secret` start.

### Server

**Server** (pull-only):

```sh
cp .env.example .env   # real secrets; MONO_TALK_TAG=sha-<commit> or latest
docker compose pull
docker compose up -d
```

- `web` serves the PWA, proxies `/api/` to `api:3000` and proxies `/rtc` (the
  LiveKit signalling WebSocket) to `livekit:7880` over the compose network.
  The join response gives the browser only the websocket origin
  (`wss://<APP_ORIGIN>`); `livekit-client` appends `/rtc`, so nginx sees exactly
  one `/rtc` prefix.
- `api` runs migrations on start (`apps/api/docker-entrypoint.sh`) and keeps
  SQLite in the `api-data` volume.
- `livekit` runs from `deploy/livekit/livekit.yaml`, a template rendered at
  container start with `LIVEKIT_API_KEY` and `APP_ORIGIN`: server keys come
  from `LIVEKIT_KEYS`, and the rendered `webhook` block points at
  `<APP_ORIGIN>/api/livekit/webhook` with the same key (LiveKit does not expand
  env vars in its YAML). Rooms are only created by the API (`auto_create:
  false`), and the browser reaches signalling at `wss://<APP_ORIGIN>/rtc`,
  built by `livekit-client` from the origin-only URL in the join response and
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

## Publishing images (CI)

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

## Deploy workflow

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

## Related

- [Configuration](configuration.md) - every environment variable.
- [Architecture](architecture.md) - how the pieces talk to each other.
