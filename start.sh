#!/usr/bin/env bash
set -Eeuo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

# 读取本机配置文件；命令行环境变量优先于 .env 中的同名配置。
declare -A inherited_env=()
for key in HTSTATION_DATA_ROOT HTSTATION_AGENT_DATA_ROOT HTSTATION_AGENT_SERVER_URL \
  HTSTATION_EXECUTION_MODE HTSTATION_AGENT_RUNNER HTSTATION_ROBOTWIN_ROOT HTSTATION_ROBOTWIN_PYTHON; do
  if [[ -v "${key}" ]]; then inherited_env["${key}"]="${!key}"; fi
done
if [[ -f "${SCRIPT_DIR}/.env" ]]; then
  set -a
  # .env 是本机可信配置文件，不应从不可信来源复制内容。
  # shellcheck disable=SC1091
  source "${SCRIPT_DIR}/.env"
  set +a
fi
for key in "${!inherited_env[@]}"; do export "${key}=${inherited_env[${key}]}"; done

ROBOTWIN_ROOT="${HTSTATION_ROBOTWIN_ROOT:-}"
ROBOTWIN_PYTHON="${HTSTATION_ROBOTWIN_PYTHON:-}"
DATA_ROOT="${HTSTATION_DATA_ROOT:-${SCRIPT_DIR}/HTStationData}"
AGENT_DATA_ROOT="${HTSTATION_AGENT_DATA_ROOT:-${DATA_ROOT}/agent-staging}"
AGENT_SERVER_URL="${HTSTATION_AGENT_SERVER_URL:-http://127.0.0.1:4173}"

if [[ -z "${ROBOTWIN_ROOT}" ]]; then
  echo "未配置 HTSTATION_ROBOTWIN_ROOT，请复制 .env.example 为 .env 后填写 RoboTwin 路径。" >&2
  exit 1
fi
if [[ -z "${ROBOTWIN_PYTHON}" ]]; then
  echo "未配置 HTSTATION_ROBOTWIN_PYTHON，请复制 .env.example 为 .env 后填写 Python 路径。" >&2
  exit 1
fi

if [[ ! -d "${ROBOTWIN_ROOT}" ]]; then
  echo "找不到 RoboTwin 目录：${ROBOTWIN_ROOT}" >&2
  exit 1
fi
if [[ ! -x "${ROBOTWIN_PYTHON}" ]]; then
  echo "找不到可执行的 RoboTwin Python：${ROBOTWIN_PYTHON}" >&2
  exit 1
fi

export HTSTATION_DATA_ROOT="${DATA_ROOT}"
export HTSTATION_EXECUTION_MODE="${HTSTATION_EXECUTION_MODE:-agent}"
export HTSTATION_AGENT_SERVER_URL="${AGENT_SERVER_URL}"
export HTSTATION_AGENT_RUNNER="${HTSTATION_AGENT_RUNNER:-robotwin}"
export HTSTATION_ROBOTWIN_ROOT="${ROBOTWIN_ROOT}"
export HTSTATION_ROBOTWIN_PYTHON="${ROBOTWIN_PYTHON}"
export HTSTATION_AGENT_DATA_ROOT="${AGENT_DATA_ROOT}"

server_pid=""
agent_pid=""
cleanup() {
  trap - INT TERM EXIT
  [[ -n "${agent_pid}" ]] && kill -TERM "${agent_pid}" 2>/dev/null || true
  [[ -n "${server_pid}" ]] && kill -TERM "${server_pid}" 2>/dev/null || true
}
trap cleanup INT TERM EXIT

cd "${SCRIPT_DIR}"
echo "HTStation: ${AGENT_SERVER_URL}"
echo "Station Agent: http://127.0.0.1:4174/status"
echo "RoboTwin: ${ROBOTWIN_ROOT}"

node apps/api/src/server.mjs &
server_pid=$!
node apps/station-agent/src/agent.mjs &
agent_pid=$!

set +e
wait -n "${server_pid}" "${agent_pid}"
exit_code=$?
set -e
cleanup
wait "${server_pid}" 2>/dev/null || true
wait "${agent_pid}" 2>/dev/null || true
exit "${exit_code}"
