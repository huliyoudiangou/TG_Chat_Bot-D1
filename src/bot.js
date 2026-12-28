import { MSG_TYPES, VERSION, acquireLocalLock } from "./config.js";
import {
  bindAdminGroupSafe,
  checkRateLimit,
  deleteCfg,
  getAdminGroupId,
  getBool,
  getCfg,
  getJsonCfg,
  getUser,
  importQuestionRows,
  clearQuestionBank,
  setCfg,
  sql,
  updUser
} from "./db.js";
import { assignQaQuestion, parseImportPayload, readImportTextFromMessage } from "./qa-bank.js";
import { isAuthAdmin, isPrimaryAdmin } from "./auth.js";
import { api, getPublicBaseUrl, registerCommands } from "./telegram.js";
import { getCaptchaKeys, getCaptchaMeta, normalizeCaptchaMode, verifyAnswer } from "./verify.js";
import { handleEdit, manageBlacklist, relayToTopic } from "./relay.js";
import { handleAdminConfig, handleAdminInput, handleAdminReply, handleCallback } from "./admin.js";
import { buildDoctorKeyboard, collectDiagnostics, formatDoctorHtml, getWebSetupUrl } from "./setup.js";
import { escapeHTML, genNonce, safeParse, safeRegexTest } from "./utils.js";

