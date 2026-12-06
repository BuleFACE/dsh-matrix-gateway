# k8s 部署清单（麒麟 V10 / k3s / ARM64）

这套清单把 `deploy/compose` 里的两个进程原样搬到 k8s：

| 资源 | 作用 |
|---|---|
| `Deployment/matrix-gateway` | AS 事务入口（9000）+ 指标（9001），单副本 |
| `Deployment/im-bridge` | 消费 NATS、调 platform turn，单副本 |
| `Service/matrix-gateway` | 集群内入口，Synapse 的 AS 注册指向它 |
| `NetworkPolicy/default-deny-all` | 默认拒绝全部入站/出站 |
| `NetworkPolicy/allow-matrix-gateway` | 双网络放行：matrix（Synapse）+ dsh（NATS/PG/platform） |
| `NetworkPolicy/allow-im-bridge` | 只放出站，无入站 |
| `ServiceAccount/dsh-mg` | 不挂 API token |
| `ConfigMap/dsh-mg-config` | 非敏感配置 |
| `Secret/dsh-mg-secrets` | 5 个机密，现场创建，不入仓 |

## 0. 前置

- **k3s 版本**：麒麟 V10（4.19 内核）必须用 cgroup v1，且 k3s ≤ v1.30（v1.36 因内核缺 cpuset v2 起不来）。清单只用 `apps/v1`、`networking.k8s.io/v1` 这些 1.30 前就稳定的 API。
- **节点架构**：清单钉了 `kubernetes.io/arch: arm64`（鲲鹏）。混部集群里不会被调度到 x86 节点。
- **NetworkPolicy 要真生效**：k3s 自带 kube-router 策略控制器，默认开启；换成不实现 NetworkPolicy 的 CNI 时策略只是声明。
- **命名空间打标签**（网络策略靠标签找对端）：
  ```bash
  kubectl label ns matrix dsh.io/net=matrix --overwrite      # 承载 Synapse 的命名空间
  kubectl label ns dsh    dsh.io/net=dsh    --overwrite      # 承载 NATS/PG/platform-core 的命名空间
  kubectl label ns <监控命名空间> dsh.io/monitoring=true --overwrite   # 可选，抓 9001
  ```
- **Synapse 侧 Pod 标签**：`app.kubernetes.io/name: synapse`。如果现成部署没有这个标签，补上或改策略里的 `podSelector`。
- **镜像拉取凭据**（内网 Harbor）：
  ```bash
  kubectl -n dsh-mg create secret docker-registry dsh-harbor \
    --docker-server=<harbor> --docker-username=<user> --docker-password=<pass>
  ```

## 1. 构建 ARM64 镜像

镜像仍由 GitHub Actions 的 `release.yml` 产出（PR 阶段不构建）。ARM64 用 buildx：

```bash
docker buildx build --platform linux/arm64 \
  -f deploy/docker/Dockerfile \
  -t <harbor>/dsh/dsh-matrix-gateway:0.1.0 --push .
```

把 `deploy/k8s/base/*-deployment.yaml` 里的 `harbor.dsh.local/dsh/dsh-matrix-gateway:0.1.0` 换成实际地址与 tag。

## 2. 创建 Secret

```bash
kubectl -n dsh-mg create secret generic dsh-mg-secrets \
  --from-literal=MATRIX_AS_TOKEN='...' \
  --from-literal=MATRIX_HS_TOKEN='...' \
  --from-literal=PLATFORM_INTERNAL_TOKEN='...' \
  --from-literal=C7_INTERNAL_TOKEN='...' \
  --from-literal=GW_PG_URL='postgres://user:pass@postgres.dsh.svc.cluster.local:5432/dsh?sslmode=disable'
```

5 个键与 `base/secret.example.yaml` 一致；`secret.example.yaml` 本身不要 apply。

## 3. 部署

```bash
kubectl apply -k deploy/k8s/base
kubectl -n dsh-mg rollout status deploy/matrix-gateway --timeout=180s
kubectl -n dsh-mg get pod,svc,netpol
```

验收：

