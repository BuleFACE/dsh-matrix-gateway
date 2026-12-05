#!/usr/bin/env node
/**
 * 生成 Matrix AppService 注册文件。
 * 用法：
 *   node scripts/gen-registration.mjs \
 *     --id dsh-matrix-gateway --url http://matrix-gateway:9000 \
 *     --sender-localpart dsh-gateway --server-name 192.168.66.10 \
 *     --out deploy/matrix/registration.yaml
 */
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');

function arg(name, fallback) {
  const idx = process.argv.indexOf(`--${name}`);
  if (idx === -1) {
    if (fallback !== undefined) return fallback;
    throw new Error(`缺少参数 --${name}`);
  }
  const value = process.argv[idx + 1];
  if (!value || value.startsWith('--')) throw new Error(`参数 --${name} 缺值`);
  return value;
}

const id = arg('id', 'dsh-matrix-gateway');
const url = arg('url', 'http://matrix-gateway:9000');
const senderLocalpart = arg('sender-localpart', 'dsh-gateway');
const serverName = arg('server-name');
const out = arg('out', join(root, 'deploy/matrix/registration.yaml'));
const templatePath = arg('template', join(root, 'deploy/matrix/registration.template.yaml'));

// 32 字节随机 → 64 hex；每次生成都不同，不要复用旧 token
const asToken = randomBytes(32).toString('hex');
const hsToken = randomBytes(32).toString('hex');

// server_name 里有点号，正则里要转义
const serverNameRegex = serverName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const rendered = readFileSync(templatePath, 'utf8')
  .replaceAll('__AS_TOKEN__', asToken)
  .replaceAll('__HS_TOKEN__', hsToken)
  .replaceAll('__SENDER_LOCALPART__', senderLocalpart)
  .replaceAll('__SERVER_NAME_REGEX__', serverNameRegex);

writeFileSync(out, rendered, 'utf8');

console.log(`written: ${out}`);
console.log(`id: ${id}`);
console.log(`url: ${url}`);
console.log('');
console.log('把下面两项写进网关环境变量（不要提交到仓库）：');
console.log(`MATRIX_AS_TOKEN=${asToken}`);
console.log(`MATRIX_HS_TOKEN=${hsToken}`);
