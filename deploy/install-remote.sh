#!/usr/bin/env bash
#
# 物流报价网站 —— 一条命令在远程服务器上装好
#
# 用法 (在本地项目根目录跑):
#   bash deploy/install-remote.sh root@新服务器 quote.example.com
#   bash deploy/install-remote.sh root@新服务器 quote.example.com /var/www/quote.example.com
#   bash deploy/install-remote.sh root@新服务器 quote.example.com '' skip-ssl
#
# 做的事:
#   1. 从发布服务器 (/root/quote-release/) 取最新安装包 (本地有就用本地)
#   2. scp 传到目标服务器
#   3. 在目标服务器上解压 + 跑 install.sh
#      (自动装依赖 + systemd + nginx + 证书续签 + admin + 自检)
#
# 目标服务器只需支持 systemd、能联网，以及能从本机 SSH 登录。
#
set -euo pipefail

TARGET="${1:-}"
DOMAIN="${2:-}"
DIR="${3:-}"
SKIP_SSL="${4:-}"

if [ -z "$TARGET" ] || [ -z "$DOMAIN" ]; then
  echo "用法: bash deploy/install-remote.sh <目标服务器> <域名> [安装目录] [skip-ssl]"
  echo "  例: bash deploy/install-remote.sh root@1.2.3.4 quote.example.com"
  exit 1
fi
if ! printf '%s' "$DOMAIN" | grep -Eq '^[A-Za-z0-9.-]+$'; then
  echo "域名不合法: $DOMAIN" >&2
  exit 1
fi
if [ -n "$DIR" ] && ! printf '%s' "$DIR" | grep -Eq '^/[A-Za-z0-9._/-]+$'; then
  echo "安装目录路径不合法: $DIR" >&2
  exit 1
fi
if [ -n "$SKIP_SSL" ] && [ "$SKIP_SSL" != "skip-ssl" ]; then
  echo "第四个参数只允许为空或 skip-ssl: $SKIP_SSL" >&2
  exit 1
fi

LOCAL="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RELEASE_HOST="${QUOTE_RELEASE_HOST:-}"
RELEASE_DIR="${QUOTE_RELEASE_DIR:-/root/quote-release}"
SSH_OPTS=(-o StrictHostKeyChecking=accept-new)
WORK="$(mktemp -d /tmp/quote-remote.XXXXXX)"
cleanup() { rm -rf -- "$WORK"; }
trap cleanup EXIT

echo "=== 远程安装 ==="
echo "    目标: $TARGET"
echo "    域名: $DOMAIN"
echo

# ---------- 1. 拿包 ----------
echo "[1/4] 取安装包"
PKG=""
if [ -f "$LOCAL/deploy/quote-install-latest.tar.gz" ]; then
  PKG="$LOCAL/deploy/quote-install-latest.tar.gz"
  echo "    用本地: $(basename "$PKG")"
elif [ -f "$RELEASE_DIR/quote-install-latest.tar.gz" ]; then
  # 脚本就在发布服务器上跑
  PKG="$RELEASE_DIR/quote-install-latest.tar.gz"
  echo "    用发布目录: $PKG"
else
  if [ -z "$RELEASE_HOST" ]; then
    echo "!! 本地没有安装包，请设置环境变量 QUOTE_RELEASE_HOST=user@release-host 指定发布机" >&2
    exit 1
  fi
  PKG="$WORK/quote-install-latest.tar.gz"
  echo "    从发布服务器拉: $RELEASE_HOST"
  scp "${SSH_OPTS[@]}" -q "$RELEASE_HOST:$RELEASE_DIR/quote-install-latest.tar.gz" "$PKG"
  echo "    拉好了 ($(du -h "$PKG" | cut -f1))"
fi

# ---------- 2. 传过去 ----------
echo
echo "[2/4] 传到 $TARGET"
scp "${SSH_OPTS[@]}" -q "$PKG" "$TARGET:/tmp/quote-install-latest.tar.gz"
echo "    传好了"

# ---------- 3. 远程安装 ----------
echo
echo "[3/4] 在 $TARGET 上安装"
ssh "${SSH_OPTS[@]}" "$TARGET" bash -s -- "$DOMAIN" "$DIR" "$SKIP_SSL" <<'REMOTE_EOF'
set -euo pipefail
mkdir -p /opt/quote
tar xzf /tmp/quote-install-latest.tar.gz -C /opt/quote
cd /opt/quote
bash deploy/install.sh "$1" "$2" "$3"
REMOTE_EOF

# ---------- 4. 清理 ----------
echo
echo "[4/4] 清理临时文件"
ssh "${SSH_OPTS[@]}" "$TARGET" "rm -f /tmp/quote-install-latest.tar.gz" || true

echo
echo "=========================================================="
echo " 装好了。回上面看后台地址和 admin 密码。"
echo "=========================================================="
