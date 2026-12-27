#!/usr/bin/env bash
# Run as root on the demo EC2 after installing Node 24, MySQL 8 and TLS.
# The first install also needs the two bucket names from terraform output.
set -euo pipefail
umask 077
ip=${1:?public IPv4}
release=${2:?unpacked release under /opt/medkey/releases}
[[ "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]
[[ "$release" =~ ^/opt/medkey/releases/[a-zA-Z0-9_-]+$ ]]
test -s "$release/dist/index.html"
test -s /etc/medkey/signing-ca.pem
test -s "/etc/letsencrypt/live/$ip/fullchain.pem"
id medkey &>/dev/null || useradd --system --home /var/lib/medkey --shell /usr/sbin/nologin medkey
install -d -m 0750 -o root -g medkey /etc/medkey /var/lib/medkey
chmod 644 /etc/medkey/signing-ca.pem
if [[ ! -e /etc/medkey/api.env ]]; then
  documents=${3:?documents bucket}
  backups=${4:?backups bucket}
  password=$(openssl rand -hex 32)
  mysql <<SQL
CREATE DATABASE medkey CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
CREATE USER 'medkey'@'localhost' IDENTIFIED BY '$password';
GRANT SELECT, INSERT, UPDATE, DELETE ON medkey.* TO 'medkey'@'localhost';
SQL
  cat >/etc/medkey/api.env <<EOF
PUBLIC_ORIGIN=https://$ip
NODE_ENV=production
AUTH_MODE=session
COOKIE_SECURE=true
PORT=3000
DB_HOST=127.0.0.1
DB_SOCKET=/var/run/mysqld/mysqld.sock
DB_PORT=3306
DB_USER=medkey
DB_PASSWORD=$password
DB_NAME=medkey
STORAGE_DRIVER=s3
S3_BUCKET=$documents
BACKUP_BUCKET=$backups
AWS_REGION=ap-south-1
KMDM_CA_CERT_PATH=/etc/medkey/signing-ca.pem
EOF
fi
grep -Fxq "PUBLIC_ORIGIN=https://$ip" /etc/medkey/api.env
for setting in STORAGE_DRIVER=s3 S3_BUCKET=. BACKUP_BUCKET=. AWS_REGION=.; do
  grep -q "^$setting" /etc/medkey/api.env || { echo "Add ${setting%=*} to /etc/medkey/api.env first." >&2; exit 1; }
done
cd "$release"
chown -R root:root .
chmod 755 . /opt/medkey /opt/medkey/releases
chmod -R u=rwX,go=rX dist
chgrp -R medkey backend deploy shared
chmod -R u=rwX,g=rX,o= backend deploy shared
# Schema changes use the local MySQL operator socket, never grant DDL to the app.
node - <<'JS'
const mysql = require('./backend/node_modules/mysql2/promise');
const { applyMigrations } = require('./backend/scripts/migrate.cjs');
(async () => {
  const db = await mysql.createConnection({user:'root',socketPath:'/var/run/mysqld/mysqld.sock',database:'medkey',multipleStatements:true});
  try {
    const result = await applyMigrations(db);
    console.log('Migrations',result.applied.length,'applied of', result.totalFiles);
  } finally { await db.end(); }
})().catch(err => { console.error(err.code); process.exit(1); });
JS
ln -sfn "$release" /opt/medkey/next
mv -Tf /opt/medkey/next /opt/medkey/current
install -m 644 deploy/aws/medkey{.service,-backup.service,-backup.timer} /etc/systemd/system/
install -m 644 deploy/aws/apt-auto-reboot.conf /etc/apt/apt.conf.d/52medkey-auto-reboot
install -m 644 deploy/aws/sshd-medkey.conf /etc/ssh/sshd_config.d/10-medkey.conf
sshd -t
systemctl reload ssh
sed "s/__IP__/$ip/g" deploy/aws/nginx.conf.in >/etc/nginx/sites-available/medkey
nginx -t
systemctl daemon-reload
systemctl enable medkey
systemctl enable --now medkey-backup.timer
systemctl restart medkey
for attempt in {1..35}; do
  if curl -sf -H "Host: $ip" http://127.0.0.1:3000/health/ready; then
    systemctl reload nginx
    exit 0
  fi
  sleep 1
done
journalctl -u medkey --no-pager -n 10
exit 1
