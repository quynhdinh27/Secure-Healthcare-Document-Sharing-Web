#!/usr/bin/env bash
# Run as root via SSH without a TTY. stdout contains only the tar stream.
set -euo pipefail
umask 077
[[ $EUID == 0 && ! -t 1 ]]
test -s /etc/medkey/api.env
test -d /var/lib/medkey/objects
exec 9>/run/medkey-maintenance.lock
flock -n 9 || { echo 'MedKey maintenance in progress.' >&2; exit 1; }
dir=$(mktemp -d /var/tmp/medkey-backup.XXXXXX)
restart=0
cleanup() {
  cd /
  rm -rf -- "$dir"
  if (( restart )); then systemctl start medkey >&2; fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
if systemctl is-active --quiet medkey; then
  restart=1
  systemctl stop medkey >&2
fi
cd "$dir"
mysqldump --single-transaction --quick --hex-blob --no-tablespaces --set-gtid-purged=OFF \
  --default-character-set=utf8mb4 --skip-add-drop-table --skip-add-locks medkey | gzip > database.sql.gz
tar -C /var/lib/medkey -czf objects.tar.gz objects
if (( restart )); then
  systemctl start medkey >&2
  restart=0
fi
gzip -t database.sql.gz
tar -tzf objects.tar.gz > /dev/null
sha256sum database.sql.gz objects.tar.gz > SHA256SUMS
tar -cf - database.sql.gz objects.tar.gz SHA256SUMS
