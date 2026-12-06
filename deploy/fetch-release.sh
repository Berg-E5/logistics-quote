#!/usr/bin/env bash
#
# 物流报价网站 —— 在一台新服务器上, 一条命令拉包并安装
#
# 用法 (在新服务器上跑, root 权限):
#   bash fetch-release.sh <你的域名>
#   bash fetch-release.sh <你的域名> /var/www/quote.example.com
#   bash fetch-release.sh <你的域名> /var/www/quote.example.com skip-ssl
#
# 做的事:
#   1. 从发布服务器 (/root/quote-release/) 拉 quote-install-latest.tar.gz
#   2. 校验 SHA256
#   3. 解到 /opt/quote
#   4. 调 install.sh 完成安装 (自动依赖 + systemd + nginx + 证书续签 + admin)
#
# 需要: 能 ssh 到发布服务器 (有密钥或用密码)；运行依赖由 install.sh 自动安装
#
set -euo pipefail

DOMAIN="${1:-}"
DIR="${2:-}"
SKIP_SSL="${3:-}"
SRC="${QUOTE_RELEASE_HOST:-}"
RELEASE_DIR="${QUOTE_RELEASE_DIR:-/root/quote-release}"
SSH_OPTS=(-o StrictHostKeyChecking=accept-new)

if [ -z "$DOMAIN" ] || [ -z "$SRC" ]; then
  echo "用法: QUOTE_RELEASE_HOST=user@release-host sudo -E bash fetch-release.sh <你的域名> [安装目录] [skip-ssl]"
  echo "  例: QUOTE_RELEASE_HOST=root@your-release-server sudo -E bash fetch-release.sh quote.example.com"
  exit 1
fi

WORK="$(mktemp -d /tmp/quote-fetch.XXXXXX)"
cleanup() { rm -rf -- "$WORK"; }
trap cleanup EXIT
cd "$WORK"

echo "==> [1/4] 从 $SRC 拉发布包"
if ! scp "${SSH_OPTS[@]}" -q "$SRC:$RELEASE_DIR/quote-install-latest.tar.gz" . 2>/dev/null; then
  echo "!! 拉不到发布包。请检查:"
  echo "   - 能不能 ssh 到 $SRC:  ssh $SRC"
  echo "   - 或者手工下载后重跑本脚本 (包里已有 deploy/install.sh)"
  exit 1
fi
ls -la quote-install-latest.tar.gz

echo
echo "==> [2/4] 校验"
if [ "${QUOTE_SKIP_VERIFY:-0}" = "1" ]; then
  echo "    已显式设置 QUOTE_SKIP_VERIFY=1，跳过 SHA256 校验"
else
  command -v sha256sum >/dev/null 2>&1 || { echo "!! 缺少 sha256sum，拒绝在未校验下解包" >&2; exit 1; }
  if ! scp "${SSH_OPTS[@]}" -q "$SRC:$RELEASE_DIR/SHA256SUMS" . 2>/dev/null; then
    echo "!! 无法拉取 SHA256SUMS，拒绝在未校验下继续安装 (确认可信时可设 QUOTE_SKIP_VERIFY=1)" >&2
    exit 1
  fi
  if sha256sum -c SHA256SUMS --ignore-missing 2>&1 | grep -q ': OK'; then
    echo "    校验通过"
  else
    echo "!! 校验失败, 包可能传坏了, 停在这里" >&2
    sha256sum -c SHA256SUMS --ignore-missing || true
    exit 1
  fi
fi

echo
echo "==> [3/4] 解包到 /opt/quote"
rm -rf /opt/quote
mkdir -p /opt/quote
tar xzf quote-install-latest.tar.gz -C /opt/quote
echo "    解好了: $(ls /opt/quote | tr '\n' ' ')"

echo
echo "==> [4/4] 安装"
cd /opt/quote
bash deploy/install.sh "$DOMAIN" "$DIR" "$SKIP_SSL"

echo
echo "=========================================================="
echo " 装完了。回上面看后台地址和 admin 密码。"
echo "=========================================================="
