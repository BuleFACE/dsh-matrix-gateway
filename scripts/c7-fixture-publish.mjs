#!/usr/bin/env node
/**
 * C7 正向验收 fixture：向 DSH_SESSIONS 投递专用测试会话的合成 canonical 事件。
 *
 * 仅用于测试机隔离验证，不接模型、不改平台与网关代码。
 * 用法（在 dsh-platform-core 容器内执行，容器内已有 nats 依赖）：
 *   node /tmp/c7-fixture-publish.mjs --info
 *   node /tmp/c7-fixture-publish.mjs --session <sid> --base-seq 1 --runs 6 --pace-ms 120 --tag C7FIX-xxxx
 *   node /tmp/c7-fixture-publish.mjs --session <sid> ... --dry-run
 */
import { connect } from 'nats';

const args = process.argv.slice(2);
const get = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};
const flag = (name) => args.includes(`--${name}`);

const NATS_URL = process.env.FX_NATS_URL ?? process.env.DSH__C7__NATS__URL ?? 'nats://nats:4222';
const STREAM = process.env.DSH__C7__NATS__STREAM ?? 'DSH_SESSIONS';
const PREFIX = process.env.DSH__C7__NATS__SUBJECTPREFIX ?? 'dsh.session';
const ORG = process.env.DSH__C7__ORGID ?? 'corp';

const session = get('session', '');
const baseSeq = Number(get('base-seq', '1'));
const runs = Number(get('runs', '6'));
const paceMs = Number(get('pace-ms', '120'));
const tag = get('tag', `C7FIX-${Math.random().toString(36).slice(2, 8)}`);
const dryRun = flag('dry-run');

const enc = new TextEncoder();

function envelope({ type, runId, sequence, text, outcome, messageId }) {
  const now = new Date().toISOString();
  const payloadInline = {};
  if (type === 'text.delta') payloadInline.text = text;
  if (type === 'run.finished') payloadInline.outcome = outcome;
  return {
    eventId: `evt-fx-${tag}-${sequence}`,
    schemaVersion: '1.0',
    type,
    occurredAt: now,
    recordedAt: now,
    sessionId: session,
    runId,
    orgId: ORG,
    principal: { type: 'service', id: 'c7-fixture' },
    sequence,
    traceId: `tr-fx-${tag}`,
    producer: 'c7-fixture',
    writerEpoch: 0,
    sensitivity: 'internal',
    ...(messageId ? { payloadInline: { ...payloadInline, messageId } } : { payloadInline }),
  };
}

/** 每个 run 5 条：RUN_STARTED、3 段文本、RUN_FINISHED。 */
function runEvents(index, seqStart) {
  const runId = `run-fx-${tag}-${index}`;
  const text = `${tag}-R${index}`;
  const chunks = [text.slice(0, 5), text.slice(5, 9), text.slice(9)];
  const events = [envelope({ type: 'run.started', runId, sequence: seqStart })];
  chunks.forEach((t, i) => events.push(envelope({ type: 'text.delta', runId, sequence: seqStart + 1 + i, text: t })));
  events.push(envelope({ type: 'run.finished', runId, sequence: seqStart + 4, outcome: 'success' }));
  return events;
}

const nc = await connect({ servers: NATS_URL, name: 'c7-fixture' });
try {
  const jsm = await nc.jetstreamManager();
  if (flag('info')) {
    const info = await jsm.streams.info(STREAM);
    console.log(JSON.stringify({
      stream: info.config.name,
      subjects: info.config.subjects,
      messages: info.state.messages,
      first_seq: info.state.first_seq,
      last_seq: info.state.last_seq,
    }));
    process.exit(0);
  }
  if (!session) throw new Error('缺少 --session');

  const js = nc.jetstream();
  const subject = `${PREFIX}.${session}.event`;
  const all = [];
  for (let r = 1; r <= runs; r += 1) {
    all.push(...runEvents(r, baseSeq + (r - 1) * 5));
  }

  if (dryRun) {
    console.log(`subject=${subject} events=${all.length}`);
    console.log(JSON.stringify(all.slice(0, 5), null, 2));
  } else {
    const info = await jsm.streams.info(STREAM);
    console.log(`pre_publish messages=${info.state.messages} last_seq=${info.state.last_seq}`);
    for (const ev of all) {
      const ack = await js.publish(subject, enc.encode(JSON.stringify(ev)), { msgID: ev.eventId });
      console.log(`pub type=${ev.type} seq=${ev.sequence} stream_seq=${ack.seq} dup=${ack.duplicate ?? false}`);
      if (paceMs > 0) await new Promise((r) => setTimeout(r, paceMs));
    }
    const after = await jsm.streams.info(STREAM);
    console.log(`post_publish messages=${after.state.messages} last_seq=${after.state.last_seq}`);
    console.log(`tag=${tag} first_canonical_seq=${baseSeq} last_canonical_seq=${baseSeq + all.length - 1}`);
  }
} finally {
  await nc.drain();
}
