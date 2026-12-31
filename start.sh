#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

export HOST="${HOST:-127.0.0.1}"
export RASGO_LOCAL_OPEN=1

if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] Node.js 22.5+ not found. Install from https://nodejs.org/"
  exit 1
fi

if [ -z "${PORT:-}" ]; then
  PORT=3230
  if (command -v lsof >/dev/null 2>&1 && lsof -iTCP:3230 -sTCP:LISTEN -t >/dev/null 2>&1); then
    echo "[INFO] Port 3230 is busy; switching Open Edition to port 3240."
    PORT=3240
  fi
fi
export PORT

if [ ! -d "node_modules/express" ]; then
  echo "[1/3] Installing server dependencies..."
  npm install --no-audit --no-fund
fi

if [ ! -d "canvas-app/node_modules/vite" ]; then
  echo "[2/3] Installing frontend dependencies..."
  (cd canvas-app && npm install --legacy-peer-deps --no-audit --no-fund)
fi

if [ ! -f "canvas-app/dist/index.html" ]; then
  echo "[3/3] Building frontend..."
  (cd canvas-app && npm run build)
fi

URL="http://${HOST}:${PORT}/"
echo "Starting Rasgo Canvas (Open Edition) at ${URL} ..."
(sleep 2 && (command -v open >/dev/null 2>&1 && open "${URL}" || command -v xdg-open >/dev/null 2>&1 && xdg-open "${URL}" || true)) &
exec node server/index.js
