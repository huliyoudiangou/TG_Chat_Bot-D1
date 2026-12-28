import { VERSION } from "./config.js";
import { ensureDatabase, getAdminGroupId, getBool, getCfg, setCfg, sql } from "./db.js";
import { api, getPublicBaseUrl, getWebhookSecret, registerCommands, setTelegramWebhook } from "./telegram.js";
import { getCaptchaKeys, getCaptchaMeta, normalizeCaptchaMode } from "./verify.js";
import {
  escapeHTML,
  htmlResponse,
  hmacSha256Bytes,
  jsonResponse,
  normalizeBaseUrl,
  parseIdsToSet,
  randomHex,
  strToBytes,
  timingSafeEqualHex,
  bytesToHex
} from "./utils.js";

export async function getSetupCsrfToken(env, bucketOffset = 0) {
  const keyMaterial = (await getWebhookSecret(env)) || "unconfigured-bot-token";
  const bucket = Math.floor(Date.now() / 3_600_000) + bucketOffset;
  const mac = await hmacSha256Bytes(strToBytes(keyMaterial), strToBytes(`tg-setup-csrf:${bucket}`));
  return bytesToHex(mac);
}

async function isValidCsrf(env, csrf) {
  if (!csrf || typeof csrf !== "string") return false;
  const a = await getSetupCsrfToken(env, 0);
  const b = await getSetupCsrfToken(env, -1);
  return timingSafeEqualHex(a, csrf) || timingSafeEqualHex(b, csrf);
}

export async function getOrCreateWebSetupKey(env) {
  const row = await sql(env, "SELECT value FROM config WHERE key='web_setup_key'", [], "first");
  if (row?.value) return String(row.value);
  const candidate = randomHex(24);
  await sql(env, "INSERT OR IGNORE INTO config (key, value) VALUES ('web_setup_key', ?)", [candidate]);
  const saved = await sql(env, "SELECT value FROM config WHERE key='web_setup_key'", [], "first");
  return String(saved?.value || candidate);
}

export async function getWebSetupUrl(env, baseUrl) {
  const clean = normalizeBaseUrl(baseUrl || env.WORKER_URL || "");
  if (!clean) return "";
  const key = await getOrCreateWebSetupKey(env);
  return `${clean}/setup?key=${encodeURIComponent(key)}`;
}

async function authorizeWebAction(req, env, body) {
  const url = new URL(req.url);
  if (env.SETUP_TOKEN) {
    const supplied = body?.setupToken || req.headers.get("X-Setup-Token") || url.searchParams.get("setupToken");
    if (String(supplied || "") !== String(env.SETUP_TOKEN)) return { allowed: false, status: 403, error: "初始化口令不正确（已配置 SETUP_TOKEN）" };
    return { allowed: true };
  }

  const initialized = (await getCfg("setup_initialized", env).catch(() => "")) === "true";
  const suppliedKey = body?.key || url.searchParams.get("key") || req.headers.get("X-Setup-Key");
  if (suppliedKey) {
    const realKey = await getOrCreateWebSetupKey(env);
    if (timingSafeEqualHex(String(suppliedKey), realKey)) return { allowed: true, adminLink: true };
    return { allowed: false, status: 403, error: "专属链接 key 无效" };
  }

  // 未初始化完成时允许匿名执行“初始化到当前 Worker 自身”（不含任意外部 URL 劫持）；
  // 一旦初始化完成，只读详情与后续修改都需要主管理员私聊下发的专属链接。
  if (!initialized) return { allowed: true, anonymousPreInit: true };
  return { allowed: false, status: 401, error: "为保护配置详情，本实例已完成初始化。请私聊主管理员机器人发送 /web 获取专属管理链接（或在私聊直接发送 /doctor）。", locked: true };
}

