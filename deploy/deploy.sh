#!/usr/bin/env bash
# 物流报价网站 —— 更新已安装的服务器
#
# 用法:
#   bash deploy/deploy.sh <user@host> <域名>
#   例: bash deploy/deploy.sh root@your-server quote.example.com
#   也可通过环境变量指定: QUOTE_DEPLOY_HOST / QUOTE_DEPLOY_DOMAIN
#
# 数据目录不会被覆盖。部署前会先生成一次加密备份，然后更新 Python venv、
# systemd、nginx 和安全响应头，最后做本机与公网自检。
set -euo pipefail

HOST="${1:-${QUOTE_DEPLOY_HOST:-}}"
DOMAIN="${2:-${QUOTE_DEPLOY_DOMAIN:-}}"
LOCAL="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SSH_OPTS=(-o BatchMode=yes -o StrictHostKeyChecking=accept-new)

if [ -z "$HOST" ] || [ -z "$DOMAIN" ]; then
  echo "用法: bash deploy/deploy.sh <user@host> <域名>" >&2
  echo "  例: bash deploy/deploy.sh root@your-server quote.example.com" >&2
  exit 1
fi
if ! printf '%s' "$DOMAIN" | grep -Eq '^[A-Za-z0-9.-]+$'; then
  echo "域名不合法: $DOMAIN" >&2
  exit 1
fi
REMOTE_DIR="/var/www/${DOMAIN}"

echo "=== 部署目标: ${HOST} (${DOMAIN}) ==="
echo "[1/6] 上传程序文件"
ssh "${SSH_OPTS[@]}" "$HOST" "mkdir -p '$REMOTE_DIR'"
UPLOAD_ITEMS=(server public deploy index.html engine.js)
[ -d "$LOCAL/scripts" ] && UPLOAD_ITEMS+=(scripts)
[ -d "$LOCAL/脚本" ] && UPLOAD_ITEMS+=("脚本")
tar czf - --exclude='__pycache__' --exclude='*.pyc' --exclude='*.xlsx' \
  --exclude='后台地址.txt' --exclude='data_v2.js' --exclude='data_v2.json' \
  -C "$LOCAL" "${UPLOAD_ITEMS[@]}" |
  ssh "${SSH_OPTS[@]}" "$HOST" "
    set -e
    tar xzf - -C '$REMOTE_DIR'
    if [ -d '$REMOTE_DIR/脚本' ] && [ -d '$REMOTE_DIR/scripts' ]; then
      cp -af '$REMOTE_DIR/脚本/.' '$REMOTE_DIR/scripts/'
    fi
    rm -f '$REMOTE_DIR/public/data_v2.js'
  "

  echo "[2/6] 更新锁定 Python 环境并备份当前数据"
ssh "${SSH_OPTS[@]}" "$HOST" "
  set -e
  export DEBIAN_FRONTEND=noninteractive
  command -v node >/dev/null 2>&1 || { echo '服务器缺 Node 22+'; exit 1; }
  node -v
  command -v python3 >/dev/null 2>&1 || { echo '服务器缺 python3'; exit 1; }
  if ! python3 -m venv '$REMOTE_DIR/.venv' 2>/dev/null; then
    if command -v apt-get >/dev/null 2>&1; then
      apt-get update && apt-get install -y --no-install-recommends python3-venv
    elif command -v dnf >/dev/null 2>&1; then
      dnf install -y python3
    elif command -v yum >/dev/null 2>&1; then
      yum install -y python3
    fi
    python3 -m venv '$REMOTE_DIR/.venv'
  fi
  '$REMOTE_DIR/.venv/bin/python' -m pip install --disable-pip-version-check --no-cache-dir \
    --only-binary=:all: --no-deps --require-hashes \
    -r '$REMOTE_DIR/deploy/python-requirements.txt'
  id -u quote >/dev/null 2>&1 || useradd --system --home-dir '$REMOTE_DIR' --shell /usr/sbin/nologin quote
  mkdir -p '$REMOTE_DIR/data'
  touch '$REMOTE_DIR/data_v2.js'
  chown -R quote:quote '$REMOTE_DIR/.venv' '$REMOTE_DIR/data' '$REMOTE_DIR/data_v2.js'
  chmod 700 '$REMOTE_DIR/data'
  install -m 0700 '$REMOTE_DIR/deploy/backup.sh' /usr/local/sbin/quote-backup
  install -m 0644 '$REMOTE_DIR/deploy/quote-backup.service' /etc/systemd/system/quote-backup.service
  install -m 0644 '$REMOTE_DIR/deploy/quote-backup.timer' /etc/systemd/system/quote-backup.timer
  if [ ! -f /etc/quote-backup.env ]; then
    printf 'SITE=%s\nDEST=/root/backups\nKEEP=14\nKEY_FILE=/root/.quote-backup.key\n' \
      '$REMOTE_DIR' > /etc/quote-backup.env
    chmod 600 /etc/quote-backup.env
  fi
  systemctl daemon-reload
  systemctl enable --now quote-backup.timer
  systemctl start quote-backup.service
"

