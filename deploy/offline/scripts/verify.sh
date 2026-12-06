#!/usr/bin/env bash
# 装完自检：副本数、健康接口、容器架构、镜像版本、网络策略。
set -euo pipefail

PKG_ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
# shellcheck source=./common.sh
source "$PKG_ROOT/scripts/common.sh"

NS="${NS:-dsh-mg}"
VERSION=$(manifest_value version)
[[ -n "$VERSION" ]] || die "MANIFEST.yaml 里读不到 version"

need kubectl

info "检查工作负载"
kubectl -n "$NS" get deploy
for d in matrix-gateway im-bridge; do
  kubectl -n "$NS" rollout status "deploy/$d" --timeout=120s >/dev/null
done
ok "两个 Deployment 均已就绪"

POD=$(kubectl -n "$NS" get pods -l app.kubernetes.io/name=matrix-gateway \
  -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
[[ -n "$POD" ]] || die "找不到 matrix-gateway Pod"
READY=$(kubectl -n "$NS" get pod "$POD" -o jsonpath='{.status.containerStatuses[0].ready}')
[[ "$READY" == "true" ]] || die "Pod $POD 未 Ready"

info "容器内自检 /healthz"
kubectl -n "$NS" exec "$POD" -- node -e '
  fetch("http://127.0.0.1:9000/healthz")
    .then((r) => { console.log("healthz", r.status); process.exit(r.ok ? 0 : 1); })
    .catch((e) => { console.error(e.message); process.exit(1); });
'
ok "健康检查通过"

ARCH=$(kubectl -n "$NS" exec "$POD" -- node -p 'process.arch')
ok "容器架构：$ARCH（ARM64 环境应为 arm64）"

IMG=$(kubectl -n "$NS" get deploy matrix-gateway \
  -o jsonpath='{.spec.template.spec.containers[0].image}')
case "$IMG" in
  *":$VERSION") ok "运行镜像：$IMG" ;;
  *) warn "运行镜像不是本次版本：$IMG（期望 tag $VERSION）" ;;
esac

info "检查网络策略"
for p in default-deny-all allow-matrix-gateway allow-im-bridge; do
  kubectl -n "$NS" get networkpolicy "$p" >/dev/null || die "缺 NetworkPolicy：$p"
done
ok "三条网络策略齐全"

info "检查 Service"
kubectl -n "$NS" get svc matrix-gateway >/dev/null || die "缺 Service matrix-gateway"
ok "Service 存在"