export async function runHealth(env) {
  const checks = {
    d1Bound: !!env.TG_BOT_DB,
    botTokenSet: !!env.BOT_TOKEN,
    adminIdsSet: parseIdsToSet(env.ADMIN_IDS || "").size > 0
  };
  let dbReady = false;
  let adminGroupReady = !!(env.ADMIN_GROUP_ID && String(env.ADMIN_GROUP_ID).trim());
  if (env.TG_BOT_DB) {
    try {
      const t = await sql(env, "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('config','users')", [], "all");
      dbReady = (t?.results?.length || 0) === 2;
      if (dbReady && !adminGroupReady) {
        const row = await sql(env, "SELECT value FROM config WHERE key='admin_group_id'", [], "first");
        adminGroupReady = !!(row?.value && String(row.value).trim());
      }
    } catch {}
  }
  const ok = checks.d1Bound && dbReady && checks.botTokenSet && checks.adminIdsSet;
  return {
    ok,
    status: ok ? "ready" : "needs_setup",
    version: VERSION,
    checks: { ...checks, dbReady, adminGroupBound: adminGroupReady }
  };
}

async function inspectGroup(env, gid, me) {
  const chat = await api(env.BOT_TOKEN, "getChat", { chat_id: gid });
  const member = await api(env.BOT_TOKEN, "getChatMember", { chat_id: gid, user_id: me.id });
  const status = member?.status || "unknown";
  const isAdmin = ["administrator", "creator"].includes(status);
  const isForum = chat?.is_forum === true;
  const isSupergroup = chat?.type === "supergroup";
  const missingPerms = [];
  if (member?.can_manage_topics === false) missingPerms.push("管理话题 (can_manage_topics)");
  if (member?.can_pin_messages === false) missingPerms.push("置顶消息 (can_pin_messages)");
  if (member?.can_delete_messages === false) missingPerms.push("删除消息 (can_delete_messages)");
  const ok = isSupergroup && isForum && isAdmin && missingPerms.length === 0;

  const problems = [];
  if (!isSupergroup) problems.push(`当前类型为 ${chat?.type || "未知"}，请升级为超级群组`);
  if (!isForum) problems.push("未开启话题 (Forum) 功能");
  if (!isAdmin) problems.push(`机器人权限为 ${status}，请设为群管理员`);
  if (missingPerms.length) problems.push(`缺少权限：${missingPerms.join("、")}`);

  return {
    ok,
    detail: `群「${chat?.title || gid}」(${gid})` + (ok ? "：超级群、话题、机器人权限均正常" : "：" + problems.join("；")),
    hint: ok ? "" : "请检查群组是否开启话题、是否为超级群，并将机器人设为拥有管理话题/置顶/删消息权限的管理员。"
  };
}

