#!/usr/bin/env bash
set -euo pipefail

# Build and atomically deploy the Clowder-L anti-rot health monitor to shanghaigo.
# Usage:
#   bash scripts/health/deploy.sh [RELAY_HOST] [REMOTE_DIR]
# Env:
#   SKIP_CI=1       Skip querying GitHub Actions for real CI test durations
#   CI_LIMIT=60     Number of recent main CI runs to inspect for durations
#   HEALTH_URL=...  Public URL for post-deploy verification

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
RELAY_HOST="${1:-${RELAY_HOST:-shanghaigo}}"
REMOTE_DIR="${2:-${HEALTH_REMOTE_DIR:-/opt/1panel/apps/openresty/openresty/www/sites/clowder.shrc.babelgo.cn/health}}"
HEALTH_URL="${HEALTH_URL:-https://clowder.shrc.babelgo.cn/health/}"
OUT_DIR="${ROOT_DIR}/dist/health"
CI_CACHE="${HOME}/.cache/clowder-health/ci-cache.json"

COLLECT_ARGS=(--out "${OUT_DIR}" --ci-cache "${CI_CACHE}")
if [[ "${SKIP_CI:-0}" == "1" ]]; then
  COLLECT_ARGS+=(--skip-ci)
fi
if [[ -n "${CI_LIMIT:-}" ]]; then
  COLLECT_ARGS+=(--ci-limit "${CI_LIMIT}")
fi

node "${ROOT_DIR}/scripts/health/collect.mjs" "${COLLECT_ARGS[@]}"

TMP_STAGE="/tmp/clowder-health-stage-$$"
ssh "${RELAY_HOST}" "mkdir -p '${TMP_STAGE}'"
scp -q "${OUT_DIR}/index.html" "${OUT_DIR}/metrics.json" "${RELAY_HOST}:${TMP_STAGE}/"

ssh "${RELAY_HOST}" "set -euo pipefail
sudo mkdir -p '${REMOTE_DIR}'
sudo install -m 0644 '${TMP_STAGE}/metrics.json' '${REMOTE_DIR}/.metrics.json.tmp'
sudo install -m 0644 '${TMP_STAGE}/index.html' '${REMOTE_DIR}/.index.html.tmp'
sudo mv -f '${REMOTE_DIR}/.metrics.json.tmp' '${REMOTE_DIR}/metrics.json'
sudo mv -f '${REMOTE_DIR}/.index.html.tmp' '${REMOTE_DIR}/index.html'
rm -rf '${TMP_STAGE}'
ls -lh '${REMOTE_DIR}/index.html' '${REMOTE_DIR}/metrics.json'
"

if command -v curl >/dev/null 2>&1; then
  HTTP_CODE="$(curl -sS -o /dev/null -w '%{http_code}' "${HEALTH_URL}" || echo "000")"
  echo "[health] Deployed -> ${HEALTH_URL} (HTTP ${HTTP_CODE})"
fi
