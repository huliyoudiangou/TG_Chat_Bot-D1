import {
  deleteCfg,
  getAdminGroupId,
  getBool,
  getCfg,
  getJsonCfg,
  getPreviewQuestions,
  getQuestionBankCount,
  seedBuiltinQaManual,
  clearQuestionBank,
  getUser,
  setCfg,
  sql,
  updUser
} from "./db.js";
import { isAuthAdmin, isPrimaryAdmin } from "./auth.js";
import { api, getPublicBaseUrl } from "./telegram.js";
import { manageBlacklist } from "./relay.js";
import { allCaptchaConfigKeys, getCaptchaKeys, getCaptchaMeta, normalizeCaptchaMode } from "./verify.js";
import { buildDoctorKeyboard, clearWebhookBacklog, collectDiagnostics, formatDoctorHtml, getWebSetupUrl } from "./setup.js";
import { escapeHTML, getBtns, getUMeta, maskSecret, safeParse } from "./utils.js";

export async function handleCallback(cb, env, baseUrl = "", ctx = null) {
  const { data, message: msg, from } = cb || {};
  if (!from) return;
  const [act, p1, p2] = (data || "").split(":");
  const cid = msg?.chat?.id ?? from.id;
  const answer = (text = "", show_alert = false) =>
    api(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, text, show_alert }).catch(() => {});

  try {
    if (act === "inbox" && p1 === "del") {
      const gid = await getAdminGroupId(env);
      if (!(await isAuthAdmin(from.id, env)) || (gid && cid.toString() !== gid)) {
        return await answer("无权操作", true);
      }
      if (msg?.message_id) await api(env.BOT_TOKEN, "deleteMessage", { chat_id: cid, message_id: msg.message_id }).catch(() => {});
      if (p2) await updUser(p2, { user_info: { last_notify: 0 } }, env).catch(() => {});
      return await answer("已处理");
    }

    if (act === "note" && p1 === "set") {
      if (!(await isAuthAdmin(from.id, env))) return await answer("只有管理员可以写备注", true);
      await setCfg(`admin_state:${from.id}`, JSON.stringify({ action: "input_note", target: p2 }), env);
      await api(env.BOT_TOKEN, "sendMessage", {
        chat_id: cid,
        ...(msg?.message_thread_id ? { message_thread_id: msg.message_thread_id } : {}),
        text: "⌨️ 请回复备注内容（发送 /clear 清除，/cancel 取消）:"
      });
      return await answer();
    }

    if (act === "config") {
      if (!(await isPrimaryAdmin(from.id, env))) return await answer("仅主管理员可修改配置", true);
      const [, t, k, v] = (data || "").split(":");
      const realBase = baseUrl || (await getPublicBaseUrl(env).catch(() => ""));

      if (t === "doctor" || t === "repair_webhook") {
        await answer(t === "doctor" ? "正在体检..." : "正在修复...");
        const report = await collectDiagnostics(env, { baseUrl: realBase, repair: t === "repair_webhook", ctx });
        const text = formatDoctorHtml(report);
        const markup = await buildDoctorKeyboard(env, realBase);
        try {
          return await api(env.BOT_TOKEN, msg?.message_id ? "editMessageText" : "sendMessage", {
            chat_id: cid,
            ...(msg?.message_id ? { message_id: msg.message_id } : {}),
            text,
            parse_mode: "HTML",
            reply_markup: markup
          });
        } catch {
          return api(env.BOT_TOKEN, "sendMessage", { chat_id: cid, text, parse_mode: "HTML", reply_markup: markup });
        }
      }

      if (t === "clear_pending") {
        await answer("正在清空积压并重绑...");
        try {
          const r = await clearWebhookBacklog(env, realBase);
          const info = r.info || {};
          const report = await collectDiagnostics(env, { baseUrl: realBase, repair: false, ctx });
          const text =
            `🧹 <b>已清空 Webhook 积压更新并重绑完成</b>\n` +
            `• 当前积压条数：${Number(info.pending_update_count || 0)}\n` +
            `• Webhook 地址：${escapeHTML(info.url || r.url)}\n\n` +
            `<i>注：此前卡在 Telegram 队列里的旧更新已被按你的确认丢弃，新消息将从现在开始正常接收。</i>\n\n` +
            formatDoctorHtml(report);
          const markup = await buildDoctorKeyboard(env, realBase);
          return await api(env.BOT_TOKEN, msg?.message_id ? "editMessageText" : "sendMessage", {
            chat_id: cid,
            ...(msg?.message_id ? { message_id: msg.message_id } : {}),
            text,
            parse_mode: "HTML",
            reply_markup: markup
          });
        } catch (e) {
          return api(env.BOT_TOKEN, "sendMessage", { chat_id: cid, text: "❌ 清空积压失败：" + (e?.message || e) });
        }
      }

      if (t === "web_link") {
        const link = await getWebSetupUrl(env, realBase);
        await answer(link ? "专属链接已私发给你" : "请先配置公网地址", !link);
        if (link) {
          await api(env.BOT_TOKEN, "sendMessage", {
            chat_id: from.id,
            text: "🔐 你的网页体检专属链接（含密钥，请勿转发给他人）：\n" + link,
            reply_markup: { inline_keyboard: [[{ text: "🌐 打开网页体检", url: link }]] }
          });
        }
        return;
      }

      await answer();
      return handleAdminConfig(cid, msg?.message_id || null, t, k, v, env);
    }

    if (["block", "unblock"].includes(act)) {
      const gid = await getAdminGroupId(env);
      if (!gid || cid.toString() !== gid || !(await isAuthAdmin(from.id, env))) return await answer("无权", true);
      const isB = act === "block";
      const u = await getUser(p1, env);
      await updUser(p1, { is_blocked: isB, block_count: 0 }, env);
      if (u.user_info.card_msg_id) {
        api(env.BOT_TOKEN, "editMessageReplyMarkup", {
          chat_id: gid,
          message_id: u.user_info.card_msg_id,
          reply_markup: getBtns(p1, isB)
        }).catch(() => {});
      }
      await manageBlacklist(env, { ...u, is_blocked: isB }, { id: p1, first_name: u.user_info.name || "User", username: u.user_info.username }, isB);
      return await answer(isB ? "已屏蔽" : "已解封");
    }

    if (act === "pin_card") {
      if (!(await isAuthAdmin(from.id, env))) return await answer("无权", true);
      if (msg?.message_id) await api(env.BOT_TOKEN, "pinChatMessage", { chat_id: cid, message_id: msg.message_id }).catch(() => {});
      return await answer("已置顶");
    }

    return answer();
  } catch (e) {
    console.error("handleCallback error:", e);
    await answer("操作失败，请稍后再试", true);
  }
}