// 统一体检逻辑：repair=true 时主动重绑 Webhook 与命令菜单；repair=false 只读检查
export async function collectDiagnostics(env, { baseUrl = "", repair = false, ctx = null } = {}) {
  const checks = [];
  const add = (key, label, ok, detail, hint = "", required = true) => {
    checks.push({ key, label, ok: !!ok, required: !!required, detail: detail || "", hint: hint || "" });
  };

  if (!env.TG_BOT_DB) {
    add("db", "D1 数据库绑定", false, "未检测到 TG_BOT_DB 绑定", "检查 wrangler.json 的 d1_databases 或部署页资源绑定。");
  } else {
    try {
      await ensureDatabase(env, ctx);
      await sql(env, "SELECT COUNT(*) AS c FROM users", [], "first");
      add("db", "D1 数据库", true, "绑定 TG_BOT_DB 正常，表结构与运行时 schema 已就绪");
    } catch (e) {
      add("db", "D1 数据库", false, `数据库检查失败：${e?.message || e}`, "确认数据库绑定名是 TG_BOT_DB，或先执行 npm run db:migrations:apply。");
    }
  }

  const adminIds = [...parseIdsToSet(env.ADMIN_IDS || "")];
  const badIds = adminIds.filter(id => !/^\d+$/.test(id));
  if (!adminIds.length) {
    add("admins", "主管理员 ADMIN_IDS", false, "未设置 ADMIN_IDS", "在部署 Secrets 中设置你自己的 Telegram 数字 ID（多个用英文逗号分隔）。");
  } else if (badIds.length) {
    add("admins", "主管理员 ADMIN_IDS", false, `包含非数字 ID：${badIds.join(", ")}`, "请只填写数字 Telegram 用户 ID。");
  } else {
    add("admins", "主管理员 ADMIN_IDS", true, `已配置 ${adminIds.length} 位主管理员`);
  }

  let me = null;
  if (!env.BOT_TOKEN) {
    add("token", "机器人 BOT_TOKEN", false, "未设置 BOT_TOKEN", "请从 @BotFather 获取 Token 并配置到 Secrets。");
  } else {
    try {
      me = await api(env.BOT_TOKEN, "getMe");
      add("token", "机器人 BOT_TOKEN", true, `连接正常：@${me.username || me.id}`);
    } catch (e) {
      add("token", "机器人 BOT_TOKEN", false, `Token 校验失败：${e?.message || e}`, "检查 Token 是否完整、是否已在 BotFather 重置。");
    }
  }

  const gid = await getAdminGroupId(env).catch(() => env.ADMIN_GROUP_ID || "");
  if (!gid) {
    add(
      "group",
      "管理群组",
      true,
      "尚未固定群 ID（可直接去群里绑定，无需手填 -100 群 ID）",
      "把机器人拉进开启话题的超级群并设为管理员，在群里发送 /bind@机器人用户名 即可。",
      false
    );
  } else if (!me) {
    add("group", "管理群组", false, `已配置群 ID ${gid}，但因 BOT_TOKEN 异常无法检查权限`);
  } else {
    try {
      const g = await inspectGroup(env, gid, me);
      add("group", "管理群组", g.ok, g.detail, g.hint, true);
    } catch (e) {
      add("group", "管理群组", false, `无法访问群 ${gid}：${e?.message || e}`, "确认机器人已被拉入该群，且 ADMIN_GROUP_ID 数字正确（-100 开头）。");
    }
  }

  try {
    const captchaOn = await getBool("enable_verify", env);
    const mode = normalizeCaptchaMode(await getCfg("captcha_mode", env));
    const meta = getCaptchaMeta(mode);
    const bankOn = await getBool("qa_bank_enabled", env);
    if (captchaOn) {
      const { siteKey, secretKey } = await getCaptchaKeys(env, mode);
      if (siteKey && secretKey) {
        add("captcha", "人机验证配置", true, `${meta.label} 密钥已配置（题库验证${bankOn ? "同时开启" : "已关闭"}）`, "", false);
      } else {
        add("captcha", "人机验证配置", false, `已开启 ${meta.label}，但缺少 ${meta.publicLabel} / ${meta.secretLabel}`, "可在私聊 /start → 基础 → 人机验证密钥 直接在 Bot 内填写，或补齐 Secrets 后点面板关闭验证码。", true);
      }
    } else {
      add("captcha", "人机验证配置", true, `第三方验证码未开启（题库验证${bankOn ? "已开启" : "已关闭"}）`, "", false);
    }
  } catch (e) {
    add("captcha", "人机验证配置", false, `读取验证配置失败：${e?.message || e}`, "", false);
  }

  const cleanBase = normalizeBaseUrl(baseUrl || env.WORKER_URL || "");
  if (me && env.TG_BOT_DB) {
    if (repair && cleanBase) {
      try {
        const r = await setTelegramWebhook(env, cleanBase);
        await setCfg("setup_initialized", "true", env).catch(() => {});
        add("webhook", "Telegram Webhook", true, `已自动绑定到 ${r.webhookUrl}（已启用 secret_token 请求头校验）`);
      } catch (e) {
        add("webhook", "Telegram Webhook", false, `setWebhook 失败：${e?.message || e}`, "确认公网地址是 HTTPS 且 Worker 可访问，或手动配置 WORKER_URL。");
      }
      try {
        await registerCommands(env, { force: true });
        add("commands", "Bot 命令菜单", true, "已注册主管理员命令菜单", "", false);
      } catch (e) {
        add("commands", "Bot 命令菜单", false, `菜单注册失败：${e?.message || e}`, "不影响消息转发，可稍后在面板重试。", false);
      }
    } else {
      try {
        const info = await api(env.BOT_TOKEN, "getWebhookInfo");
        const expected = cleanBase ? `${cleanBase}/webhook` : "";
        const urlOk = expected ? info?.url === expected : !!info?.url;
        const pending = Number(info?.pending_update_count || 0);
        const lastErr = info?.last_error_message || "";
        const lastErrDateMs = Number(info?.last_error_date || 0) * 1000;
        const recentError = !!lastErr && (!lastErrDateMs || Date.now() - lastErrDateMs < 15 * 60_000);
        // 不仅检查 URL：有积压且近期报错时明确标为未通过，避免误显示“核心状态正常”
        const healthy = urlOk && !(lastErr && (recentError || pending > 0));
        const extra = [];
        if (pending) extra.push(`积压更新 ${pending} 条`);
        if (lastErr) extra.push(`最近错误：${lastErr}`);
        const hint = !urlOk
          ? "地址与当前 Worker 不一致（或未绑定）。请点下方「修复 Webhook」按钮。"
          : healthy
            ? ""
            : "地址已绑定但存在投递报错/积压：可先点「修复 Webhook」重绑，Telegram 会自动重推积压；若确认旧消息不需要，再点「清空积压重推」。";
        add("webhook", "Telegram Webhook", healthy, `当前地址：${info?.url || "（未设置）"}${extra.length ? "；" + extra.join("；") : ""}`, hint, true);
        add(
          "secret_note",
          "Webhook 密钥说明",
          true,
          healthy ? "请求头 secret_token 已强制校验；当前无异常投递错误记录" : "请求头 secret_token 已开启；修复代码或重绑后，Telegram 会自动重试积压更新",
          "",
          false
        );
      } catch (e) {
        add("webhook", "Telegram Webhook", false, `getWebhookInfo 失败：${e?.message || e}`);
      }
    }
  }

  const ok = checks.filter(c => c.required).every(c => c.ok);
  return {
    ok,
    version: VERSION,
    repair: !!repair,
    checks,
    bot: me && me.username ? { id: me.id, username: me.username } : null,
    baseUrl: cleanBase,
    adminGroupBound: !!gid
  };
}

