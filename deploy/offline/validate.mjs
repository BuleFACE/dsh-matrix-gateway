#!/usr/bin/env node
/**
 * deploy/offline 自检（无第三方依赖）。
 *
 * 校验点：
 *   - 必需文件齐全，脚本有 set -euo pipefail
 *   - config.env.example 的键与 k8s/base/configmap.yaml 完全一致
 *   - secrets.env.example 的键与 k8s/base/secret.example.yaml 完全一致
 *   - 离线 overlay 引用 ../../base、镜像 tag 是占位符、去掉了 imagePullSecrets
 *   - MANIFEST 模板占位符齐全
 *   - 构建脚本真的用了 docker save / 7z -v / sha256sum
 *   - 本目录没有真 token（32 位以上十六进制串）
 *   - 目标机若有 bash，顺带 bash -n 语法检查
 *
 * 用法：node deploy/offline/validate.mjs
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');

const failures = [];
const passes = [];
function check(condition, message) {
  if (condition) passes.push(message);
  else failures.push(message);
}

function read(rel) {
  const path = join(HERE, rel);
  check(existsSync(path), `文件存在：deploy/offline/${rel}`);
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

// ---------------------------------------------------------------- 文件

const build = read('build-offline.sh');
const manifest = read('MANIFEST.template.yaml');
const configExample = read('config.env.example');
const secretsExample = read('secrets.env.example');
const readme = read('README.md');
const overlay = read('k8s-overlay/kustomization.yaml');
const overlayPatch = read('k8s-overlay/patch-remove-pullsecret.yaml');

const scripts = [
  'scripts/common.sh',
  'scripts/install.sh',
  'scripts/verify.sh',
  'scripts/uninstall.sh',
  'scripts/gen-registration.sh',
];
for (const rel of scripts) read(rel);

for (const rel of ['scripts/install.sh', 'scripts/verify.sh', 'scripts/uninstall.sh', 'scripts/gen-registration.sh']) {
  check(read(rel).startsWith('#!/usr/bin/env bash'), `${rel} 有 bash shebang`);
  check(read(rel).includes('set -euo pipefail'), `${rel} 开启 set -euo pipefail`);
}
check(read('scripts/common.sh').includes('die()'), 'common.sh 提供 die');
check(read('scripts/common.sh').includes('manifest_value'), 'common.sh 提供 manifest 读取');

// ---------------------------------------------------------------- 构建脚本

for (const needle of ['docker save', 'docker tag', '7z a', '-v"$VOLUME"', 'sha256sum', 'checksums/SHA256SUMS', '--allow-arch-mismatch']) {
  check(build.includes(needle), `build-offline.sh 含关键步骤：${needle}`);
}
check(build.includes('rm -f "$OUT/$NAME.7z"*'), 'build-offline.sh 会清掉旧分卷');

// ---------------------------------------------------------------- 清单模板

for (const placeholder of ['__VERSION__', '__ARCH__', '__BUILT_AT__', '__GIT_COMMIT__', '__SOURCE_IMAGE__', '__IMAGE_ID__']) {
  check(manifest.includes(placeholder), `MANIFEST 模板含占位符 ${placeholder}`);
}
check(manifest.includes('images/dsh-matrix-gateway.tar'), 'MANIFEST 指向镜像 tar');

// ---------------------------------------------------------------- 离线 overlay

check(overlay.includes('../../base'), '离线 overlay 引用 ../../base');
check(overlay.includes('newTag: "__VERSION__"'), '离线 overlay 的 tag 是待渲染占位符');
check(overlay.includes('newName: dsh-matrix-gateway'), '离线 overlay 把镜像名改成本地 tag');
check((overlay.match(/patch-remove-pullsecret\.yaml/g) ?? []).length === 2, '两个 Deployment 都去掉 imagePullSecrets');
check(overlayPatch.includes('/spec/template/spec/imagePullSecrets'), 'JSON 补丁删除 imagePullSecrets');
check(overlay.includes('patch-arch-gateway.yaml') && overlay.includes('patch-arch-bridge.yaml'), '离线 overlay 引用两个架构补丁');
check(read('k8s-overlay/patch-arch-gateway.yaml').includes('__ARCH__'), '网关架构补丁用 __ARCH__ 占位');
check(read('k8s-overlay/patch-arch-bridge.yaml').includes('__ARCH__'), '桥架构补丁用 __ARCH__ 占位');
check(overlay.includes('patch-delete-configmap.yaml'), '离线 overlay 删掉 base 的默认 ConfigMap');
check(
  read('k8s-overlay/patch-delete-configmap.yaml').includes('$patch: delete') &&
    read('k8s-overlay/patch-delete-configmap.yaml').includes('dsh-mg-config'),
  'ConfigMap 删除补丁指向 dsh-mg-config',
);

// ---------------------------------------------------------------- 键一致性

function yamlSectionKeys(text, section) {
  const marker = `\n${section}:`;
  const idx = text.indexOf(marker);
  if (idx < 0) return [];
  const lines = text.slice(idx + marker.length).split('\n');
  const keys = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    if (/^\S/.test(line)) break;
    const match = /^ {2}([A-Za-z0-9_]+):/.exec(line);
    if (match) keys.push(match[1]);
  }
  return keys;
}

function envKeys(text) {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && line.includes('='))
    .map((line) => line.slice(0, line.indexOf('=')).trim());
}

const configmapText = readFileSync(join(ROOT, 'deploy/k8s/base/configmap.yaml'), 'utf8');
const secretText = readFileSync(join(ROOT, 'deploy/k8s/base/secret.example.yaml'), 'utf8');
const configmapKeys = yamlSectionKeys(configmapText, 'data').sort();
const secretKeys = yamlSectionKeys(secretText, 'stringData').sort();
const exampleConfigKeys = envKeys(configExample).sort();
const exampleSecretKeys = envKeys(secretsExample).sort();

check(
  JSON.stringify(configmapKeys) === JSON.stringify(exampleConfigKeys),
  `config.env.example 的键与 ConfigMap 完全一致（ConfigMap ${configmapKeys.length} 个）`,
);
check(
  JSON.stringify(secretKeys) === JSON.stringify(exampleSecretKeys),
  `secrets.env.example 的键与 Secret 完全一致（Secret ${secretKeys.length} 个）`,
);
check(new Set(exampleConfigKeys).size === exampleConfigKeys.length, 'config.env.example 没有重复键');
check(new Set(exampleSecretKeys).size === exampleSecretKeys.length, 'secrets.env.example 没有重复键');

// ---------------------------------------------------------------- README 与安装脚本

for (const needle of ['7z x', 'sha256sum -c', 'install.sh', 'verify.sh', 'uninstall.sh']) {
  check(readme.includes(needle), `README 提到 ${needle}`);
}
for (const needle of ['sha256sum -c checksums/SHA256SUMS', 'ctr images import', 'kubectl apply -k', 'rollout status']) {
  check(read('scripts/install.sh').includes(needle), `install.sh 含关键步骤：${needle}`);
}
check(read('scripts/install.sh').includes('占位符'), 'install.sh 会拒绝未填的 secrets.env 占位符');
check(read('scripts/verify.sh').includes('process.arch'), 'verify.sh 检查容器架构');
check(read('scripts/uninstall.sh').includes('--purge-image'), 'uninstall.sh 支持删镜像');

// ---------------------------------------------------------------- 机密扫描

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}
for (const file of walk(HERE)) {
  const rel = relative(HERE, file);
  if (!/\.(sh|mjs|yaml|md|example)$/.test(rel) && !rel.includes('config.env') && !rel.includes('secrets.env')) continue;
  const text = readFileSync(file, 'utf8');
  check(!/[0-9a-fA-F]{32,}/.test(text), `deploy/offline/${rel} 不含真 token`);
}

// ---------------------------------------------------------------- 语法（有 bash 才跑）

const bash = spawnSync('bash', ['-c', 'command -v bash'], { encoding: 'utf8' });
if (bash.status === 0 && bash.stdout.trim()) {
  for (const rel of scripts.concat(['build-offline.sh'])) {
    const result = spawnSync('bash', ['-n', join(HERE, rel)], { encoding: 'utf8' });
    check(result.status === 0, `${rel} 通过 bash -n${result.status === 0 ? '' : `：${result.stderr.trim()}`}`);
  }
} else {
  passes.push('本机没有 bash，跳过 bash -n（内网机器上会跑）');
}

// ---------------------------------------------------------------- 输出

for (const line of passes) console.log(`  ok  ${line}`);
if (failures.length) {
  console.error(`\n${failures.length} 项不通过：`);
  for (const line of failures) console.error(`  FAIL  ${line}`);
  process.exit(1);
}
console.log(`\n全部通过：${passes.length} 项检查。`);
