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

umask 077
awk -f "$renderer" "$template" > "$rendered"

exec /livekit-server --config "$rendered"
