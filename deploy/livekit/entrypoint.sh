#!/bin/sh
# Starts livekit-server with a config rendered from livekit.yaml.
#
# livekit-server does not expand environment variables inside its YAML config,
# and webhook.api_key must equal the runtime LIVEKIT_API_KEY (design §7.5), so
# the template is rendered at container start instead of being hardcoded. The
# values are read from the environment only: the rendered file is private to
# the container (umask 077) and nothing secret is passed on the command line.
set -eu

template=/etc/livekit/livekit.yaml
renderer=/etc/livekit/render.awk
rendered=/tmp/livekit.yaml

: "${LIVEKIT_API_KEY:?LIVEKIT_API_KEY must be set}"
: "${APP_ORIGIN:?APP_ORIGIN must be set}"

# Mirrors the API's assertProductionLiveKit (apps/api/src/rooms/livekit.ts):
# the devkey/secret pair is public, and whoever holds a key that matches the
# server can mint a join token for any room and identity. nginx publishes /rtc,
# so a misconfigured deployment must fail here instead of serving with known
# credentials - the API guard alone leaves the SFU reachable while the API
# crash-loops. A non-production NODE_ENV keeps the local dev values working.
# Surrounding whitespace is ignored, as config.ts does.
trim() {
  trimmed=$1
  while :; do
    case "$trimmed" in
      [[:space:]]*) trimmed=${trimmed#?} ;;
      *[[:space:]]) trimmed=${trimmed%?} ;;
      *) break ;;
    esac
  done
  printf '%s' "$trimmed"
}

if [ "${NODE_ENV:-development}" = "production" ]; then
  : "${LIVEKIT_API_SECRET:?LIVEKIT_API_SECRET must be set when NODE_ENV=production}"
  api_key=$(trim "$LIVEKIT_API_KEY")
  api_secret=$(trim "$LIVEKIT_API_SECRET")

  # Messages never echo the secret.
  if [ "$api_key" = "devkey" ]; then
    echo "entrypoint: LIVEKIT_API_KEY must not use the development default \"devkey\" when NODE_ENV=production" >&2
    exit 1
  fi
  if [ "$api_secret" = "secret" ]; then
    echo "entrypoint: LIVEKIT_API_SECRET must not use the development default when NODE_ENV=production" >&2
    exit 1
  fi
  # ${#api_secret} counts bytes; keys and secrets are ASCII hex/base64 in practice.
  if [ "${#api_secret}" -lt 32 ]; then
    echo "entrypoint: LIVEKIT_API_SECRET must be at least 32 characters when NODE_ENV=production" >&2
    exit 1
  fi
fi

umask 077
awk -f "$renderer" "$template" > "$rendered"

exec /livekit-server --config "$rendered"
