#!/usr/bin/env bash
# Pause only the local release while capturing its SQL and matching ciphertext.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
state="$HOME/.local/share/medkey/local"
unit=medkey-local.service
exec 9>"$state/deploy.lock"
flock -n 9 || { echo 'Local release is busy.' >&2; exit 1; }
mkdir -p "$state/backups"
dest=$(mktemp -d "$state/backups/$(date +%Y%m%d-%H%M%S).XXXXXX")
if systemctl --user is-active --quiet "$unit"; then
  trap 'systemctl --user start "$unit"' EXIT
  systemctl --user stop "$unit"
fi

bash deploy/local-db.sh exec -T mysql sh -ec '
  test "$MYSQL_DATABASE" = medkey_local
  MYSQL_PWD="$MYSQL_PASSWORD" exec mysqldump -u "$MYSQL_USER" --single-transaction \
    --quick --hex-blob --default-character-set=utf8mb4 --no-tablespaces \
    --set-gtid-purged=OFF --skip-add-drop-table --skip-add-locks "$MYSQL_DATABASE"
' | gzip >"$dest/database.sql.gz"
tar -C "$state" -czf "$dest/objects.tar.gz" objects
(
  cd "$dest"
  gzip -t database.sql.gz
  tar -tzf objects.tar.gz >/dev/null
  sha256sum database.sql.gz objects.tar.gz >SHA256SUMS
)
echo "Local backup: $dest"
