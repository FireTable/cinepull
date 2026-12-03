#!/bin/sh
set -eu

DATA_DIR="${DATA_TMP_DIR:-/data/tmp}"
mkdir -p "$DATA_DIR"

# Run idempotent PostgreSQL migrations when DATABASE_URL is configured
if [ -n "${DATABASE_URL:-}" ]; then
  echo "[start.sh] running database migrations..."
  node /app/scripts/db-migrate.ts
else
  echo "[start.sh] DATABASE_URL unset; skipping migrations"
fi

# Optional in-container bgutil PO-token provider hook
POT_PID=""
cleanup() {
  if [ -n "${POT_PID:-}" ]; then
    kill "$POT_PID" 2>/dev/null || true
  fi
}
trap cleanup TERM INT EXIT

if [ -n "${BGUTIL_POT_PROVIDER_CMD:-}" ]; then
  echo "[start.sh] starting optional bgutil-ytdlp-pot-provider server..."
  sh -c "$BGUTIL_POT_PROVIDER_CMD" &
  POT_PID=$!
fi

export PORT="${PORT:-3000}"
export HOSTNAME="${HOSTNAME:-0.0.0.0}"

echo "[start.sh] starting Cinepull on ${HOSTNAME}:${PORT}"
exec node /app/server.js
