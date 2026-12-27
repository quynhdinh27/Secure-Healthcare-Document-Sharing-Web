#!/usr/bin/env bash
# Issue the signing certificate a new folder Owner needs before managing members.
# Run on the operator machine that holds the CA key. The CA key never leaves it.
set -euo pipefail
umask 077
ops=$(cd "${1:?usage: issue-certificate.sh ops-dir public-ip email}" && pwd)
ip=${2:?public IPv4}
email=${3:?account email}
[[ "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]
[[ "$email" =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$ ]] || { echo 'Invalid email.' >&2; exit 1; }
for file in sshkey known_hosts issuer.key signing-ca.pem; do test -s "$ops/$file"; done
host() {
  ssh -i "$ops/sshkey" -o IdentitiesOnly=yes -o "UserKnownHostsFile=$ops/known_hosts" \
    -o StrictHostKeyChecking=yes -o BatchMode=yes "ubuntu@$ip" "$@"
}
row=$(host sudo -n mysql -N medkey <<SQL
SELECT u.user_id, k.key_id, k.fingerprint, COALESCE(k.certificate_status, 'NONE'), u.full_name
FROM User_Key AS k JOIN \`User\` AS u ON u.user_id = k.user_id
WHERE u.email = '$email' AND u.account_status = 'ACTIVE' AND k.status = 'ACTIVE' AND k.purpose = 'SIGNING';
SQL
)
[[ -n "$row" ]] || { echo 'No active signing key. The account must sign in and set up document access first.' >&2; exit 1; }
IFS=$'\t' read -r user key fingerprint status name <<< "$row"
[[ "$user" =~ ^[1-9][0-9]*$ && "$key" =~ ^[a-f0-9-]{36}$ ]]
[[ "$status" == NONE ]] || { echo "This key already has a certificate record: $status" >&2; exit 1; }
printf 'Account:     %s <%s>\nSigning key: %s\nFingerprint: %s\n' "$name" "$email" "$key" "$fingerprint"
read -rp 'Confirm this account belongs to that person, then type yes: ' answer
[[ "$answer" == yes ]] || { echo 'Nothing was issued.' >&2; exit 1; }

tmp=$(mktemp -d)
remote=$(host mktemp -d)
trap 'rm -rf -- "$tmp"; host "sudo rm -rf -- $remote" || :' EXIT
cli='cd /opt/medkey/current && sudo -n /usr/local/bin/node --env-file=/etc/medkey/api.env backend/scripts/signing-certificates.cjs'
host "$cli export $user $key $remote/public.pem >&2 && sudo -n cat $remote/public.pem" > "$tmp/public.pem"
printf '%s\n' 'basicConstraints = critical,CA:FALSE' 'keyUsage = critical,digitalSignature' \
  'subjectKeyIdentifier = hash' 'authorityKeyIdentifier = keyid,issuer' > "$tmp/profile.cnf"
openssl x509 -new -force_pubkey "$tmp/public.pem" -subj "/CN=medshare-user-$user" \
  -CA "$ops/signing-ca.pem" -CAkey "$ops/issuer.key" -extfile "$tmp/profile.cnf" -sha256 -days 190 -out "$tmp/certificate.pem"
openssl verify -CAfile "$ops/signing-ca.pem" "$tmp/certificate.pem"
host "cat > $remote/certificate.pem" < "$tmp/certificate.pem"
host "$cli provision $user $key $remote/certificate.pem"
