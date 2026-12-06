// #30 真机检查：C7 游标续传（断线对账）。
// 在网关容器里跑：游标存文件，进程每次启动都当一次「重启」。
import { readFileSync, writeFileSync } from 'node:fs';
import { createC7DeltaSource, OutboundReconciler } from '/app/packages/gateway/dist/index.js';

const base = (process.env.PLATFORM_URL || 'http://platform-core:3100').replace(/\/$/, '');
const internalToken = process.env.PLATFORM_INTERNAL_TOKEN;
const c7Token = process.env.C7_INTERNAL_TOKEN;
const file = process.env.RECON_FILE || '/tmp/recon-state.json';
const mode = process.argv[2] || 'run';

if (!internalToken || !c7Token) {
  console.error('缺 PLATFORM_INTERNAL_TOKEN / C7_INTERNAL_TOKEN');
  process.exit(2);
}

const load = () => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};
const save = (state) => writeFileSync(file, JSON.stringify(state));

async function openSession(sessionId) {
  const res = await fetch(`${base}/internal/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Internal-Token': internalToken },
    body: JSON.stringify({ userId: 'mx-recon-user', sessionId, resume: true }),
  });
  if (!res.ok) throw new Error(`openSession ${res.status} ${await res.text()}`);
  return res.json();
}

async function runTurn(sessionId, text) {
  const res = await fetch(`${base}/internal/sessions/${encodeURIComponent(sessionId)}/turns`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Internal-Token': internalToken },
    body: JSON.stringify({ text }),
  });
  if (!res.ok) throw new Error(`turn ${res.status} ${await res.text()}`);
  const body = await res.text();
  const lines = body.split('\n').filter(Boolean);
  const last = lines.at(-1) ?? '';
  return { events: lines.length, last: last.slice(0, 120) };
}

if (mode === 'turn') {
  const state = load();
  if (!state) {
    console.error('没有会话状态，先跑一次 run');
    process.exit(2);
  }
  await openSession(state.sessionId);
  const turn = await runTurn(state.sessionId, process.argv[3] || '断线对账：再来一轮');
  console.log('TURN', JSON.stringify({ sessionId: state.sessionId, lines: turn.events }));
  process.exit(0);
}

let state = load();
if (!state) {
  const sessionId = `mx-recon-${Date.now().toString(36)}`;
  state = { sessionId, cursor: 0, events: 0, keys: [], pages: 0 };
  save(state);
  await openSession(sessionId);
  const turn = await runTurn(sessionId, '断线对账第一轮：请回复一段文本，确认 C7 投影有事件');
  console.log('BOOTSTRAP', JSON.stringify({ sessionId, lines: turn.events }));
  // 给 C7 投影一点时间落库
  await new Promise((r) => setTimeout(r, 1500));
}

const fileStore = {
  async getCursor(sessionId) {
    const current = load();
    return current && current.sessionId === sessionId ? current.cursor : 0;
  },
  async setCursor(sessionId, cursor) {
    const current = load() || { sessionId };
    current.sessionId = sessionId;
    current.cursor = cursor;
    save(current);
  },
};

const source = createC7DeltaSource({ baseUrl: base, token: c7Token });
const reconciler = new OutboundReconciler({
  store: fileStore,
  source,
  pageLimit: 200,
  log: (msg, meta) => console.log('LOG', msg, JSON.stringify(meta ?? {})),
  onResync: (sessionId, cursor) => console.log('RESYNC', JSON.stringify({ sessionId, cursor })),
  onPage: async (page) => {
    const current = load();
    const seen = new Set(current.keys);
    let fresh = 0;
    page.events.forEach((event, index) => {
      const key = `${page.deliveryKey}#${index}`;
      if (seen.has(key)) return;
      seen.add(key);
      fresh += 1;
    });
    current.keys = [...seen].slice(-500);
    current.events += fresh;
    current.pages += 1;
    save(current);
    console.log(
      'PAGE',
      JSON.stringify({
        key: page.deliveryKey,
        after: page.afterCursor,
        cursor: page.cursor,
        events: page.events.length,
        fresh,
      }),
    );
  },
});

const before = load();
const result = await reconciler.catchUp(before.sessionId);
const after = load();
console.log(
  'RESULT',
  JSON.stringify({
    ...result,
    deliveredBefore: before.events,
    deliveredAfter: after.events,
    freshThisRun: after.events - before.events,
  }),
);
