import {
  DELIVERED_REACTION,
  TOPIC_LOCK_POLL_BASE_MS,
  TOPIC_LOCK_POLL_MAX,
  TOPIC_LOCK_STALE_MS,
  acquireLocalLock
} from "./config.js";
import { getAdminGroupId, getCfg, getUser, setCfg, sql, tryRun, updUser } from "./db.js";
import { isAuthAdmin } from "./auth.js";
import { api } from "./telegram.js";
import { escapeHTML, getBtns, getUMeta, sleep } from "./utils.js";

function background(ctx, p) {
  const safe = p.catch(e => console.warn("Background task failed:", e?.message || e));
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(safe);
  return safe;
}

export async function relayToTopic(msg, u, env, ctx) {
  const gid = await getAdminGroupId(env);
  if (!gid) throw new Error("尚未绑定管理群，无法转发（请管理员在群内发送 /bind）");

  const uid = u.user_id;
  if (u.is_blocked && !(await isAuthAdmin(uid, env))) return;

  const uMeta = getUMeta(msg.from, u, msg.date);
  let tid = u.topic_id;

  if (!tid) {
    const now = Date.now();
    const staleBefore = now - TOPIC_LOCK_STALE_MS;

    const lockRes = await tryRun(
      env,
      `UPDATE users
       SET topic_creating=1, topic_create_ts=?
       WHERE user_id=?
         AND (topic_id IS NULL OR topic_id='')
         AND (topic_creating=0 OR topic_create_ts < ?)`,
      [now, uid, staleBefore]
    );

    const locked = (lockRes?.meta?.changes ?? lockRes?.changes ?? 0) === 1;

    if (locked) {
      try {
        const fresh = await getUser(uid, env);
        if (fresh.topic_id) {
          tid = fresh.topic_id;
          u.topic_id = tid;
        } else {
          const t = await api(env.BOT_TOKEN, "createForumTopic", { chat_id: gid, name: uMeta.topicName });
          tid = t.message_thread_id.toString();
          await updUser(uid, { topic_id: tid, topic_creating: 0, topic_create_ts: 0 }, env);
          u.topic_id = tid;
          await sendInfoCardToTopic(env, u, msg.from, tid, gid);
        }
      } catch (e) {
        await updUser(uid, { topic_creating: 0, topic_create_ts: 0 }, env).catch(() => {});
        const existUser = await getUser(uid, env).catch(() => null);
        if (existUser?.topic_id) {
          tid = existUser.topic_id;
        } else {
          console.error("Topic Create Error:", e);
          throw e; // 交给 Webhook 返回 500 触发 Telegram 重推，避免静默丢首条消息
        }
      }
    } else {
      for (let i = 0; i < TOPIC_LOCK_POLL_MAX; i++) {
        const delay = Math.min(1500, TOPIC_LOCK_POLL_BASE_MS * Math.pow(2, i)) + Math.floor(Math.random() * 60);
        await sleep(delay);
        const fresh = await getUser(uid, env);
        if (fresh.topic_id) {
          tid = fresh.topic_id;
          u.topic_id = tid;
          break;
        }
      }
      if (!tid) throw new Error("话题创建超时，稍后重试");
    }
  }

  if (!tid) throw new Error("缺少话题 ID");

  try {
    await api(env.BOT_TOKEN, "forwardMessage", {
      chat_id: gid,
      from_chat_id: uid,
      message_id: msg.message_id,
      message_thread_id: tid
    });
  } catch (fwdErr) {
    try {
      await api(env.BOT_TOKEN, "copyMessage", {
        chat_id: gid,
        from_chat_id: uid,
        message_id: msg.message_id,
        message_thread_id: tid
      });
    } catch (cpErr) {
      console.error("Copy Failed:", cpErr?.message || cpErr);
      const text = `${cpErr?.message || ""} ${fwdErr?.message || ""}`;
      if (/thread|not found/i.test(text)) {
        await updUser(uid, { topic_id: null, topic_creating: 0, topic_create_ts: 0 }, env);
      }
      throw cpErr; // 未送达就不确认 200，让 Telegram 重试
    }
  }

  // 以下属于送达后的增强动作，失败不应导致整批用户消息重复转发
  if (acquireLocalLock(`delivered:${uid}:${msg.message_id}`, 20_000)) {
    background(ctx, markDelivered(env, uid, msg.message_id));
  }
  if (msg.text) {
    background(
      ctx,
      sql(env, "INSERT OR REPLACE INTO messages (user_id, message_id, text, date) VALUES (?,?,?,?)", [
        uid,
        String(msg.message_id),
        msg.text,
        msg.date
      ]).catch(() => {})
    );
  }
  background(ctx, Promise.all([handleInbox(env, msg, u, tid, uMeta, gid), handleBackup(msg, uMeta, env)]));
}

export async function markDelivered(env, chatId, messageId) {
  try {
    await api(env.BOT_TOKEN, "setMessageReaction", {
      chat_id: chatId,
      message_id: messageId,
      reaction: [{ type: "emoji", emoji: DELIVERED_REACTION }],
      is_big: false
    });
  } catch {}
}