export async function handleSetupApi(req, env, ctx) {
  const url = new URL(req.url);
  if (req.method !== "POST") return jsonResponse({ ok: false, error: "Method Not Allowed" }, 405);
  await ensureDatabase(env, ctx).catch(() => {});

  // 防跨站提交：浏览器跨源请求会带 Origin；服务端仅使用请求自身的 origin 或显式 WORKER_URL，绝不接受 body 传入 URL
  const originHeader = req.headers.get("Origin");
  if (originHeader && normalizeBaseUrl(originHeader) !== url.origin) {
    return jsonResponse({ ok: false, error: "拒绝跨站请求" }, 403);
  }

  let body;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ ok: false, error: "请求体必须是 JSON" }, 400);
  }

  const authz = await authorizeWebAction(req, env, body);
  if (!authz.allowed) return jsonResponse({ ok: false, error: authz.error, locked: !!authz.locked }, authz.status);

  if (!(await isValidCsrf(env, body?.csrf))) {
    return jsonResponse({ ok: false, error: "页面凭证已过期，请刷新页面后重试" }, 403);
  }

  // 轻量 IP 限流（每小时最多 20 次）
  const ip = (req.headers.get("CF-Connecting-IP") || "0.0.0.0").split(",")[0].trim();
  const hour = Math.floor(Date.now() / 3_600_000);
  const rateKey = `setup:${ip}:${hour}`;
  try {
    const row = await sql(
      env,
      `INSERT INTO ratelimits (key, ts, count) VALUES (?, ?, 1)
       ON CONFLICT(key) DO UPDATE SET count = ratelimits.count + 1, ts = excluded.ts
       RETURNING count`,
      [rateKey, Date.now()],
      "first"
    );
    if (Number(row?.count || 0) > 20) return jsonResponse({ ok: false, error: "操作过于频繁，请稍后再试" }, 429);
  } catch {}

  const baseUrl = normalizeBaseUrl(env.WORKER_URL || url.origin);
  const report = await collectDiagnostics(env, { baseUrl, repair: true, ctx });
  return jsonResponse(report, report.ok ? 200 : 207);
}

