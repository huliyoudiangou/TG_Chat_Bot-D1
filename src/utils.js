import { REGEX_MAX_PATTERN_LEN, REGEX_MAX_TEXT_LEN, REGEX_REJECT_PATTERNS } from "./config.js";

export const safeParse = (str, fb = {}) => {
  try {
    return JSON.parse(str);
  } catch {
    return fb;
  }
};

export function maskSecret(value) {
  const s = String(value || "").trim();
  if (!s) return "未配置";
  if (s.length < 10) return "已配置（已隐藏）";
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
}

export function escapeHTML(t) {
  return (t === undefined || t === null ? "" : String(t))
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function safeRegexTest(pattern, text) {
  try {
    if (!pattern || typeof pattern !== "string") return false;
    const p = pattern.trim();
    if (!p || p.length > REGEX_MAX_PATTERN_LEN) return false;
    for (const re of REGEX_REJECT_PATTERNS) {
      if (re.test(p)) return false;
    }
    const t = (text || "").toString();
    const t2 = t.length > REGEX_MAX_TEXT_LEN ? t.slice(0, REGEX_MAX_TEXT_LEN) : t;
    return new RegExp(p, "gi").test(t2);
  } catch {
    return false;
  }
}

export function genNonce(len = 24) {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  let s = "";
  for (const b of bytes) s += (b % 36).toString(36);
  return s;
}

export function randomHex(bytesLen = 16) {
  const bytes = new Uint8Array(bytesLen);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

export const strToBytes = s => new TextEncoder().encode(s);

export async function hmacSha256Bytes(keyBytes, dataBytes) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, dataBytes);
  return new Uint8Array(sig);
}

export function bytesToHex(u8) {
  let out = "";
  for (const b of u8) out += b.toString(16).padStart(2, "0");
  return out;
}

export function timingSafeEqualHex(a, b) {
  const aa = (a || "").toLowerCase();
  const bb = (b || "").toLowerCase();
  if (aa.length !== bb.length) return false;
  let r = 0;
  for (let i = 0; i < aa.length; i++) r |= aa.charCodeAt(i) ^ bb.charCodeAt(i);
  return r === 0;
}

export function timingSafeEqualStr(a, b) {
  const aa = (a || "").toString();
  const bb = (b || "").toString();
  if (aa.length !== bb.length) return false;
  let r = 0;
  for (let i = 0; i < aa.length; i++) r |= aa.charCodeAt(i) ^ bb.charCodeAt(i);
  return r === 0;
}

export function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

export function normalizeBaseUrl(value) {
  if (!value || typeof value !== "string") return "";
  try {
    const u = new URL(value.trim());
    if (!["https:", "http:"].includes(u.protocol)) return "";
    return u.origin + (u.pathname && u.pathname !== "/" ? u.pathname.replace(/\/+$/, "") : "");
  } catch {
    return "";
  }
}

export function parseIdsToSet(str) {
  // 去掉首尾空格与误粘贴的引号，避免 ADMIN_IDS 写成 "123456" 时因带引号匹配不到
  const out = new Set();
  for (const part of (str || "").toString().split(/[,，]/)) {
    const s = part.trim().replace(/^["']+|["']+$/g, "").trim();
    if (s) out.add(s);
  }
  return out;
}

export const getUMeta = (tgUser, dbUser, d) => {
  const id = (tgUser?.id ?? dbUser?.user_id ?? "0").toString();
  const name = (((tgUser?.first_name || "") + " " + (tgUser?.last_name || "")).trim() || tgUser?.first_name || "User").toString();
  const timeStr = new Date((Number(d) || Date.now() / 1000) * 1000).toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour12: false
  });
  const note = dbUser?.user_info?.note ? `\n📝 <b>备注:</b> ${escapeHTML(dbUser.user_info.note)}` : "";
  return {
    userId: id,
    name,
    topicName: `${name} | ${id}`.substring(0, 128),
    card: `<b>🪪 用户资料</b>\n👤: <code>${escapeHTML(name)}</code>\n🆔: <code>${escapeHTML(id)}</code>${note}\n🕒: <code>${escapeHTML(timeStr)}</code>`
  };
};

export const getBtns = (id, blk) => ({
  inline_keyboard: [
    [{ text: "👤 主页", url: `tg://user?id=${id}` }],
    [{ text: blk ? "✅ 解封" : "🚫 屏蔽", callback_data: `${blk ? "unblock" : "block"}:${id}` }],
    [{ text: "✏️ 备注", callback_data: `note:set:${id}` }, { text: "📌 置顶", callback_data: `pin_card:${id}` }]
  ]
});

export function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders
    }
  });
}

export function htmlResponse(html, status = 200, cspNonce = "") {
  const headers = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer"
  };
  if (cspNonce) {
    headers["Content-Security-Policy"] = `default-src 'none'; script-src 'nonce-${cspNonce}'; style-src 'nonce-${cspNonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'`;
  }
  return new Response(html, { status, headers });
}
