import { VERIFY_NONCE_TTL_MS } from "./config.js";
import { getBool, getCfg, getUser, updUser } from "./db.js";
import { isAuthAdmin } from "./auth.js";
import { api, verifyTelegramInitData } from "./telegram.js";
import { checkSubmitRateLimit } from "./db.js";
import { assignQaQuestion, checkSessionAnswer } from "./qa-bank.js";
import { bytesToHex, escapeHTML, hmacSha256Bytes, randomHex, strToBytes } from "./utils.js";

const jsSafeString = value => JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");

export function normalizeCaptchaMode(mode) {
  return mode === "recaptcha" || mode === "geetest" ? mode : "turnstile";
}

export function getCaptchaMeta(mode) {
  const m = normalizeCaptchaMode(mode);
  if (m === "geetest") {
    return {
      mode: "geetest",
      label: "极验 GeeTest 4.0",
      shortLabel: "极验",
      siteKeyCfg: "geetest_captcha_id",
      secretKeyCfg: "geetest_captcha_key",
      publicLabel: "captcha_id",
      secretLabel: "captcha_key"
    };
  }
  if (m === "recaptcha") {
    return {
      mode: "recaptcha",
      label: "Google reCAPTCHA",
      shortLabel: "reCAPTCHA",
      siteKeyCfg: "recaptcha_site_key",
      secretKeyCfg: "recaptcha_secret_key",
      publicLabel: "Site Key",
      secretLabel: "Secret Key"
    };
  }
  return {
    mode: "turnstile",
    label: "Cloudflare Turnstile",
    shortLabel: "Turnstile",
    siteKeyCfg: "turnstile_site_key",
    secretKeyCfg: "turnstile_secret_key",
    publicLabel: "Site Key",
    secretLabel: "Secret Key"
  };
}

export function allCaptchaConfigKeys() {
  return ["turnstile", "recaptcha", "geetest"].flatMap(m => {
    const meta = getCaptchaMeta(m);
    return [meta.siteKeyCfg, meta.secretKeyCfg];
  });
}

// 从 D1 config（Bot 内填写）优先读取，回退到同名环境变量 / Secrets
// 对极验：siteKey 对应 captcha_id，secretKey 对应 captcha_key
export async function getCaptchaKeys(env, mode) {
  const meta = getCaptchaMeta(mode);
  const [siteKey, secretKey] = await Promise.all([getCfg(meta.siteKeyCfg, env), getCfg(meta.secretKeyCfg, env)]);
  return { siteKey: String(siteKey || "").trim(), secretKey: String(secretKey || "").trim() };
}

export async function verifyGeeTestCaptcha({ captchaId, captchaKey, lotNumber, captchaOutput, passToken, genTime }) {
  if (!captchaId || !captchaKey) throw new Error("GeeTest captcha_id/captcha_key 未配置");
  if (!lotNumber || !captchaOutput || !passToken || !genTime || !/^\d{8,15}$/.test(String(genTime))) {
    return { passed: false, reason: "极验客户端参数缺失或格式错误" };
  }

  // 官方规范：sign_token = HMAC-SHA256(captcha_key, lot_number) 的小写 hex
  const sig = await hmacSha256Bytes(strToBytes(captchaKey), strToBytes(lotNumber));
  const signToken = bytesToHex(sig);
  const url = `https://gcaptcha4.geetest.com/validate?captcha_id=${encodeURIComponent(captchaId)}`;
  const body = new URLSearchParams({
    lot_number: lotNumber,
    captcha_output: captchaOutput,
    pass_token: passToken,
    gen_time: String(genTime),
    sign_token: signToken
  });

  let r;
  try {
    r = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(8000) : undefined
    });
  } catch (e) {
    throw new Error("极验校验接口网络不可用：" + (e?.message || e));
  }
  const d = await r.json().catch(() => null);
  if (!r.ok || !d || typeof d !== "object") {
    throw new Error(`极验校验服务异常 (HTTP ${r.status})`);
  }

  const passed = d.status === "success" && d.result === "success" && d.reason !== "bypass status";
  return {
    passed,
    reason: d.reason || (d.status === "error" ? `status=error code=${d.code || ""} ${d.msg || ""}` : "") || "未知原因",
    bypassed: d.status === "success" && d.result === "success" && d.reason === "bypass status"
  };
}

