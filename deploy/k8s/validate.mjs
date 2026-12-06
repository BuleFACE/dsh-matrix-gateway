#!/usr/bin/env node
/**
 * deploy/k8s 清单自检（无第三方依赖）。
 *
 * 只解析本项目用到的 YAML 子集：块式 map/seq、行内序列、引号标量。
 * 遇到块标量（| >）、锚点、tag 等直接报错，避免“解析器悄悄放过”。
 *
 * 用法：node deploy/k8s/validate.mjs
 * 退出码 0 表示全部通过。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------- YAML 子集

function parseScalar(raw) {
  const text = raw.trim();
  if (text.startsWith('"') && text.endsWith('"')) return text.slice(1, -1);
  if (text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1);
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(',').map((part) => parseScalar(part));
  }
  if (text.startsWith('{') && text.endsWith('}')) {
    const inner = text.slice(1, -1).trim();
    if (!inner) return {};
    const obj = {};
    for (const part of inner.split(',')) {
      const { key, rest } = splitKeyValue(part.trim());
      obj[key] = parseScalar(rest);
    }
    return obj;
  }
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (text === 'null' || text === '~') return null;
  if (/^-?\d+$/.test(text)) return Number(text);
  if (/^-?\d+\.\d+$/.test(text)) return Number(text);
  return text;
}

function splitKeyValue(content) {
  const idx = content.indexOf(': ');
  if (idx >= 0) return { key: content.slice(0, idx).trim(), rest: content.slice(idx + 2).trim() };
  if (content.endsWith(':')) return { key: content.slice(0, -1).trim(), rest: '' };
  throw new Error(`不是合法的 key: value —— ${content}`);
}

function looksLikeKeyValue(text) {
  return text.endsWith(':') || text.includes(': ');
}

function parseMap(lines, start, indent) {
  const obj = {};
  let i = start;
  while (i < lines.length && lines[i].indent === indent && !lines[i].content.startsWith('-')) {
    const line = lines[i];
    const { key, rest } = splitKeyValue(line.content);
    i += 1;
    if (rest === '') {
      if (i < lines.length && lines[i].indent > indent) {
        const child = parseNode(lines, i);
        obj[key] = child.value;
        i = child.i;
      } else {
        obj[key] = null;
      }
    } else {
      obj[key] = parseScalar(rest);
    }
  }
  return { value: obj, i };
}

function parseSeq(lines, start, indent) {
  const arr = [];
  let i = start;
  while (i < lines.length && lines[i].indent === indent && lines[i].content.startsWith('-')) {
    const raw = lines[i].content;
    const rest = raw.slice(1).trim();
    const itemIndent = indent + (raw.length - raw.slice(1).trimStart().length);
    i += 1;
    if (rest === '') {
      const child = parseNode(lines, i);
      arr.push(child.value);
      i = child.i;
    } else if (looksLikeKeyValue(rest)) {
      const { key, rest: valueText } = splitKeyValue(rest);
      const item = {};
      if (valueText === '') {
        if (i < lines.length && lines[i].indent > itemIndent) {
          const child = parseNode(lines, i);
          item[key] = child.value;
          i = child.i;
        } else {
          item[key] = null;
        }
      } else {
        item[key] = parseScalar(valueText);
      }
      const tail = parseMap(lines, i, itemIndent);
      Object.assign(item, tail.value);
      i = tail.i;
      arr.push(item);
    } else {
      arr.push(parseScalar(rest));
    }
  }
  return { value: arr, i };
}

function parseNode(lines, start) {
  const indent = lines[start].indent;
  if (lines[start].content.startsWith('-')) return parseSeq(lines, start, indent);
  return parseMap(lines, start, indent);
}

function parseYamlFile(path) {
  const text = readFileSync(path, 'utf8');
  if (/\t/.test(text)) throw new Error(`${path}: 含制表符`);
  const docs = [];
  let chunk = [];
  const flush = () => {
    const lines = [];
    for (const raw of chunk) {
      const trimmed = raw.trimEnd();
      const content = trimmed.trimStart();
      if (!content || content.startsWith('#')) continue;
      if (/^[|>][-+]?$/.test(content) || content.startsWith('&') || content.startsWith('*')) {
        throw new Error(`${path}: 不支持的 YAML 语法（块标量/锚点/别名）：${content}`);
      }
      lines.push({ indent: trimmed.length - content.length, content });
    }
    if (lines.length) {
      const parsed = parseNode(lines, 0);
      if (parsed.i !== lines.length) {
        throw new Error(`${path}: 第 ${parsed.i + 1} 条有效行没被解析：${lines[parsed.i].content}`);
      }
      docs.push(parsed.value);
    }
    chunk = [];
  };
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '---') flush();
    else chunk.push(line);
  }
  flush();
  return docs;
}

// ---------------------------------------------------------------- 断言工具

const failures = [];
const passes = [];
function check(condition, message) {
  if (condition) passes.push(message);
  else failures.push(message);
}
function doc(docs, kind, name) {
  return docs.find((d) => d && d.kind === kind && d.metadata && d.metadata.name === name);
}
function get(obj, path) {
  return path.split('.').reduce((cur, key) => (cur == null ? undefined : cur[key]), obj);
}
/** 键里带点/斜杠时用这个（比如 kubernetes.io/arch、dsh.io/net）。 */
function prop(obj, ...keys) {
  return keys.reduce((cur, key) => (cur == null ? undefined : cur[key]), obj);
}

