import { VERIFY_NONCE_TTL_MS } from "./config.js";
import { getBool, getCfg, getUser, updUser } from "./db.js";
import { isAuthAdmin } from "./auth.js";
import { api, verifyTelegramInitData } from "./telegram.js";
import { checkSubmitRateLimit } from "./db.js";
import { escapeHTML, randomHex } from "./utils.js";

const jsSafeString = value => JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");

// 从 D1 config（Bot 内填写）优先读取，回退到同名环境变量 / Secrets
export async function getCaptchaKeys(env, mode) {
  if (mode === "recaptcha") {
    const [siteKey, secretKey] = await Promise.all([
      getCfg("recaptcha_site_key", env),
      getCfg("recaptcha_secret_key", env)
    ]);
    return { siteKey: String(siteKey || "").trim(), secretKey: String(secretKey || "").trim() };
  }
  const [siteKey, secretKey] = await Promise.all([
    getCfg("turnstile_site_key", env),
    getCfg("turnstile_secret_key", env)
  ]);
  return { siteKey: String(siteKey || "").trim(), secretKey: String(secretKey || "").trim() };
}

export async function handleVerifyPage(url, env) {
  const uid = (url.searchParams.get("user_id") || "").trim();
  const nonce = url.searchParams.get("nonce") || "";
  // nonce 由服务端 genNonce 生成（字母数字）；严格白名单 + JS 字符串转义 + CSP 三重防注入
  if (!/^\d+$/.test(uid) || !/^[A-Za-z0-9_-]{16,128}$/.test(nonce)) {
    return new Response("Invalid parameters", { status: 400 });
  }

  const mode = (await getCfg("captcha_mode", env)) === "recaptcha" ? "recaptcha" : "turnstile";
  const { siteKey } = await getCaptchaKeys(env, mode);
  if (!siteKey) return new Response("人机验证密钥未配置，请联系管理员在面板中关闭验证码或使用问答验证。", { status: 400 });

  const script = mode === "recaptcha" ? "https://www.google.com/recaptcha/api.js" : "https://challenges.cloudflare.com/turnstile/v0/api.js";
  const divClass = mode === "recaptcha" ? "g-recaptcha" : "cf-turnstile";
  const scriptNonce = randomHex(16);

  // 回调函数必须在加载验证码 SDK 之前定义，避免外部脚本加载较快时触发 data-callback 找不到函数
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>安全验证</title>
<style>body{display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0;background:#f6f7f9;font-family:system-ui,sans-serif}
#c{text-align:center;padding:28px;background:#fff;border-radius:16px;max-width:92vw;box-shadow:0 6px 24px rgba(0,0,0,.08)}#m{margin-top:14px;color:#555}</style>
<script nonce="${scriptNonce}" src="https://telegram.org/js/telegram-web-app.js"></script>
<script nonce="${scriptNonce}">
var tgWebApp = window.Telegram && window.Telegram.WebApp;
if (tgWebApp) tgWebApp.ready();
var UI_USER_ID = ${jsSafeString(uid)};
var UI_NONCE = ${jsSafeString(nonce)};
var submitting = false;
function onCaptchaOk(t) {
  if (submitting) return;
  submitting = true;
  var m = document.getElementById('m');
  if (m) m.innerText = '正在验证...';
  fetch('/submit_token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: t, userId: UI_USER_ID, nonce: UI_NONCE, initData: (tgWebApp && tgWebApp.initData) || '' })
  }).then(r => r.json()).then(d => {
    if (d && d.success) {
      if (m) m.innerText = '✅ 验证通过';
      setTimeout(function() { try { if (tgWebApp) tgWebApp.close(); window.close(); } catch (e) {} }, 700);
    } else {
      if (m) m.innerText = '❌ 验证失败，请返回重新操作';
      submitting = false;
    }
  }).catch(function() { if (m) m.innerText = '网络错误，请重试'; submitting = false; });
}
window.S = onCaptchaOk;
</script>
<script nonce="${scriptNonce}" src="${script}" async defer></script>
</head>
<body><div id="c"><h3>🛡️ 安全验证</h3>
<div class="${divClass}" data-sitekey="${escapeHTML(siteKey)}" data-callback="onCaptchaOk"></div><div id="m"></div></div>
</body></html>`;

  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      // 只约束脚本来源与对象/base，不限制 frame-ancestors（避免影响 Telegram Web 内嵌 Mini App）
      "Content-Security-Policy": `script-src 'nonce-${scriptNonce}' https://telegram.org https://challenges.cloudflare.com https://www.google.com https://www.gstatic.com; object-src 'none'; base-uri 'none'`
    }
  });
}

