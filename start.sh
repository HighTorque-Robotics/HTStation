#!/usr/bin/env bash
set -Eeuo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

# 读取本机配置文件；命令行环境变量优先于 .env 中的同名配置。
inherited_env=()
for key in PORT HOST NODE_ENV DATABASE_URL HTSTATION_DATA_ROOT HTSTATION_STATE_FILE \
  HTSTATION_EXECUTION_MODE HTSTATION_LEROBOT_PYTHON HTSTATION_ROBOTWIN_PYTHON \
  HTSTATION_STORAGE_BACKEND HTSTATION_STORAGE_QUOTA_BYTES HTSTATION_STORAGE_MIN_FREE_BYTES \
  HTSTATION_SESSION_COOKIE_SECURE HTSTATION_HEADERS_TIMEOUT_MS HTSTATION_REQUEST_TIMEOUT_MS \
  HTSTATION_KEEPALIVE_TIMEOUT_MS; do
  if [[ ${!key+x} ]]; then inherited_env+=("${key}=${!key}"); fi
done
if [[ -f "${SCRIPT_DIR}/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "${SCRIPT_DIR}/.env"
  set +a
fi
if (( ${#inherited_env[@]} > 0 )); then
  for entry in "${inherited_env[@]}"; do export "${entry}"; done
fi

cd "${SCRIPT_DIR}"
echo "HTStation: http://127.0.0.1:${PORT:-4173}"
exec node apps/api/src/server.mjs
