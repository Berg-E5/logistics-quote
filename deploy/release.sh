#!/usr/bin/env bash
#
# 物流报价网站 —— 发布一个可安装的版本
#
# 用法 (在本地项目根目录跑):
#   bash deploy/release.sh root@your-release-server [站点目录]
#   或通过环境变量 QUOTE_RELEASE_HOST / QUOTE_SITE_DIR 指定
#
# 做的事:
#   1. 把 deploy/ 里的全部安装与备份脚本同步到服务器站点目录
#   2. 在服务器上打包站点目录 (= 线上正在跑的版本, 含报价表原件)
#   3. 放进 /root/quote-release/, 刷新 quote-install-latest.tar.gz
#   4. 写 SHA256SUMS + README + fetch-release.sh
#
set -euo pipefail

LOCAL="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOST="${1:-${QUOTE_RELEASE_HOST:-}}"
SITE="${2:-${QUOTE_SITE_DIR:-/var/www/quote.example.com}}"
RELEASE_DIR="${QUOTE_RELEASE_DIR:-/root/quote-release}"
SSH_OPTS=(-o BatchMode=yes -o StrictHostKeyChecking=accept-new)
TS="$(date +%Y%m%d-%H%M%S)"
PKG="quote-install-${TS}.tar.gz"

if [ -z "$HOST" ]; then
  echo "用法: bash deploy/release.sh <user@release-host> [站点目录]" >&2
  echo "  或设置环境变量 QUOTE_RELEASE_HOST=user@release-host" >&2
  exit 1
fi
if ! printf '%s' "$SITE" | grep -Eq '^/[A-Za-z0-9._/-]+$'; then
  echo "站点目录路径不合法: $SITE" >&2
  exit 1
fi
if ! printf '%s' "$RELEASE_DIR" | grep -Eq '^/[A-Za-z0-9._/-]+$'; then
  echo "发布目录路径不合法: $RELEASE_DIR" >&2
  exit 1
fi

TMP_README="$(mktemp)"
cleanup() { rm -f -- "$TMP_README"; }
trap cleanup EXIT

echo "=== 发布到 $HOST ==="
echo "    本地目录: $LOCAL"
echo "    站点目录: $SITE"
echo "    包名:     $PKG"

# ---------- 1. 同步全部部署脚本与锁定依赖到站点目录 ----------
echo
echo "[1/4] 同步部署脚本到站点目录"
ssh "${SSH_OPTS[@]}" "$HOST" "mkdir -p '$SITE/deploy'"
for f in install.sh fetch-release.sh release.sh backup.sh quote-backup.service quote-backup.timer python-requirements.txt nginx-quote.conf quote-server.service; do
  [ -f "$LOCAL/deploy/$f" ] || continue
  scp "${SSH_OPTS[@]}" -q "$LOCAL/deploy/$f" "$HOST:$SITE/deploy/$f"
  echo "    deploy/$f"
done

# ---------- 2. 服务器上打包 ----------
echo
echo "[2/4] 在服务器上打包"
ssh "${SSH_OPTS[@]}" "$HOST" "
set -e
mkdir -p '$RELEASE_DIR'
cd '$SITE'
FILES='server public deploy index.html engine.js LICENSE'
[ -d scripts ] && FILES=\"\$FILES scripts\"
[ -d 脚本 ] && FILES=\"\$FILES 脚本\"
[ -f 使用说明.md ] && FILES=\"\$FILES 使用说明.md\"
[ -f 部署说明.md ] && FILES=\"\$FILES 部署说明.md\"
[ -f data/fx.json ] && FILES=\"\$FILES data/fx.json\"
[ -d data/users/admin ] && FILES=\"\$FILES data/users/admin\"
tar czf '$RELEASE_DIR/$PKG' \
  --exclude='__pycache__' --exclude='*.pyc' --exclude='*.bak' \
  --exclude='后台地址.txt' --exclude='admin.token' \
  --exclude='public/data_v2.js' --exclude='changelog.jsonl*' \
  --exclude='sessions.json' --exclude='deploy/quote-install-*.tar.gz' \
  \$FILES
ls -la '$RELEASE_DIR/$PKG'
"

# ---------- 3. latest + 校验和 ----------
echo
echo "[3/4] 刷新 latest + SHA256SUMS"
ssh "${SSH_OPTS[@]}" "$HOST" "cd '$RELEASE_DIR' && \
  cp -f '$PKG' quote-install-latest.tar.gz && \
  sha256sum quote-install-latest.tar.gz '$PKG' > SHA256SUMS && \
  chmod 644 quote-install-latest.tar.gz '$PKG' SHA256SUMS && \
  ls -la quote-install-latest.tar.gz '$PKG' SHA256SUMS"

# ---------- 4. README + 拉包脚本 ----------
echo
echo "[4/4] 写 README + 拉包脚本"
cat > "$TMP_README" <<EOF
物流报价网站 —— 发布目录
================================

最省事的一条命令 (新服务器上直接跑):
    scp $HOST:$RELEASE_DIR/fetch-release.sh .
    QUOTE_RELEASE_HOST=$HOST sudo -E bash fetch-release.sh <你的域名>

或者手工拉 (两步):
    scp $HOST:$RELEASE_DIR/quote-install-latest.tar.gz .
    scp $HOST:$RELEASE_DIR/SHA256SUMS .
    sha256sum -c SHA256SUMS --ignore-missing
    tar xzf quote-install-latest.tar.gz -C /opt/quote
    cd /opt/quote && sudo bash deploy/install.sh <你的域名>

带数据装:
    包里带站主 admin 的价格数据和当前汇率, 不包含账号库、密码哈希或会话密钥。
    新站首次启动会生成全新的 admin 账号和 secret.key。
    想装空站就: cd /opt/quote && rm -rf data/users/admin

文件说明:
    quote-install-latest.tar.gz          固定名, 永远是最新版本
    quote-install-*.tar.gz               历史版本 (带时间戳)
    SHA256SUMS                           校验和
    fetch-release.sh                     一条命令拉取并安装

依赖: install.sh 会自动安装 Node 18+ / nginx / python3 / openpyxl / certbot
EOF
scp "${SSH_OPTS[@]}" -q "$TMP_README" "$HOST:$RELEASE_DIR/README.txt"
scp "${SSH_OPTS[@]}" -q "$LOCAL/deploy/fetch-release.sh" "$HOST:$RELEASE_DIR/fetch-release.sh"
ssh "${SSH_OPTS[@]}" "$HOST" "chmod 644 '$RELEASE_DIR/README.txt' '$RELEASE_DIR/fetch-release.sh' && ls -la '$RELEASE_DIR'"

echo
echo "=========================================================="
echo " 发布完成。"
echo
echo "   拉最新版:"
echo "     scp $HOST:$RELEASE_DIR/quote-install-latest.tar.gz ."
echo
echo "   校验和:"
ssh "${SSH_OPTS[@]}" "$HOST" "cat '$RELEASE_DIR/SHA256SUMS'"
echo "=========================================================="