echo "[3/6] 更新并重启后端"
ssh "${SSH_OPTS[@]}" "$HOST" "
  set -e
  NODE_BIN=\$(command -v node)
  PORT=8792
  if [ -f '$REMOTE_DIR/data/port' ]; then
    P=\$(cat '$REMOTE_DIR/data/port' 2>/dev/null || true)
    if printf '%s' \"\$P\" | grep -Eq '^[0-9]+$' && [ \"\$P\" -ge 8792 ] && [ \"\$P\" -le 8899 ]; then PORT=\"\$P\"; fi
  fi
  sed -e 's#/var/www/quote.byberg.store#$REMOTE_DIR#g' \
      -e \"s#^ExecStart=/usr/bin/node #ExecStart=\$NODE_BIN #\" \
      -e \"s#^Environment=PORT=8792#Environment=PORT=\$PORT#\" \
    '$REMOTE_DIR/deploy/quote-server.service' > /etc/systemd/system/quote-server.service
  systemctl daemon-reload
  systemctl enable quote-server
  systemctl restart quote-server
  sleep 2
  systemctl is-active --quiet quote-server
  journalctl -u quote-server -n 8 --no-pager
"

echo "[4/6] 检查 HTTPS 证书并更新 nginx"
if ssh "${SSH_OPTS[@]}" "$HOST" "test -f /etc/letsencrypt/live/${DOMAIN}/fullchain.pem"; then
  echo "  证书已存在；日常续签由 certbot.timer 负责"
else
  ssh "${SSH_OPTS[@]}" "$HOST" "
    set -e
    if command -v apt-get >/dev/null 2>&1; then
      apt-get install -y certbot python3-certbot-nginx
    elif command -v dnf >/dev/null 2>&1; then
      dnf install -y certbot python3-certbot-nginx
    elif command -v yum >/dev/null 2>&1; then
      yum install -y certbot python3-certbot-nginx
    fi
    certbot certonly --nginx -d '${DOMAIN}' --non-interactive --agree-tos \
      --register-unsafely-without-email
  "
fi

echo "[5/6] 应用 nginx 配置"
ssh "${SSH_OPTS[@]}" "$HOST" "
  set -e
  PORT=8792
  if [ -f '$REMOTE_DIR/data/port' ]; then
    P=\$(cat '$REMOTE_DIR/data/port' 2>/dev/null || true)
    if printf '%s' \"\$P\" | grep -Eq '^[0-9]+$' && [ \"\$P\" -ge 8792 ] && [ \"\$P\" -le 8899 ]; then PORT=\"\$P\"; fi
  fi
  if [ -d /etc/nginx/sites-available ]; then
    # 与 install.sh 保持同文件名，若已有 ${DOMAIN}.conf 则更新它并避免产生重复 server_name
    if [ -f '/etc/nginx/sites-available/${DOMAIN}.conf' ] && [ ! -f '/etc/nginx/sites-available/${DOMAIN}' ]; then
      NGINX_SITE='/etc/nginx/sites-available/${DOMAIN}.conf'
      NGINX_LINK='/etc/nginx/sites-enabled/${DOMAIN}.conf'
    else
      NGINX_SITE='/etc/nginx/sites-available/${DOMAIN}'
      NGINX_LINK='/etc/nginx/sites-enabled/${DOMAIN}'
    fi
    sed -e 's#quote\.byberg\.store#${DOMAIN}#g' -e \"s#127\.0\.0\.1:8792#127.0.0.1:\$PORT#g\" \
      '$REMOTE_DIR/deploy/nginx-quote.conf' > \"\$NGINX_SITE\"
    ln -sf \"\$NGINX_SITE\" \"\$NGINX_LINK\"
  else
    mkdir -p /etc/nginx/conf.d
    sed -e 's#quote\.byberg\.store#${DOMAIN}#g' -e \"s#127\.0\.0\.1:8792#127.0.0.1:\$PORT#g\" \
      '$REMOTE_DIR/deploy/nginx-quote.conf' > '/etc/nginx/conf.d/quote-${DOMAIN}.conf'
  fi
  nginx -t
  systemctl reload nginx
"

echo "[6/6] 自检"
ssh "${SSH_OPTS[@]}" "$HOST" "
  set -e
  PORT=8792
  if [ -f '$REMOTE_DIR/data/port' ]; then
    P=\$(cat '$REMOTE_DIR/data/port' 2>/dev/null || true)
    if printf '%s' \"\$P\" | grep -Eq '^[0-9]+$' && [ \"\$P\" -ge 8792 ] && [ \"\$P\" -le 8899 ]; then PORT=\"\$P\"; fi
  fi
  code=\$(curl -s -o /dev/null -w '%{http_code}' \"http://127.0.0.1:\$PORT/api/version\")
  [ \"\$code\" = 200 ]
  curl -sI https://${DOMAIN}/ | grep -qi 'content-security-policy:'
  curl -sI https://${DOMAIN}/ | grep -qi 'strict-transport-security:'
  systemctl is-active --quiet quote-server
  systemctl is-active --quiet quote-backup.timer
  echo '  后端、HTTPS、CSP、HSTS、每日备份均正常'
"

echo
echo "=== 部署完成 ==="
echo "  前端: https://${DOMAIN}/"
echo "  后台: https://${DOMAIN}/admin"
