#!/usr/bin/env bash
set -euo pipefail

# Cloud-side hourly sync script intended to run directly on shanghaigo (via systemd timer).
# Pulls public origin/main, incrementally merges real GitHub Actions CI timings over HTTPS,
# builds static index.html + metrics.json, and atomically publishes into OpenResty's /health/ dir.
#
# Env overrides:
#   REPO_URL     (default: https://github.com/meow-club/clowder-ai-air.git)
#   WORK_DIR     (default: /opt/clowder-health)
#   WEB_DIR      (default: /opt/1panel/apps/openresty/openresty/www/sites/clowder.shrc.babelgo.cn/health)
#   NODE_BIN     (default: auto-detect /opt/clowder-health/node/bin/node or PATH node)
#   FORCE=1      Skip fingerprint check and always rebuild

REPO_URL="${REPO_URL:-https://github.com/meow-club/clowder-ai-air.git}"
REPO_SLUG="${REPO_SLUG:-meow-club/clowder-ai-air}"
WORK_DIR="${WORK_DIR:-/opt/clowder-health}"
REPO_DIR="${WORK_DIR}/repo"
STAGE_DIR="${WORK_DIR}/stage"
CI_CACHE="${WORK_DIR}/ci-cache.json"
STAMP_FILE="${WORK_DIR}/last-synced.stamp"
WEB_DIR="${WEB_DIR:-/opt/1panel/apps/openresty/openresty/www/sites/clowder.shrc.babelgo.cn/health}"

if [[ -z "${NODE_BIN:-}" ]]; then
  if [[ -x "${WORK_DIR}/node/bin/node" ]]; then
    NODE_BIN="${WORK_DIR}/node/bin/node"
  else
    NODE_BIN="$(command -v node)"
  fi
fi

mkdir -p "${WORK_DIR}" "${STAGE_DIR}" "${WEB_DIR}"

if [[ ! -d "${REPO_DIR}/.git" ]]; then
  git clone --branch main --single-branch "${REPO_URL}" "${REPO_DIR}"
else
  git -C "${REPO_DIR}" fetch --prune origin main
  git -C "${REPO_DIR}" reset --hard origin/main
fi

HEAD_SHA="$(git -C "${REPO_DIR}" rev-parse HEAD)"
LATEST_CI_ID="$(curl -fsSL --max-time 10 -H 'User-Agent: clowder-health-sync/1.0' \
  "https://api.github.com/repos/${REPO_SLUG}/actions/workflows/ci.yml/runs?branch=main&status=completed&per_page=1" 2>/dev/null \
  | python3 -c 'import sys,json; d=json.load(sys.stdin); r=d.get("workflow_runs") or []; print(r[0]["id"] if r else "")' 2>/dev/null || true)"

FINGERPRINT="${HEAD_SHA}:${LATEST_CI_ID}"
PREV_FINGERPRINT="$(cat "${STAMP_FILE}" 2>/dev/null || true)"

if [[ "${FORCE:-0}" != "1" && "${FINGERPRINT}" == "${PREV_FINGERPRINT}" ]]; then
  echo "[cloud-health] Up to date (${FINGERPRINT}), nothing to do."
  exit 0
fi

"${NODE_BIN}" "${REPO_DIR}/scripts/health/collect.mjs" \
  --out "${STAGE_DIR}" \
  --ci-cache "${CI_CACHE}" \
  --ci-limit 30

install -m 0644 "${STAGE_DIR}/metrics.json" "${WEB_DIR}/.metrics.json.tmp"
install -m 0644 "${STAGE_DIR}/index.html" "${WEB_DIR}/.index.html.tmp"
mv -f "${WEB_DIR}/.metrics.json.tmp" "${WEB_DIR}/metrics.json"
mv -f "${WEB_DIR}/.index.html.tmp" "${WEB_DIR}/index.html"

printf '%s\n' "${FINGERPRINT}" > "${STAMP_FILE}"
echo "[cloud-health] Published ${FINGERPRINT} -> ${WEB_DIR}"
