#!/usr/bin/env bash
# 卸载：删掉本包的 k8s 资源；可选删掉导入的镜像。
#
# 用法：
#   bash scripts/uninstall.sh            # 只删工作负载与命名空间
#   bash scripts/uninstall.sh --purge-image
set -euo pipefail

PKG_ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
# shellcheck source=./common.sh
source "$PKG_ROOT/scripts/common.sh"

ASSUME_YES=0
PURGE_IMAGE=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --purge-image) PURGE_IMAGE=1; shift ;;
    --yes|-y) ASSUME_YES=1; shift ;;
    -h|--help)
      echo "用法：bash scripts/uninstall.sh [--purge-image] [--yes]"
      exit 0
      ;;
    *) die "未知参数：$1" ;;
  esac
done

VERSION=$(manifest_value version)
NS="dsh-mg"

confirm "将删除命名空间 $NS 里的网关与桥（数据在外部 PG/NATS，不受影响），继续？" || exit 0

info "删除工作负载"
kubectl delete -k "$PKG_ROOT/manifests/k8s/overlays/offline" --ignore-not-found

if [[ "$PURGE_IMAGE" -eq 1 ]]; then
  info "删除 containerd 中的镜像"
  if command -v k3s >/dev/null 2>&1; then
    sudo k3s ctr images rm "docker.io/library/dsh-matrix-gateway:${VERSION}" || warn "镜像可能已不存在"
  else
    sudo ctr -n k8s.io images rm "docker.io/library/dsh-matrix-gateway:${VERSION}" || warn "镜像可能已不存在"
  fi
fi

ok "卸载完成"
