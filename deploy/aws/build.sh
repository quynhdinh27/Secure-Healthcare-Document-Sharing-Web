#!/usr/bin/env bash
# Build a release from a commit, or from the current files when the revision is WORKTREE.
set -euo pipefail
umask 077
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
ip=${1:?usage: build.sh public-ip output.tgz [revision|WORKTREE]}
[[ "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]
out=$(realpath -m "${2:?output.tgz required}")
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
if [[ ${3:-HEAD} == WORKTREE ]]; then
  # A throwaway index leaves the branch and staged files alone. Ignored files are never included.
  export GIT_INDEX_FILE="$tmp/index"
  git -C "$root" read-tree HEAD
  git -C "$root" add -A
  rev=$(git -C "$root" write-tree)
  unset GIT_INDEX_FILE
else
  rev=$(git -C "$root" rev-parse --verify "${3:-HEAD}^{commit}")
fi
mkdir "$tmp/source"
git -C "$root" archive "$rev" | tar -x -C "$tmp/source"
cd "$tmp/source"
grep -q S3_BUCKET backend/src/config.js || { echo 'This revision is older than the S3 support in the source.' >&2; exit 1; }
runtime=(install.sh backup.sh nightly-backup.sh upload-backup.cjs export-objects.cjs server.cjs medkey.service medkey-backup.service medkey-backup.timer apt-auto-reboot.conf sshd-medkey.conf nginx.conf.in)
npm ci --include=dev --no-audit --no-fund --prefer-offline
npm --prefix backend ci --omit=dev --no-audit --no-fund --prefer-offline
VITE_USE_MOCK=false VITE_API_BASE=/api/v1 VITE_PUBLIC_ORIGIN="https://$ip" npm run build
if [[ ${MEDKEY_RUN_TESTS:-0} == 1 ]]; then
  npm --prefix backend test
  npm test
fi
tar -czf "$out" dist shared backend/{src,migrations,node_modules,package.json,package-lock.json,scripts/migrate.cjs,scripts/signing-certificates.cjs,scripts/copy-objects-to-s3.cjs} "${runtime[@]/#/deploy/aws/}"
printf 'Release %s\n' "$rev"
sha256sum "$out"
