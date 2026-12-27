#!/usr/bin/env bash
# Run as root by medkey-backup.timer. Keeps the newest 7 archives on the EC2 disk,
# so it covers bad data or a bad release, not the loss of the disk itself.
set -euo pipefail
umask 077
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
