#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")"
state="$HOME/.local/share/medkey/local"
mkdir -p "$state"
if [[ ! -e "$state/mysql.env" ]]; then
  [[ "${1:-}" == up ]] || { echo "No local database configuration." >&2; exit 1; }
  db_password=$(openssl rand -hex 32)
  root_password=$(openssl rand -hex 32)
  ( set -C; printf 'MEDKEY_DB_PASSWORD=%s\nMEDKEY_DB_ROOT_PASSWORD=%s\n' \
      "$db_password" "$root_password" > "$state/mysql.env" )
fi
unset MEDKEY_DB_PASSWORD MEDKEY_DB_ROOT_PASSWORD
exec docker compose --project-name medkey-local --env-file "$state/mysql.env" -f mysql.local.yaml "$@"