export async function handleAdminReply(msg, env) {
  if (!msg.message_thread_id || msg.from?.is_bot || !(await isAuthAdmin(msg.from.id, env))) return;
  const text = msg.text || "";

  // 机器人管理命令绝不能作为用户回复被转发出去
  if (/^\/(bind|doctor|setup|web|start|help|reset|import_qa|clear_qa)(?:@[A-Za-z0-9_]+)?(?:\s|$)/i.test(text)) return;

  const stateKey = `admin_state:${msg.from.id}`;
  const stateStr = await getCfg(stateKey, env);
  if (stateStr) {
    const state = typeof stateStr === "string" ? safeParse(stateStr, null) : stateStr;
    if (state?.action === "input_note") {
      if (text === "/cancel") {
        await deleteCfg(stateKey, env);
        return api(env.BOT_TOKEN, "sendMessage", {
          chat_id: msg.chat.id,
          message_thread_id: msg.message_thread_id,
          text: "已取消备注修改。"
        });
      }
      if (!text && msg.text === undefined) {
        return api(env.BOT_TOKEN, "sendMessage", {
          chat_id: msg.chat.id,
          message_thread_id: msg.message_thread_id,
          text: "⚠️ 备注请发送文字（或使用 /clear 清除）。"
        });
      }
      const u = await getUser(state.target, env);
      const nextNote = text === "/clear" || text === "清除" ? "" : text;
      await updUser(state.target, { user_info: { note: nextNote } }, env);
      await deleteCfg(stateKey, env);

      const fresh = await getUser(state.target, env);
      const gid = await getAdminGroupId(env);
      if (fresh.topic_id && fresh.user_info.card_msg_id && gid) {
        const meta = getUMeta(
          { id: state.target, first_name: fresh.user_info.name, username: fresh.user_info.username },
          fresh,
          fresh.user_info.join_date || Date.now() / 1000
        );
        api(env.BOT_TOKEN, "editMessageText", {
          chat_id: gid,
          message_id: fresh.user_info.card_msg_id,
          text: meta.card,
          parse_mode: "HTML",
          reply_markup: getBtns(state.target, fresh.is_blocked)
        }).catch(() => {});
      }
      return api(env.BOT_TOKEN, "sendMessage", {
        chat_id: msg.chat.id,
        message_thread_id: msg.message_thread_id,
        text: "✅ 备注已更新"
      });
    }
  }

  const uid = (await sql(env, "SELECT user_id FROM users WHERE topic_id = ?", [msg.message_thread_id.toString()], "first"))?.user_id;
  if (!uid) return;

  try {
    await api(env.BOT_TOKEN, "copyMessage", { chat_id: uid, from_chat_id: msg.chat.id, message_id: msg.message_id });
  } catch {
    await api(env.BOT_TOKEN, "sendMessage", {
      chat_id: msg.chat.id,
      message_thread_id: msg.message_thread_id,
      text: "❌ 发送失败（用户可能已停止 Bot，或消息类型受限）"
    }).catch(() => {});
  }
}