// ---------------------------------------------------------------- 载入

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

const baseDir = join(HERE, 'base');
const overlayDir = join(HERE, 'overlays', 'test-k3s');
const baseFiles = readdirSync(baseDir).filter((f) => f.endsWith('.yaml')).sort();
const baseDocs = baseFiles.flatMap((f) => parseYamlFile(join(baseDir, f)));
const overlayKustomization = parseYamlFile(join(overlayDir, 'kustomization.yaml'))[0];
const gatewayPatch = parseYamlFile(join(overlayDir, 'patch-gateway.yaml'))[0];
const bridgePatch = parseYamlFile(join(overlayDir, 'patch-bridge.yaml'))[0];
const nodePort = parseYamlFile(join(overlayDir, 'service-nodeport.yaml'))[0];

// ---------------------------------------------------------------- 通用结构

for (const d of baseDocs) {
  if (d.kind === 'Kustomization') continue;
  check(typeof d.apiVersion === 'string' && d.apiVersion.length > 0, `资源 ${d.kind}/${get(d, 'metadata.name')} 有 apiVersion`);
  check(typeof d.kind === 'string' && d.kind.length > 0, `资源 ${get(d, 'metadata.name')} 有 kind`);
  check(typeof get(d, 'metadata.name') === 'string', `资源 ${d.kind} 有 metadata.name`);
  if (d.kind !== 'Namespace') {
    check(get(d, 'metadata.namespace') === 'dsh-mg', `资源 ${d.kind}/${get(d, 'metadata.name')} 显式 namespace=dsh-mg`);
  }
}

// 命名空间与 PSA
const ns = doc(baseDocs, 'Namespace', 'dsh-mg');
check(Boolean(ns), '存在 Namespace dsh-mg');
check(prop(ns, 'metadata', 'labels', 'pod-security.kubernetes.io/enforce') === 'restricted', '命名空间开启 restricted 准入');

// kustomization 资源清单与目录一致
const baseKustomization = parseYamlFile(join(baseDir, 'kustomization.yaml'))[0];
const resources = baseKustomization.resources ?? [];
check(get(baseKustomization, 'namespace') === 'dsh-mg', 'base kustomization 固定 namespace=dsh-mg');
check(get(baseKustomization, 'kind') === 'Kustomization', 'base kustomization kind 正确');
for (const r of resources) {
  check(baseFiles.includes(r), `kustomization 引用的文件存在：${r}`);
}
for (const f of baseFiles) {
  if (f === 'kustomization.yaml' || f === 'secret.example.yaml') continue;
  check(resources.includes(f), `目录里的 ${f} 已纳入 kustomization`);
}
check(!resources.includes('secret.example.yaml'), 'secret.example.yaml 没有被 apply');

