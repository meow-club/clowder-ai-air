#!/usr/bin/env bash
set -euo pipefail

# Hourly anti-rot dashboard incremental sync.
#
# Normal mode:
#   bash scripts/health/hourly-sync.sh
#   Exits 0 on success (updated or already up to date), non-zero on error.
#
# Clowder schedule pre-flight mode (zero LLM tokens when healthy):
#   bash scripts/health/hourly-sync.sh --quiet-check
#   - Exits 1 when already up to date OR after deploying cleanly (no agent wake-up).
#   - Exits 2 on deployment error so Clowder surfaces a failure alert.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
QUIET_CHECK=0
FORCE=0
for arg in "$@"; do
  case "$arg" in
    --quiet-check) QUIET_CHECK=1 ;;
    --force) FORCE=1 ;;
  esac
done

CACHE_DIR="${HOME}/.cache/clowder-health"
STAMP_FILE="${CACHE_DIR}/last-deployed.stamp"
mkdir -p "${CACHE_DIR}"

# Ensure node / gh / git are discoverable in non-interactive cron/schedule shells.
export PATH="${HOME}/.local/share/mise/shims:${HOME}/.local/share/mise/installs/node/lts/bin:/opt/homebrew/bin:/usr/local/bin:${PATH}"

cd "${ROOT_DIR}"

HEAD_SHA="$(git rev-parse main 2>/dev/null || git rev-parse HEAD)"
LATEST_CI_ID=""
if command -v gh >/dev/null 2>&1; then
  LATEST_CI_ID="$(gh api 'repos/meow-club/clowder-ai-air/actions/workflows/ci.yml/runs?branch=main&status=completed&per_page=1' --jq '.workflow_runs[0].id // ""' 2>/dev/null || true)"
fi

FINGERPRINT="${HEAD_SHA}:${LATEST_CI_ID}"
PREV_FINGERPRINT=""
if [[ -f "${STAMP_FILE}" ]]; then
  PREV_FINGERPRINT="$(cat "${STAMP_FILE}" 2>/dev/null || true)"
fi

if [[ "${FORCE}" != "1" && "${FINGERPRINT}" == "${PREV_FINGERPRINT}" ]]; then
  echo "[health-hourly] Up to date (${FINGERPRINT}), skipped."
  if [[ "${QUIET_CHECK}" == "1" ]]; then
    exit 1
  fi
  exit 0
fi

if ! bash "${ROOT_DIR}/scripts/health/deploy.sh" shanghaigo; then
  echo "[health-hourly] ERROR: deploy.sh failed for ${FINGERPRINT}" >&2
  if [[ "${QUIET_CHECK}" == "1" ]]; then
    exit 2
  fi
  exit 1
fi

printf '%s\n' "${FINGERPRINT}" > "${STAMP_FILE}"
echo "[health-hourly] Synced -> ${FINGERPRINT}"
if [[ "${QUIET_CHECK}" == "1" ]]; then
  exit 1
fi
exit 0