export async function handleVerifyPage(url, env) {
  const uid = (url.searchParams.get("user_id") || "").trim();
  const nonce = url.searchParams.get("nonce") || "";
  if (!/^\d+$/.test(uid) || !/^[A-Za-z0-9_-]{16,128}$/.test(nonce)) {
    return new Response("Invalid parameters", { status: 400 });
  }

  const mode = normalizeCaptchaMode(await getCfg("captcha_mode", env));
  const { siteKey } = await getCaptchaKeys(env, mode);
  if (!siteKey) return new Response("人机验证密钥未配置，请联系管理员在面板中填写验证密钥或切换验证模式。", { status: 400 });

  const scriptNonce = randomHex(16);
  const commonHeadScript = `<script nonce="${scriptNonce}" src="https://telegram.org/js/telegram-web-app.js"></script>
<script nonce="${scriptNonce}">
var tgWebApp = window.Telegram && window.Telegram.WebApp;
if (tgWebApp) tgWebApp.ready();
var UI_USER_ID = ${jsSafeString(uid)};
var UI_NONCE = ${jsSafeString(nonce)};
var submitting = false;
function setMsg(t) { var m = document.getElementById('m'); if (m) m.innerText = t; }
function resetWidgetForRetry() {
  submitting = false;
  try { if (window.geetestObj && typeof window.geetestObj.reset === 'function') window.geetestObj.reset(); } catch (e) {}
  try { if (window.turnstile && typeof window.turnstile.reset === 'function') window.turnstile.reset(); } catch (e) {}
  try { if (window.grecaptcha && typeof window.grecaptcha.reset === 'function') window.grecaptcha.reset(); } catch (e) {}
}
function submitCaptchaResult(extra) {
  if (submitting) return;
  submitting = true;
  setMsg('正在校验验证结果...');
  var body = { userId: UI_USER_ID, nonce: UI_NONCE, initData: (tgWebApp && tgWebApp.initData) || '' };
  for (var k in extra) { if (Object.prototype.hasOwnProperty.call(extra, k)) body[k] = extra[k]; }
  fetch('/submit_token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  }).then(function(r) { return r.json(); }).then(function(d) {
    if (d && d.success) {
      setMsg('✅ 验证通过');
      setTimeout(function() { try { if (tgWebApp) tgWebApp.close(); window.close(); } catch (e) {} }, 700);
    } else {
      setMsg('❌ 验证未通过，请重新操作一次');
      resetWidgetForRetry();
    }
  }).catch(function() { setMsg('网络错误，请重试'); resetWidgetForRetry(); });
}
function onCaptchaOk(t) { submitCaptchaResult({ token: t }); }
window.S = onCaptchaOk;
</script>`;

  const css = `<style>body{display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0;background:#f6f7f9;font-family:system-ui,sans-serif}
#c{text-align:center;padding:26px 20px;background:#fff;border-radius:16px;max-width:94vw;width:360px;box-sizing:border-box;box-shadow:0 6px 24px rgba(0,0,0,.08)}
#m{margin-top:14px;color:#555;font-size:14px;min-height:22px}.box{margin:14px auto 0;display:flex;justify-content:center}</style>`;

  let externalScripts = "";
  let initScript = "";
  let widgetHtml = "";

  if (mode === "geetest") {
    externalScripts = `<script nonce="${scriptNonce}" src="https://static.geetest.com/v4/gt4.js"></script>`;
    initScript = `<script nonce="${scriptNonce}">
initGeetest4({
  captchaId: ${jsSafeString(siteKey)},
  product: 'popup',
  protocol: 'https://'
}, function (captchaObj) {
  window.geetestObj = captchaObj;
  captchaObj.appendTo('#gt-box');
  captchaObj.onReady(function () { setMsg('请点击下方按钮完成极验验证'); });
  captchaObj.onSuccess(function () {
    var r = captchaObj.getValidate() || {};
    submitCaptchaResult({
      lot_number: String(r.lot_number || ''),
      captcha_output: String(r.captcha_output || ''),
      pass_token: String(r.pass_token || ''),
      gen_time: String(r.gen_time || '')
    });
  });
  captchaObj.onError(function () { setMsg('❌ 验证组件加载异常，请关闭页面重新打开'); submitting = false; });
});
</script>`;
    widgetHtml = `<div id="gt-box" class="box"></div><div id="m">正在加载极验验证...</div>`;
  } else {
    const script = mode === "recaptcha" ? "https://www.google.com/recaptcha/api.js" : "https://challenges.cloudflare.com/turnstile/v0/api.js";
    const divClass = mode === "recaptcha" ? "g-recaptcha" : "cf-turnstile";
    externalScripts = `<script nonce="${scriptNonce}" src="${script}" async defer></script>`;
    widgetHtml = `<div class="${divClass}" data-sitekey="${escapeHTML(siteKey)}" data-callback="onCaptchaOk"></div><div id="m"></div>`;
  }

  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>安全验证</title>
${css}
${commonHeadScript}
</head>
<body><div id="c"><h3>🛡️ 安全验证</h3>
${widgetHtml}
</div>
${externalScripts}
${initScript}
</body></html>`;

  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      // 内联脚本仍必须带 nonce（防注入 <script>），放行三家验证脚本域与 SDK 内部动态脚本/eval；不限制 frame-ancestors 以免破坏 Telegram Web 内嵌
      "Content-Security-Policy": `script-src 'nonce-${scriptNonce}' 'unsafe-eval' https://telegram.org https://challenges.cloudflare.com https://www.google.com https://www.gstatic.com https://*.geetest.com; object-src 'none'; base-uri 'none'`
    }
  });
}