// ---------------------------------------------------------------- Deployment

const deployments = baseDocs.filter((d) => d.kind === 'Deployment');
check(deployments.length === 2, '恰好两个 Deployment（网关 + 桥）');

for (const d of deployments) {
  const name = get(d, 'metadata.name');
  check(get(d, 'spec.replicas') === 1, `${name}: replicas=1（单写者，内存态）`);
  check(get(d, 'spec.strategy.type') === 'Recreate', `${name}: 升级策略 Recreate`);
  check(prop(d, 'spec', 'template', 'spec', 'nodeSelector', 'kubernetes.io/arch') === 'arm64', `${name}: 钉住 arm64 节点`);
  check(get(d, 'spec.template.spec.serviceAccountName') === 'dsh-mg', `${name}: 使用 dsh-mg ServiceAccount`);
  check(get(d, 'spec.template.spec.automountServiceAccountToken') === false, `${name}: 不自动挂 API token`);
  check(get(d, 'spec.template.spec.securityContext.runAsNonRoot') === true, `${name}: runAsNonRoot`);
  check(get(d, 'spec.template.spec.securityContext.seccompProfile.type') === 'RuntimeDefault', `${name}: seccomp RuntimeDefault`);

  const containers = get(d, 'spec.template.spec.containers') ?? [];
  check(containers.length === 1, `${name}: 单容器`);
  const c = containers[0] ?? {};
  const image = String(c.image ?? '');
  check(image.length > 0 && !image.endsWith(':latest'), `${name}: 镜像不是 latest`);
  check(c.imagePullPolicy === 'IfNotPresent', `${name}: imagePullPolicy=IfNotPresent`);
  check(Boolean(get(c, 'resources.requests.cpu')) && Boolean(get(c, 'resources.requests.memory')), `${name}: 有 CPU/内存 requests`);
  check(Boolean(get(c, 'resources.limits.cpu')) && Boolean(get(c, 'resources.limits.memory')), `${name}: 有 CPU/内存 limits`);
  check(get(c, 'securityContext.allowPrivilegeEscalation') === false, `${name}: 禁止提权`);
  check(get(c, 'securityContext.readOnlyRootFilesystem') === true, `${name}: 根文件系统只读`);
  const drops = get(c, 'securityContext.capabilities.drop') ?? [];
  check(drops.includes('ALL'), `${name}: drop ALL capabilities`);
  check(!('env' in c), `${name}: 环境变量只走 envFrom（不写死值）`);

  const envFrom = c.envFrom ?? [];
  check(envFrom.some((e) => get(e, 'configMapRef.name') === 'dsh-mg-config'), `${name}: 引用 ConfigMap dsh-mg-config`);
  check(envFrom.some((e) => get(e, 'secretRef.name') === 'dsh-mg-secrets'), `${name}: 引用 Secret dsh-mg-secrets`);

  // 只读根文件系统下，Node 需要可写的 /tmp
  const mounts = c.volumeMounts ?? [];
  check(mounts.some((m) => m.mountPath === '/tmp'), `${name}: 挂载可写 /tmp`);
}

const gateway = doc(baseDocs, 'Deployment', 'matrix-gateway');
const gwContainer = get(gateway, 'spec.template.spec.containers')?.[0] ?? {};
const gwPorts = (gwContainer.ports ?? []).map((p) => p.containerPort);
check(gwPorts.includes(9000) && gwPorts.includes(9001), '网关暴露 9000（AS）与 9001（指标）');
for (const probe of ['startupProbe', 'readinessProbe', 'livenessProbe']) {
  const cmd = get(gwContainer, `${probe}.exec.command`) ?? [];
  check(cmd[0] === 'node' && String(cmd.join(' ')).includes('/healthz'), `网关 ${probe} 用容器内 exec 自检 /healthz`);
}