// data-callback 统一使用字母数字函数名 onCaptchaOk；同时兼容 S
export async function handleTokenSubmit(req, env) {
  try {
    const body = await req.json();
    const token = body?.token;
    const uiUserId = (body?.userId || "").toString();
    const nonce = (body?.nonce || "").toString();
    const initData = (body?.initData || "").toString();
    const mode = (await getCfg("captcha_mode", env)) === "recaptcha" ? "recaptcha" : "turnstile";

    const rlPre = await checkSubmitRateLimit(req, env);
    if (!rlPre.allowed) throw new Error("Rate limited");

    if (!token || typeof token !== "string") throw new Error("Missing token");
    if (!initData || initData.length < 20) throw new Error("Missing initData");
    const parsed = await verifyTelegramInitData(initData, env.BOT_TOKEN, 600);
    const uid = parsed?.userId?.toString();
    if (!uid) throw new Error("Missing uid");
    if (uiUserId && uiUserId !== uid) throw new Error("uid mismatch");

    const rlUid = await checkSubmitRateLimit(req, env, uid);
    if (!rlUid.allowed) throw new Error("Rate limited");

    const u = await getUser(uid, env);
    if (u.is_blocked && !(await isAuthAdmin(uid, env))) throw new Error("blocked");

    const savedNonce = (u.user_info?.verify_nonce || "").toString();
    const savedTs = Number(u.user_info?.verify_nonce_ts || 0);
    const expired = !savedTs || Date.now() - savedTs > VERIFY_NONCE_TTL_MS;

    if (u.user_state === "verified") {
      return Response.json({ success: true });
    }

    const vOn = await getBool("enable_verify", env);
    if (vOn) {
      if (!nonce || !savedNonce || expired || nonce !== savedNonce) throw new Error("nonce invalid");
    }

    const { secretKey } = await getCaptchaKeys(env, mode);
    if (!secretKey) throw new Error("Captcha secret not configured");

    const verifyUrl =
      mode === "recaptcha"
        ? "https://www.google.com/recaptcha/api/siteverify"
        : "https://challenges.cloudflare.com/turnstile/v0/siteverify";
    const params =
      mode === "recaptcha"
        ? new URLSearchParams({ secret: secretKey, response: token })
        : JSON.stringify({ secret: secretKey, response: token });
    const headers = mode === "recaptcha" ? { "Content-Type": "application/x-www-form-urlencoded" } : { "Content-Type": "application/json" };

    const r = await fetch(verifyUrl, { method: "POST", headers, body: params });
    const d = await r.json();
    if (!d?.success) throw new Error("Token Invalid");

    // 先通过第三方校验，再消费 nonce，避免临时网络故障直接作废用户 nonce
    if (vOn) {
      await updUser(uid, { user_info: { verify_nonce: "", verify_nonce_ts: 0 } }, env);
    }

    if (parsed?.userObj) {
      const patch = {};
      const nm = `${parsed.userObj.first_name || ""} ${parsed.userObj.last_name || ""}`.trim();
      if (nm) patch.name = nm;
      if (parsed.userObj.username) patch.username = parsed.userObj.username.toString();
      if (parsed.authDate) patch.join_date = parsed.authDate;
      if (Object.keys(patch).length) await updUser(uid, { user_info: patch }, env);
    }

    if (await getBool("enable_qa_verify", env)) {
      await updUser(uid, { user_state: "pending_verification", user_info: { qa_after_captcha: true } }, env);
      await api(env.BOT_TOKEN, "sendMessage", {
        chat_id: uid,
        text: "✅ 验证通过！\n请继续回答：\n" + (await getCfg("verif_q", env))
      });
    } else {
      await updUser(uid, { user_state: "verified", user_info: { qa_after_captcha: false } }, env);
      await api(env.BOT_TOKEN, "sendMessage", { chat_id: uid, text: "✅ 验证通过！\n请直接发送消息以联系管理员。" });
    }

    return Response.json({ success: true });
  } catch {
    return Response.json({ success: false }, { status: 400 });
  }
}

export async function verifyAnswer(id, ans, env) {
  if (String(ans).trim() === String(await getCfg("verif_a", env)).trim()) {
    await updUser(id, { user_state: "verified", user_info: { qa_after_captcha: false } }, env);
    await api(env.BOT_TOKEN, "sendMessage", { chat_id: id, text: "✅ 验证通过！\n请直接发送消息以联系管理员。" });
  } else {
    await api(env.BOT_TOKEN, "sendMessage", { chat_id: id, text: "❌ 回答错误，请重试。" });
  }
}
