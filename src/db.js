import {
  CACHE,
  DEFAULTS,
  MESSAGES_TTL_DAYS,
  PROCESSED_UPDATES_TTL_MS,
  RATELIMIT_CLEANUP_TTL_MS,
  RATELIMIT_GLOBAL_MAX,
  RATELIMIT_GLOBAL_WINDOW_MS,
  RATELIMIT_USER_MAX,
  RATELIMIT_USER_WINDOW_MS,
  SUBMIT_RL_IP_MAX,
  SUBMIT_RL_UID_MAX,
  SUBMIT_RL_WINDOW_MS,
  envNameForConfigKey
} from "./config.js";
import { safeParse } from "./utils.js";
import { BUILTIN_QA, toBankRow } from "./qa-bank-data.js";

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT)`,
  `CREATE TABLE IF NOT EXISTS users (
    user_id TEXT PRIMARY KEY,
    user_state TEXT DEFAULT 'new',
    is_blocked INTEGER DEFAULT 0,
    block_count INTEGER DEFAULT 0,
    topic_id TEXT,
    user_info_json TEXT DEFAULT '{}',
    topic_creating INTEGER DEFAULT 0,
    topic_create_ts INTEGER DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS messages (
    user_id TEXT,
    message_id TEXT,
    text TEXT,
    date INTEGER,
    PRIMARY KEY (user_id, message_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_messages_date ON messages(date)`,
  `CREATE TABLE IF NOT EXISTS processed_updates (
    update_id TEXT PRIMARY KEY,
    ts INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_processed_updates_ts ON processed_updates(ts)`,
  `CREATE TABLE IF NOT EXISTS ratelimits (
    key TEXT PRIMARY KEY,
    ts INTEGER,
    count INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_ratelimits_ts ON ratelimits(ts)`,
  `CREATE TABLE IF NOT EXISTS question_bank (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    question TEXT NOT NULL,
    answer TEXT NOT NULL
  )`
];

// Worker isolate 与绑定在整个生命周期内固定：同一 isolate 只需初始化一次，不依赖每次请求的 env 代理对象引用相等
let initPromise = null;

export function resetDbInitForTests() {
  initPromise = null;
}

export const getBool = async (k, env) => (await getCfg(k, env)) === "true";
export const getJsonCfg = async (k, env) => safeParse(await getCfg(k, env), []);

export async function sql(env, query, args = [], type = "run") {
  if (!env.TG_BOT_DB) throw new Error("D1 数据库未绑定（绑定名必须为 TG_BOT_DB）");
  const stmt = env.TG_BOT_DB.prepare(query).bind(...(Array.isArray(args) ? args : [args]));
  if (type === "first") return stmt.first();
  if (type === "all") return stmt.all();
  return stmt.run();
}

// 仅用于允许降级/容忍失败的操作（如尽力删除过期数据）
export async function tryRun(env, query, args = []) {
  try {
    return await sql(env, query, args, "run");
  } catch (e) {
    console.warn("Optional SQL skipped:", e?.message || e);
    return null;
  }
}

export async function getCfg(k, env) {
  const now = Date.now();
  const envVal = env ? env[envNameForConfigKey(k)] : undefined;
  const fallback = envVal !== undefined ? envVal : (DEFAULTS[k] ?? "");

  // 缓存有效期内直接读缓存结果（包括“数据库中不存在该键”的情况），避免未设置的键反复 SELECT * FROM config
  if (CACHE.ts && now - CACHE.ts < CACHE.ttl) {
    return CACHE.data[k] !== undefined ? CACHE.data[k] : fallback;
  }

  const rows = await sql(env, "SELECT * FROM config", [], "all");
  const nextData = Object.create(null);
  for (const r of rows?.results || []) nextData[r.key] = r.value;
  CACHE.data = nextData;
  CACHE.ts = now;

  return nextData[k] !== undefined ? nextData[k] : fallback;
}

export async function setCfg(k, v, env) {
  await sql(env, "INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)", [k, String(v)]);
  CACHE.ts = 0;
  if (k === "authorized_admins") CACHE.admin.ts = 0;
}

export async function deleteCfg(k, env) {
  await sql(env, "DELETE FROM config WHERE key = ?", [k]);
  CACHE.ts = 0;
  if (k === "authorized_admins") CACHE.admin.ts = 0;
}

export async function getAdminGroupId(env) {
  const v = await getCfg("admin_group_id", env);
  return v === undefined || v === null ? "" : String(v).trim();
}

export async function bindAdminGroup(chatId, env) {
  await setCfg("admin_group_id", String(chatId), env);
}

// 切换管理群时清理特殊话题缓存，避免把旧群话题 ID 用到新群
export async function bindAdminGroupSafe(chatId, env) {
  const gid = String(chatId);
  const prev = await getAdminGroupId(env);
  await setCfg("admin_group_id", gid, env);
  let resetTopics = 0;
  if (prev && prev !== gid) {
    await setCfg("unread_topic_id", "", env);
    await setCfg("blocked_topic_id", "", env);
    // 旧群话题保留作历史归档，用户下次发消息在新群自动创建新话题
    const res = await sql(env, "UPDATE users SET topic_id = NULL, topic_creating = 0, topic_create_ts = 0 WHERE topic_id IS NOT NULL AND topic_id != ''");
    resetTopics = res?.meta?.changes ?? 0;
  }
  return { prev, resetTopics };
}

export async function getUser(id, env) {
  const uid = id.toString();
  let u = await sql(env, "SELECT * FROM users WHERE user_id = ?", [uid], "first");
  if (!u) {
    await tryRun(env, "INSERT OR IGNORE INTO users (user_id, user_state, user_info_json) VALUES (?, 'new', '{}')", [uid]);
    u = await sql(env, "SELECT * FROM users WHERE user_id = ?", [uid], "first");
  }
  if (!u) throw new Error(`无法读取或创建用户记录: ${uid}`);
  return hydrateUser(u);
}

function hydrateUser(u) {
  u.is_blocked = !!u.is_blocked;
  u.user_info = safeParse(u.user_info_json, {});
  if (!u.user_info || typeof u.user_info !== "object" || Array.isArray(u.user_info)) u.user_info = {};
  u.topic_creating = !!u.topic_creating;
  u.topic_create_ts = u.topic_create_ts || 0;
  return u;
}

async function mergeUserInfo(id, patch, env) {
  const row = await sql(env, "SELECT user_info_json FROM users WHERE user_id = ?", [id.toString()], "first");
  const cur = safeParse(row?.user_info_json || "{}", {});
  const merged = {
    ...(cur && typeof cur === "object" && !Array.isArray(cur) ? cur : {}),
    ...(patch && typeof patch === "object" ? patch : {})
  };
  return JSON.stringify(merged);
}

export async function updUser(id, data, env) {
  const uid = id.toString();
  const payload = { ...data };
  if (payload.user_info) {
    payload.user_info_json = await mergeUserInfo(uid, payload.user_info, env);
    delete payload.user_info;
  }

  const allowed = ["user_state", "is_blocked", "block_count", "topic_id", "user_info_json", "topic_creating", "topic_create_ts"];
  const keys = Object.keys(payload).filter(k => allowed.includes(k));
  if (!keys.length) return;

  const q = `UPDATE users SET ${keys.map(k => `${k}=?`).join(",")} WHERE user_id=?`;
  const values = [...keys.map(k => (typeof payload[k] === "boolean" ? (payload[k] ? 1 : 0) : payload[k])), uid];
  await sql(env, q, values, "run");
}

// 每个 isolate 只执行一次完整 schema 检查；失败时清空 Promise 以便下个请求重试
export function ensureDatabase(env, ctx) {
  if (!env.TG_BOT_DB) return Promise.reject(new Error("D1 数据库未绑定：请在 wrangler.json 或控制台绑定 TG_BOT_DB"));
  if (initPromise) return initPromise;

  initPromise = (async () => {
    await env.TG_BOT_DB.batch(SCHEMA_STATEMENTS.map(q => env.TG_BOT_DB.prepare(q)));
    await sql(env, "SELECT 1 FROM config LIMIT 1", [], "first");
    await ensureUserColumns(env);
    await ensureBuiltinQaSeeded(env);
    await maybeScheduleMaintenance(env, ctx);
    return true;
  })().catch(e => {
    initPromise = null; // 失败不缓存，下一次请求可重试
    throw e;
  });

  return initPromise;
}

async function ensureUserColumns(env) {
  // 兼容早期手工建表缺少这两列的老库；新库直接由 0001_init.sql 建全
  const info = await sql(env, "PRAGMA table_info(users)", [], "all");
  const cols = new Set((info?.results || []).map(r => r.name));
  if (!cols.has("topic_creating")) {
    await tryRun(env, "ALTER TABLE users ADD COLUMN topic_creating INTEGER DEFAULT 0");
  }
  if (!cols.has("topic_create_ts")) {
    await tryRun(env, "ALTER TABLE users ADD COLUMN topic_create_ts INTEGER DEFAULT 0");
  }
}

// ---------------- 问答题库（question_bank） ----------------

export async function getQuestionBankCount(env) {
  const row = await sql(env, "SELECT COUNT(*) AS c FROM question_bank", [], "first");
  return Number(row?.c || 0);
}

export async function getRandomBankQuestion(env) {
  return sql(env, "SELECT id, question, answer FROM question_bank ORDER BY RANDOM() LIMIT 1", [], "first");
}

export async function getPreviewQuestions(env, limit = 5) {
  const lim = Math.max(1, Math.min(20, Number(limit) || 5));
  const r = await sql(env, `SELECT question, answer FROM question_bank ORDER BY RANDOM() LIMIT ${lim}`, [], "all");
  return r?.results || [];
}

export async function importQuestionRows(env, rows) {
  if (!Array.isArray(rows) || !rows.length) {
    return { added: 0, duplicates: 0, total: await getQuestionBankCount(env) };
  }
  const existingRes = await sql(env, "SELECT question FROM question_bank", [], "all");
  const seen = new Set((existingRes?.results || []).map(r => r.question));
  const uniqueRows = [];
  for (const r of rows) {
    if (!r || typeof r.question !== "string" || !r.question || seen.has(r.question)) continue;
    seen.add(r.question);
    uniqueRows.push(r);
  }

  // 分批写入，避免单批 statements 过大
  for (let i = 0; i < uniqueRows.length; i += 50) {
    const chunk = uniqueRows.slice(i, i + 50);
    await env.TG_BOT_DB.batch(
      chunk.map(r => env.TG_BOT_DB.prepare("INSERT INTO question_bank (question, answer) VALUES (?, ?)").bind(r.question, r.answer))
    );
  }
  return {
    added: uniqueRows.length,
    duplicates: rows.length - uniqueRows.length,
    total: await getQuestionBankCount(env)
  };
}

export async function clearQuestionBank(env) {
  await sql(env, "DELETE FROM question_bank");
  await setCfg("qa_builtin_seeded", "1", env); // 明确保持种子标记，避免清空后下个请求又自动灌回 50 题
  return getQuestionBankCount(env);
}

export async function seedBuiltinQaManual(env) {
  const rows = BUILTIN_QA.map(toBankRow);
  const res = await importQuestionRows(env, rows);
  await setCfg("qa_builtin_seeded", "1", env);
  return res;
}

async function ensureBuiltinQaSeeded(env) {
  try {
    await tryRun(env, "INSERT OR IGNORE INTO config (key, value) VALUES ('qa_builtin_seeded', '0')");
    // 原子抢种子权：多 isolate 首次并发时只有一个写入
    const claim = await tryRun(env, "UPDATE config SET value='1' WHERE key='qa_builtin_seeded' AND value='0'");
    const won = (claim?.meta?.changes ?? 0) === 1;
    if (won) {
      await importQuestionRows(env, BUILTIN_QA.map(toBankRow));
      CACHE.ts = 0;
      console.log("Question bank: seeded built-in questions on first use.");
    }
  } catch (e) {
    console.warn("Builtin QA seed skipped/failed (non-fatal):", e?.message || e);
  }
}

// 原子抢锁：多 isolate 同时触发时只有一个执行清理，配合 Cron Trigger 双保险
async function maybeScheduleMaintenance(env, ctx) {
  const now = Date.now();
  const dayAgo = now - 24 * 60 * 60 * 1000;
  const res = await tryRun(
    env,
    `INSERT INTO config (key, value) VALUES ('last_maintenance_ts', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value
     WHERE CAST(config.value AS INTEGER) < ?`,
    [String(now), String(dayAgo)]
  );
  const won = (res?.meta?.changes ?? 0) === 1;
  if (!won) return;
  const p = runMaintenance(env).catch(e => console.warn("Maintenance failed:", e?.message || e));
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(p);
  else await p;
}

export async function runMaintenance(env) {
  const now = Date.now();
  const cutoffUpdates = now - PROCESSED_UPDATES_TTL_MS;
  const cutoffRate = now - RATELIMIT_CLEANUP_TTL_MS;
  const cutoffMessages = Math.floor(now / 1000) - MESSAGES_TTL_DAYS * 86400;
  await sql(env, "DELETE FROM processed_updates WHERE ts < ?", [cutoffUpdates]);
  await sql(env, "DELETE FROM ratelimits WHERE ts < ?", [cutoffRate]);
  await sql(env, "DELETE FROM messages WHERE date < ?", [cutoffMessages]);
}

export async function claimUpdate(update, env) {
  const uid = (update && (update.update_id ?? update.updateId))?.toString();
  if (!uid) return { claimed: true, id: null };
  const res = await sql(env, "INSERT OR IGNORE INTO processed_updates (update_id, ts) VALUES (?, ?)", [uid, Date.now()]);
  const changes = res?.meta?.changes ?? 0;
  return { claimed: changes > 0, id: changes > 0 ? uid : null };
}

export async function releaseUpdateClaim(uid, env) {
  if (!uid) return;
  await tryRun(env, "DELETE FROM processed_updates WHERE update_id = ?", [uid]);
}

async function bumpRateKey(env, key, now) {
  const q = `
    INSERT INTO ratelimits (key, ts, count) VALUES (?, ?, 1)
    ON CONFLICT(key) DO UPDATE SET count = ratelimits.count + 1, ts = excluded.ts
    RETURNING count
  `;
  const row = await sql(env, q, [key, now], "first");
  return Number(row?.count || 0);
}

export async function checkRateLimit(userId, env) {
  const now = Date.now();
  const uid = userId?.toString() || "";
  if (!uid) return { allowed: true, retryAfterMs: 0 };

  try {
    const userKey = `u:${uid}:${Math.floor(now / RATELIMIT_USER_WINDOW_MS)}`;
    const globalKey = `g:${Math.floor(now / RATELIMIT_GLOBAL_WINDOW_MS)}`;
    const [uc, gc] = await Promise.all([bumpRateKey(env, userKey, now), bumpRateKey(env, globalKey, now)]);
    if (gc > RATELIMIT_GLOBAL_MAX) return { allowed: false, retryAfterMs: RATELIMIT_GLOBAL_WINDOW_MS };
    if (uc > RATELIMIT_USER_MAX) return { allowed: false, retryAfterMs: RATELIMIT_USER_WINDOW_MS };
    return { allowed: true, retryAfterMs: 0 };
  } catch (e) {
    console.warn("Rate limiter degraded:", e?.message || e);
    return { allowed: true, retryAfterMs: 0 };
  }
}

export async function checkSubmitRateLimit(req, env, uidMaybe = "") {
  const now = Date.now();
  const ip = (req.headers.get("CF-Connecting-IP") || req.headers.get("X-Forwarded-For") || "").split(",")[0].trim() || "0.0.0.0";
  const bucket = Math.floor(now / SUBMIT_RL_WINDOW_MS);

  const ipCount = await bumpRateKey(env, `s:ip:${ip}:${bucket}`, now);
  if (ipCount > SUBMIT_RL_IP_MAX) return { allowed: false, reason: "ip" };

  if (uidMaybe) {
    const uCount = await bumpRateKey(env, `s:u:${uidMaybe}:${bucket}`, now);
    if (uCount > SUBMIT_RL_UID_MAX) return { allowed: false, reason: "uid" };
  }
  return { allowed: true };
}

export async function checkActionRateLimit(req, env, namespace, maxPerHour = 20) {
  const now = Date.now();
  const ip = (req.headers.get("CF-Connecting-IP") || req.headers.get("X-Forwarded-For") || "").split(",")[0].trim() || "0.0.0.0";
  const bucket = Math.floor(now / 3_600_000);
  try {
    const count = await bumpRateKey(env, `${namespace}:ip:${ip}:${bucket}`, now);
    return { allowed: count <= maxPerHour };
  } catch {
    return { allowed: true };
  }
}
