import { ALLOWED_UPDATES, VERSION } from "./config.js";
import { getCfg, getJsonCfg, setCfg } from "./db.js";
import {
  bytesToHex,
  hmacSha256Bytes,
  normalizeBaseUrl,
  parseIdsToSet,
  sleep,
  strToBytes,
  timingSafeEqualHex,
  timingSafeEqualStr
} from "./utils.js";

let secretCacheKey = "";
let secretCacheValue = "";

export async function api(token, method, body = {}) {
  if (!token) throw new Error("BOT_TOKEN 未配置");

  const maxRetries = 3;
  const baseBackoff = [200, 500, 1200];
  const totalWaitCapMs = 10_000;
  let waited = 0;
  let plainFallbackUsed = false;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
      });

      const d = await r.json().catch(() => null);
      if (!d || !d.ok) {
        const errCode = d?.error_code || r.status || 0;
        const retryable = r.status >= 500 || errCode === 429;
        if (retryable && attempt < maxRetries) {
          const retryAfterSec = Number(d?.parameters?.retry_after || 0);
          const delayMs = Math.min(5000, Math.max(200, retryAfterSec ? retryAfterSec * 1000 : baseBackoff[attempt] || 1200));
          if (waited + delayMs <= totalWaitCapMs) {
            waited += delayMs;
            await sleep(delayMs);
            continue;
          }
        }
        const desc = d?.description || `TG API Error (${errCode})`;

        // 统一 HTML 解析容错：模板里出现未转义的 <xxx> 或裸 & 导致 Telegram 报 can't parse entities 时，
        // 自动去掉 parse_mode 以纯文本重发一次（不消耗网络重试次数，绝不让模板瑕疵把 Webhook 打成 500）
        if (
          errCode === 400 &&
          !plainFallbackUsed &&
          body &&
          body.parse_mode &&
          /can't parse entities|unsupported start tag|can't find end tag|unclosed tag/i.test(desc)
        ) {
          plainFallbackUsed = true;
          body = { ...body };
          delete body.parse_mode;
          console.warn(`TG HTML parse failed on [${method}]，已自动降级纯文本重发`);
          attempt -= 1;
          continue;
        }

        const err = new Error(desc);
        err.code = errCode;
        err.isTelegramClientError = errCode >= 400 && errCode < 500 && errCode !== 429;
        err.noRetry = true; // 已在上方做过完整的重试/退避判断，避免被外层 catch 二次重试绕过 retry_after 上限
        if (method !== "setMessageReaction" && method !== "getWebhookInfo") console.warn(`TG API Error [${method}]:`, desc);
        throw err;
      }
      return d.result;
    } catch (e) {
      const errCode = Number(e?.code || 0);
      const retryable = !e.noRetry && (!e?.code || errCode === 429 || errCode >= 500);
      if (retryable && attempt < maxRetries) {
        const delayMs = baseBackoff[attempt] || 1200;
        if (waited + delayMs <= totalWaitCapMs) {
          waited += delayMs;
          await sleep(delayMs);
          continue;
        }
      }
      if (method !== "setMessageReaction") console.warn(`TG API Fail [${method}]:`, e?.message || e);
      throw e;
    }
  }

  throw new Error(`TG API Retry Exhausted: ${method}`);
}

export async function getWebhookSecret(env) {
  if (env.TELEGRAM_WEBHOOK_SECRET && String(env.TELEGRAM_WEBHOOK_SECRET).trim()) {
    return String(env.TELEGRAM_WEBHOOK_SECRET).trim();
  }
  const token = env.BOT_TOKEN || "";
  if (!token) return "";
  const key = `${token}|derived-v1`;
  if (secretCacheKey === key && secretCacheValue) return secretCacheValue;
  const digest = await hmacSha256Bytes(strToBytes(token), strToBytes("tg-chat-bot-d1:webhook-secret:v1"));
  secretCacheKey = key;
  secretCacheValue = bytesToHex(digest);
  return secretCacheValue;
}

export async function isTelegramWebhook(req, env) {
  const secret = await getWebhookSecret(env);
  if (!secret) return false;
  const hdr = req.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
  return timingSafeEqualStr(hdr, secret);
}