export async function handleTokenSubmit(req, env) {
  let modeLabel = "captcha";
  try {
    const body = await req.json();
    const token = body?.token;
    const uiUserId = (body?.userId || "").toString();
    const nonce = (body?.nonce || "").toString();
    const initData = (body?.initData || "").toString();
    const mode = normalizeCaptchaMode(await getCfg("captcha_mode", env));
    modeLabel = mode;

    const rlPre = await checkSubmitRateLimit(req, env);
    if (!rlPre.allowed) throw new Error("Rate limited");

    if (mode !== "geetest" && (!token || typeof token !== "string")) throw new Error("Missing token");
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

    const { siteKey, secretKey } = await getCaptchaKeys(env, mode);
    if (!secretKey || !siteKey) throw new Error("Captcha key not configured");

    if (mode === "geetest") {
      const strField = (k, max = 1024) => (typeof body?.[k] === "string" && body[k].length <= max ? body[k] : "");
      const gt = await verifyGeeTestCaptcha({
        captchaId: siteKey,
        captchaKey: secretKey,
        lotNumber: strField("lot_number", 128),
        captchaOutput: strField("captcha_output", 2048),
        passToken: strField("pass_token", 1024),
        genTime: strField("gen_time", 32)
      });
      if (!gt.passed) throw new Error(`GeeTest rejected: ${gt.reason}`);
    } else {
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
      if (!d?.success) throw new Error("Captcha token invalid");
    }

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
      await api(env.BOT_TOKEN, "sendMessage", { chat_id: uid, text: "✅ 人机验证通过！" }).catch(() => {});
      await assignQaQuestion(uid, env, { afterCaptcha: true });
    } else {
      await updUser(uid, { user_state: "verified", user_info: { qa_after_captcha: false } }, env);
      await api(env.BOT_TOKEN, "sendMessage", { chat_id: uid, text: "✅ 验证通过！\n请直接发送消息以联系管理员。" });
    }

    return Response.json({ success: true });
  } catch (e) {
    console.warn(`[${modeLabel}] 人机验证未通过:`, e?.message || e);
    return Response.json({ success: false }, { status: 400 });
  }
}

export async function verifyAnswer(id, ans, env) {
  const u = await getUser(id, env);
  const fallback = await getCfg("verif_a", env);
  if (checkSessionAnswer(u, ans, fallback)) {
    await updUser(id, { user_state: "verified", user_info: { qa_after_captcha: false, qa_expected: "", qa_options: null } }, env);
    await api(env.BOT_TOKEN, "sendMessage", { chat_id: id, text: "✅ 验证通过！\n请直接发送消息以联系管理员。" });
  } else {
    await api(env.BOT_TOKEN, "sendMessage", { chat_id: id, text: "❌ 回答错误，请重试。" });
  }
}
