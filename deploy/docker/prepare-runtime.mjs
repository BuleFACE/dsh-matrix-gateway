/**
 * 把 tsc 的 dist 布局（dist/<pkg>/src/*.js）搬进各包内（packages/<pkg>/dist/*.js），
 * 并把 package.json 的入口从 src/index.ts 改指 dist/index.js。
 *
 * 为什么不在运行时直接跑 .ts：Node 24 的类型剥离不做 .js → .ts 的说明符解析，
 * 源码里的 `import './app.js'` 在只有 .ts 的目录里会 ERR_MODULE_NOT_FOUND。
 * 所以在构建期编译，运行镜像只带编译产物。
 */
import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const PACKAGES = ['behavior', 'gateway', 'im-bridge', 'im-mcp'];

for (const pkg of PACKAGES) {
  const from = `dist/${pkg}/src`;
  const to = `packages/${pkg}/dist`;
  rmSync(to, { recursive: true, force: true });
  cpSync(from, to, { recursive: true });

  const manifest = `packages/${pkg}/package.json`;
  const json = JSON.parse(readFileSync(manifest, 'utf8'));
  json.main = 'dist/index.js';
  json.exports = { '.': './dist/index.js' };
  writeFileSync(manifest, `${JSON.stringify(json, null, 2)}\n`);
  console.log(`prepared ${manifest} -> dist/index.js`);
}
