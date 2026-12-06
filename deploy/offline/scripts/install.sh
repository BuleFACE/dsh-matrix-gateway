#!/usr/bin/env bash
# 离线安装：校验 → 导入镜像 → 写 ConfigMap/Secret → apply → 等就绪 → 自检。
#
# 适用：麒麟 V10 / k3s（containerd），已装 kubectl。
# 用法：
#   bash scripts/install.sh --config config.env --secrets secrets.env
set -euo pipefail

PKG_ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
# shellcheck source=./common.sh
source "$PKG_ROOT/scripts/common.sh"

NS="dsh-mg"
CONFIG="$PKG_ROOT/config.env"
SECRETS="$PKG_ROOT/secrets.env"
ASSUME_YES=0
SKIP_VERIFY=0

usage() {
  cat <<'EOF'
用法：bash scripts/install.sh [选项]

  --config <file>   非敏感配置，默认 ./config.env（参考 config.env.example）
  --secrets <file>  机密配置，默认 ./secrets.env（参考 secrets.env.example）
  --yes             不再交互确认
  --skip-verify     装完不跑 verify.sh
  -h, --help        显示帮助
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --config) CONFIG="$2"; shift 2 ;;
    --secrets) SECRETS="$2"; shift 2 ;;
    --yes|-y) ASSUME_YES=1; shift ;;
    --skip-verify) SKIP_VERIFY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "未知参数：$1（--help 看用法）" ;;
  esac
done

info "校验离线包完整性"
need sha256sum
need kubectl
need awk
need sudo
(cd "$PKG_ROOT" && sha256sum -c checksums/SHA256SUMS --quiet) \
  || die "包校验失败：重新拷贝，或重新构建"

VERSION=$(manifest_value version)
[[ -n "$VERSION" ]] || die "MANIFEST.yaml 里读不到 version"
IMAGE_REF="dsh-matrix-gateway:${VERSION}"
IMAGE_TAR="$PKG_ROOT/images/dsh-matrix-gateway.tar"
[[ -f "$IMAGE_TAR" ]] || die "缺镜像包：$IMAGE_TAR"

[[ -f "$CONFIG" ]] || die "缺配置文件：$CONFIG（复制 config.env.example 后改）"
[[ -f "$SECRETS" ]] || die "缺机密文件：$SECRETS（复制 secrets.env.example 后填）"
if grep -Eq '^[A-Z0-9_]+=<.*>$' "$SECRETS"; then
  die "secrets.env 里还有占位符，先把 <...> 换成真值"
fi
chmod 600 "$SECRETS" 2>/dev/null || true

info "检查运行环境"
if command -v k3s >/dev/null 2>&1; then
  RUNTIME=k3s
elif command -v ctr >/dev/null 2>&1 && [[ -S /run/k3s/containerd/containerd.sock ]]; then
  RUNTIME=containerd
else
  die "没找到 k3s/containerd。单机 docker 部署请用仓库里的 deploy/compose"
fi
kubectl version --client >/dev/null 2>&1 || die "kubectl 不可用"
kubectl get nodes >/dev/null 2>&1 || die "kubectl 连不上集群（检查 KUBECONFIG）"

info "导入镜像：$IMAGE_REF"
if [[ "$EUID" -ne 0 ]]; then
  sudo -v
fi
if [[ "$RUNTIME" == "k3s" ]]; then
  sudo k3s ctr images import "$IMAGE_TAR"
else
  sudo ctr -n k8s.io images import "$IMAGE_TAR"
fi
if ! sudo k3s ctr images ls -q 2>/dev/null | grep -q "dsh-matrix-gateway:${VERSION}"; then
  warn "containerd 里没直接看到 dsh-matrix-gateway:${VERSION}，继续部署，失败时看 kubelet 事件"
else
  ok "镜像已导入"
fi

info "写入 ConfigMap 与 Secret（命名空间 $NS）"
kubectl apply -f "$PKG_ROOT/manifests/k8s/base/namespace.yaml"
kubectl -n "$NS" create configmap dsh-mg-config \
  --from-env-file="$CONFIG" --dry-run=client -o yaml | kubectl apply -f -
kubectl -n "$NS" create secret generic dsh-mg-secrets \
  --from-env-file="$SECRETS" --dry-run=client -o yaml | kubectl apply -f -

info "部署工作负载"
kubectl apply -k "$PKG_ROOT/manifests/k8s/overlays/offline"
kubectl -n "$NS" rollout status deploy/matrix-gateway --timeout=300s
kubectl -n "$NS" rollout status deploy/im-bridge --timeout=300s

if [[ "$SKIP_VERIFY" -eq 0 ]]; then
  bash "$PKG_ROOT/scripts/verify.sh"
else
  warn "已跳过自检（--skip-verify）"
fi

ok "安装完成：$IMAGE_REF"