export async function handleAdminConfig(cid, mid, type, key, val, env) {
  const render = (txt, kb) =>
    api(env.BOT_TOKEN, mid ? "editMessageText" : "sendMessage", {
      chat_id: cid,
      ...(mid ? { message_id: mid } : {}),
      text: txt,
      parse_mode: "HTML",
      ...(kb ? { reply_markup: kb } : {})
    }).catch(async e => {
      if (mid && /message is not modified/i.test(e?.message || "")) return;
      if (mid) {
        return api(env.BOT_TOKEN, "sendMessage", { chat_id: cid, text: txt, parse_mode: "HTML", ...(kb ? { reply_markup: kb } : {}) });
      }
      throw e;
    });

  const back = { text: "🔙 返回", callback_data: "config:menu" };

  try {
    if (!type || type === "menu") {
      if (!key) {
        return render("⚙️ <b>控制面板</b>", {
          inline_keyboard: [
            [{ text: "📝 基础", callback_data: "config:menu:base" }, { text: "🤖 自动回复", callback_data: "config:menu:ar" }],
            [{ text: "🚫 屏蔽词", callback_data: "config:menu:kw" }, { text: "🛠 过滤", callback_data: "config:menu:fl" }],
            [{ text: "👮 协管", callback_data: "config:menu:auth" }, { text: "💾 备份/通知", callback_data: "config:menu:bak" }],
            [{ text: "🌙 营业状态", callback_data: "config:menu:busy" }],
            [{ text: "🏠 管理群", callback_data: "config:menu:group" }, { text: "🩺 系统体检", callback_data: "config:doctor" }]
          ]
        });
      }

      if (key === "base") {
        const mode = normalizeCaptchaMode(await getCfg("captcha_mode", env));
        const captchaOn = await getBool("enable_verify", env);
        const bankOn = await getBool("qa_bank_enabled", env);
        const count = await getQuestionBankCount(env).catch(() => 0);
        let statusText = "❌ 已关闭";
        if (captchaOn) statusText = getCaptchaMeta(mode).label;

        return render(
          `⚙️ <b>基础与验证设置</b>\n🤖 人机验证: <b>${statusText}</b>\n📚 题库验证: <b>${bankOn ? `✅ 开启（题库 ${count} 题）` : "❌ 已关闭"}</b>\n\n` +
            `组合规则：两者都开在同一页面一次完成；只开人机只做滑块/验证；只开题库在聊天里随机出题。`,
          {
            inline_keyboard: [
              [{ text: "👋 修改欢迎语", callback_data: "config:edit:welcome_msg" }],
              [{ text: `🤖 人机验证: ${statusText} (点击切换)`, callback_data: "config:rotate_mode" }],
              [{ text: `📚 题库验证: ${bankOn ? "✅ 开启 (点击关闭)" : "❌ 关闭 (点击开启)"}`, callback_data: `config:toggle:qa_bank_enabled:${!bankOn}` }],
              [{ text: "🔑 人机验证密钥", callback_data: "config:menu:keys" }, { text: "📚 问答题库", callback_data: "config:menu:qa" }],
              [back]
            ]
          }
        );
      }

      if (key === "keys") return renderCaptchaKeysView(render, env, back);

      if (key === "qa") {
        const count = await getQuestionBankCount(env);
        const bankOn = await getBool("qa_bank_enabled", env);
        return render(
          `📚 <b>题库验证管理</b>\n\n题库现有题目：<b>${count}</b> 道\n题库验证状态：${bankOn ? "✅ 开启（每次随机抽 1 题）" : "❌ 已关闭"}\n\n` +
            `💡 <b>导入题库</b>：私聊我发送\n<code>/import_qa [{"q":"1+3=?","a":"4"}]</code>\n也支持回复 JSON 消息，或回复/附带 <code>.json</code> 文件发送 <code>/import_qa</code>。\n` +
            `🧹 私聊发送 <code>/clear_qa</code> 可清空题库。若题库为空时用户触发验证，会临时放行并私聊提醒你补充题目，不会卡死用户。`,
          {
            inline_keyboard: [
              [{ text: bankOn ? "✅ 题库验证：开启（点按关闭）" : "❌ 题库验证：关闭（点按开启）", callback_data: `config:toggle:qa_bank_enabled:${!bankOn}` }],
              [{ text: "🎲 随机预览 5 题", callback_data: "config:preview_qa" }, { text: "📥 恢复内置 50 题", callback_data: "config:seed_qa" }],
              [{ text: "🗑 清空题库", callback_data: "config:clear_qa" }],
              [{ text: "🔙 返回基础设置", callback_data: "config:menu:base" }, back]
            ]
          }
        );
      }

      if (key === "group") {
        const effective = await getAdminGroupId(env);
        const dbOverride = await sql(env, "SELECT value FROM config WHERE key='admin_group_id'", [], "first");
        const source = dbOverride?.value ? "网页/群内绑定（存于 D1）" : env.ADMIN_GROUP_ID ? "环境变量 ADMIN_GROUP_ID" : "未设置";
        return render(
          `🏠 <b>管理群设置</b>\n当前群 ID: <code>${escapeHTML(effective || "未设置")}</code>\n来源: ${escapeHTML(source)}\n\n` +
            `💡 <b>免查群 ID 绑定法</b>：\n把机器人拉进开启话题的超级群并设为管理员，在群里发送 <code>/bind@你的机器人用户名</code>。`,
          {
            inline_keyboard: [
              ...(dbOverride?.value ? [[{ text: "清除群内绑定，恢复环境变量", callback_data: "config:cl:admin_group_id" }]] : []),
              [back]
            ]
          }
        );
      }

      if (key === "fl") return render("🛠 <b>过滤设置</b> (点击切换)", await getFilterKB(env));
      if (["ar", "kw", "auth"].includes(key)) return render(`列表: ${key}`, await getListKB(key, env));

      if (key === "bak") {
        const bid = await getCfg("backup_group_id", env);
        const uid = await getCfg("unread_topic_id", env);
        const blk = await getCfg("blocked_topic_id", env);
        return render(`💾 <b>备份与通知</b>\n备份群: ${escapeHTML(bid || "无")}\n未读话题: ${uid ? `✅ (${uid})` : "⏳ 首次消息自动创建"}\n黑名单话题: ${blk ? `✅ (${blk})` : "⏳ 首次封禁自动创建"}`, {
          inline_keyboard: [
            [{ text: "设备份群", callback_data: "config:edit:backup_group_id" }, { text: "清备份", callback_data: "config:cl:backup_group_id" }],
            [{ text: "重置聚合话题", callback_data: "config:cl:unread_topic_id" }, { text: "重置黑名单", callback_data: "config:cl:blocked_topic_id" }],
            [back]
          ]
        });
      }

      if (key === "busy") {
        const on = await getBool("busy_mode", env);
        const msgText = await getCfg("busy_msg", env);
        return render(`🌙 <b>营业状态</b>\n当前: ${on ? "🔴 休息中" : "🟢 营业中"}\n回复语: ${escapeHTML(msgText)}`, {
          inline_keyboard: [
            [{ text: `切换为 ${on ? "🟢 营业" : "🔴 休息"}`, callback_data: `config:toggle:busy_mode:${!on}` }],
            [{ text: "✏️ 修改回复语", callback_data: "config:edit:busy_msg" }],
            [back]
          ]
        });
      }
    }

    if (type === "toggle") {
      // 兼容旧面板消息里的「问题验证」按钮：统一映射到题库验证开关
      const realKey = key === "enable_qa_verify" ? "qa_bank_enabled" : key;
      await setCfg(realKey, val, env);
      if (realKey === "busy_mode") return handleAdminConfig(cid, mid, "menu", "busy", null, env);
      if (realKey === "qa_bank_enabled") return handleAdminConfig(cid, mid, "menu", "qa", null, env);
      return render("🛠 <b>过滤设置</b>", await getFilterKB(env));
    }

    if (type === "preview_qa") {
      const rows = await getPreviewQuestions(env, 5);
      if (!rows.length) {
        return render("题库当前为空（可用 /import_qa 导入或点击恢复内置 50 题）。", {
          inline_keyboard: [[{ text: "🔙 返回题库管理", callback_data: "config:menu:qa" }]]
        });
      }
      const text = "🎲 随机预览（管理员可见答案）：\n\n" + rows.map((r, i) => {
        let qText = r.question;
        try {
          if (qText.trim().startsWith("{")) {
            const o = JSON.parse(qText);
            if (o.type === "select") qText = `${o.text}（选项：${(o.options || []).join(" / ")}）`;
          }
        } catch {}
        return `${i + 1}. ${qText}\n   答案：${r.answer}`;
      }).join("\n\n");
      await api(env.BOT_TOKEN, "sendMessage", { chat_id: cid, text });
      return handleAdminConfig(cid, mid, "menu", "qa", null, env);
    }

    if (type === "seed_qa") {
      const res = await seedBuiltinQaManual(env);
      await api(env.BOT_TOKEN, "sendMessage", {
        chat_id: cid,
        text: `📥 内置题补充完成：新加入 ${res.added} 道，已存在跳过 ${res.duplicates} 道。当前题库共 ${res.total} 道。`
      }).catch(() => {});
      return handleAdminConfig(cid, mid, "menu", "qa", null, env);
    }

    if (type === "clear_qa") {
      return render("⚠️ 确定要清空整个问答题库吗？\n清空后不会自动重灌内置题（除非你手动点击恢复）。题库为空时会临时放行用户并提醒你补充。", {
        inline_keyboard: [
          [{ text: "⚠️ 确认清空题库", callback_data: "config:clear_qa_yes" }],
          [{ text: "取消", callback_data: "config:menu:qa" }]
        ]
      });
    }

    if (type === "clear_qa_yes") {
      await clearQuestionBank(env);
      return handleAdminConfig(cid, mid, "menu", "qa", null, env);
    }

    if (type === "cl") {
      if (key === "authorized_admins") await setCfg(key, "[]", env);
      else await deleteCfg(key, env);

      let target = "menu";
      if (key === "unread_topic_id" || key === "blocked_topic_id" || key === "backup_group_id") target = "bak";
      else if (key === "authorized_admins") target = "auth";
      else if (key === "admin_group_id") target = "group";
      return handleAdminConfig(cid, mid, "menu", target, null, env);
    }

    if (type === "del") {
      const realK = key === "kw" ? "block_keywords" : key === "auth" ? "authorized_admins" : "keyword_responses";
      const l = await getJsonCfg(realK, env);
      const arr = Array.isArray(l) ? l : [];
      // 新按钮用索引避免长关键词撑爆 callback_data 64 字节上限；兼容旧消息中的 id 回调
      const idx = /^\d+$/.test(val || "") ? Number(val) : -1;
      const filtered = idx >= 0 && idx < arr.length ? arr.filter((_, i) => i !== idx) : arr.filter(i => (i.id || i).toString() !== val);
      await setCfg(realK, JSON.stringify(filtered), env);
      return render(`列表: ${key}`, await getListKB(key, env));
    }

    if (type === "edit" || type === "add") {
      await setCfg(`admin_state:${cid}`, JSON.stringify({ action: "input", key: key + (type === "add" ? "_add" : "") }), env);
      let promptText = `请输入 ${escapeHTML(key)} 的值（/cancel 取消）:`;
      if (key === "ar" && type === "add") promptText = "请输入自动回复规则，格式：\n<b>关键词===回复内容</b>\n\n例如：价格===请联系人工客服\n(/cancel 取消)";
      if (key === "backup_group_id") promptText = "请输入备份群 ID（-100 开头的群组，需先把 Bot 拉进群），/cancel 取消:";
      if (key === "welcome_msg") {
        promptText = "请发送新的欢迎语 (/cancel 取消):\n\n• 支持 <b>文字</b> 或 <b>图片/视频/GIF</b>\n• 支持占位符: {name}\n• 直接发送媒体即可";
      }
      return render(promptText, { inline_keyboard: [[back]] });
    }

    if (type === "setup_captcha") {
      const capMode = normalizeCaptchaMode(key);
      const meta = getCaptchaMeta(capMode);
      await setCfg(`admin_state:${cid}`, JSON.stringify({ action: "input", key: "captcha_pair_input", mode: capMode, step: "site" }), env);
      return api(env.BOT_TOKEN, "sendMessage", {
        chat_id: cid,
        text: `📝 ${meta.label} 密钥配置（第 1/2 步）\n\n请直接粘贴发送 ${meta.publicLabel}${capMode === "geetest" ? "（验证 ID）" : "（站点密钥）"}。\n完成后我会再请你发 ${meta.secretLabel}。\n发送 /cancel 可取消。`
      });
    }

    if (type === "cancel_input") {
      await deleteCfg(`admin_state:${cid}`, env);
      return handleAdminConfig(cid, mid, "menu", "keys", null, env);
    }

    if (type === "cl_captcha_keys") {
      for (const k of allCaptchaConfigKeys()) await deleteCfg(k, env);
      return handleAdminConfig(cid, mid, "menu", "keys", null, env);
    }

    if (type === "enable_captcha") {
      const capMode = normalizeCaptchaMode(key);
      const meta = getCaptchaMeta(capMode);
      const { siteKey, secretKey } = await getCaptchaKeys(env, capMode);
      if (!siteKey || !secretKey) {
        return render(`⚠️ ${meta.label} 的 ${meta.publicLabel} 或 ${meta.secretLabel} 还未配齐，请先点击填写。`, {
          inline_keyboard: [[{ text: "🔙 返回密钥设置", callback_data: "config:menu:keys" }]]
        });
      }
      await setCfg("captcha_mode", capMode, env);
      await setCfg("enable_verify", "true", env);
      return render(`✅ <b>已开启 ${meta.label} 人机验证</b>\n\n密钥读取自 D1 配置（或 Secrets 回退）。建议用普通小号发 /start 测试一次验证页。`, {
        inline_keyboard: [
          [{ text: "📝 基础设置", callback_data: "config:menu:base" }, { text: "🔑 密钥管理", callback_data: "config:menu:keys" }]
        ]
      });
    }

    if (type === "rotate_mode") {
      // 只轮换“已配置完整密钥的验证码模式”与“关闭”，杜绝切到缺密钥模式把用户卡住
      const currentMode = normalizeCaptchaMode(await getCfg("captcha_mode", env));
      const isEnabled = await getBool("enable_verify", env);
      const options = [];
      for (const m of ["turnstile", "recaptcha", "geetest"]) {
        const keys = await getCaptchaKeys(env, m);
        if (keys.siteKey && keys.secretKey) options.push(m);
      }
      options.push("off");

      const currentKey = isEnabled ? currentMode : "off";
      const idx = options.indexOf(currentKey);
      const next = options[(idx < 0 ? 0 : idx + 1) % options.length];
      let notice = "";

      if (next === "off") {
        await setCfg("enable_verify", "false", env);
        notice = "已切换: 关闭第三方验证码（问答验证可单独控制）";
      } else {
        await setCfg("captcha_mode", next, env);
        await setCfg("enable_verify", "true", env);
        notice = `已切换: ${getCaptchaMeta(next).label}`;
      }
      if (options.length === 1) {
        notice += "\n⚠️ 尚未配置 Turnstile、reCAPTCHA 或极验 GeeTest 密钥，不会开启人机验证。可在「基础 → 人机验证密钥」里直接在 Bot 内填写。";
      }
      return render(`基础配置已更新\n${escapeHTML(notice)}`, { inline_keyboard: [[back]] });
    }
  } catch (e) {
    console.error("handleAdminConfig error:", e);
    await api(env.BOT_TOKEN, "sendMessage", { chat_id: cid, text: "❌ 配置操作失败：" + (e?.message || e) }).catch(() => {});
  }
}

