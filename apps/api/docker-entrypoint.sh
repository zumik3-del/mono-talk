#!/bin/sh
# Applies pending SQLite migrations, then hands the process over to the server.
set -eu

echo "[api] applying database migrations"
bun dist/db/migrate.js

echo "[api] starting server"
exec bun dist/index.js