function pageShell(title, bodyHtml, scriptJs, nonce) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHTML(title)}</title>
<style nonce="${nonce}">
:root{color-scheme:light}*{box-sizing:border-box}body{margin:0;background:#f4f6fb;color:#1f2937;font-family:system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;line-height:1.6}
.wrap{max-width:820px;margin:40px auto;padding:0 18px}.card{background:#fff;border-radius:16px;padding:26px;box-shadow:0 8px 30px rgba(15,23,42,.06);margin-bottom:18px}
h1{font-size:24px;margin:0 0 8px}h2{font-size:18px;margin:0 0 12px}.muted{color:#6b7280;font-size:14px}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;border:0;border-radius:10px;padding:11px 20px;font-size:15px;font-weight:600;cursor:pointer;text-decoration:none;background:#2563eb;color:#fff;margin:6px 8px 6px 0}
.btn:hover{background:#1d4ed8}.btn.secondary{background:#eef2ff;color:#1e40af}.btn.secondary:hover{background:#e0e7ff}.btn:disabled{opacity:.55;cursor:wait}
.item{display:flex;gap:12px;padding:12px 0;border-top:1px solid #f0f2f5;align-items:flex-start}.icon{font-size:20px;line-height:1.4;flex-shrink:0}.item b{display:block}.item .hint{color:#b45309;font-size:13px;margin-top:4px}.item .detail{color:#4b5563;font-size:14px;word-break:break-word}
.badge{display:inline-block;border-radius:999px;padding:3px 11px;font-size:13px;font-weight:600}.ok{background:#dcfce7;color:#166534}.bad{background:#fee2e2;color:#991b1b}.warn{background:#fef3c7;color:#92400e}
code{background:#f3f4f6;border-radius:5px;padding:2px 6px;font-size:13px}input{border:1px solid #d1d5db;border-radius:8px;padding:9px 11px;font-size:14px;width:min(320px,100%)}
#summary{margin-top:16px}#botLink{display:none}.err{color:#b91c1c;margin-top:12px}
</style></head><body><div class="wrap">${bodyHtml}</div>
<script nonce="${nonce}">${scriptJs}</script></body></html>`;
}

const renderReportJs = `
function renderReport(report) {
  var box = document.getElementById('results');
  box.innerHTML = '';
  var summary = document.getElementById('summary');
  summary.innerHTML = '';
  var badge = document.createElement('span');
  badge.className = 'badge ' + (report.ok ? 'ok' : 'bad');
  badge.textContent = report.ok ? '✅ 全部核心检查通过' : '⚠️ 部分项目需要处理（可看下方提示）';
  summary.appendChild(badge);
  (report.checks || []).forEach(function(c) {
    var row = document.createElement('div'); row.className = 'item';
    var icon = document.createElement('div'); icon.className = 'icon';
    icon.textContent = c.ok ? '✅' : (c.required ? '❌' : '⚠️');
    var main = document.createElement('div');
    var b = document.createElement('b'); b.textContent = c.label; main.appendChild(b);
    var d = document.createElement('div'); d.className = 'detail'; d.textContent = c.detail; main.appendChild(d);
    if (c.hint && (!c.ok || c.key === 'group')) { var h = document.createElement('div'); h.className = 'hint'; h.textContent = '💡 ' + c.hint; main.appendChild(h); }
    row.appendChild(icon); row.appendChild(main); box.appendChild(row);
  });
  var link = document.getElementById('botLink');
  if (report.bot && report.bot.username && /^[A-Za-z0-9_]+$/.test(report.bot.username)) {
    link.href = 'https://t.me/' + report.bot.username;
    link.textContent = '🤖 打开 @' + report.bot.username + ' 发送 /start';
    link.style.display = 'inline-flex';
    document.getElementById('nextHint').textContent = report.adminGroupBound ? '最后一步：点上方按钮私聊机器人发送 /start 打开控制面板。' : '最后一步：点上方按钮私聊机器人发送 /start；如果还没绑定管理群，再把机器人拉进话题群发送 /bind@' + report.bot.username + '。';
  }
}`;

export async function renderSetupPage(req, env) {
  const nonce = randomHex(16);
  const csrf = await getSetupCsrfToken(env);
  const hasSetupToken = !!env.SETUP_TOKEN;
  const body = `
<div class="card">
  <h1>🚀 TG Chat Bot · 初始化与体检</h1>
  <p class="muted">版本 v${VERSION} · 点击下方按钮会自动：检查 D1 与管理员配置 → 绑定 Telegram Webhook（含密钥校验）→ 检查管理群权限。</p>
  <div id="summary"><span class="badge warn">尚未执行本次检查</span></div>
  <div style="margin-top:14px">
    ${hasSetupToken ? `<p class="muted">此实例配置了初始化口令 SETUP_TOKEN，请输入：</p><input id="setupToken" type="password" autocomplete="off" placeholder="SETUP_TOKEN">` : ""}
    <button id="runBtn" class="btn">一键初始化 / 修复</button>
    <button id="readBtn" class="btn secondary">只读体检（不改 Webhook）</button>
    <a id="botLink" class="btn" href="#" target="_blank" rel="noopener">打开 Telegram 机器人</a>
  </div>
  <div id="err" class="err"></div>
  <p id="nextHint" class="muted"></p>
</div>
<div class="card"><h2>检查详情</h2><div id="results"><p class="muted">点击上方按钮后显示逐项结果。初始部署通常只需点一次「一键初始化 / 修复」。</p></div></div>
<div class="card"><h2>还没绑定管理群？</h2><p class="muted">无需再查 <code>-100</code> 群 ID：把机器人拉进已开启「话题」的超级群并设为管理员，然后在群里发送 <code>/bind@你的机器人用户名</code> 即可自动绑定。换群时会自动重置未读/黑名单话题缓存。</p><p class="muted"><b>提示：</b>首次初始化完成后，网页会进入保护模式。之后如需打开网页体检，请私聊机器人发送 <code>/web</code> 获取你的专属管理链接（不要分享给他人）。</p></div>`;

  const script = `
const CSRF = ${JSON.stringify(csrf)};
const ACCESS_KEY = new URLSearchParams(location.search).get('key') || '';
${renderReportJs}
async function callApi(repair) {
  const btn1 = document.getElementById('runBtn'), btn2 = document.getElementById('readBtn');
  btn1.disabled = btn2.disabled = true;
  document.getElementById('err').textContent = '';
  try {
    const setupToken = document.getElementById('setupToken') ? document.getElementById('setupToken').value : undefined;
    const r = await fetch(repair ? '/api/setup' : '/api/doctor', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ csrf: CSRF, setupToken, key: ACCESS_KEY || undefined })
    });
    const data = await r.json();
    if (data.checks) renderReport(data);
    else document.getElementById('err').textContent = data.error || '操作失败';
  } catch (e) { document.getElementById('err').textContent = '网络错误：' + e.message; }
  finally { btn1.disabled = btn2.disabled = false; }
}
document.getElementById('runBtn').addEventListener('click', () => callApi(true));
document.getElementById('readBtn').addEventListener('click', () => callApi(false));
if (ACCESS_KEY) callApi(false);
`;

  return htmlResponse(pageShell("初始化与体检 - TG Chat Bot", body, script, nonce), 200, nonce);
}

export async function handleReadonlyDoctorApi(req, env, ctx) {
  const url = new URL(req.url);
  if (req.method !== "POST") return jsonResponse({ ok: false, error: "Method Not Allowed" }, 405);
  await ensureDatabase(env, ctx).catch(() => {});
  const originHeader = req.headers.get("Origin");
  if (originHeader && normalizeBaseUrl(originHeader) !== url.origin) {
    return jsonResponse({ ok: false, error: "拒绝跨站请求" }, 403);
  }
  let body;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ ok: false, error: "请求体必须是 JSON" }, 400);
  }
  const authz = await authorizeWebAction(req, env, body);
  if (!authz.allowed) return jsonResponse({ ok: false, error: authz.error, locked: !!authz.locked }, authz.status);
  if (!(await isValidCsrf(env, body?.csrf))) {
    return jsonResponse({ ok: false, error: "页面凭证已过期，请刷新页面" }, 403);
  }
  const baseUrl = await getPublicBaseUrl(env, url.origin);
  const report = await collectDiagnostics(env, { baseUrl, repair: false, ctx });
  return jsonResponse(report, 200);
}

export function renderLandingPage() {
  const nonce = randomHex(16);
  const body = `
<div class="card">
  <h1>🤖 TG Chat Bot Worker</h1>
  <p class="muted">基于 Cloudflare Workers + D1 的 Telegram 双向客服机器人 · v${VERSION}</p>
  <div style="margin-top:16px">
    <a class="btn" href="/setup">进入初始化 / 体检页面</a>
    <a class="btn secondary" href="/healthz" target="_blank" rel="noopener">查看健康检查 JSON</a>
  </div>
</div>
<div class="card"><h2>快速上手</h2>
<p class="muted">1. 点击上方「进入初始化 / 体检页面」完成 Webhook 自动绑定。<br>2. 打开机器人私聊发送 <code>/start</code> 进入控制面板。<br>3. 可选：把机器人拉进话题超级群并设为管理员，在群里发送 <code>/bind@机器人用户名</code> 自动绑定群。</p>
</div>`;
  return htmlResponse(pageShell("TG Chat Bot Worker", body, "", nonce), 200, nonce);
}

export function formatDoctorHtml(report) {
  const lines = [`<b>🩺 系统体检报告</b>  <code>v${report.version}</code>`, ""];
  for (const c of report.checks) {
    lines.push(`${c.ok ? "✅" : c.required ? "❌" : "⚠️"} <b>${escapeHTML(c.label)}</b>`);
    lines.push(escapeHTML(c.detail));
    if (c.hint && (!c.ok || c.key === "group")) lines.push(`💡 ${escapeHTML(c.hint)}`);
  }
  lines.push("", report.ok ? "🎉 核心状态正常。" : "⚠️ 存在未通过的核心检查项，可点击下方按钮自动修复 Webhook。");
  return lines.join("\n");
}

export async function clearWebhookBacklog(env, baseUrl = "") {
  const cleanBase = normalizeBaseUrl(baseUrl || env.WORKER_URL || "");
  if (!cleanBase) throw new Error("无法确定 Worker 公网地址，无法重绑 Webhook");
  // 先 drop_pending_updates 删除 Telegram 服务端未送达的积压，再重新 setWebhook（重绑会自动清空积压计数）
  await api(env.BOT_TOKEN, "deleteWebhook", { drop_pending_updates: true });
  const r = await setTelegramWebhook(env, cleanBase);
  return { url: r.webhookUrl, info: r.info };
}

export async function buildDoctorKeyboard(env, baseUrl = "") {
  const webUrl = await getWebSetupUrl(env, baseUrl).catch(() => "");
  return {
    inline_keyboard: [
      // 短文案避免手机端两个按钮并排时文字被截断
      [{ text: "🔧 修复 Webhook", callback_data: "config:repair_webhook" }, { text: "🔄 重新体检", callback_data: "config:doctor" }],
      [{ text: "🧹 清空积压重推", callback_data: "config:clear_pending" }],
      ...(webUrl ? [[{ text: "🌐 网页版体检", url: webUrl }]] : [])
    ]
  };
}
