// #29 真机检查：用网关自己的媒体传输，把三种出站分支各跑一遍。
import { createMatrixMediaTransport, FileDeliverer } from '/app/packages/gateway/dist/index.js';

const roomId = process.argv[2];
if (!roomId) {
  console.error('usage: node filecheck.mjs <roomId>');
  process.exit(2);
}

const transport = createMatrixMediaTransport({
  baseUrl: process.env.MATRIX_HS_URL || 'http://matrix-synapse:8008',
  asToken: process.env.MATRIX_AS_TOKEN,
  serverName: process.env.MATRIX_SERVER_NAME,
  senderLocalpart: 'dsh-pilot',
});
const deliverer = new FileDeliverer({ transport, log: (msg, meta) => console.log('LOG', msg, JSON.stringify(meta ?? {})) });
const target = { roomId, sender: 'dsh-pilot' };

// 1) 小文件：下载 healthz → 上传媒体库 → 发 m.file
const attachment = await deliverer.deliver(target, {
  url: 'http://127.0.0.1:9000/healthz',
  name: 'healthz.json',
  mime: 'application/json',
});
console.log('RESULT small=', attachment);

// 2) 大文件：声明 20MB，不下载，直接发链接
const link = await deliverer.deliver(target, {
  url: 'https://files.example.com/big.zip',
  name: 'big.zip',
  sizeBytes: 20 * 1024 * 1024,
});
console.log('RESULT big=', link);

// 3) 无链接映射：降级提示
const degraded = await deliverer.deliver(target, { path: '/workspace/out/report.docx', name: 'report.docx' });
console.log('RESULT degraded=', degraded);
