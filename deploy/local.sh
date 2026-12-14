#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
state="$HOME/.local/share/medkey/local"
unit=medkey-local.service
units="$HOME/.config/systemd/user"
mkdir -p "$state/releases" "$state/objects" "$units"
exec 9>"$state/deploy.lock"
flock -n 9 || { echo 'Another local deployment is running.' >&2; exit 1; }
node -e "if (Number(process.versions.node.split('.')[0]) < 24) throw Error('Use Node 24 or newer')"
systemctl --user show-environment >/dev/null
release=$(mktemp -d "$state/releases/$(date +%Y%m%d-%H%M%S).XXXXXX")
build=$(mktemp -d "$state/build.XXXXXX")
trap 'rm -rf -- "$build"' EXIT

# Build in isolation: neither .env files nor node_modules from development enter the release.
cp package*.json vite.config.js index.html "$build/"
cp -R public src shared "$build/"
(
  cd "$build"
  npm ci --include=dev --no-audit --no-fund --prefer-offline
  VITE_USE_MOCK=false VITE_API_BASE=/api/v1 VITE_CSRF_HEADER=X-CSRF-Token npm run build
)
mv "$build/dist" "$release/"
mkdir -p "$release/backend/scripts" "$release/shared"
cp -R backend/src backend/migrations backend/package*.json "$release/backend/"
cp backend/scripts/migrate.cjs "$release/backend/scripts/"
cp -R shared/kmdm "$release/shared/"
npm --prefix "$release/backend" ci --omit=dev --no-audit --no-fund --prefer-offline

bash deploy/local-db.sh up -d --wait --wait-timeout 130
node deploy/local-setup.cjs "$release" "$state"
previous=$(readlink "$state/current" || true)
switch_release() {
  ln -s "$1" "$state/next-$$"
  mv -Tf "$state/next-$$" "$state/current"
  systemctl --user restart "$unit"
}
install -m 600 "deploy/$unit" "$units/$unit"
systemctl --user daemon-reload
switch_release "$release"
for attempt in {1..30}; do
  if systemctl --user is-active --quiet "$unit" && curl --noproxy '*' --silent --fail --max-time 2 http://127.0.0.1:4180/health/ready >/dev/null; then
    if npm run check:local; then
      systemctl --user enable "$unit"
      echo 'MedKey is running at http://127.0.0.1:4180'
      exit 0
    fi
    break
  fi
  sleep 1
done
echo "Local deployment failed. Inspect journalctl --user -u $unit -n 40" >&2
if [[ -n "$previous" ]]; then
  switch_release "$previous"
else
  systemctl --user stop "$unit"
fi
exit 1