function parseIdsToSetSafe(str) {
  return (str || "")
    .toString()
    .split(/[,，]/)
    .map(s => s.trim().replace(/^["']|["']$/g, ""))
    .filter(s => /^\d+$/.test(s));
}

export function parseCommand(text) {
  const m = /^\s*\/([A-Za-z0-9_]+)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/.exec(text || "");
  if (!m) return null;
  return { name: m[1].toLowerCase(), mention: m[2] || "", args: (m[3] || "").trim() };
}

function schedule(ctx, promise) {
  const safe = Promise.resolve(promise).catch(e => console.warn("Async task failed:", e?.message || e));
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(safe);
}

export async function handleUpdate(update, env, ctx, requestOrigin = "") {
  const baseUrl = await getPublicBaseUrl(env, requestOrigin).catch(() => (requestOrigin || "").replace(/\/+$/, ""));

  if (update.callback_query) {
    return handleCallback(update.callback_query, env, baseUrl, ctx);
  }

  if (update.edited_message) {
    const msg = update.edited_message;
    if (msg.chat?.type === "private") return handlePrivateEdit(msg, env);
    return null;
  }

  const msg = update.message;
  if (!msg || !msg.chat) return null;

  if (msg.chat.type === "private") return handlePrivate(msg, env, ctx, baseUrl);

  // 群消息：/bind 必须在管理群匹配与 handleAdminReply 之前，且只响应新消息（不响应 edited_message）
  const cmd = parseCommand(msg.text || "");
  if (cmd?.name === "bind") return handleBindCommand(msg, cmd, env);

  // 群内的其他管理命令不要误转发给用户
  if (cmd && ["doctor", "setup", "web", "start", "help", "reset", "import_qa", "clear_qa"].includes(cmd.name)) {
    const gid = await getAdminGroupId(env);
    if (gid && String(msg.chat.id) === gid && cmd.name === "help" && (await isAuthAdmin(msg.from?.id, env))) {
      return api(env.BOT_TOKEN, "sendMessage", {
        chat_id: msg.chat.id,
        text: "群管理命令：\n• /bind 绑定当前群为管理群（仅主管理员）\n• 在用户专属话题内直接回复即可转达给用户\n• 私聊我发送 /start 打开控制面板、/doctor 做系统体检"
      }).catch(() => {});
    }
    return null;
  }

  const gid = await getAdminGroupId(env);
  if (gid && String(msg.chat.id) === gid) return handleAdminReply(msg, env);
  return null;
}

async function handleBindCommand(msg, cmd, env) {
  const chatId = String(msg.chat.id);
  const senderId = msg.from?.id;

  const denyNotice = async reason => {
    if (!acquireLocalLock(`bind-notice:${chatId}:${reason}`, 60_000)) return;
    await api(env.BOT_TOKEN, "sendMessage", { chat_id: msg.chat.id, text: reason }).catch(() => {});
  };

  if (!senderId || msg.from?.is_bot || !(await isPrimaryAdmin(senderId, env))) {
    return denyNotice("🔒 只有主管理员（环境变量 ADMIN_IDS 中的用户）才能绑定管理群。协管和普通成员无法执行此操作。");
  }

  let me;
  try {
    me = await api(env.BOT_TOKEN, "getMe");
  } catch (e) {
    return denyNotice(`❌ 无法验证机器人身份（BOT_TOKEN 可能异常）：${e?.message || e}`);
  }

  if (cmd.mention && me.username && cmd.mention.toLowerCase() !== String(me.username).toLowerCase()) {
    return; // @的是群里的其他机器人，忽略
  }

  const fail = text => api(env.BOT_TOKEN, "sendMessage", { chat_id: msg.chat.id, text }).catch(() => {});

  if (!["group", "supergroup"].includes(msg.chat.type)) {
    return fail("❌ 请在群组内发送绑定命令，而不是私聊。");
  }

  let chat, member;
  try {
    chat = await api(env.BOT_TOKEN, "getChat", { chat_id: chatId });
    member = await api(env.BOT_TOKEN, "getChatMember", { chat_id: chatId, user_id: me.id });
  } catch (e) {
    return fail(`❌ 读取群组信息失败：${e?.message || e}\n请先把机器人拉进群组。`);
  }

  const issues = [];
  if (chat?.type !== "supergroup") issues.push("当前还不是「超级群组」（可在群设置中先开启话题或调整新成员历史可见性使其升级）");
  if (chat?.is_forum !== true) issues.push("群尚未开启「话题 / Topics」功能");
  const isBotAdmin = ["administrator", "creator"].includes(member?.status);
  if (!isBotAdmin) issues.push("机器人还不是群管理员");
  else if (member?.can_manage_topics === false) issues.push("机器人缺少「管理话题 (Manage Topics)」权限");

  if (issues.length) {
    return fail(
      "⚠️ 暂时不能绑定此群，请先完成以下设置后再次发送本命令：\n\n" +
        issues.map((s, i) => `${i + 1}. ${s}`).join("\n") +
        `\n\n然后再发送 /bind@${me.username || "你的机器人"}`
    );
  }

  try {
    const { prev, resetTopics } = await bindAdminGroupSafe(chatId, env);
    const lines = [`✅ <b>已绑定管理群</b>\n群名称：<b>${escapeHTML(chat?.title || chatId)}</b>\n群 ID：<code>${escapeHTML(chatId)}</code>`];
    if (prev && prev !== chatId) {
      lines.push(`\n🔄 已从旧群 <code>${escapeHTML(prev)}</code> 切换到本群：未读/黑名单话题缓存已重置，${resetTopics} 位老用户的会话将在下次发消息时于本群自动新建话题（旧群历史话题不删除）。`);
    } else if (prev === chatId) {
      lines.push("\n当前群原本就是已绑定的管理群，信息已刷新。");
    }
    lines.push("\n现在用户私聊机器人发消息，就会自动在这里创建独立话题。私聊我发送 /start 可打开控制面板。");

    return api(env.BOT_TOKEN, "sendMessage", { chat_id: msg.chat.id, text: lines.join("\n"), parse_mode: "HTML" });
  } catch (e) {
    return fail(`❌ 保存群绑定失败（D1 写入异常）：${e?.message || e}`);
  }
}

async function forceResetUserVerify(userId, env) {
  const exists = await sql(env, "SELECT user_id FROM users WHERE user_id = ?", [userId], "first");
  if (!exists) return false;
  await updUser(userId, {
    user_state: "new",
    user_info: { verify_nonce: "", verify_nonce_ts: 0, qa_after_captcha: false }
  }, env);
  return true;
}

// 用户编辑历史私聊消息时同样执行封禁、验证状态、限流与屏蔽词检查，禁止借编辑绕过风控
async function handlePrivateEdit(msg, env) {
  const id = msg.from?.id?.toString() || msg.chat.id.toString();
  const u = await getUser(id, env);
  if (u.is_blocked && !(await isAuthAdmin(id, env))) return;

  const verifyOn = await getBool("enable_verify", env);
  const bankOn = await getBool("qa_bank_enabled", env);
  if (u.user_state !== "verified" && (verifyOn || bankOn)) return;

  if (!(await isAuthAdmin(id, env))) {
    const rl = await checkRateLimit(id, env);
    if (!rl.allowed) return;
  }

  const editText = msg.text || msg.caption || "";
  if (editText) {
    const kws = await getJsonCfg("block_keywords", env);
    if ((Array.isArray(kws) ? kws : []).some(k => safeRegexTest(k, editText))) return;
  }
  return handleEdit(msg, env);
}

async function handlePrivate(msg, env, ctx, baseUrl) {
  const id = msg.chat.id.toString();
  const text = msg.text || "";
  const cmd = parseCommand(msg.text || msg.caption || "");

  const u0 = await getUser(id, env);
  if (u0.is_blocked && !(await isAuthAdmin(id, env))) {
    if (acquireLocalLock(`blocked_notice:${id}`, 10_000)) {
      await api(env.BOT_TOKEN, "sendMessage", {
        chat_id: id,
        text: "🚫 您已被管理员屏蔽，无法发送消息。如有误判请联系管理员解除。"
      }).catch(() => {});
    }
    return;
  }

  const authAdmin = await isAuthAdmin(id, env);
  if (!authAdmin) {
    const rl = await checkRateLimit(id, env);
    if (!rl.allowed) {
      if (acquireLocalLock(`rlwarn:${id}`, 10_000)) {
        await api(env.BOT_TOKEN, "sendMessage", { chat_id: id, text: "⏳ 请求过于频繁，请稍后再试。" }).catch(() => {});
      }
      return;
    }
  }

  const primaryAdmin = await isPrimaryAdmin(id, env);

  // 主管理员专属运维命令放在状态机之前，避免被当成表单输入消费
  if (primaryAdmin && cmd?.name === "doctor") {
    const report = await collectDiagnostics(env, { baseUrl, repair: false, ctx });
    return api(env.BOT_TOKEN, "sendMessage", {
      chat_id: id,
      text: formatDoctorHtml(report),
      parse_mode: "HTML",
      reply_markup: await buildDoctorKeyboard(env, baseUrl)
    });
  }

  if (primaryAdmin && cmd?.name === "setup") {
    const report = await collectDiagnostics(env, { baseUrl, repair: true, ctx });
    return api(env.BOT_TOKEN, "sendMessage", {
      chat_id: id,
      text: "🔧 <b>已执行初始化 / Webhook 修复</b>\n\n" + formatDoctorHtml(report),
      parse_mode: "HTML",
      reply_markup: await buildDoctorKeyboard(env, baseUrl)
    });
  }

  if (primaryAdmin && cmd?.name === "web") {
    const link = await getWebSetupUrl(env, baseUrl);
    if (!link) return api(env.BOT_TOKEN, "sendMessage", { chat_id: id, text: "❌ 暂时无法确定 Worker 公网地址，请先在面板里完成 Webhook 绑定。" });
    return api(env.BOT_TOKEN, "sendMessage", {
      chat_id: id,
      text: "🔐 你的网页体检专属链接（含访问密钥，请勿转发给他人）：\n" + link,
      reply_markup: { inline_keyboard: [[{ text: "🌐 打开网页体检", url: link }]] }
    });
  }

  if (primaryAdmin && cmd?.name === "reset") {
    const target = (cmd.args || "").split(/\s+/)[0];
    if (!target || !/^\d+$/.test(target)) {
      return api(env.BOT_TOKEN, "sendMessage", {
        chat_id: id,
        text: "用法：/reset <user_id>\n示例：/reset 123456789"
      });
    }
    const resetDone = await forceResetUserVerify(target, env);
    if (!resetDone) {
      return api(env.BOT_TOKEN, "sendMessage", {
        chat_id: id,
        text: `ℹ️ 用户 ${target} 尚未建立会话档案，无需重置；其首次发消息时会正常进入验证流程。`
      });
    }
    api(env.BOT_TOKEN, "sendMessage", {
      chat_id: target,
      text: "⚠️ 管理员要求您重新验证。\n请发送 /start 重新完成验证流程。"
    }).catch(() => {});
    return api(env.BOT_TOKEN, "sendMessage", { chat_id: id, text: `✅ 已重置用户 ${target} 的验证状态。` });
  }

  if (cmd?.name === "start") {
    if (primaryAdmin) {
      await deleteCfg(`admin_state:${id}`, env).catch(() => {});
      schedule(ctx, registerCommands(env));
      return handleAdminConfig(id, null, "menu", null, null, env);
    }
  }

  if (cmd?.name === "help" && authAdmin) {
    const extra = primaryAdmin
      ? "\n• 私聊 /doctor：系统体检与权限检查\n• 私聊 /setup：自动重绑 Webhook 并体检\n• 私聊 /web：获取网页体检专属链接\n• 私聊 /reset &lt;用户ID&gt;：重置用户验证\n• 在话题群发送 /bind@机器人用户名：绑定/换绑管理群\n• 私聊 /import_qa：导入题库 JSON（或回复 .json 文件）\n• 私聊 /clear_qa：清空题库"
      : "";
    return api(env.BOT_TOKEN, "sendMessage", {
      chat_id: id,
      text: "ℹ️ <b>帮助</b>\n• 在用户话题内直接回复即可对话\n• 私聊 /start 打开控制面板\n• 点资料卡 ✏️ 写备注、🚫 屏蔽用户" + extra,
      parse_mode: "HTML"
    });
  }

  if (primaryAdmin && cmd?.name === "import_qa") {
    try {
      const rawText = await readImportTextFromMessage(msg, cmd.args, env);
      const parsed = parseImportPayload(rawText);
      if (parsed.error) {
        return api(env.BOT_TOKEN, "sendMessage", {
          chat_id: id,
          text:
            `❌ ${parsed.error}\n\n支持格式示例：\n` +
            '[{"q":"1+3=?","a":"4"},{"q":"天空是什么颜色？","a":"蓝色"}]\n\n' +
            "选择题格式：\n" +
            '[{"q":"太阳从哪边升起？","options":["东边","西边"],"a":"东边"}]\n\n' +
            "💡 题目多时可整理为 .json 文件发送给我，并在文件说明里写 /import_qa（或回复该文件发送 /import_qa），不受单条消息长度限制。"
        });
      }
      const res = await importQuestionRows(env, parsed.rows);
      return api(env.BOT_TOKEN, "sendMessage", {
        chat_id: id,
        text:
          `✅ 题库导入完成\n新增：${res.added} 道\n重复跳过：${res.duplicates} 道\n格式错误/批内重复跳过：${parsed.invalid || 0} 条\n当前题库总数：${res.total} 道\n\n` +
          `在 /start → 基础 → 📚 问答题库 可开关“随机抽题”。`
      });
    } catch (e) {
      return api(env.BOT_TOKEN, "sendMessage", { chat_id: id, text: `❌ 导入失败：${e?.message || e}` });
    }
  }

  if (primaryAdmin && cmd?.name === "clear_qa") {
    await clearQuestionBank(env);
    return api(env.BOT_TOKEN, "sendMessage", {
      chat_id: id,
      text: "🗑 题库已清空（0 题）。\n题库为空期间若用户触发题库验证，会临时放行并私聊提醒你补充，不会卡死。\n需要恢复可去 /start → 基础 → 问答题库 点击「恢复内置 50 题」。"
    });
  }

  // 管理员免验证
  if (authAdmin && u0.user_state !== "verified") {
    await updUser(id, { user_state: "verified" }, env);
    u0.user_state = "verified";
  }

  // 主管理员输入状态机：/cancel 可统一取消面板输入或群内备注状态，避免把备注提示误当客户消息转发
  if (primaryAdmin) {
    if (text.trim() === "/cancel" || cmd?.name === "cancel") {
      await deleteCfg(`admin_state:${id}`, env);
      return api(env.BOT_TOKEN, "sendMessage", { chat_id: id, text: "已取消当前未完成的操作。" });
    }
    const stateStr = await getCfg(`admin_state:${id}`, env);
    const state = stateStr ? safeParse(stateStr, null) : null;
    if (state?.action === "input") {
      // 未知斜杠命令不当作配置内容写库，防止误写脏配置
      if (!text.startsWith("/") || text === "/cancel") {
        return handleAdminInput(id, msg, state, env);
      }
      await deleteCfg(`admin_state:${id}`, env);
    }
  }

  // 只有两个验证模块：人机验证 (enable_verify) 与 题库验证 (qa_bank_enabled)
  const verifyOn = await getBool("enable_verify", env);
  const bankOn = await getBool("qa_bank_enabled", env);

  if (u0.user_state !== "verified" && (verifyOn || bankOn)) {
    // 直接在聊天内答题仅限：①未开人机验证的纯题库模式；②服务端记录已通过人机验证(qa_after_captcha)的回退会话
    if (bankOn && u0.user_state === "pending_verification" && text && !cmd && (!verifyOn || u0.user_info?.qa_after_captcha === true)) {
      return verifyAnswer(id, text, env);
    }
    return sendStart(id, msg, env, baseUrl);
  }

  if (u0.user_state !== "verified" && !verifyOn && !bankOn) {
    await updUser(id, { user_state: "verified" }, env);
    u0.user_state = "verified";
  }

  if (cmd?.name === "start") {
    return api(env.BOT_TOKEN, "sendMessage", {
      chat_id: id,
      text: u0.topic_id
        ? "✅ <b>会话已连接</b>\n您可以直接发送消息，管理员会收到。"
        : "✅ 已就绪。请直接发送您想咨询的内容，管理员会收到。",
      parse_mode: "HTML"
    });
  }

  return handleVerifiedMsg(msg, u0, env, ctx);
}

async function sendStart(id, msg, env, baseUrl) {
  const u = await getUser(id, env);
  if (u.is_blocked && !(await isAuthAdmin(id, env))) {
    return api(env.BOT_TOKEN, "sendMessage", { chat_id: id, text: "🚫 您已被管理员屏蔽，无法使用本 Bot。" }).catch(() => {});
  }

  let welcomeRaw = await getCfg("welcome_msg", env);
  const name = escapeHTML(msg.from?.first_name || "User");
  let media = null;
  let txt = welcomeRaw;
  try {
    if (typeof welcomeRaw === "string" && welcomeRaw.trim().startsWith("{")) {
      media = safeParse(welcomeRaw, null);
      if (media && media.type && media.file_id) txt = media.caption || "";
      else media = null;
    }
  } catch {
    media = null;
  }
  txt = String(txt || "").replace(/{name}|{user}/g, name);

  if (media) {
    const method = `send${media.type.charAt(0).toUpperCase() + media.type.slice(1)}`;
    await api(env.BOT_TOKEN, method, { chat_id: id, [media.type]: media.file_id, caption: txt, parse_mode: "HTML" }).catch(() =>
      api(env.BOT_TOKEN, "sendMessage", { chat_id: id, text: txt || "欢迎联系管理员" }).catch(() => {})
    );
  } else {
    await sendHtmlWithPlainFallback(env, id, txt);
  }

  const url = normalizePublicBase(baseUrl || (await getPublicBaseUrl(env).catch(() => "")));
  const vOn = await getBool("enable_verify", env);
  const bankOn = await getBool("qa_bank_enabled", env);

  if (vOn) {
    const mode = normalizeCaptchaMode(await getCfg("captcha_mode", env));
    const meta = getCaptchaMeta(mode);
    const { siteKey, secretKey } = await getCaptchaKeys(env, mode);
    if (!siteKey || !secretKey || !url.startsWith("https://")) {
      const reason = !siteKey || !secretKey
        ? `开启了 ${meta.label} 人机验证，但缺少 ${meta.publicLabel} / ${meta.secretLabel}`
        : "Worker 公网 HTTPS 地址不可用，无法加载 Mini App 验证页";
      // 安全兜底：配置缺失时提示重试并告警主管理员，绝不静默把用户标记为已验证
      if (acquireLocalLock("captcha_config_alert", 3_600_000)) {
        for (const adminId of String(env.ADMIN_IDS || "").split(/[,，]/).map(s => s.trim()).filter(Boolean)) {
          api(env.BOT_TOKEN, "sendMessage", {
            chat_id: adminId,
            text: `🚨 <b>验证功能配置异常</b>\n${escapeHTML(reason)}。\n新用户当前无法通过验证，请在私聊面板「基础」中切换验证模式，或补齐密钥后运行 /doctor。`,
            parse_mode: "HTML"
          }).catch(() => {});
        }
      }
      return api(env.BOT_TOKEN, "sendMessage", { chat_id: id, text: "⚠️ 安全验证组件暂时不可用，管理员已收到通知，请稍后再试。" }).catch(() => {});
    }

    const nonce = genNonce(24);
    const now = Date.now();
    await updUser(id, { user_state: "pending_turnstile", user_info: { verify_nonce: nonce, verify_nonce_ts: now, qa_after_captcha: false } }, env);

    return api(env.BOT_TOKEN, "sendMessage", {
      chat_id: id,
      text: bankOn
        ? "🛡️ <b>安全验证</b>\n请点击下方按钮完成人机验证与问答验证（在同一页面一次完成）。"
        : "🛡️ <b>安全验证</b>\n请点击下方按钮完成人机验证以继续。",
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [{ text: "点击进行验证", web_app: { url: `${url}/verify?user_id=${encodeURIComponent(id)}&nonce=${encodeURIComponent(nonce)}` } }]
        ]
      }
    });
  }

  if (bankOn) {
    return assignQaQuestion(id, env, { afterCaptcha: false });
  }

  await updUser(id, { user_state: "verified" }, env);
  return api(env.BOT_TOKEN, "sendMessage", { chat_id: id, text: "✅ 已就绪，请直接发送消息以联系管理员。" });
}

function normalizePublicBase(value) {
  return (value || "").replace(/\/+$/, "");
}

async function sendHtmlWithPlainFallback(env, chatId, text) {
  try {
    return await api(env.BOT_TOKEN, "sendMessage", { chat_id: chatId, text, parse_mode: "HTML" });
  } catch (e) {
    // 管理员的自定义欢迎语含未闭合标签或裸 & 时，降级为纯文本保证能送达
    if (e?.code === 400 && /parse entit|can't find end tag|unsupported start tag|can't parse/i.test(e?.message || "")) {
      return api(env.BOT_TOKEN, "sendMessage", { chat_id: chatId, text });
    }
    throw e;
  }
}

async function handleVerifiedMsg(msg, u, env, ctx) {
  const id = u.user_id;
  if (u.is_blocked && !(await isAuthAdmin(id, env))) return;

  const text = msg.text || msg.caption || "";

  if (text) {
    const kws = await getJsonCfg("block_keywords", env);
    const hit = (Array.isArray(kws) ? kws : []).some(k => safeRegexTest(k, text));
    if (hit) {
      const c = u.block_count + 1;
      const max = parseInt(await getCfg("block_threshold", env), 10) || 5;
      await updUser(id, { block_count: c, is_blocked: c >= max }, env);
      if (c >= max) {
        await manageBlacklist(env, { ...u, block_count: c, is_blocked: true }, msg.from, true);
        return api(env.BOT_TOKEN, "sendMessage", { chat_id: id, text: "❌ 您已被系统自动封禁" });
      }
      return api(env.BOT_TOKEN, "sendMessage", { chat_id: id, text: `⚠️ 含有违禁词，请勿发送 (${c}/${max})` });
    }
  }

  for (const t of MSG_TYPES) {
    if (t.check(msg)) {
      const enabled = t.extra ? await getBool(t.extra(msg), env) : await getBool(t.key, env);
      if (!enabled && !(await isAuthAdmin(id, env))) {
        return api(env.BOT_TOKEN, "sendMessage", { chat_id: id, text: `⚠️ 系统不接收 ${t.name}` });
      }
      break;
    }
  }

  if (text) {
    const rules = await getJsonCfg("keyword_responses", env);
    const match = (Array.isArray(rules) ? rules : []).find(r => r && safeRegexTest(r.keywords, text));
    if (match) await api(env.BOT_TOKEN, "sendMessage", { chat_id: id, text: match.response }).catch(() => {});
  }

  if (await getBool("busy_mode", env)) {
    const now = Date.now();
    if (now - (u.user_info.last_busy_reply || 0) > 300_000) {
      api(env.BOT_TOKEN, "sendMessage", { chat_id: id, text: "🌙 " + (await getCfg("busy_msg", env)) }).catch(() => {});
      await updUser(id, { user_info: { last_busy_reply: now } }, env);
    }
  }

  const gid = await getAdminGroupId(env);
  if (!gid) {
    // 未绑定管理群属于“管理员待完成的配置项”，不是临时故障：不能抛 500 让 Telegram 无限重推。
    // 使用 D1 时间戳做跨 isolate 限频（内存锁在 Cloudflare 多 isolate 下会失效导致同一分钟收到多条提示）。
    const now = Date.now();
    if (now - Number(u.user_info.last_nogroup_notice || 0) > 30 * 60_000) {
      await updUser(id, { user_info: { last_nogroup_notice: now } }, env).catch(() => {});
      await api(env.BOT_TOKEN, "sendMessage", {
        chat_id: id,
        text: "⚠️ 客服尚未完成管理群绑定，本条消息暂时无法送达（不会重复重试）。请提醒部署者将 Bot 拉入目标话题群并由主管理员发送 /bind 完成绑定后，再重新发送消息。"
      }).catch(() => {});
    }

    const lastAdminAlert = Number(await getCfg("last_nogroup_admin_alert_ts", env).catch(() => 0)) || 0;
    if (now - lastAdminAlert > 60 * 60_000) {
      await setCfg("last_nogroup_admin_alert_ts", String(now), env).catch(() => {});
      const primaryIds = parseIdsToSetSafe(env.ADMIN_IDS);
      for (const adminId of primaryIds) {
        api(env.BOT_TOKEN, "sendMessage", {
          chat_id: adminId,
          text: `⚠️ 尚未绑定管理群，有用户（ID: ${id}）发消息暂未能转发。\n请把 Bot 拉进开启话题的超级群并设为管理员，在群里发送 /bind@机器人用户名（须由 ADMIN_IDS 中的主管理员发送）。`
        }).catch(() => {});
      }
    }
    return; // 正常返回 200 OK，停止 Telegram 重推积压
  }

  return relayToTopic(msg, u, env, ctx);
}

export { VERSION };
