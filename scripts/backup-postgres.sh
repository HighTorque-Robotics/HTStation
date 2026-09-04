#!/usr/bin/env bash
set -Eeuo pipefail

: "${DATABASE_URL:?必须设置 DATABASE_URL 才能备份 PostgreSQL}"
backup_root="${HTSTATION_BACKUP_ROOT:-/srv/htstation-backups}"
retention_days="${HTSTATION_BACKUP_RETENTION_DAYS:-30}"
timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
target_dir="${backup_root}/postgres"
target_file="${target_dir}/htstation-${timestamp}.dump"

umask 077
mkdir -p "${target_dir}"
pg_dump "${DATABASE_URL}" --format=custom --file="${target_file}"
sha256sum "${target_file}" > "${target_file}.sha256"
find "${target_dir}" -type f -name '*.dump' -mtime "+${retention_days}" -delete
find "${target_dir}" -type f -name '*.dump.sha256' -mtime "+${retention_days}" -delete
printf '%s\n' "${target_file}"