export async function sendInfoCardToTopic(env, u, tgUser, tid, gidOverride = "") {
  const gid = gidOverride || (await getAdminGroupId(env));
  if (!gid) return null;
  const meta = getUMeta(tgUser, u, Date.now() / 1000);
  try {
    const card = await api(env.BOT_TOKEN, "sendMessage", {
      chat_id: gid,
      message_thread_id: tid,
      text: meta.card,
      parse_mode: "HTML",
      reply_markup: getBtns(u.user_id, u.is_blocked)
    });
    await updUser(u.user_id, { user_info: { card_msg_id: card.message_id } }, env);
    api(env.BOT_TOKEN, "pinChatMessage", { chat_id: gid, message_id: card.message_id, message_thread_id: tid }).catch(() => {});
    return card.message_id;
  } catch {
    return null;
  }
}

export async function handleInbox(env, msg, u, tid, uMeta, gidOverride = "") {
  if (!acquireLocalLock(`inbox:${u.user_id}`, 3000)) return;
  const gid = gidOverride || (await getAdminGroupId(env));
  if (!gid) return;

  let inboxId = await getCfg("unread_topic_id", env);
  if (!inboxId) {
    try {
      const t = await api(env.BOT_TOKEN, "createForumTopic", { chat_id: gid, name: "🔔 未读消息" });
      inboxId = t.message_thread_id.toString();
      await setCfg("unread_topic_id", inboxId, env);
    } catch {
      return;
    }
  }

  const gidClean = gid.toString().replace(/^-100/, "");
  const rawPreview = msg.text || msg.caption || "";
  const preview = rawPreview ? (rawPreview.length > 20 ? rawPreview.substring(0, 20) + "..." : rawPreview) : "[媒体消息]";
  const cardText = `<b>🔔 新消息</b>\n${uMeta.card}\n📝 <b>预览:</b> ${escapeHTML(preview)}`;
  const kb = {
    inline_keyboard: [[{ text: "🚀 直达回复", url: `https://t.me/c/${gidClean}/${tid}` }, { text: "✅ 已阅", callback_data: `inbox:del:${u.user_id}` }]]
  };

  try {
    if (u.user_info.inbox_msg_id) {
      try {
        await api(env.BOT_TOKEN, "editMessageText", {
          chat_id: gid,
          message_id: u.user_info.inbox_msg_id,
          message_thread_id: inboxId,
          text: cardText,
          parse_mode: "HTML",
          reply_markup: kb
        });
        await updUser(u.user_id, { user_info: { last_notify: Date.now() } }, env);
        return;
      } catch {}
    }

    const nm = await api(env.BOT_TOKEN, "sendMessage", {
      chat_id: gid,
      message_thread_id: inboxId,
      text: cardText,
      parse_mode: "HTML",
      reply_markup: kb
    });
    await updUser(u.user_id, { user_info: { last_notify: Date.now(), inbox_msg_id: nm.message_id } }, env);
  } catch (e) {
    if (e?.message && /thread|not found/i.test(e.message)) await setCfg("unread_topic_id", "", env);
  }
}

export async function manageBlacklist(env, u, tgUser, isBlocking) {
  const gid = await getAdminGroupId(env);
  if (!gid) return;
  let bid = await getCfg("blocked_topic_id", env);
  if (!bid && isBlocking) {
    try {
      const t = await api(env.BOT_TOKEN, "createForumTopic", { chat_id: gid, name: "🚫 黑名单" });
      bid = t.message_thread_id.toString();
      await setCfg("blocked_topic_id", bid, env);
    } catch {
      return;
    }
  }
  if (!bid) return;

  if (isBlocking) {
    const meta = getUMeta(tgUser, u, Date.now() / 1000);
    try {
      const m = await api(env.BOT_TOKEN, "sendMessage", {
        chat_id: gid,
        message_thread_id: bid,
        text: `<b>🚫 用户已屏蔽</b>\n${meta.card}`,
        parse_mode: "HTML",
        reply_markup: { inline_keyboard: [[{ text: "✅ 解除屏蔽", callback_data: `unblock:${u.user_id}` }]] }
      });
      if (m) await updUser(u.user_id, { user_info: { blacklist_msg_id: m.message_id } }, env);
    } catch {}
  } else if (u.user_info.blacklist_msg_id) {
    api(env.BOT_TOKEN, "deleteMessage", { chat_id: gid, message_id: u.user_info.blacklist_msg_id }).catch(() => {});
    await updUser(u.user_id, { user_info: { blacklist_msg_id: null } }, env);
  }
}

export async function handleBackup(msg, meta, env) {
  const bid = await getCfg("backup_group_id", env);
  if (!bid) return;
  try {
    await api(env.BOT_TOKEN, "copyMessage", { chat_id: bid, from_chat_id: msg.chat.id, message_id: msg.message_id });
  } catch {
    if (msg.text) {
      await api(env.BOT_TOKEN, "sendMessage", {
        chat_id: bid,
        text: `<b>备份</b> ${escapeHTML(meta.name)}:\n${escapeHTML(msg.text)}`,
        parse_mode: "HTML"
      }).catch(() => {});
    }
  }
}

export async function handleEdit(msg, env) {
  const gid = await getAdminGroupId(env);
  if (!gid) return;
  const u = await getUser(msg.from.id.toString(), env);
  if (u.topic_id) {
    const txt = msg.text || msg.caption || "[非文本]";
    await api(env.BOT_TOKEN, "sendMessage", {
      chat_id: gid,
      message_thread_id: u.topic_id,
      text: `✏️ <b>用户修改了消息:</b>\n${escapeHTML(txt)}`,
      parse_mode: "HTML"
    }).catch(() => {});
  }
}
