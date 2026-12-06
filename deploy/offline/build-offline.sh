#!/usr/bin/env bash
# 打离线包：镜像 + k8s 清单 + 安装脚本 + 注册模板，7z 分卷 + SHA256。
#
# 在能访问镜像的构建机上跑（Linux 优先；需要 docker、7z、sha256sum）。
# 产物：
#   dist/dsh-matrix-gateway-<ver>-linux-<arch>-offline.7z.001/.002/...
#   dist/dsh-matrix-gateway-<ver>-linux-<arch>-offline.7z.sha256
#
# 用法：
#   bash deploy/offline/build-offline.sh --version 0.1.0 --image dsh-matrix-gateway:0.1.0 --arch arm64
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
OFFLINE="$ROOT/deploy/offline"

VERSION=""
IMAGE=""
ARCH="arm64"
OUT="$ROOT/dist"
VOLUME="512m"
ALLOW_MISMATCH=0
KEEP_STAGING=0

usage() {
  cat <<'EOF'
用法：bash deploy/offline/build-offline.sh --version <ver> [选项]

  --version <ver>          必填，如 0.1.0
  --image <ref>            源镜像，默认 dsh-matrix-gateway:<ver>
  --arch <arch>            期望架构，默认 arm64
  --out <dir>              输出目录，默认 <repo>/dist
  --volume <size>          7z 分卷大小，默认 512m
  --allow-arch-mismatch    镜像架构与 --arch 不一致时仍然打包（只用于本地演练）
  --keep-staging           保留临时装配目录，便于排查
  -h, --help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version) VERSION="$2"; shift 2 ;;
    --image) IMAGE="$2"; shift 2 ;;
    --arch) ARCH="$2"; shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
    --volume) VOLUME="$2"; shift 2 ;;
    --allow-arch-mismatch) ALLOW_MISMATCH=1; shift ;;
    --keep-staging) KEEP_STAGING=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数：$1" >&2; usage >&2; exit 2 ;;
  esac
done

die() { echo "[失败] $*" >&2; exit 1; }
info() { echo "==> $*"; }
need() { command -v "$1" >/dev/null 2>&1 || die "缺少命令：$1"; }

[[ -n "$VERSION" ]] || { usage >&2; die "--version 必填"; }
IMAGE="${IMAGE:-dsh-matrix-gateway:$VERSION}"

need docker
need 7z
need sha256sum
need tar
need awk
need sed

ACTUAL_ARCH=$(docker image inspect --format '{{.Architecture}}' "$IMAGE" 2>/dev/null) \
  || die "镜像不存在：$IMAGE（先 docker build / docker pull）"
if [[ "$ACTUAL_ARCH" != "$ARCH" ]]; then
  if [[ "$ALLOW_MISMATCH" -eq 1 ]]; then
    echo "[警告] 镜像架构是 $ACTUAL_ARCH，与 --arch $ARCH 不一致；按演练包继续" >&2
  else
    die "镜像架构是 $ACTUAL_ARCH，与 --arch $ARCH 不一致。ARM64 包请在 arm64 构建机上打，或加 --allow-arch-mismatch 只做演练"
  fi
fi

IMAGE_ID=$(docker image inspect --format '{{.Id}}' "$IMAGE")
GIT_COMMIT=$(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || echo unknown)
BUILT_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
NAME="dsh-matrix-gateway-${VERSION}-linux-${ARCH}-offline"

STAGE=$(mktemp -d)
cleanup() {
  if [[ "$KEEP_STAGING" -eq 1 ]]; then
    echo "[提示] 保留装配目录：$STAGE"
  else
    rm -rf "$STAGE"
  fi
}
trap cleanup EXIT

PKG="$STAGE/$NAME"
mkdir -p "$PKG/images" "$PKG/manifests/k8s/overlays" "$PKG/scripts" "$PKG/checksums"

info "装配 $NAME"
cp -R "$ROOT/deploy/k8s/base" "$PKG/manifests/k8s/base"
cp -R "$OFFLINE/k8s-overlay" "$PKG/manifests/k8s/overlays/offline"
mkdir -p "$PKG/manifests/matrix" "$PKG/manifests/nats"
cp "$ROOT/deploy/matrix/registration.template.yaml" "$PKG/manifests/matrix/"
cp "$ROOT/deploy/nats/streams.sh" "$PKG/manifests/nats/"
cp "$OFFLINE"/scripts/*.sh "$PKG/scripts/"
cp "$OFFLINE/config.env.example" "$OFFLINE/secrets.env.example" "$PKG/"
cp "$OFFLINE/README.md" "$PKG/README.md"

for file in "$PKG"/manifests/k8s/overlays/offline/*.yaml; do
  sed -i -e "s/__VERSION__/${VERSION}/g" -e "s/__ARCH__/${ARCH}/g" "$file"
done

info "渲染 MANIFEST.yaml"
sed \
  -e "s|__VERSION__|${VERSION}|g" \
  -e "s|__ARCH__|${ARCH}|g" \
  -e "s|__BUILT_AT__|${BUILT_AT}|g" \
  -e "s|__GIT_COMMIT__|${GIT_COMMIT}|g" \
  -e "s|__SOURCE_IMAGE__|${IMAGE}|g" \
  -e "s|__IMAGE_ID__|${IMAGE_ID}|g" \
  "$OFFLINE/MANIFEST.template.yaml" > "$PKG/MANIFEST.yaml"

info "导出镜像（统一 tag 为 dsh-matrix-gateway:${VERSION}）"
docker tag "$IMAGE" "dsh-matrix-gateway:${VERSION}"
docker save "dsh-matrix-gateway:${VERSION}" -o "$PKG/images/dsh-matrix-gateway.tar"
ls -lh "$PKG/images/dsh-matrix-gateway.tar"

info "生成文件校验和"
(
  cd "$PKG"
  find . -type f ! -path './checksums/*' | LC_ALL=C sort | xargs sha256sum > checksums/SHA256SUMS
)
wc -l < "$PKG/checksums/SHA256SUMS" | xargs -I{} echo "    {} 个文件"

info "打 7z 分卷（${VOLUME}）"
mkdir -p "$OUT"
rm -f "$OUT/$NAME.7z"*
(
  cd "$STAGE"
  7z a -t7z -mx=9 -v"$VOLUME" "$OUT/$NAME.7z" "$NAME" >/dev/null
)

info "生成分卷校验和"
(
  cd "$OUT"
  sha256sum "$NAME".7z.* > "$NAME.7z.sha256"
)

echo
echo "产物："
ls -lh "$OUT/$NAME"*
echo
echo "目标机校验：sha256sum -c $NAME.7z.sha256"
echo "解包：7z x $NAME.7z.001"
