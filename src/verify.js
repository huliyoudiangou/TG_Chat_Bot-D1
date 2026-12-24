import { VERIFY_NONCE_TTL_MS } from "./config.js";
import { getBool, getCfg, getUser, updUser } from "./db.js";
import { isAuthAdmin } from "./auth.js";
import { api, verifyTelegramInitData } from "./telegram.js";
import { checkSubmitRateLimit } from "./db.js";
import { assignQaQuestion, checkSessionAnswer, preparePageQaForUser } from "./qa-bank.js";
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

// 参考 Telegram Guard 的一页式排列：上方人机验证组件，下方随机问答题（选项按钮或输入框），底部统一提交按钮
export async function handleVerifyPage(url, env) {
  const uid = (url.searchParams.get("user_id") || "").trim();
  const nonce = url.searchParams.get("nonce") || "";
  if (!/^\d+$/.test(uid) || !/^[A-Za-z0-9_-]{16,128}$/.test(nonce)) {
    return new Response("Invalid parameters", { status: 400 });
  }

  const mode = normalizeCaptchaMode(await getCfg("captcha_mode", env));
  const { siteKey } = await getCaptchaKeys(env, mode);
  if (!siteKey) return new Response("人机验证密钥未配置，请联系管理员在面板中填写验证密钥或切换验证模式。", { status: 400 });

  const qaOn = await getBool("enable_qa_verify", env);
  let qaPage = null;
  if (qaOn) {
    qaPage = await preparePageQaForUser(uid, env).catch(e => {
      console.warn("Prepare page QA failed, fallback to post-captcha QA:", e?.message || e);
      return null;
    });
  }
  const effectivePageQa = !!(qaOn && qaPage);

  const scriptNonce = randomHex(16);
  const css = `<style>
body{margin:0;padding:24px 12px;background:#f3f5f8;font-family:system-ui,-apple-system,"Microsoft YaHei",sans-serif;color:#222}
#c{max-width:420px;margin:0 auto;padding:24px 20px;background:#fff;border-radius:16px;box-shadow:0 4px 18px rgba(0,0,0,.08);text-align:center}
h3{margin:0 0 16px;font-size:20px}.box{margin:10px auto;display:flex;justify-content:center;min-height:20px}
.q-title{text-align:left;font-weight:600;font-size:16px;line-height:1.55;margin:14px 0 10px;white-space:pre-wrap}
.divider{border-top:1px dashed #e5e7eb;margin:16px 0 4px}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin:10px 0 4px}
.opt-btn{background:#fff;border:1px solid #d1d5db;color:#222;font-size:15px;padding:14px 8px;border-radius:10px;cursor:pointer;transition:all .15s}
.opt-btn.selected{background:#e8f1ff;border-color:#2b7de9;color:#165ab8;font-weight:600}
.ans-input{width:100%;box-sizing:border-box;padding:12px;margin:8px 0 6px;border:1px solid #ccc;border-radius:10px;font-size:16px}
.tip{font-size:12px;color:#6b7280;margin-top:8px;text-align:left}
.submit-btn{margin-top:18px;padding:12px 16px;border:none;border-radius:10px;background:#2b7de9;color:#fff;font-size:16px;width:100%;cursor:pointer}
.submit-btn:disabled{opacity:.5;cursor:not-allowed}
#m{margin-top:12px;color:#555;font-size:14px;line-height:1.5;min-height:20px}
</style>`;

  const headScript = `<script nonce="${scriptNonce}" src="https://telegram.org/js/telegram-web-app.js"></script>
<script nonce="${scriptNonce}">
var tgWebApp = window.Telegram && window.Telegram.WebApp;
if (tgWebApp) { tgWebApp.ready(); try { tgWebApp.expand(); } catch (e) {} }
var UI_USER_ID = ${jsSafeString(uid)};
var UI_NONCE = ${jsSafeString(nonce)};
var QA_ON = ${effectivePageQa ? "true" : "false"};
var QA_PROMPT = ${jsSafeString(qaPage ? qaPage.prompt : "")};
var QA_OPTIONS = ${jsSafeString(qaPage && qaPage.displayOptions ? qaPage.displayOptions : null)};
var submitting = false;
var captchaToken = '';
var gtPayload = null;
var selectedAnswer = '';

function setMsg(t) { var m = document.getElementById('m'); if (m) m.innerText = t; }
function captchaReady() { return captchaToken !== '' || gtPayload !== null; }
function updateState() {
  var b = document.getElementById('submit-btn');
  if (!b) return;
  var ansReady = !QA_ON || String(selectedAnswer || '').trim() !== '';
  b.disabled = !(captchaReady() && ansReady && !submitting);
}
function resetCaptchaOnly() {
  captchaToken = ''; gtPayload = null; submitting = false;
  try { if (window.geetestObj && typeof window.geetestObj.reset === 'function') window.geetestObj.reset(); } catch (e) {}
  try { if (window.turnstile && typeof window.turnstile.reset === 'function') window.turnstile.reset(); } catch (e) {}
  try { if (window.grecaptcha && typeof window.grecaptcha.reset === 'function') window.grecaptcha.reset(); } catch (e) {}
  updateState();
}
function onCaptchaOk(t) {
  captchaToken = String(t || '');
  updateState();
  if (!QA_ON) submitAll();
}
window.onCaptchaOk = onCaptchaOk;
window.S = onCaptchaOk;
function onGeeTestSuccess(obj) {
  var r = obj.getValidate() || {};
  gtPayload = {
    lot_number: String(r.lot_number || ''),
    captcha_output: String(r.captcha_output || ''),
    pass_token: String(r.pass_token || ''),
    gen_time: String(r.gen_time || '')
  };
  updateState();
  if (!QA_ON) submitAll();
}
function submitAll() {
  if (submitting) return;
  if (!captchaReady()) { setMsg('请先完成上方的人机验证'); return; }
  if (QA_ON && !String(selectedAnswer || '').trim()) { setMsg('请先回答下方的问题'); return; }
  submitting = true;
  updateState();
  setMsg('⏳ 正在提交验证，请稍候...');
  var body = { userId: UI_USER_ID, nonce: UI_NONCE, initData: (tgWebApp && tgWebApp.initData) || '' };
  if (gtPayload) { for (var k in gtPayload) body[k] = gtPayload[k]; }
  else body.token = captchaToken;
  if (QA_ON) body.answer = String(selectedAnswer || '').trim();

  fetch('/submit_token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  }).then(function(r) { return r.json(); }).then(function(d) {
    if (d && d.success) {
      setMsg('✅ 验证成功！即将返回对话');
      var b = document.getElementById('submit-btn'); b.innerText = '✅ 验证通过';
      setTimeout(function() { try { if (tgWebApp) tgWebApp.close(); window.close(); } catch (e) {} }, 1000);
    } else {
      setMsg('❌ ' + ((d && d.msg) ? d.msg : '验证未通过，请重试'));
      if (d && d.needCaptchaReset === false) {
        // 纯答案错误：人机验证 token 尚未消耗，无需重做滑块，改答案后直接再点提交
        submitting = false;
        updateState();
      } else {
        resetCaptchaOnly();
        setMsg('❌ ' + ((d && d.msg) ? d.msg : '人机验证未通过，请重新完成上方验证'));
      }
    }
  }).catch(function() { resetCaptchaOnly(); setMsg('❌ 网络错误，请重试'); });
}
</script>`;

  const setupScript = `<script nonce="${scriptNonce}">
(function() {
  if (QA_ON) {
    var tEl = document.getElementById('q-title');
    if (tEl) tEl.textContent = QA_PROMPT;
    var optBox = document.getElementById('opt-box');
    var inputEl = document.getElementById('ans-input');
    if (QA_OPTIONS && QA_OPTIONS.length && optBox) {
      var grid = document.createElement('div'); grid.className = 'grid';
      QA_OPTIONS.forEach(function(opt) {
        var b = document.createElement('button');
        b.type = 'button'; b.className = 'opt-btn'; b.textContent = opt;
        b.addEventListener('click', function() {
          var all = grid.querySelectorAll('.opt-btn');
          for (var i = 0; i < all.length; i++) all[i].classList.remove('selected');
          b.classList.add('selected');
          selectedAnswer = opt;
          updateState();
        });
        grid.appendChild(b);
      });
      optBox.appendChild(grid);
    } else if (inputEl) {
      inputEl.style.display = 'block';
      inputEl.addEventListener('input', function() { selectedAnswer = inputEl.value; updateState(); });
    }
  }
  var sb = document.getElementById('submit-btn');
  if (sb) sb.addEventListener('click', submitAll);
  setMsg(QA_ON ? '完成人机验证并作答后，点击底部按钮提交' : '请点击上方按钮完成人机验证');
  updateState();
})();
</script>`;

  let widgetHtml = "";
  let widgetScripts = "";
  if (mode === "geetest") {
    widgetHtml = `<div id="gt-box" class="box"></div>`;
    widgetScripts = `<script nonce="${scriptNonce}" src="https://static.geetest.com/v4/gt4.js"></script>
<script nonce="${scriptNonce}">
initGeetest4({ captchaId: ${jsSafeString(siteKey)}, product: 'float', protocol: 'https://' }, function (c) {
  window.geetestObj = c;
  c.appendTo('#gt-box');
  c.onReady(function () { if (!submitting) setMsg(QA_ON ? '极验已就绪，请完成滑块并作答下方问题' : '请点击按钮完成验证'); });
  c.onSuccess(function () { onGeeTestSuccess(c); });
  c.onError(function () { if (!submitting) setMsg('❌ 极验组件加载失败，请关闭重开页面'); });
});
</script>`;
  } else {
    const script = mode === "recaptcha" ? "https://www.google.com/recaptcha/api.js" : "https://challenges.cloudflare.com/turnstile/v0/api.js";
    const divClass = mode === "recaptcha" ? "g-recaptcha" : "cf-turnstile";
    widgetHtml = `<div class="${divClass}" data-sitekey="${escapeHTML(siteKey)}" data-callback="onCaptchaOk"></div>`;
    widgetScripts = `<script nonce="${scriptNonce}" src="${script}" async defer></script>`;
  }

  const qaHtml = effectivePageQa
    ? `<div class="qa-section"><div class="divider"></div><div id="q-title" class="q-title"></div><div id="opt-box"></div><input id="ans-input" class="ans-input" type="text" style="display:none" autocomplete="off" placeholder="在此输入答案"><div class="tip">选择题点击选项即可；输入题填写答案后点击提交</div></div>`
    : "";

  const html = `<!DOCTYPE html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>安全验证</title>${css}${headScript}</head>
<body><div id="c"><h3>🛡️ 安全验证</h3>
${widgetHtml}
${qaHtml}
<button id="submit-btn" class="submit-btn" type="button" disabled>${effectivePageQa ? "提交验证" : "验证"}</button>
<div id="m">加载中...</div>
</div>
${setupScript}
${widgetScripts}
</body></html>`;

  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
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
    if (!rlPre.allowed) {
      return Response.json({ success: false, msg: "操作太频繁，请 1 分钟后再试", needCaptchaReset: true }, { status: 429 });
    }

    if (!initData || initData.length < 20) throw new Error("Missing initData");
    const parsed = await verifyTelegramInitData(initData, env.BOT_TOKEN, 600);
    const uid = parsed?.userId?.toString();
    if (!uid) throw new Error("Missing uid");
    if (uiUserId && uiUserId !== uid) throw new Error("uid mismatch");

    const rlUid = await checkSubmitRateLimit(req, env, uid);
    if (!rlUid.allowed) {
      return Response.json({ success: false, msg: "操作太频繁，请 1 分钟后再试", needCaptchaReset: true }, { status: 429 });
    }

    const u = await getUser(uid, env);
    if (u.is_blocked && !(await isAuthAdmin(uid, env))) {
      return Response.json({ success: false, msg: "您已被管理员屏蔽", needCaptchaReset: true }, { status: 403 });
    }

    if (u.user_state === "verified") {
      return Response.json({ success: true });
    }

    const vOn = await getBool("enable_verify", env);
    if (vOn) {
      const savedNonce = (u.user_info?.verify_nonce || "").toString();
      const savedTs = Number(u.user_info?.verify_nonce_ts || 0);
      const expired = !savedTs || Date.now() - savedTs > VERIFY_NONCE_TTL_MS;
      if (!nonce || !savedNonce || expired || nonce !== savedNonce) {
        return Response.json({ success: false, msg: "验证链接已过期，请返回 Bot 重新发送 /start", needCaptchaReset: true }, { status: 400 });
      }
    }

    // 问答检查（参考 Guard：同一页面一次提交校验；先查答案不消耗人机验证 pass_token）
    const qaOn = await getBool("enable_qa_verify", env);
    const usePageQa = qaOn && !!u.user_info?.qa_shown_on_page;
    if (usePageQa) {
      const fallbackA = await getCfg("verif_a", env);
      const answerStr = typeof body?.answer === "string" ? body.answer : "";
      if (!checkSessionAnswer(u, answerStr, fallbackA)) {
        return Response.json(
          { success: false, msg: "答案错误，请重新作答后再点击提交", needCaptchaReset: false },
          { status: 400 }
        );
      }
    }

    if (vOn) {
      const { siteKey, secretKey } = await getCaptchaKeys(env, mode);
      if (!secretKey || !siteKey) {
        return Response.json({ success: false, msg: "管理员尚未配置验证码密钥，请联系管理员", needCaptchaReset: true }, { status: 500 });
      }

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
        if (!token || typeof token !== "string") {
          return Response.json({ success: false, msg: "请先完成上方人机验证", needCaptchaReset: true }, { status: 400 });
        }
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
    }

    // 兼容旧缓存页面（打开页面时未带题目）：回退为在 Bot 聊天里继续作答
    if (qaOn && !usePageQa) {
      if (vOn) await updUser(uid, { user_info: { verify_nonce: "", verify_nonce_ts: 0 } }, env);
      await assignQaQuestion(uid, env, { afterCaptcha: true });
      return Response.json({ success: true });
    }

    // 人机验证与问答全部通过：一次性通过，返回 Bot 直接可发消息
    await updUser(uid, {
      user_state: "verified",
      user_info: {
        verify_nonce: "",
        verify_nonce_ts: 0,
        qa_after_captcha: false,
        qa_expected: "",
        qa_options: null,
        qa_shown_on_page: false,
        qa_page_prompt: "",
        qa_page_display_options: null
      }
    }, env);

    if (parsed?.userObj) {
      const patch = {};
      const nm = `${parsed.userObj.first_name || ""} ${parsed.userObj.last_name || ""}`.trim();
      if (nm) patch.name = nm;
      if (parsed.userObj.username) patch.username = parsed.userObj.username.toString();
      if (parsed.authDate) patch.join_date = parsed.authDate;
      if (Object.keys(patch).length) await updUser(uid, { user_info: patch }, env).catch(() => {});
    }

    await api(env.BOT_TOKEN, "sendMessage", {
      chat_id: uid,
      text: "✅ 验证通过！\n请直接发送消息以联系管理员。"
    }).catch(e => console.warn("Send verified notice failed:", e?.message || e));

    return Response.json({ success: true });
  } catch (e) {
    console.warn(`[${modeLabel}] 人机验证未通过:`, e?.message || e);
    const msg = /initData|hash|expired|uid/i.test(e?.message || "")
      ? "身份或会话校验失败，请返回 Bot 重新发送 /start"
      : "人机验证未通过，请重新完成上方人机验证";
    return Response.json({ success: false, msg, needCaptchaReset: true }, { status: 400 });
  }
}

export async function verifyAnswer(id, ans, env) {
  const u = await getUser(id, env);
  const fallback = await getCfg("verif_a", env);
  if (checkSessionAnswer(u, ans, fallback)) {
    await updUser(id, { user_state: "verified", user_info: { qa_after_captcha: false, qa_expected: "", qa_options: null, qa_shown_on_page: false } }, env);
    await api(env.BOT_TOKEN, "sendMessage", { chat_id: id, text: "✅ 验证通过！\n请直接发送消息以联系管理员。" });
  } else {
    await api(env.BOT_TOKEN, "sendMessage", { chat_id: id, text: "❌ 回答错误，请重试。" });
  }
}
