#!/usr/bin/env bash
# Run as root by medkey-backup.timer. Keeps the newest 7 archives on the EC2 disk
# and a copy of each in S3, which survives the loss of that disk.
set -euo pipefail
umask 077
: "${BACKUP_BUCKET:?}" "${AWS_REGION:?}"
here=$(cd "$(dirname "$0")" && pwd)
dir=/var/backups/medkey
install -d -m 700 "$dir"
file="$dir/medkey-$(date -u +%Y%m%dT%H%M%S).tar"
trap 'rm -f -- "$file.part"' EXIT
bash "$here/backup.sh" > "$file.part"
tar -tf "$file.part" > /dev/null
mv -- "$file.part" "$file"
find "$dir" -maxdepth 1 -name 'medkey-*.tar' | sort | head -n -7 | xargs -r rm --
echo "Saved $file"
/usr/local/bin/node "$here/upload-backup.cjs" "$file"
