// 全局常量、默认配置与 isolate 内运行时状态

export const VERSION = "4.0.0";

// 同一 isolate 内复用的短 TTL 缓存（配置一致性最终以 D1 为准，写入时会主动失效）
export const CACHE = {
  data: Object.create(null),
  ts: 0,
  ttl: 60_000,
  locks: new Map(), // Map<key, expireAtMs>，不依赖游离 setTimeout
  admin: {
    ts: 0,
    ttl: 60_000,
    primarySet: new Set(),
    authSet: new Set()
  },
  initPromise: null
};

export const DEFAULTS = {
  // 基础与群绑定
  admin_group_id: "",
  webhook_public_url: "",
  welcome_msg: "欢迎 {name}！请先完成验证。",

  // 验证：默认仅开启问答验证，开箱无需配置 Turnstile / reCAPTCHA 密钥
  enable_verify: "false",
  enable_qa_verify: "true",
  qa_bank_enabled: "true",
  captcha_mode: "turnstile", // turnstile、recaptcha 或 geetest
  verif_q: "1+1=?\n提示：答案在简介中。",
  verif_a: "2",
  // 验证码密钥：优先读 D1 中 Bot 面板保存的值，其次回退到同名环境变量 / Secrets
  turnstile_site_key: "",
  turnstile_secret_key: "",
  recaptcha_site_key: "",
  recaptcha_secret_key: "",
  geetest_captcha_id: "",
  geetest_captcha_key: "",

  // 风控
  block_threshold: "5",

  // 转发开关
  enable_image_forwarding: "true",
  enable_link_forwarding: "true",
  enable_text_forwarding: "true",
  enable_channel_forwarding: "true",
  enable_forward_forwarding: "true",
  enable_audio_forwarding: "true",
  enable_sticker_forwarding: "true",

  // 话题与列表
  backup_group_id: "",
  unread_topic_id: "",
  blocked_topic_id: "",
  busy_mode: "false",
  busy_msg: "当前是非营业时间，消息已收到，管理员稍后回复。",
  block_keywords: "[]",
  keyword_responses: "[]",
  authorized_admins: "[]"
};

// 兼容原版环境变量别名，其余键默认取 k.toUpperCase()
const ENV_ALIASES = {
  welcome_msg: "WELCOME_MESSAGE",
  verif_q: "VERIF_QUESTION",
  verif_a: "VERIF_ANSWER",
  busy_msg: "BUSY_MESSAGE"
};

export function envNameForConfigKey(k) {
  return ENV_ALIASES[k] || k.toUpperCase();
}

export const DELIVERED_REACTION = "👍";

// 幂等 / 限流参数
export const PROCESSED_UPDATES_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 天
export const RATELIMIT_CLEANUP_TTL_MS = 10 * 60 * 1000; // 10 分钟

export const RATELIMIT_USER_WINDOW_MS = 2000;
export const RATELIMIT_USER_MAX = 6;
export const RATELIMIT_GLOBAL_WINDOW_MS = 10_000;
export const RATELIMIT_GLOBAL_MAX = 250;

export const SUBMIT_RL_WINDOW_MS = 60_000;
export const SUBMIT_RL_IP_MAX = 30;
export const SUBMIT_RL_UID_MAX = 10;

export const TOPIC_LOCK_STALE_MS = 60_000;
export const TOPIC_LOCK_POLL_MAX = 8;
export const TOPIC_LOCK_POLL_BASE_MS = 160;

export const VERIFY_NONCE_TTL_MS = 15 * 60 * 1000;
export const MESSAGES_TTL_DAYS = 30;

// Telegram webhook secret_token 允许 1-256 位 A-Za-z0-9_-
export const ALLOWED_UPDATES = ["message", "edited_message", "callback_query"];
export const WEBHOOK_PATH = "/webhook";

// ReDoS 缓解
export const REGEX_MAX_PATTERN_LEN = 256;
export const REGEX_MAX_TEXT_LEN = 512;
export const REGEX_REJECT_PATTERNS = [
  /\([^)]*\)\s*[+*{]/,
  /\(\s*\.\*\s*\)\s*\+/,
  /\(\s*\.\+\s*\)\s*\+/,
  /\\[1-9]/,
  /\(\?<=[\s\S]*\)/,
  /\(\?<![\s\S]*\)/
];

export const MSG_TYPES = [
  {
    check: m => m.forward_from || m.forward_from_chat,
    key: "enable_forward_forwarding",
    name: "转发消息",
    extra: m => (m.forward_from_chat?.type === "channel" ? "enable_channel_forwarding" : null)
  },
  { check: m => m.audio || m.voice, key: "enable_audio_forwarding", name: "语音/音频" },
  { check: m => m.sticker || m.animation, key: "enable_sticker_forwarding", name: "贴纸/GIF" },
  { check: m => m.photo || m.video || m.document, key: "enable_image_forwarding", name: "媒体文件" },
  { check: m => (m.entities || []).some(e => ["url", "text_link"].includes(e.type)), key: "enable_link_forwarding", name: "链接" },
  { check: m => m.text, key: "enable_text_forwarding", name: "纯文本" }
];

export function acquireLocalLock(key, ttlMs = 5000) {
  const now = Date.now();
  for (const [k, exp] of CACHE.locks) {
    if (exp <= now) CACHE.locks.delete(k);
  }
  const exp = CACHE.locks.get(key);
  if (exp && exp > now) return false;
  CACHE.locks.set(key, now + ttlMs);
  return true;
}

export function resetRuntimeCaches() {
  CACHE.data = Object.create(null);
  CACHE.ts = 0;
  CACHE.locks.clear();
  CACHE.admin.ts = 0;
  CACHE.admin.primarySet = new Set();
  CACHE.admin.authSet = new Set();
  CACHE.initPromise = null;
}