async function renderCaptchaKeysView(render, env, back) {
  const modes = ["turnstile", "recaptcha", "geetest"];
  const enabled = await getBool("enable_verify", env);
  const mode = normalizeCaptchaMode(await getCfg("captcha_mode", env));
  const publicUrl = await getPublicBaseUrl(env).catch(() => "");
  const hostname = publicUrl ? new URL(publicUrl).hostname : "你的 Worker 域名（workers.dev）";

  const lines = [
    "🔑 <b>人机验证密钥管理（Bot 内直接配置）</b>",
    "",
    `当前状态: ${enabled ? `✅ 已开启（${getCaptchaMeta(mode).label}）` : "❌ 已关闭（不影响单独开启问答验证）"}`
  ];

  const enableBtns = [];
  for (const m of modes) {
    const meta = getCaptchaMeta(m);
    const keys = await getCaptchaKeys(env, m);
    lines.push("", `<b>${meta.label}</b>`, `• ${meta.publicLabel}: <code>${escapeHTML(maskSecret(keys.siteKey))}</code>`, `• ${meta.secretLabel}: <code>${escapeHTML(maskSecret(keys.secretKey))}</code>`);
    if (keys.siteKey && keys.secretKey) enableBtns.push({ text: `✅ 启用 ${meta.shortLabel}`, callback_data: `config:enable_captcha:${m}` });
  }

  lines.push(
    "",
    "💡 Bot 内填写的密钥保存在 D1 数据库配置表中；若 Cloudflare Secrets / 环境变量也设置过同名变量会自动作为回退。",
    `⚠️ Turnstile 的 Hostname 填：<code>${escapeHTML(hostname)}</code>（不带 https://）。`,
    `⚠️ 极验后台「业务模块」的应用地址请填：<code>${escapeHTML(publicUrl || "https://" + hostname)}</code>。`
  );

  const enableRows = [];
  for (let i = 0; i < enableBtns.length; i += 2) enableRows.push(enableBtns.slice(i, i + 2));

  return render(lines.join("\n"), {
    inline_keyboard: [
      [
        { text: "📝 Turnstile", callback_data: "config:setup_captcha:turnstile" },
        { text: "📝 reCAPTCHA", callback_data: "config:setup_captcha:recaptcha" },
        { text: "📝 极验 GeeTest", callback_data: "config:setup_captcha:geetest" }
      ],
      ...enableRows,
      [
        { text: "🌐 Turnstile 后台", url: "https://dash.cloudflare.com/?to=/:account/turnstile" },
        { text: "🌐 reCAPTCHA 后台", url: "https://www.google.com/recaptcha/admin" }
      ],
      [{ text: "🌐 极验 4.0 业务后台登录", url: "https://auth.geetest.com/login" }],
      [{ text: "🧹 清除 Bot 内保存的密钥", callback_data: "config:cl_captcha_keys" }],
      [{ text: "🔙 返回基础设置", callback_data: "config:menu:base" }, back]
    ]
  });
}