export async function getPublicBaseUrl(env, requestOrigin = "") {
  const explicit = normalizeBaseUrl(env?.WORKER_URL || "");
  if (explicit) return explicit;
  const fromReq = normalizeBaseUrl(requestOrigin || "");
  if (fromReq) return fromReq;
  const stored = normalizeBaseUrl(await getCfg("webhook_public_url", env).catch(() => ""));
  if (stored) return stored;
  try {
    const info = await api(env.BOT_TOKEN, "getWebhookInfo");
    return normalizeBaseUrl(info?.url || "");
  } catch {
    return "";
  }
}

export async function setTelegramWebhook(env, baseUrl) {
  const cleanBase = normalizeBaseUrl(baseUrl);
  if (!cleanBase) throw new Error("无法确定 Worker 公网地址，请访问 Worker 域名打开 /setup，或配置 WORKER_URL");
  const secret = await getWebhookSecret(env);
  if (!secret) throw new Error("未配置 BOT_TOKEN，无法生成 Webhook Secret");
  const webhookUrl = `${cleanBase}/webhook`;

  await api(env.BOT_TOKEN, "setWebhook", {
    url: webhookUrl,
    secret_token: secret,
    allowed_updates: ALLOWED_UPDATES,
    max_connections: 40
  });
  await setCfg("webhook_public_url", cleanBase, env);
  return { webhookUrl, baseUrl: cleanBase, info: await api(env.BOT_TOKEN, "getWebhookInfo") };
}

export async function registerCommands(env, { force = false } = {}) {
  const primaryIds = [...parseIdsToSet(env.ADMIN_IDS || "")].sort();
  const authRaw = await getJsonCfg("authorized_admins", env);
  const authIds = [...new Set((Array.isArray(authRaw) ? authRaw : []).map(i => String(i).trim()).filter(Boolean))].sort();

  const signature = `${VERSION}:${primaryIds.join(",")}|${authIds.join(",")}`;
  if (!force && (await getCfg("bot_commands_signature", env).catch(() => "")) === signature) return false;

  await api(env.BOT_TOKEN, "setMyCommands", {
    commands: [{ command: "start", description: "开始 / Start" }],
    scope: { type: "default" }
  });

  for (const id of primaryIds) {
    await api(env.BOT_TOKEN, "setMyCommands", {
      commands: [
        { command: "start", description: "控制面板" },
        { command: "doctor", description: "系统体检" },
        { command: "setup", description: "初始化/修复 Webhook" },
        { command: "reset", description: "重置用户验证" },
        { command: "import_qa", description: "导入问答题库" },
        { command: "clear_qa", description: "清空问答题库" },
        { command: "help", description: "帮助" }
      ],
      scope: { type: "chat", chat_id: id }
    });
  }

  // 清理旧版本给协管注册的 reset/start 等误导性私聊菜单
  for (const id of authIds.filter(i => !primaryIds.includes(i))) {
    try {
      await api(env.BOT_TOKEN, "deleteMyCommands", { scope: { type: "chat", chat_id: id } });
    } catch {}
  }

  await setCfg("bot_commands_signature", signature, env).catch(() => {});
  return true;
}

export async function verifyTelegramInitData(initData, botToken, maxAgeSec) {
  const params = new URLSearchParams(initData);
  const hash = params.get("hash") || "";
  if (!hash) throw new Error("missing hash");

  const authDate = parseInt(params.get("auth_date") || "", 10);
  if (!authDate || !Number.isFinite(authDate)) throw new Error("missing auth_date");

  const nowSec = Math.floor(Date.now() / 1000);
  if (maxAgeSec && (nowSec - authDate > maxAgeSec || authDate - nowSec > 60)) throw new Error("expired");

  const pairs = [];
  for (const [k, v] of params.entries()) {
    if (k !== "hash") pairs.push([k, v]);
  }
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const dataCheckString = pairs.map(([k, v]) => `${k}=${v}`).join("\n");

  const secretKey = await hmacSha256Bytes(strToBytes("WebAppData"), strToBytes(botToken));
  const calc = await hmacSha256Bytes(secretKey, strToBytes(dataCheckString));
  if (!timingSafeEqualHex(bytesToHex(calc), hash)) throw new Error("hash mismatch");

  const userJson = params.get("user");
  let userId = "";
  let userObj = null;
  try {
    if (userJson) {
      userObj = JSON.parse(userJson);
      if (userObj && (userObj.id || userObj.id === 0)) userId = userObj.id.toString();
    }
  } catch {}

  return { userId, authDate, userObj };
}