const bridge = doc(baseDocs, 'Deployment', 'im-bridge');
const bridgeCmd = get(bridge, 'spec.template.spec.containers')?.[0]?.command ?? [];
check(bridgeCmd.join(' ') === 'node packages/im-bridge/dist/main.js', '桥用同一镜像、command 切到 im-bridge 入口');

// ---------------------------------------------------------------- Service

const service = doc(baseDocs, 'Service', 'matrix-gateway');
check(Boolean(service), '存在 Service matrix-gateway');
check(get(service, 'spec.type') === 'ClusterIP', 'Service 类型 ClusterIP（AS 只需集群内可达）');
const svcPorts = (get(service, 'spec.ports') ?? []).map((p) => p.port);
check(svcPorts.includes(9000) && svcPorts.includes(9001), 'Service 暴露 9000 与 9001');
const svcSelector = get(service, 'spec.selector') ?? {};
const podLabels = get(gateway, 'spec.template.metadata.labels') ?? {};
check(Object.entries(svcSelector).every(([k, v]) => podLabels[k] === v), 'Service selector 能选中网关 Pod');

// ---------------------------------------------------------------- NetworkPolicy

const netpols = baseDocs.filter((d) => d.kind === 'NetworkPolicy');
check(netpols.length === 3, '共 3 条 NetworkPolicy（默认拒绝 + 网关 + 桥）');

const deny = doc(baseDocs, 'NetworkPolicy', 'default-deny-all');
check(Boolean(deny), '存在 default-deny-all');
check(JSON.stringify(get(deny, 'spec.podSelector')) === '{}', '默认拒绝覆盖全部 Pod');
const denyTypes = get(deny, 'spec.policyTypes') ?? [];
check(denyTypes.includes('Ingress') && denyTypes.includes('Egress'), '默认拒绝同时管入站与出站');

const gwPolicy = doc(baseDocs, 'NetworkPolicy', 'allow-matrix-gateway');
check(Boolean(gwPolicy), '存在 allow-matrix-gateway');
const gwIngress = get(gwPolicy, 'spec.ingress') ?? [];
const synapseIngress = gwIngress.find(
  (rule) =>
    (rule.from ?? []).some((f) => get(f, 'namespaceSelector.matchLabels')?.['dsh.io/net'] === 'matrix') &&
    (rule.ports ?? []).some((p) => p.port === 9000),
);
check(Boolean(synapseIngress), '网关入站：matrix 命名空间的 Synapse → 9000');
check(
  synapseIngress ? (synapseIngress.from ?? []).some((f) => get(f, 'podSelector.matchLabels')?.['app.kubernetes.io/name'] === 'synapse') : false,
  '网关入站只放行 Synapse Pod（不是整个 matrix 命名空间）',
);
const metricsIngress = gwIngress.find((rule) => (rule.ports ?? []).some((p) => p.port === 9001));
check(Boolean(metricsIngress), '网关指标 9001 单独放行（给监控命名空间）');

const gwEgress = get(gwPolicy, 'spec.egress') ?? [];
function egressHas(policyEgress, namespaceLabel, namespaceValue, port) {
  return policyEgress.some(
    (rule) =>
      (rule.to ?? []).some((t) => get(t, 'namespaceSelector.matchLabels')?.[namespaceLabel] === namespaceValue) &&
      (rule.ports ?? []).some((p) => p.port === port),
  );
}
check(egressHas(gwEgress, 'dsh.io/net', 'matrix', 8008), '网关出站：matrix 网络 8008（Synapse）');
for (const port of [4222, 5432, 3100]) {
  check(egressHas(gwEgress, 'dsh.io/net', 'dsh', port), `网关出站：dsh 网络 ${port}`);
}
check(
  gwEgress.some((rule) => (rule.ports ?? []).some((p) => p.port === 53 && p.protocol === 'UDP')),
  '网关出站：DNS 53/UDP',
);