export async function getFilterKB(env) {
  const s = async k => ((await getBool(k, env)) ? "✅" : "❌");
  const b = (t, k, v) => ({ text: `${t} ${v}`, callback_data: `config:toggle:${k}:${v === "❌"}` });
  const keys = [
    "enable_forward_forwarding",
    "enable_image_forwarding",
    "enable_audio_forwarding",
    "enable_sticker_forwarding",
    "enable_link_forwarding",
    "enable_channel_forwarding",
    "enable_text_forwarding"
  ];
  const vals = await Promise.all(keys.map(k => s(k)));
  return {
    inline_keyboard: [
      [b("转发", keys[0], vals[0])],
      [b("媒体", keys[1], vals[1]), b("语音", keys[2], vals[2])],
      [b("贴纸", keys[3], vals[3]), b("链接", keys[4], vals[4])],
      [b("频道", keys[5], vals[5]), b("文本", keys[6], vals[6])],
      [{ text: "🔙 返回", callback_data: "config:menu" }]
    ]
  };
}

export async function getListKB(type, env) {
  const k = type === "ar" ? "keyword_responses" : type === "kw" ? "block_keywords" : "authorized_admins";
  const l = await getJsonCfg(k, env);
  const btns = (Array.isArray(l) ? l : []).map((i, idx) => [
    { text: `🗑 ${String(type === "ar" ? i.keywords : i).slice(0, 24)}`, callback_data: `config:del:${type}:${idx}` }
  ]);
  btns.push([{ text: "➕ 添加", callback_data: `config:add:${type}` }], [{ text: "🔙 返回", callback_data: "config:menu" }]);
  return { inline_keyboard: btns };
}

