#!/usr/bin/env bash
# First boot ONLY. Run as root on a fresh Ubuntu 24.04 x86_64 host with its EIP attached.
set -euo pipefail
ip=${1:?public IPv4}
[[ $EUID == 0 && "$(uname -m)" == x86_64 ]]
[[ "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]
test ! -e /opt/medkey/current
test ! -e /etc/medkey/api.env
test ! -e /etc/nginx/sites-available/medkey
test ! -e /usr/local/bin/node
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a
cloud-init status --wait
# MySQL and Node share the memory of this host. Swap keeps a short spike from killing either one.
if ! swapon --show --noheadings | grep -q .; then
  fallocate -l 2G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi
apt-get -o DPkg::Lock::Timeout=240 update -qq
apt-get -o DPkg::Lock::Timeout=240 install -y --no-install-recommends nginx mysql-server python3-venv ca-certificates curl xz-utils > /var/log/medkey-install.log 2>&1
systemctl enable --now mysql nginx
python3 -m venv /opt/certbot
/opt/certbot/bin/pip install -q --upgrade pip
/opt/certbot/bin/pip install -q certbot==5.12.1
/opt/certbot/bin/certbot --version
mysql -Nse 'SELECT VERSION(),@@sql_mode'

(
  tmp=$(mktemp -d)
  trap 'rm -rf -- "$tmp"' EXIT
  cd "$tmp"
  v=v24.24.0
  f=node-$v-linux-x64.tar.xz
  curl -fsSL --max-time 150 --retry 2 "https://nodejs.org/dist/$v/$f" -o "$f"
  curl -fsSL --max-time 30 "https://nodejs.org/dist/$v/SHASUMS256.txt" | grep -F "  $f" | sha256sum -c -
  tar -xf "$f" "node-$v-linux-x64/bin/node"
  install -m 755 "node-$v-linux-x64/bin/node" /usr/local/bin/node
  /usr/local/bin/node -v
)

install -d -m 755 /var/www/acme
cat > /etc/nginx/sites-available/medkey <<EOF
server {
 listen 80 default_server;
 server_name $ip;
 location ^~ /.well-known/acme-challenge/ { root /var/www/acme; try_files \$uri =404; }
 location / { return 308 https://$ip\$request_uri; }
}
EOF
ln -sfn /etc/nginx/sites-available/medkey /etc/nginx/sites-enabled/medkey
unlink /etc/nginx/sites-enabled/default 2>/dev/null || :
nginx -t
systemctl reload nginx
/opt/certbot/bin/certbot certonly -n --agree-tos --register-unsafely-without-email --webroot -w /var/www/acme --ip-address "$ip" --preferred-profile shortlived --keep-until-expiring
mkdir -p /etc/letsencrypt/renewal-hooks/deploy
printf '%s\n' '#!/bin/sh' '/usr/sbin/nginx -t && /usr/bin/systemctl reload nginx' > /etc/letsencrypt/renewal-hooks/deploy/reload-nginx
chmod 755 /etc/letsencrypt/renewal-hooks/deploy/reload-nginx
cat > /etc/systemd/system/medkey-tls.service <<EOF
[Unit]
Description=Renew MedKey HTTPS certificate
After=network-online.target
[Service]
Type=oneshot
ExecStart=/opt/certbot/bin/certbot renew --quiet
EOF
cat > /etc/systemd/system/medkey-tls.timer <<EOF
[Unit]
Description=Check short-lived TLS certificate twice a day
[Timer]
OnBootSec=2min
OnCalendar=*-*-* 00,12:00:00
RandomizedDelaySec=30min
Persistent=true
[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now medkey-tls.timer
