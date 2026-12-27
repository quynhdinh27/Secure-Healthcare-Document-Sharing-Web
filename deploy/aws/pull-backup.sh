#!/usr/bin/env bash
# Run on the operator's Linux computer. Keeps copies of MedKey outside the AWS account:
# the database and every encrypted file, in <ops>/daily, for the newest 7 runs.
#   pull-backup.sh <ops>             make one copy now
#   pull-backup.sh <ops> --install   make one every day at 12:00, or at the next sign-in
# <ops> holds sshkey, known_hosts and ip. SSH only works from the address in ssh_cidr.
set -euo pipefail
umask 077
ops=$(realpath "${1:?operator directory}")
name=medkey-pull-backup

if [[ ${2:-} == --install ]]; then
  units="$HOME/.config/systemd/user"
  mkdir -p "$units"
  # A copy of the script keeps working whichever branch is checked out.
  install -m 700 "$0" "$ops/pull-backup.sh"
  cat > "$units/$name.service" <<UNIT
[Unit]
Description=Copy MedKey backups out of AWS
StartLimitIntervalSec=3h
StartLimitBurst=4

[Service]
Type=oneshot
ExecStart=/bin/bash "$ops/pull-backup.sh" "$ops"
Restart=on-failure
RestartSec=20min
UNIT
  cat > "$units/$name.timer" <<UNIT
[Unit]
Description=Copy MedKey backups out of AWS every day

[Timer]
OnCalendar=*-*-* 12:00:00
Persistent=true

[Install]
WantedBy=timers.target
UNIT
  systemctl --user daemon-reload
  systemctl --user enable --now "$name.timer"
  exit
fi

dir="$ops/daily"
mkdir -p "$dir"
exec 9>"$dir/.lock"
flock -n 9 || { echo 'Another copy is running.' >&2; exit 1; }
copies() { find "$dir" -mindepth 1 -maxdepth 1 -type d -name '2*Z' | sort; }

# Being offline for a day is normal. Speak up once three days have passed without a copy.
warn_if_stale() {
  local status=$?
  if [[ $status != 0 && -z $(find "$dir" -mindepth 1 -maxdepth 1 -type d -name '2*Z' -mtime -3) ]]; then
    notify-send -u critical 'MedKey' 'No backup has been copied from AWS for 3 days.' 2>/dev/null || true
  fi
  exit "$status"
}
trap warn_if_stale EXIT

ip=$(< "$ops/ip")
ssh_opts=(-i "$ops/sshkey" -o IdentitiesOnly=yes -o "UserKnownHostsFile=$ops/known_hosts"
  -o StrictHostKeyChecking=yes -o BatchMode=yes -o ConnectTimeout=20 -o ServerAliveInterval=15)
on_host() { ssh -T "${ssh_opts[@]}" "ubuntu@$ip" "$1"; }

new="$dir/.partial"
rm -rf -- "$new"
mkdir -p "$new/objects"
last=$(copies | tail -n 1)
# Stored files never change, so unchanged ones are hard links and take no extra space.
[[ -z $last ]] || cp -al "$last/objects/." "$new/objects/"

# The database goes first. A file uploaded meanwhile is then extra rather than missing.
on_host 'sudo -n bash /opt/medkey/current/deploy/aws/backup.sh | cat' < /dev/null | tar -xf - -C "$new"
(cd "$new" && sha256sum --quiet -c SHA256SUMS)
(cd "$new/objects" && find . -type f -printf '%P\n') |
  on_host 'sudo -n bash -c "set -a; . /etc/medkey/api.env; exec /usr/local/bin/node /opt/medkey/current/deploy/aws/export-objects.cjs"' |
  tar -xf - -C "$new"

# Drop files deleted in the app, then check that the copy is complete.
(cd "$new/objects" && find . -type f -printf '%s %P\n') | sort > "$new/.held"
sort -o "$new/OBJECTS" "$new/OBJECTS"
comm -23 "$new/.held" "$new/OBJECTS" | cut -d' ' -f2- | (cd "$new/objects" && xargs -r -d '\n' rm --)
missing=$(comm -13 "$new/.held" "$new/OBJECTS" | wc -l)
[[ $missing == 0 ]] || { echo "$missing stored files are missing from the copy." >&2; exit 1; }
rm -- "$new/.held"

done_dir="$dir/$(date -u +%Y%m%dT%H%M%SZ)"
touch "$new"
mv -- "$new" "$done_dir"
copies | head -n -7 | while read -r old; do rm -rf -- "$old"; done
echo "Saved $(wc -l < "$done_dir/OBJECTS") files and the database in $done_dir"