```bash
# 集群内自检
kubectl -n dsh-mg exec deploy/matrix-gateway -- \
  node -e "fetch('http://127.0.0.1:9000/healthz').then(r=>{console.log(r.status);process.exit(r.ok?0:1)})"

# 指标
kubectl -n dsh-mg port-forward svc/matrix-gateway 9001:9001 &
curl -s http://127.0.0.1:9001/metrics | head
```

Synapse 的 AS 注册 `url` 改成集群内地址：

```yaml
url: http://matrix-gateway.dsh-mg.svc.cluster.local:9000
```

然后按 `docs/04-联调手册.md` 第 2 节重载注册文件并重启 Synapse。

## 4. 网络策略怎么理解

compose 里的 `matrix-net` / `dsh-net` 是两张隔离的 docker 网络；k8s 里对应两个命名空间标签：

```
matrix 命名空间（dsh.io/net=matrix）
   └─ Synapse ──9000──► matrix-gateway
                          │ 8008（发送/媒体）
                          ▼
                        Synapse
matrix-gateway ──4222/5432/3100──► dsh 命名空间（dsh.io/net=dsh）
im-bridge      ──4222/5432/3100──► dsh 命名空间
```

- 入站只开两处：Synapse → 网关 9000；监控命名空间 → 网关 9001。
- 出站只开三类：Synapse 8008、dsh 命名空间的 4222/5432/3100、CoreDNS 53。
- im-bridge 没有入站（镜像里的健康检查是关的），只有出站。
- 探针用容器内 `exec` 而不是 `httpGet`：默认拒绝下 kubelet 探针的源地址是节点 IP，`httpGet` 会被策略拦。

## 5. 测试叠加层（本地 k3s 验证用）

`overlays/test-k3s` 是给测试机 192.168.66.10 用的，**不是生产**：

- 命名空间 `dsh-mg-test`，镜像用本地导入的 `dsh-matrix-gateway:dev`，节点架构改 amd64；
- 依赖服务在宿主机 docker 里，ConfigMap 指向 `192.168.66.10` 的已发布端口；
- 开 NodePort 30900；
- im-bridge 缩到 0（docker 里那个已经在消费同一个 durable）；
- 出站整体放开：现场 k3s（kube-router）出站 `ipBlock` 对节点自身 IP 不生效，写了 `/32` 仍然 ECONNREFUSED，空规则立刻可达。生产用的是 `namespaceSelector`，不受这个限制。

```bash
# 本地镜像导入 k3s
docker save dsh-matrix-gateway:dev -o /tmp/mg.tar
sudo k3s ctr images import /tmp/mg.tar

kubectl apply -k deploy/k8s/overlays/test-k3s
kubectl -n dsh-mg-test rollout status deploy/matrix-gateway
curl -s -o /dev/null -w '%{http_code}\n' http://192.168.66.10:30900/healthz   # 200

# 清理
kubectl delete -k deploy/k8s/overlays/test-k3s
```

## 6. 自检

清单改动后跑：

```bash
node deploy/k8s/validate.mjs
```

它校验：资源结构、arm64 钉选、单副本/Recreate、探针、资源限额、只读根文件系统、`envFrom` 只引用 ConfigMap/Secret、三条网络策略的放行端口、Secret 模板只有占位符、仓库里没有长十六进制串，以及测试叠加层的补丁是否配套。当前 192 项全过。

## 7. 验收记录（2026-12-06，测试机 k3s v1.36.5 amd64）

| 项 | 结果 |
|---|---|
| `kubectl kustomize base` / `overlays/test-k3s` | 渲染成功，无警告 |
| `kubectl apply --dry-run=server` | 11 个资源全部通过服务端校验 |
| 真机部署（test 叠加层） | Pod `1/1 Running`，`Ready=True` |
| NodePort `/healthz` | 200 |
| 容器内调 Synapse `/_matrix/client/versions` | 200；`/metrics` 可读 |
| PodSecurity restricted | 不带 securityContext 的 `kubectl run` 被拒绝，准入生效 |
| ARM64 | 静态校验钉住 `kubernetes.io/arch: arm64`；本机无鲲鹏节点，未做调度实测 |

生产（麒麟）上仍需按第 0 节确认 k3s 版本与 cgroup，并用真实的 Harbor 地址替换镜像。
