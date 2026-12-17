#!/usr/bin/env bash
# MG-09-I8 IM DM 回环联调 / 真机演示脚本包装器。
#
# 注意：本机（云沙箱）到测试机 192.168.66.10:22 不通、无 docker；
#   --mode=loopback 只是回环联调（契约 §7 的 B 档），不能当作真机验收（C 档）。
#   真机档需在测试机或能访问它的机器上执行。
#
# 用法：
#   bash scripts/im-dm-demo.sh --mode=loopback
#   bash scripts/im-dm-demo.sh --mode=real
#   bash scripts/im-dm-demo.sh --help
set -euo pipefail

export PATH=/opt/nodejs/24/bin:$PATH
cd "$(dirname "$0")/.."

exec node_modules/.bin/tsx scripts/im-dm-demo.mjs "$@"