const bridgePolicy = doc(baseDocs, 'NetworkPolicy', 'allow-im-bridge');
check(Boolean(bridgePolicy), '存在 allow-im-bridge');
check(JSON.stringify(get(bridgePolicy, 'spec.ingress')) === '[]', '桥没有入站（不出 HTTP 端口）');
const bridgeEgress = get(bridgePolicy, 'spec.egress') ?? [];
for (const port of [8008, 4222, 5432, 3100]) {
  check(
    bridgeEgress.some((rule) => (rule.ports ?? []).some((p) => p.port === port)),
    `桥出站：${port}`,
  );
}
check(
  bridgeEgress.some((rule) => (rule.ports ?? []).some((p) => p.port === 53)),
  '桥出站：DNS 53',
);

// ---------------------------------------------------------------- Secret

const secretDocs = parseYamlFile(join(baseDir, 'secret.example.yaml'));
const secret = secretDocs[0];
check(get(secret, 'kind') === 'Secret', 'secret.example.yaml 是 Secret 模板');
const secretKeys = Object.keys(get(secret, 'stringData') ?? {});
check(secretKeys.length === 5, 'Secret 模板恰好 5 个键');
for (const key of secretKeys) {
  const value = String(get(secret, `stringData.${key}`));
  check(value.startsWith('<') && value.endsWith('>'), `Secret 模板 ${key} 是占位符，不是真值`);
}

// 全目录扫真凭据（长十六进制串 / 私钥头）
for (const file of walk(HERE).filter((f) => f.endsWith('.yaml'))) {
  const rel = relative(HERE, file);
  if (rel === join('base', 'secret.example.yaml')) continue;
  const text = readFileSync(file, 'utf8');
  check(!/[0-9a-fA-F]{32,}/.test(text), `${rel} 不含 32 位以上十六进制串`);
  check(!text.includes('BEGIN PRIVATE KEY'), `${rel} 不含私钥`);
}

// ---------------------------------------------------------------- 测试叠加层

check(get(overlayKustomization, 'namespace') === 'dsh-mg-test', '测试叠加层用独立命名空间 dsh-mg-test');
check((overlayKustomization.resources ?? []).includes('../../base'), '测试叠加层引用 base');
for (const r of overlayKustomization.resources ?? []) {
  if (r === '../../base') continue;
  check(statSync(join(overlayDir, r)).isFile(), `测试叠加层资源存在：${r}`);
}
for (const p of overlayKustomization.patches ?? []) {
  if (p.path) check(statSync(join(overlayDir, p.path)).isFile(), `测试叠加层补丁存在：${p.path}`);
  else check(typeof p.patch === 'string' && p.patch.length > 0, '测试叠加层含内联 JSON 补丁');
}
check(prop(gatewayPatch, 'spec', 'template', 'spec', 'nodeSelector', 'kubernetes.io/arch') === 'amd64', '测试补丁把网关改到 amd64');
check(get(gatewayPatch, 'spec.template.spec.containers')[0].image === 'dsh-matrix-gateway:dev', '测试补丁用本地镜像');
check(get(bridgePatch, 'spec.replicas') === 0, '测试叠加层把桥缩到 0（避免抢 durable）');
const nodePortValue = get(nodePort, 'spec.ports')?.[0]?.nodePort;
check(nodePortValue === 30900, '测试叠加层 NodePort=30900');

// ---------------------------------------------------------------- 输出

for (const line of passes) console.log(`  ok  ${line}`);
if (failures.length) {
  console.error(`\n${failures.length} 项不通过：`);
  for (const line of failures) console.error(`  FAIL  ${line}`);
  process.exit(1);
}
console.log(`\n全部通过：${passes.length} 项检查。`);