export async function handleAdminInput(id, msg, state, env) {
  const txt = msg.text || "";
  const stateKey = `admin_state:${id}`;
  if (txt === "/cancel") {
    await deleteCfg(stateKey, env);
    return handleAdminConfig(id, null, "menu", null, null, env);
  }

  if (state.key === "captcha_pair_input") {
    const mode = normalizeCaptchaMode(state.mode);
    const meta = getCaptchaMeta(mode);
    const label = meta.shortLabel;
    const value = txt.trim();
    if (!/^\S{8,256}$/.test(value)) {
      return api(env.BOT_TOKEN, "sendMessage", {
        chat_id: id,
        text: `❌ 格式不正确：请只粘贴 ${meta.publicLabel} / ${meta.secretLabel} 本身（8–256 位、不能含空格或换行）。可发送 /cancel 取消。`
      });
    }

    if (state.step === "site") {
      await setCfg(`admin_state:${id}`, JSON.stringify({ action: "input", key: "captcha_pair_input", mode, step: "secret", siteKey: value }), env);
      return api(env.BOT_TOKEN, "sendMessage", {
        chat_id: id,
        text: `✅ 已收到 ${meta.publicLabel}。\n\n请继续发送 <b>${meta.secretLabel}</b>${mode === "geetest" ? "（极验验证私钥）" : ""}（第 2/2 步）：\n收到后我会立即尝试撤回这条含密钥的消息，并仅显示打码内容。`,
        parse_mode: "HTML",
        reply_markup: { inline_keyboard: [[{ text: "❌ 取消输入", callback_data: "config:cancel_input" }]] }
      });
    }

    // 第 2 步：两把密钥一起落库
    await setCfg(meta.siteKeyCfg, state.siteKey, env);
    await setCfg(meta.secretKeyCfg, value, env);
    await deleteCfg(`admin_state:${id}`, env);

    const deleted = await api(env.BOT_TOKEN, "deleteMessage", { chat_id: id, message_id: msg.message_id }).then(() => true).catch(() => false);
    const publicUrl = await getPublicBaseUrl(env).catch(() => "");
    const hostname = publicUrl ? new URL(publicUrl).hostname : "你的 Worker 域名";
    const domainNote =
      mode === "geetest"
        ? `⚠️ 请确认极验业务模块的「应用地址」已配置为：<code>${escapeHTML(publicUrl || "https://" + hostname)}</code>`
        : `⚠️ 请确认 ${label} 后台的允许域名（Hostname）已包含：<code>${escapeHTML(hostname)}</code>`;

    const lines = [
      `✅ <b>${meta.label} 密钥对已保存</b>（存于 D1，无需去 Cloudflare 添加 Secrets）`,
      `${meta.publicLabel}: <code>${escapeHTML(maskSecret(state.siteKey))}</code>`,
      `${meta.secretLabel}: <code>${escapeHTML(maskSecret(value))}</code>`,
      deleted ? "🗑 你刚发的含密钥消息已自动撤回。" : "⚠️ 未能自动撤回原消息，建议你手动长按删除一下聊天记录中的私钥。",
      "",
      domainNote
    ];
    return api(env.BOT_TOKEN, "sendMessage", {
      chat_id: id,
      text: lines.join("\n"),
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [{ text: `✅ 立即开启 ${label}`, callback_data: `config:enable_captcha:${mode}` }],
          [{ text: "🔑 密钥管理", callback_data: "config:menu:keys" }]
        ]
      }
    });
  }

  let k = state.key;
  let val = txt;
  try {
    if (k === "welcome_msg") {
      if (msg.photo || msg.video || msg.animation) {
        let fileId, type;
        if (msg.photo) {
          type = "photo";
          fileId = msg.photo[msg.photo.length - 1].file_id;
        } else if (msg.video) {
          type = "video";
          fileId = msg.video.file_id;
        } else {
          type = "animation";
          fileId = msg.animation.file_id;
        }
        val = JSON.stringify({ type, file_id: fileId, caption: msg.caption || "" });
      } else if (!txt) {
        return api(env.BOT_TOKEN, "sendMessage", { chat_id: id, text: "❌ 请发送文字或支持的媒体类型（图片/视频/GIF）。" });
      }
    } else if (k.endsWith("_add")) {
      k = k.replace(/_add$/, "");
      const realK = k === "ar" ? "keyword_responses" : k === "kw" ? "block_keywords" : "authorized_admins";
      const list = await getJsonCfg(realK, env);
      const arr = Array.isArray(list) ? list : [];
      if (k === "ar") {
        const [kk, rr] = txt.split("===");
        if (!kk || !rr) {
          return api(env.BOT_TOKEN, "sendMessage", { chat_id: id, text: "❌ 格式错误，请使用：关键词===回复内容" });
        }
        arr.push({ keywords: kk.trim(), response: rr.trim(), id: Date.now() });
      } else {
        const item = txt.trim();
        if (k === "auth" && !/^\d+$/.test(item)) {
          return api(env.BOT_TOKEN, "sendMessage", { chat_id: id, text: "❌ 协管 ID 必须是纯数字 Telegram 用户 ID。" });
        }
        if (item.length > 200) {
          return api(env.BOT_TOKEN, "sendMessage", { chat_id: id, text: "❌ 单条规则过长（最多 200 字符），请精简后再添加。" });
        }
        arr.push(item);
      }
      val = JSON.stringify(arr);
      k = realK;
    } else if (k === "backup_group_id") {
      if (!/^-?\d+$/.test(txt.trim())) {
        return api(env.BOT_TOKEN, "sendMessage", { chat_id: id, text: "❌ 群 ID 格式不正确（通常为 -100 开头的数字）。" });
      }
      val = txt.trim();
    }

    await setCfg(k, val, env);
    await deleteCfg(stateKey, env);
    const displayVal = val.startsWith("{") && k === "welcome_msg" ? "[媒体配置]" : val.substring(0, 100);
    await api(env.BOT_TOKEN, "sendMessage", { chat_id: id, text: `✅ ${k} 已更新:\n${displayVal}` }).catch(() => {});
    return handleAdminConfig(id, null, "menu", null, null, env);
  } catch (e) {
    await api(env.BOT_TOKEN, "sendMessage", { chat_id: id, text: `❌ 失败: ${e?.message || e}` }).catch(() => {});
  }
}
