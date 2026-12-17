-- 网关状态库（独立 schema，不动平台既有表）
CREATE SCHEMA IF NOT EXISTS matrix_gw;

-- 幂等：Matrix 会重投，event_id 只处理一次
CREATE TABLE IF NOT EXISTS matrix_gw.processed_events (
  event_id      text PRIMARY KEY,
  room_id       text NOT NULL,
  sender_mxid   text NOT NULL,
  processed_at  timestamptz NOT NULL DEFAULT now()
);

-- 会话映射：Matrix 场景 → DSH sessionId
CREATE TABLE IF NOT EXISTS matrix_gw.session_map (
  map_key       text PRIMARY KEY,
  session_id    text NOT NULL UNIQUE,
  agent_id      text NOT NULL,
  room_id       text NOT NULL,
  thread_root   text NOT NULL,
  user_id       text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- 身份映射：MXID ↔ DSH userId；agent_id 让多智能体重启后仍能按配置找回账号
CREATE TABLE IF NOT EXISTS matrix_gw.identity_map (
  mxid          text PRIMARY KEY,
  agent_id      text,
  dsh_user_id   text NOT NULL,
  display_name  text,
  enabled       boolean NOT NULL DEFAULT true
);

-- 兼容旧库：CREATE TABLE IF NOT EXISTS 不会给已存在的表加列
ALTER TABLE matrix_gw.identity_map ADD COLUMN IF NOT EXISTS agent_id text;
CREATE UNIQUE INDEX IF NOT EXISTS identity_map_agent_id_idx
  ON matrix_gw.identity_map (agent_id) WHERE agent_id IS NOT NULL;

-- C7 续传游标
CREATE TABLE IF NOT EXISTS matrix_gw.outbound_cursor (
  session_id    text PRIMARY KEY,
  cursor        bigint NOT NULL DEFAULT 0,
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- 审计：谁在何时给哪个智能体下了什么任务
CREATE TABLE IF NOT EXISTS matrix_gw.audit_log (
  id            bigserial PRIMARY KEY,
  trace_id      text NOT NULL,
  matrix_event  text,
  session_id    text,
  agent_id      text NOT NULL,
  room_id       text NOT NULL,
  sender_mxid   text NOT NULL,
  action        text NOT NULL,
  detail        jsonb NOT NULL DEFAULT '{}'::jsonb,
  at            timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS audit_log_at_idx ON matrix_gw.audit_log (at DESC);
CREATE INDEX IF NOT EXISTS audit_log_sender_idx ON matrix_gw.audit_log (sender_mxid, at DESC);

-- DM 房间映射：(agent, target mxid) → DM room_id；room_id 唯一，防一间房被两个映射复用
CREATE TABLE IF NOT EXISTS matrix_gw.dm_room_map (
  agent_id     text NOT NULL,
  target_mxid  text NOT NULL,
  room_id      text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (agent_id, target_mxid)
);
CREATE UNIQUE INDEX IF NOT EXISTS dm_room_map_room_idx ON matrix_gw.dm_room_map (room_id);

-- MG-12 通知回执：每条「发给某人的待确认通知」一行
CREATE TABLE IF NOT EXISTS matrix_gw.notify_task (
  id             bigserial PRIMARY KEY,
  batch_id       text        NOT NULL,
  agent_id       text        NOT NULL,
  target_mxid    text        NOT NULL,
  room_id        text        NOT NULL,
  event_id       text,
  request_text   text        NOT NULL,
  status         text        NOT NULL DEFAULT 'sent',
  fail_code      text,
  reply_text     text,
  reply_event_id text,
  replied_at     timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_notify_batch
  ON matrix_gw.notify_task (batch_id, status);
CREATE INDEX IF NOT EXISTS idx_notify_pending
  ON matrix_gw.notify_task (room_id, target_mxid, status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS uq_notify_reply_event
  ON matrix_gw.notify_task (reply_event_id) WHERE reply_event_id IS NOT NULL;

-- B40-G08：im_send 出站也用这张表落 batch（共用 batch_id/target_mxid/status/expires_at）。
-- kind 区分用途：旧行一律视为 notify；im_send 落 outreach，getStatus 只认 notify。
ALTER TABLE matrix_gw.notify_task ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'notify';
-- 发起人：outreach 才有（im_send 的 fromMxid，已校验是该 agent 的已知对话者）。
ALTER TABLE matrix_gw.notify_task ADD COLUMN IF NOT EXISTS from_mxid text;

-- 回执认领只扫「同房间 + 同回话人 + 未回执 + 未过期 + 有发起人」的 outreach 行
CREATE INDEX IF NOT EXISTS idx_notify_outreach_pending
  ON matrix_gw.notify_task (room_id, target_mxid, created_at DESC)
  WHERE kind = 'outreach' AND status = 'sent';
