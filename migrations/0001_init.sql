-- 初始数据库结构（新装与旧库均通过 IF NOT EXISTS 安全执行；老库缺失列由运行时兜底补齐）
CREATE TABLE IF NOT EXISTS config (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS users (
  user_id TEXT PRIMARY KEY,
  user_state TEXT DEFAULT 'new',
  is_blocked INTEGER DEFAULT 0,
  block_count INTEGER DEFAULT 0,
  topic_id TEXT,
  user_info_json TEXT DEFAULT '{}',
  topic_creating INTEGER DEFAULT 0,
  topic_create_ts INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS messages (
  user_id TEXT,
  message_id TEXT,
  text TEXT,
  date INTEGER,
  PRIMARY KEY (user_id, message_id)
);

CREATE INDEX IF NOT EXISTS idx_messages_date ON messages(date);

CREATE TABLE IF NOT EXISTS processed_updates (
  update_id TEXT PRIMARY KEY,
  ts INTEGER
);

CREATE INDEX IF NOT EXISTS idx_processed_updates_ts ON processed_updates(ts);

CREATE TABLE IF NOT EXISTS ratelimits (
  key TEXT PRIMARY KEY,
  ts INTEGER,
  count INTEGER
);

CREATE INDEX IF NOT EXISTS idx_ratelimits_ts ON ratelimits(ts);
