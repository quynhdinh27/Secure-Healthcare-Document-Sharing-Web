#!/usr/bin/env bash
# Run as root via SSH without a TTY. stdout contains only the tar stream.
# Covers MySQL. Ciphertext lives in S3, where a deleted object is kept for 7 days.
set -euo pipefail
umask 077
[[ $EUID == 0 && ! -t 1 ]]
exec 9>/run/medkey-maintenance.lock
flock -n 9 || { echo 'MedKey maintenance in progress.' >&2; exit 1; }
dir=$(mktemp -d /var/tmp/medkey-backup.XXXXXX)
trap 'cd /; rm -rf -- "$dir"' EXIT
trap 'exit 1' HUP INT TERM
cd "$dir"
# One transaction gives a consistent dump, so the API keeps running.
mysqldump --single-transaction --quick --hex-blob --no-tablespaces --set-gtid-purged=OFF \
  --default-character-set=utf8mb4 --skip-add-drop-table --skip-add-locks medkey | gzip > database.sql.gz
gzip -t database.sql.gz
sha256sum database.sql.gz > SHA256SUMS
tar -cf - database.sql.gz SHA256SUMS
