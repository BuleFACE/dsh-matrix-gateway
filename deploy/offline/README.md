# 离线包（麒麟 V10 / k3s / ARM64）

把网关与 im-bridge 做成"拷贝进内网、解包就能装"的包：镜像 tar + k8s 清单 + 安装/自检/卸载脚本，7z 分卷，逐文件 SHA256。

## 包结构

```
dsh-matrix-gateway-<ver>-linux-<arch>-offline/
├── MANIFEST.yaml              版本、镜像 id、构建时间、组件
├── checksums/SHA256SUMS       包内逐文件校验和
├── images/dsh-matrix-gateway.tar
├── manifests/
│   ├── k8s/base/              k8s 清单（ARM64、双网络策略）
│   ├── k8s/overlays/offline/  把镜像指向本地导入的 tag
│   ├── matrix/                Synapse AS 注册模板
│   └── nats/streams.sh        建/校验 ORG_EVENTS
├── scripts/
│   ├── install.sh  verify.sh  uninstall.sh
│   ├── gen-registration.sh
│   └── common.sh
├── config.env.example         非敏感配置模板
├── secrets.env.example        机密模板
└── README.md
```

## 1. 构建（联网构建机）

需要：docker、7z、sha256sum、git。**ARM64 包要在 arm64 构建机上打**（或在能 `docker buildx --platform linux/arm64` 并落盘的地方）。

```bash
bash deploy/offline/build-offline.sh \
  --version 0.1.0 \
  --image dsh-matrix-gateway:0.1.0 \
  --arch arm64 \
  --volume 512m
```

产物在 `dist/`：

```
dsh-matrix-gateway-0.1.0-linux-arm64-offline.7z.001
dsh-matrix-gateway-0.1.0-linux-arm64-offline.7z.002
...
dsh-matrix-gateway-0.1.0-linux-arm64-offline.7z.sha256
```

脚本会检查镜像架构；本地 x86 演练可加 `--allow-arch-mismatch`（会有警告，别拿演练包上生产）。

## 2. 拷贝与校验（内网目标机）

把 `.7z.*` 与 `.sha256` 一起拷进去：

```bash
sha256sum -c dsh-matrix-gateway-0.1.0-linux-arm64-offline.7z.sha256
7z x dsh-matrix-gateway-0.1.0-linux-arm64-offline.7z.001
cd dsh-matrix-gateway-0.1.0-linux-arm64-offline
sha256sum -c checksums/SHA256SUMS --quiet
```

> 7z 不保留 Unix 可执行位，脚本统一用 `bash scripts/xxx.sh` 调，不要直接 `./scripts/xxx.sh`。

## 3. 生成 Synapse AppService 注册

```bash
bash scripts/gen-registration.sh \
  --server-name <Synapse 的 server_name> \
  --url http://matrix-gateway.dsh-mg.svc.cluster.local:9000
```

生成 `registration.yaml` 与 `registration.env`（含 as_token/hs_token，权限 600）：

1. 把 `registration.yaml` 放进 Synapse 数据目录，确认 `homeserver.yaml` 的 `app_service_config_files` 指向它；
2. 重启 Synapse；
3. 把 `registration.env` 两行并进 `secrets.env`。

## 4. 安装

前置：k3s（containerd）已就绪、`kubectl` 能连集群、Synapse/NATS/PG/platform-core 已在集群内可达（或按 `config.env` 指到实际地址）。

```bash
cp config.env.example config.env      # 改成现场地址
cp secrets.env.example secrets.env    # 填 5 个真值（含上一步的两个 token）
chmod 600 secrets.env
bash scripts/install.sh --config config.env --secrets secrets.env
```

安装脚本做这些事：

1. 校验 `checksums/SHA256SUMS`；
2. `k3s ctr images import` 导入镜像（tag = `dsh-matrix-gateway:<ver>`）；
3. `kubectl apply` 命名空间，然后用 env 文件生成/更新 `ConfigMap dsh-mg-config` 与 `Secret dsh-mg-secrets`（离线 overlay 已把 base 里的默认 ConfigMap 删掉，避免覆盖现场值）；
4. `kubectl apply -k manifests/k8s/overlays/offline`；
5. 等两个 Deployment 就绪；
6. 跑 `verify.sh`。

## 5. 自检

```bash
bash scripts/verify.sh
```

检查：两个 Deployment 就绪、Pod `Ready`、容器内 `/healthz`、容器架构（ARM64 应为 `arm64`）、运行镜像 tag、三条 NetworkPolicy、Service。

手工补验：

```bash
kubectl -n dsh-mg get pod,svc,netpol
kubectl -n dsh-mg logs deploy/matrix-gateway --tail=50
```

## 6. 升级 / 回滚

- 升级：拿到新版本包，重复第 2、4 步。`Recreate` 策略会先停旧 Pod 再起新 Pod（内存态合并窗不会跨版本共存）。
- 回滚：保留上一版离线包，用旧包重跑 `install.sh` 即可；镜像按 tag 并存，不会互相覆盖。

## 7. 卸载

```bash
bash scripts/uninstall.sh                 # 删命名空间内资源
bash scripts/uninstall.sh --purge-image   # 顺带删 containerd 里的镜像
```

网关状态在外部 PG（schema `matrix_gw`）与 NATS，删命名空间不会删这些数据。

## 8. 排障

| 现象 | 先看 |
|---|---|
| `checksums/SHA256SUMS` 校验失败 | 拷贝不完整或分卷缺失，重新拷 |
| 镜像导入后 Pod 仍 `ErrImageNeverPull` | `k3s ctr images ls -q \| grep dsh-matrix-gateway`，确认 tag 与 MANIFEST 一致 |
| `ImagePullBackOff` | 离线包不该拉镜像；确认 base 的 `imagePullSecrets` 已被 overlay 的 JSON 补丁去掉 |
| Pod `CrashLoopBackOff`，日志 `ECONNREFUSED` | `config.env` 里的 NATS/PG/platform 地址与端口 |
| `verify.sh` 报缺 NetworkPolicy | 集群 CNI 是否支持 NetworkPolicy（k3s 默认支持） |
| Pod 起不来且事件提示 PSA | 命名空间已开 `restricted`，不要手动改 Pod 安全上下文 |

## 9. 安全

- `secrets.env`、`registration.env`、`registration.yaml` 都是机密，权限 600，禁止入仓。
- 包里只有占位符；构建脚本不会把本机的 `.env`、`registration.yaml` 打进去。
- 镜像以非 root（uid 1000）运行，根文件系统只读，drop ALL capabilities。
