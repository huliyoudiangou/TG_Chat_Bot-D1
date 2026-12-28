import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { BOT_TOKEN, ORIGIN, expectedSecret, groupMsg, privateMsg, startHarness, waitFor } from "./harness.js";

async function answerCurrentQa(h, userId, updateId) {
  const d1 = await h.db();
  const row = await d1.prepare("SELECT user_info_json FROM users WHERE user_id = ?").bind(String(userId)).first();
  const expected = JSON.parse(row.user_info_json).qa_expected;
  if (expected === undefined || String(expected) === "") throw new Error("缺少会话 qa_expected");
  return h.webhook(privateMsg(userId, String(expected), updateId));
}

function signInitData(user, token = BOT_TOKEN) {
  const params = new URLSearchParams({
    auth_date: String(Math.floor(Date.now() / 1000)),
    user: JSON.stringify(user)
  });
  const dataCheck = [...params.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => `${k}=${v}`).join("\n");
  const secret = crypto.createHmac("sha256", "WebAppData").update(token).digest();
  params.set("hash", crypto.createHmac("sha256", secret).update(dataCheck).digest("hex"));
  return params.toString();
}

test("一键 Web 初始化：自动派生 Secret、自动 setWebhook、同源防护与初始化后锁定", async t => {
  const h = await startHarness();
  t.after(() => h.close());

  // 首次访问 setup 前健康检查返回 503
  const health0 = await h.fetch("/healthz");
  assert.equal(health0.status, 503);

  const { status, json, csrf } = await h.setup();
  assert.equal(status, 200);
  assert.equal(json.ok, true, JSON.stringify(json.checks, null, 2));
  assert.equal(json.bot.username, "test_bot");

  // 跨站 Origin 必须拒绝
  const evil = await h.fetch("/api/setup", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
    body: JSON.stringify({ csrf })
  });
  assert.equal(evil.status, 403);

  // 跨站请求被拒绝时不会触发 setWebhook
  const st = await h.mockState();
  assert.equal(st.state.webhook.url, `${ORIGIN}/webhook`);
  assert.equal(st.state.webhook.secretToken, expectedSecret());
  assert.match(st.state.webhook.secretToken, /^[0-9a-f]{64}$/);
  assert.deepEqual(st.state.webhook.allowed_updates, ["message", "edited_message", "callback_query"]);

  // 初始化完成后匿名访问 API 被拒绝
  const locked = await h.fetch("/api/setup", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ csrf })
  });
  assert.equal(locked.status, 401);
});

test("Webhook 密钥校验、update 幂等与瞬时异常释放幂等位以便 Telegram 重推", async t => {
  const h = await startHarness();
  t.after(() => h.close());
  await h.setup();

  const bad = await h.webhook(privateMsg(222, "hello", 500001), { secret: "wrong-secret" });
  assert.equal(bad.status, 403);
  let st = await h.mockState();
  assert.equal(st.calls.filter(c => c.method === "sendMessage").length, 0);

  const uid1 = 500002;
  const r1 = await h.webhook(privateMsg(111, "/start", uid1));
  assert.equal(r1.status, 200);
  const countPanel = async () => {
    const s = await h.mockState();
    return s.calls.filter(c => c.method === "sendMessage" && Number(c.body.chat_id) === 111 && String(c.body.text).includes("控制面板")).length;
  };
  assert.equal(await countPanel(), 1);

  // 同一个 update_id 重发不会重复执行
  const dup = await h.webhook(privateMsg(111, "/start", uid1));
  assert.equal(dup.status, 200);
  assert.equal(await countPanel(), 1);

  // 临时 5xx 故障：api 重试耗尽后仍失败 -> 释放幂等占位并返回 500 让 Telegram 重推
  await h.mockPatch({ fail: { sendMessage: 5 }, failStatus: 500 });
  const uidFail = 500003;
  const failRes = await h.webhook(privateMsg(222, "第一次消息", uidFail));
  assert.equal(failRes.status, 500);

  const d1 = await h.db();
  const rowAfterFail = await d1.prepare("SELECT * FROM processed_updates WHERE update_id = ?").bind(String(uidFail)).first();
  assert.equal(rowAfterFail, null, "临时故障失败后必须释放 processed_updates 占位");

  await h.mockPatch({ fail: { sendMessage: 0 } });
  const retryRes = await h.webhook(privateMsg(222, "第一次消息", uidFail));
  assert.equal(retryRes.status, 200);
  const uRow = await d1.prepare("SELECT user_state FROM users WHERE user_id = ?").bind("222").first();
  assert.equal(uRow.user_state, "pending_verification");
});

test("永久性 4xx 毒消息不抛 500 卡死队列；/help 的 HTML 文案安全且幂等", async t => {
  const h = await startHarness();
  t.after(() => h.close());
  await h.setup();
  const d1 = await h.db();

  // 注入 1 次永久性 400：api 不重试、入口确认 200 并保留幂等占位，后续其他用户命令照常处理
  await h.mockPatch({ fail: { sendMessage: 1 }, failStatus: 400 });
  const badU = privateMsg(333, "触发故障的消息", 510001);
  const r1 = await h.webhook(badU);
  assert.equal(r1.status, 200, "永久性 Telegram 4xx 不应返回 500 引发无限重推");
  const rowClaimed = await d1.prepare("SELECT * FROM processed_updates WHERE update_id = ?").bind(String(badU.update_id)).first();
  assert.ok(rowClaimed, "已跳过的毒消息保留幂等占位，重推不会重复执行");

  // 紧接着主管理员发 /help：含 </> 的写法已转义，首次 HTML 发送就成功，不再触发重试积压
  await h.mockPatch({ fail: { sendMessage: 0 } });
  const helpUpd = privateMsg(111, "/help", 510002);
  const rh = await h.webhook(helpUpd);
  assert.equal(rh.status, 200);
  const st = await h.mockState();
  const helpCalls = st.calls.filter(c => c.method === "sendMessage" && Number(c.body.chat_id) === 111 && String(c.body.text).includes("<b>帮助</b>"));
  assert.equal(helpCalls.length, 1, "/help 首次 HTML 发送即成功，未因解析失败重发");
  assert.ok(helpCalls[0].body.text.includes("&lt;用户ID&gt;"), "<用户ID> 已正确转义");

  // 再发 /start 立即正常响应，证明没有积压卡死
  const rStart = await h.webhook(privateMsg(111, "/start", 510003));
  assert.equal(rStart.status, 200);
});

test("/doctor 在积压与 500 错误下不再误报核心正常，一键清空积压可恢复", async t => {
  const h = await startHarness();
  t.after(() => h.close());
  await h.setup();

  await h.mockPatch({
    webhookExtra: {
      pending_update_count: 7,
      last_error_message: "Wrong response from the webhook: 500 Internal Server Error",
      last_error_date: Math.floor(Date.now() / 1000)
    }
  });

  await h.webhook(privateMsg(111, "/doctor", 520001));
  let st = await h.mockState();
  const docMsg = st.calls.filter(c => c.method === "sendMessage" && Number(c.body.chat_id) === 111 && String(c.body.text).includes("系统体检报告")).pop();
  assert.ok(docMsg, "应输出体检报告");
  assert.ok(docMsg.body.text.includes("积压更新 7 条") && docMsg.body.text.includes("500 Internal Server Error"));
  assert.ok(docMsg.body.text.includes("存在未通过的核心检查项"), "有投递错误时不应误报核心状态正常");
  assert.ok(!docMsg.body.text.includes("🎉 核心状态正常"), "有误判文案移除");
  assert.ok(docMsg.body.reply_markup.inline_keyboard.flat().some(b => b.callback_data === "config:clear_pending"));

  // 非主管理员点击清空积压按钮被拒绝
  await h.webhook({
    update_id: 520002,
    callback_query: { id: "cbno", from: { id: 222 }, data: "config:clear_pending", message: { message_id: 5, chat: { id: 222, type: "private" } } }
  });
  st = await h.mockState();
  assert.equal(st.calls.filter(c => c.method === "deleteWebhook").length, 0);

  // 主管理员点击清空积压 -> deleteWebhook(drop_pending_updates) + setWebhook -> 积压清零
  await h.webhook({
    update_id: 520003,
    callback_query: { id: "cbyes", from: { id: 111 }, data: "config:clear_pending", message: { message_id: 50, chat: { id: 111, type: "private" } } }
  });
  st = await h.mockState();
  const delIdx = st.calls.findIndex(c => c.method === "deleteWebhook" && c.body.drop_pending_updates === true);
  assert.ok(delIdx >= 0, "应调用 deleteWebhook 并丢弃积压");
  const setAfter = st.calls.findIndex((c, idx) => idx > delIdx && c.method === "setWebhook");
  assert.ok(setAfter > delIdx, "清空后重新 setWebhook");
  assert.ok(st.calls.some(c => c.method === "editMessageText" && String(c.body.text).includes("当前积压条数：0")));
});

test("未绑定管理群时不抛 500 且用 D1 时间戳跨 isolate 限频，绑定后恢复正常转发", async t => {
  const h = await startHarness({ QA_BANK_ENABLED: "false" }); // 仅题库关闭、无验证码 -> 直接进转发分支
  t.after(() => h.close());
  await h.setup(); // 未配置 ADMIN_GROUP_ID，也没 /bind

  for (let i = 0; i < 3; i++) {
    const r = await h.webhook(privateMsg(444, `未绑群消息${i + 1}`, 530000 + i));
    assert.equal(r.status, 200, "未绑群属于配置项缺失，返回 200 而不是 500 让 Telegram 狂重推");
  }
  let st = await h.mockState();
  const userNotices = st.calls.filter(c => c.method === "sendMessage" && Number(c.body.chat_id) === 444 && String(c.body.text).includes("尚未完成管理群绑定"));
  const adminNotices = st.calls.filter(c => c.method === "sendMessage" && Number(c.body.chat_id) === 111 && String(c.body.text).includes("尚未绑定管理群"));
  assert.equal(userNotices.length, 1, "D1 时间戳限频：连发 3 条只提示用户 1 次");
  assert.equal(adminNotices.length, 1, "D1 时间戳限频：连发 3 条只提醒管理员 1 次");
  const cntClaimed = await (await h.db()).prepare("SELECT COUNT(*) AS c FROM processed_updates").first();
  assert.equal(Number(cntClaimed.c) >= 3, true, "未重推，幂等记录已正常落库");

  // 主管理员完成 /bind 后，用户新发消息立即正常转发
  await h.webhook(groupMsg(-1001234567890, 111, "/bind@test_bot", 530010));
  await h.webhook(privateMsg(444, "绑定成功后的首条消息", 530011));
  st = await h.mockState();
  assert.ok(st.calls.some(c => c.method === "forwardMessage"), "绑定后恢复转发");
});

test("默认零密钥问答验证 + /bind 绑定话题群 + 双向转发与群命令不误发给用户", async t => {
  const h = await startHarness();
  t.after(() => h.close());
  await h.setup();

  const gid = -1001234567890;

  // 普通群成员不能绑定
  await h.webhook(groupMsg(gid, 777, "/bind@test_bot", 610001));
  let row = await (await h.db()).prepare("SELECT value FROM config WHERE key='admin_group_id'").first();
  assert.equal(row, null);

  // 非话题群不能绑定
  await h.mockPatch({
    groups: { "-100999": { id: -100999, title: "普通群", type: "supergroup", is_forum: false, botStatus: "administrator", perms: { can_manage_topics: true } } }
  });
  const nonForumRes = await h.webhook(groupMsg(-100999, 111, "/bind@test_bot", 610002));
  assert.equal(nonForumRes.status, 200);
  let st = await h.mockState();
  assert.ok(st.calls.some(c => c.method === "sendMessage" && String(c.body.text).includes("暂时不能绑定此群")));
  row = await (await h.db()).prepare("SELECT value FROM config WHERE key='admin_group_id'").first();
  assert.equal(row, null);

  // 主管理员在话题群绑定成功
  const bindRes = await h.webhook(groupMsg(gid, 111, "/bind@test_bot", 610003));
  assert.equal(bindRes.status, 200);
  row = await (await h.db()).prepare("SELECT value FROM config WHERE key='admin_group_id'").first();
  assert.equal(String(row.value), String(gid));

  // 默认无需 Turnstile/reCAPTCHA，先走问答验证
  await h.webhook(privateMsg(555, "你好", 610004));
  let u = await (await h.db()).prepare("SELECT user_state, topic_id FROM users WHERE user_id='555'").first();
  assert.equal(u.user_state, "pending_verification");
  assert.equal(u.topic_id, null);

  await answerCurrentQa(h, 555, 610005);
  u = await (await h.db()).prepare("SELECT user_state, topic_id FROM users WHERE user_id='555'").first();
  assert.equal(u.user_state, "verified");

  // 验证后发送真实消息 -> 自动建用户话题并转发
  await h.webhook(privateMsg(555, "需要帮助", 610006));
  u = await (await h.db()).prepare("SELECT user_state, topic_id FROM users WHERE user_id='555'").first();
  assert.ok(u.topic_id, "用户话题 ID 应写入 D1");
  const tid = u.topic_id;
  st = await h.mockState();
  assert.ok(st.calls.some(c => c.method === "forwardMessage" && c.body.message_thread_id === tid && String(c.body.chat_id) === String(gid)));

  // 管理员在话题里回复 -> copyMessage 给对应用户
  await h.webhook(groupMsg(gid, 111, "您好，请问需要什么帮助", 610007, { message_thread_id: Number(tid) }));
  st = await h.mockState();
  assert.ok(
    st.calls.some(c => c.method === "copyMessage" && String(c.body.chat_id) === "555" && String(c.body.from_chat_id) === String(gid)),
    "管理员话题回复应通过 copyMessage 转发给用户 555"
  );

  // 群命令不能被当成回复 copy 给某个用户
  await h.webhook(groupMsg(gid, 111, "/bind@test_bot", 610008, { message_thread_id: Number(tid) }));
  st = await h.mockState();
  const badCopies = st.calls.filter(c => c.method === "copyMessage" && String(c.body.from_chat_id) === String(gid) && Number(c.body.chat_id) !== 555 && Number(c.body.chat_id) !== 111);
  assert.equal(badCopies.length, 0);
});

test("/doctor、回调按钮权限与主管理员专属网页链接 /web", async t => {
  const h = await startHarness();
  t.after(() => h.close());
  await h.setup();

  const dRes = await h.webhook(privateMsg(111, "/doctor", 710001));
  assert.equal(dRes.status, 200);
  let st = await h.mockState();
  assert.ok(st.calls.some(c => c.method === "sendMessage" && String(c.body.text).includes("系统体检报告")));

  const beforeSetWh = st.calls.filter(c => c.method === "setWebhook").length;
  await h.webhook({
    update_id: 710002,
    callback_query: {
      id: "cb1",
      from: { id: 222, first_name: "stranger" },
      data: "config:repair_webhook",
      message: { message_id: 50, chat: { id: 222, type: "private" } }
    }
  });
  st = await h.mockState();
  assert.equal(st.calls.filter(c => c.method === "setWebhook").length, beforeSetWh, "非主管理员点修复按钮不得改 Webhook");
  assert.ok(st.calls.some(c => c.method === "answerCallbackQuery" && c.body.text.includes("主管理员")));

  await h.webhook(privateMsg(111, "/web", 710003));
  st = await h.mockState();
  const linkMsg = st.calls.filter(c => c.method === "sendMessage" && String(c.body.text).includes("/setup?key=")).pop();
  assert.ok(linkMsg, "应私发专属网页链接");
  const key = /[?&]key=([0-9a-f]{48})/.exec(linkMsg.body.text)?.[1];
  assert.ok(key);

  const page = await h.fetch(`/setup?key=${key}`);
  const html = await page.text();
  const csrf = /const CSRF = "([0-9a-f]+)"/.exec(html)[1];
  const r = await h.fetch(`/api/doctor?key=${key}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ csrf, key })
  });
  assert.equal(r.status, 200);
  const report = await r.json();
  assert.ok(Array.isArray(report.checks) && report.checks.length >= 5);
});

test("人机验证缺密钥时绝不静默放行用户，面板轮换只选已配置密钥的模式", async t => {
  const h = await startHarness({ ENABLE_VERIFY: "true" }); // 环境里强制开启但没有任何 Turnstile 密钥
  t.after(() => h.close());
  await h.setup();

  await h.webhook(privateMsg(333, "/start", 810001));
  let u = await (await h.db()).prepare("SELECT user_state FROM users WHERE user_id='333'").first();
  assert.notEqual(u.user_state, "verified", "验证配置异常时不能标记为已验证");

  let st = await h.mockState();
  assert.ok(st.calls.some(c => c.method === "sendMessage" && String(c.body.chat_id) === "333" && String(c.body.text).includes("安全验证组件暂时不可用")));
  assert.ok(st.calls.some(c => c.method === "sendMessage" && String(c.body.chat_id) === "111" && String(c.body.text).includes("验证功能配置异常")));

  // 面板点击轮换模式：没有配置任何验证码密钥时只回到“关闭”并明确提示
  await h.webhook({
    update_id: 810002,
    callback_query: {
      id: "cb-rotate",
      from: { id: 111, first_name: "Admin" },
      data: "config:rotate_mode",
      message: { message_id: 77, chat: { id: 111, type: "private" } }
    }
  });
  st = await h.mockState();
  assert.ok(st.calls.some(c => c.method === "editMessageText" && String(c.body.text).includes("尚未配置 Turnstile、reCAPTCHA 或极验 GeeTest 密钥")));

  const cfg = await (await h.db()).prepare("SELECT value FROM config WHERE key='enable_verify'").first();
  assert.equal(cfg.value, "false");
});

test("切换绑定新群时自动重置旧群话题指针与聚合话题缓存", async t => {
  const h = await startHarness({ ADMIN_GROUP_ID: "-1001234567890" });
  t.after(() => h.close());
  await h.setup();

  const d1 = await h.db();
  await d1.prepare("INSERT INTO users (user_id, user_state, topic_id) VALUES ('777', 'verified', '321')").run();
  await d1.prepare("INSERT INTO config (key, value) VALUES ('unread_topic_id', '999')").run();

  const gidB = -1005555555555;
  await h.mockPatch({
    groups: { [String(gidB)]: { id: gidB, title: "第二客服群", type: "supergroup", is_forum: true, botStatus: "administrator", perms: { can_manage_topics: true } } }
  });
  const r = await h.webhook(groupMsg(gidB, 111, `/bind`, 910001));
  assert.equal(r.status, 200);

  const userRow = await d1.prepare("SELECT topic_id FROM users WHERE user_id='777'").first();
  assert.equal(userRow.topic_id, null);
  const unreadRow = await d1.prepare("SELECT value FROM config WHERE key='unread_topic_id'").first();
  assert.equal(unreadRow.value, "");

  await waitFor(async () => {
    const st = await h.mockState();
    return st.calls.some(c => c.method === "sendMessage" && String(c.body.text).includes("已从旧群"));
  });
  assert.ok(BOT_TOKEN);
});

test("/verify 拒绝非法 nonce 防反射型 XSS，并输出带 nonce 的 CSP", async t => {
  const h = await startHarness({ TURNSTILE_SITE_KEY: "0xSITE", TURNSTILE_SECRET_KEY: "0xSECRET" });
  t.after(() => h.close());

  const evilNonce = "</script><script>globalThis.pwned=1</script>";
  const bad = await h.fetch(`/verify?user_id=123&nonce=${encodeURIComponent(evilNonce)}`);
  assert.equal(bad.status, 400);
  assert.ok(!(await bad.text()).includes("pwned"));

  const ok = await h.fetch("/verify?user_id=123&nonce=abcdefghijklmnop1234");
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get("content-security-policy") || "", /script-src 'nonce-[0-9a-f]+'/);
  const html = await ok.text();
  assert.match(html, /<script nonce="[0-9a-f]+">/);
});

test("开启人机验证后旧的 QA 待答状态不能直接答题绕过，完整 captcha → QA 链路正常", async t => {
  const h = await startHarness({ TURNSTILE_SITE_KEY: "0xSITE", TURNSTILE_SECRET_KEY: "0xSECRET" });
  t.after(() => h.close());
  await h.setup();

  // 用户先在默认纯 QA 模式进入待答状态
  await h.webhook(privateMsg(444, "/start", 920001));
  let u = await (await h.db()).prepare("SELECT user_state FROM users WHERE user_id='444'").first();
  assert.equal(u.user_state, "pending_verification");

  // 主管理员通过面板开启验证码（自动切到已配置密钥的 turnstile）
  await h.webhook({
    update_id: 920002,
    callback_query: {
      id: "cb-enable-cap",
      from: { id: 111, first_name: "Admin" },
      data: "config:rotate_mode",
      message: { message_id: 11, chat: { id: 111, type: "private" } }
    }
  });

  // 旧待答用户直接发答案 2：不能 verified，而应被要求去人机验证
  const bypass = await h.webhook(privateMsg(444, "2", 920003));
  assert.equal(bypass.status, 200);
  u = await (await h.db()).prepare("SELECT user_state, user_info_json FROM users WHERE user_id='444'").first();
  assert.equal(u.user_state, "pending_turnstile");
  const nonce = JSON.parse(u.user_info_json).verify_nonce;
  assert.ok(nonce);

  // 旧缓存页面（未请求 GET /verify、未下发 qa_shown_on_page）：兼容回退到 Bot 聊天内继续答题
  const sub = await h.fetch("/submit_token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      token: "turnstile-token-ok",
      userId: "444",
      nonce,
      initData: signInitData({ id: 444, first_name: "U444" })
    })
  });
  assert.equal(sub.status, 200);
  u = await (await h.db()).prepare("SELECT user_state, user_info_json FROM users WHERE user_id='444'").first();
  assert.equal(u.user_state, "pending_verification");
  assert.equal(JSON.parse(u.user_info_json).qa_after_captcha, true);

  // 此时回答正确答案才真正 verified
  await answerCurrentQa(h, 444, 920004);
  u = await (await h.db()).prepare("SELECT user_state FROM users WHERE user_id='444'").first();
  assert.equal(u.user_state, "verified");
});

test("已验证用户被屏蔽、重置或存在违禁词时，编辑历史私聊消息不会绕过规则通知管理群", async t => {
  const h = await startHarness({ ADMIN_GROUP_ID: "-1001234567890" });
  t.after(() => h.close());
  await h.setup();

  await h.webhook(privateMsg(555, "/start", 930001));
  await answerCurrentQa(h, 555, 930002);
  await h.webhook(privateMsg(555, "建立话题", 930003));
  let st = await h.mockState();
  const baselineNotices = st.calls.filter(c => c.method === "sendMessage" && String(c.body.text).includes("用户修改了消息")).length;
  assert.equal(baselineNotices, 0);

  // 未屏蔽的正常编辑可以收到一次修改提示
  await h.webhook({ update_id: 930004, edited_message: { ...privateMsg(555, "正常修改", 999999).message, text: "正常修改" } });
  st = await h.mockState();
  assert.equal(st.calls.filter(c => c.method === "sendMessage" && String(c.body.text).includes("用户修改了消息")).length, 1);

  // 屏蔽后编辑不再推送
  await (await h.db()).prepare("UPDATE users SET is_blocked=1 WHERE user_id='555'").run();
  await h.webhook({ update_id: 930005, edited_message: { ...privateMsg(555, "屏蔽后偷发改动", 999998).message, text: "屏蔽后偷改" } });
  st = await h.mockState();
  assert.equal(st.calls.filter(c => c.method === "sendMessage" && String(c.body.text).includes("用户修改了消息")).length, 1);

  // 解除屏蔽但 /reset 后（未重新验证）编辑也不推送
  await (await h.db()).prepare("UPDATE users SET is_blocked=0 WHERE user_id='555'").run();
  await h.webhook(privateMsg(111, "/reset 555", 930006));
  await h.webhook({ update_id: 930007, edited_message: { ...privateMsg(555, "重置后偷改", 999997).message, text: "重置后偷改" } });
  st = await h.mockState();
  assert.equal(st.calls.filter(c => c.method === "sendMessage" && String(c.body.text).includes("用户修改了消息")).length, 1);

  // 不存在的用户 /reset 不谎报成功
  await h.webhook(privateMsg(111, "/reset 42424242", 930008));
  st = await h.mockState();
  assert.ok(st.calls.some(c => c.method === "sendMessage" && String(c.body.text).includes("无需重置")));
});

test("欢迎语/题库问题含特殊字符不触发 HTML 解析错误，长屏蔽词按钮不超过 64 字节且可删除", async t => {
  const h = await startHarness();
  t.after(() => h.close());
  await h.setup();

  const click = async (fromId, data, updateId) => {
    return h.webhook({
      update_id: updateId,
      callback_query: { id: `cb${updateId}`, from: { id: fromId, first_name: "U" }, data, message: { message_id: 88, chat: { id: fromId, type: "private" } } }
    });
  };

  // 通过面板设置含未闭合标签与裸 & 的欢迎语，再导入一条含 < 和 & 的题库题
  await click(111, "config:edit:welcome_msg", 940001);
  await h.webhook(privateMsg(111, "你好 <b>老板 & <tag", 940002));
  await h.webhook(privateMsg(111, "/clear_qa", 940003));
  await h.webhook(privateMsg(111, '/import_qa [{"q":"特殊题库题 2 < 3 & <tag 答案请填 ok","a":"ok"}]', 940004));

  const r = await h.webhook(privateMsg(666, "/start", 940005));
  assert.equal(r.status, 200, "自定义文本不应导致 webhook 500 重试循环");
  let st = await h.mockState();
  // 欢迎语第一次 HTML 解析失败降级纯文本，随后收到纯文本题库题（特殊字符原样保留）
  assert.ok(st.calls.some(c => c.method === "sendMessage" && Number(c.body.chat_id) === 666 && c.body.text === "你好 <b>老板 & <tag" && !c.body.parse_mode));
  assert.ok(st.calls.some(c => c.method === "sendMessage" && Number(c.body.chat_id) === 666 && String(c.body.text).includes("特殊题库题 2 < 3 & <tag") && !c.body.parse_mode));
  assert.equal((await (await h.db()).prepare("SELECT user_state FROM users WHERE user_id='666'").first()).user_state, "pending_verification");

  // 添加 50 个汉字的超长屏蔽词（50*3=150 字节），列表按钮回调仍须 <=64 字节
  await click(111, "config:add:kw", 940006);
  const longKw = "禁止词汇".repeat(12) + "中文测试词组结束"; // 50 字
  await h.webhook(privateMsg(111, longKw, 940007));
  await click(111, "config:menu:kw", 940008);

  st = await h.mockState();
  const panelEdit = st.calls.filter(c => (c.method === "editMessageText" || c.method === "sendMessage") && c.body.reply_markup?.inline_keyboard?.some(row => row.some(b => String(b.callback_data || "").startsWith("config:del:kw:")))).pop();
  assert.ok(panelEdit, "应渲染出屏蔽词删除按钮");
  for (const row of panelEdit.body.reply_markup.inline_keyboard) {
    for (const btn of row) {
      if (btn.callback_data) assert.ok(Buffer.byteLength(btn.callback_data, "utf8") <= 64, `回调超长: ${btn.callback_data}`);
    }
  }

  // 点击第一个删除按钮按索引删除成功
  const delCb = panelEdit.body.reply_markup.inline_keyboard.flat().find(b => String(b.callback_data || "").startsWith("config:del:kw:"))?.callback_data;
  assert.ok(delCb);
  await click(111, delCb, 940009);
  const kwCfg = await (await h.db()).prepare("SELECT value FROM config WHERE key='block_keywords'").first();
  assert.deepEqual(JSON.parse(kwCfg.value), []);
});

test("初始化接口 setWebhook 失败时不写入 setup_initialized 锁死匿名重试；doctor 网页按钮携带专属 key", async t => {
  const h = await startHarness();
  t.after(() => h.close());

  await h.fetch("/setup"); // 建表并拿到页面
  const html = await (await h.fetch("/setup")).text();
  const csrf = /const CSRF = "([0-9a-f]+)"/.exec(html)[1];

  await h.mockPatch({ fail: { setWebhook: 1 }, failStatus: 400 });
  const failRes = await h.fetch("/api/setup", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ csrf })
  });
  assert.equal(failRes.status, 207);
  let initFlag = await (await h.db()).prepare("SELECT value FROM config WHERE key='setup_initialized'").first();
  assert.notEqual(initFlag?.value, "true", "Webhook 设置失败不能锁定匿名重试");

  // 立即用同一 CSRF 匿名重试应成功（失败计数已被消费完）
  const okRes = await h.fetch("/api/setup", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ csrf })
  });
  assert.equal(okRes.status, 200);
  initFlag = await (await h.db()).prepare("SELECT value FROM config WHERE key='setup_initialized'").first();
  assert.equal(initFlag?.value, "true");

  // 初始化后私聊 /doctor 里的网页按钮也必须带 key 可直接使用
  await h.webhook(privateMsg(111, "/doctor", 950001));
  const st = await h.mockState();
  const docMsg = st.calls.filter(c => c.method === "sendMessage" && String(c.body.text).includes("系统体检报告")).pop();
  const urlBtn = docMsg.body.reply_markup.inline_keyboard.flat().find(b => b.url && b.url.includes("/setup?key="));
  assert.ok(urlBtn, "体检报告里的网页初始化按钮必须带专属 key");
  const pageHtml = await (await h.fetch(new URL(urlBtn.url).pathname + new URL(urlBtn.url).search)).text();
  const pageCsrf = /const CSRF = "([0-9a-f]+)"/.exec(pageHtml)[1];
  const key = new URL(urlBtn.url).searchParams.get("key");
  const dr = await h.fetch(`/api/doctor?key=${key}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ csrf: pageCsrf, key })
  });
  assert.equal(dr.status, 200);
});

test("Bot 面板内两步填写验证密钥：自动撤回 Secret、打码展示、一键开启并完成真实用户验证", async t => {
  const h = await startHarness(); // 完全不配置任何 TURNSTILE Secrets
  t.after(() => h.close());
  await h.setup();

  const click = async (data, updateId) => h.webhook({
    update_id: updateId,
    callback_query: {
      id: `cbk${updateId}`,
      from: { id: 111, first_name: "Admin" },
      data,
      message: { message_id: 60, chat: { id: 111, type: "private" } }
    }
  });

  await h.webhook(privateMsg(111, "/start", 960001));
  await click("config:menu:base", 960000);
  let st = await h.mockState();
  assert.ok(st.calls.some(c => c.body.reply_markup?.inline_keyboard?.flat().some(b => b.callback_data === "config:menu:keys")), "基础面板应有密钥入口");

  await click("config:menu:keys", 960002);
  st = await h.mockState();
  assert.ok(st.calls.some(c => c.method === "editMessageText" && String(c.body.text).includes("人机验证密钥管理") && String(c.body.text).includes("worker.example.test")));

  await click("config:setup_captcha:turnstile", 960003);
  const siteKey = "0x4AAAAAAA_SITE_KEY_FROM_BOT_123456";
  const secretKey = "0x4AAAAAAA_SECRET_KEY_SUPER_PRIVATE_12345";
  await h.webhook(privateMsg(111, siteKey, 960004));

  const secretFixture = privateMsg(111, secretKey, 960005);
  const secRes = await h.webhook(secretFixture);
  assert.equal(secRes.status, 200);

  st = await h.mockState();
  assert.ok(
    st.calls.some(c => c.method === "deleteMessage" && Number(c.body.message_id) === Number(secretFixture.message.message_id) && Number(c.body.chat_id) === 111),
    "应自动撤回用户刚发的含 Secret 消息"
  );
  const confirmMsg = st.calls.filter(c => c.method === "sendMessage" && Number(c.body.chat_id) === 111 && String(c.body.text).includes("密钥对已保存")).pop();
  assert.ok(confirmMsg, "应收到保存成功确认");
  assert.ok(!confirmMsg.body.text.includes(secretKey), "确认消息不得包含完整 Secret Key");
  assert.ok(confirmMsg.body.text.includes("…"));

  const d1 = await h.db();
  const savedSecret = await d1.prepare("SELECT value FROM config WHERE key='turnstile_secret_key'").first();
  assert.equal(savedSecret.value, secretKey);
  const adminState = await d1.prepare("SELECT value FROM config WHERE key='admin_state:111'").first();
  assert.equal(adminState, null, "密钥输入状态应已清理");

  // 一键开启
  await click("config:enable_captcha:turnstile", 960006);
  const enCfg = await d1.prepare("SELECT value FROM config WHERE key='enable_verify'").first();
  assert.equal(enCfg.value, "true");

  // 新用户发 /start 拿到验证按钮，验证页使用 Bot 里填的 Site Key
  await h.webhook(privateMsg(888, "/start", 960007));
  let uRow = await d1.prepare("SELECT user_state, user_info_json FROM users WHERE user_id='888'").first();
  assert.equal(uRow.user_state, "pending_turnstile");
  const nonce = JSON.parse(uRow.user_info_json).verify_nonce;
  const vPage = await h.fetch(`/verify?user_id=888&nonce=${nonce}`);
  assert.equal(vPage.status, 200);
  const vHtml = await vPage.text();
  assert.ok(vHtml.includes(`data-sitekey="${siteKey}"`), "验证页应使用 D1 中 Bot 保存的 Site Key");
  assert.ok(vHtml.includes('id="q-title"') && vHtml.includes("提交验证"), "验证页应同时包含上方人机验证与下方问答题区");

  // 刷新页面复用同一道题，避免题目中途变化
  const info1 = JSON.parse((await d1.prepare("SELECT user_info_json FROM users WHERE user_id='888'").first()).user_info_json);
  assert.equal(info1.qa_shown_on_page, true);
  assert.ok(!vHtml.includes("qa_expected"), "正确答案不得以会话字段形式下发到前端 HTML");
  await h.fetch(`/verify?user_id=888&nonce=${nonce}`);
  const info2 = JSON.parse((await d1.prepare("SELECT user_info_json FROM users WHERE user_id='888'").first()).user_info_json);
  assert.equal(info2.qa_expected, info1.qa_expected);

  // 一页式提交：人机验证 + 答案一起提交 -> 直接 verified
  const sub = await h.fetch("/submit_token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      token: "ok-token",
      answer: info1.qa_expected,
      userId: "888",
      nonce,
      initData: signInitData({ id: 888, first_name: "U888" })
    })
  });
  assert.equal(sub.status, 200);
  uRow = await d1.prepare("SELECT user_state FROM users WHERE user_id='888'").first();
  assert.equal(uRow.user_state, "verified");
});

test("极验 GeeTest 4.0：Bot 内填 captcha_id/captcha_key、轮换切换、加载 gt4.js、HMAC 二次校验与拒绝场景", async t => {
  const gtId = "647f5ed2ed8acb4be36784e01556bb71";
  const gtKey = "b09a7aafbfd83f73b35a9b530d0337bf";
  const h = await startHarness(); // 无任何 GEETEST Secrets
  t.after(() => h.close());
  await h.setup();
  await h.mockPatch({ geetestCaptchaId: gtId, geetestCaptchaKey: gtKey });

  const click = (data, updateId) => h.webhook({
    update_id: updateId,
    callback_query: {
      id: `cbt${updateId}`,
      from: { id: 111, first_name: "Admin" },
      data,
      message: { message_id: 70, chat: { id: 111, type: "private" } }
    }
  });

  // 面板两步录入
  await click("config:setup_captcha:geetest", 970001);
  await h.webhook(privateMsg(111, gtId, 970002));
  await h.webhook(privateMsg(111, gtKey, 970003));
  const d1 = await h.db();
  assert.equal((await d1.prepare("SELECT value FROM config WHERE key='geetest_captcha_id'").first()).value, gtId);
  assert.equal((await d1.prepare("SELECT value FROM config WHERE key='geetest_captcha_key'").first()).value, gtKey);

  // 一键开启极验
  await click("config:enable_captcha:geetest", 970004);
  assert.equal((await d1.prepare("SELECT value FROM config WHERE key='captcha_mode'").first()).value, "geetest");
  assert.equal((await d1.prepare("SELECT value FROM config WHERE key='enable_verify'").first()).value, "true");

  // 只有极验已配置时，模式轮换在 极验 <-> 关闭 之间切换且标签正确
  await click("config:rotate_mode", 970005);
  assert.equal((await d1.prepare("SELECT value FROM config WHERE key='enable_verify'").first()).value, "false");
  await click("config:rotate_mode", 970006);
  assert.equal((await d1.prepare("SELECT value FROM config WHERE key='enable_verify'").first()).value, "true");
  let st = await h.mockState();
  assert.ok(st.calls.some(c => String(c.body.text || "").includes("已切换: 极验 GeeTest 4.0")));

  // 普通用户验证页加载官方 gt4.js 且 CSP 放行 geetest 域名
  await h.webhook(privateMsg(999, "/start", 970007));
  let u = await d1.prepare("SELECT user_state, user_info_json FROM users WHERE user_id='999'").first();
  assert.equal(u.user_state, "pending_turnstile");
  const nonce = JSON.parse(u.user_info_json).verify_nonce;
  const vRes = await h.fetch(`/verify?user_id=999&nonce=${nonce}`);
  assert.equal(vRes.status, 200);
  assert.ok((vRes.headers.get("content-security-policy") || "").includes("https://*.geetest.com"));
  const vHtml = await vRes.text();
  assert.ok(vHtml.includes("https://static.geetest.com/v4/gt4.js"));
  assert.ok(vHtml.includes("initGeetest4"));
  assert.ok(vHtml.includes(gtId));

  // 一页式合并页面断言：人机验证在上、题目在下
  assert.ok(vHtml.includes('id="q-title"') && vHtml.includes('id="submit-btn"'));
  const info999 = JSON.parse((await d1.prepare("SELECT user_info_json FROM users WHERE user_id='999'").first()).user_info_json);
  assert.equal(info999.qa_shown_on_page, true);

  const genTime = String(Math.floor(Date.now() / 1000));

  // 先故意答错：直接拒绝且不消耗极验 pass_token，nonce 也保留，前端可只改答案再提交
  const wrongSub = await h.fetch("/submit_token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      lot_number: "lot_wrong_unused",
      captcha_output: "captcha_output_demo",
      pass_token: "pass_token_demo",
      gen_time: genTime,
      answer: "绝对错误答案XYZ_987",
      userId: "999",
      nonce,
      initData: signInitData({ id: 999, first_name: "U999" })
    })
  });
  assert.equal(wrongSub.status, 400);
  const wrongJson = await wrongSub.json();
  assert.equal(wrongJson.success, false);
  assert.equal(wrongJson.needCaptchaReset, false);
  assert.ok(String(wrongJson.msg).includes("答案错误"));
  st = await h.mockState();
  assert.equal(st.calls.filter(c => c.method === "geetest_validate").length, 0, "答错时不应浪费调用极验二次校验接口");
  const afterWrongInfo = JSON.parse((await d1.prepare("SELECT user_info_json FROM users WHERE user_id='999'").first()).user_info_json);
  assert.equal(afterWrongInfo.verify_nonce, nonce, "答错不应消费 nonce");

  // 改成正确答案后一次提交：同时通过极验 + 题库 -> verified
  const goodSub = await h.fetch("/submit_token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      lot_number: "lot_good_0001",
      captcha_output: "captcha_output_demo",
      pass_token: "pass_token_demo",
      gen_time: genTime,
      answer: info999.qa_expected,
      userId: "999",
      nonce,
      initData: signInitData({ id: 999, first_name: "U999" })
    })
  });
  assert.equal(goodSub.status, 200, await goodSub.clone().text());
  assert.equal((await goodSub.json()).success, true);

  st = await h.mockState();
  const gtCalls = st.calls.filter(c => c.method === "geetest_validate");
  assert.equal(gtCalls.length, 1, "只有答对后才调用极验二次校验接口");
  assert.ok(gtCalls[0].url.includes("captcha_id=" + gtId));
  assert.match(gtCalls[0].body.sign_token, /^[0-9a-f]{64}$/);

  u = await d1.prepare("SELECT user_state, user_info_json FROM users WHERE user_id='999'").first();
  assert.equal(u.user_state, "verified");

  // 另一个用户：人机验证结果 result=fail 时（即使答案正确）也不应放行
  await h.mockPatch({ geetestForceResult: "fail", geetestReason: "pass_token expire" });
  await h.webhook(privateMsg(998, "/start", 970008));
  const u998nonce = JSON.parse((await d1.prepare("SELECT user_info_json FROM users WHERE user_id='998'").first()).user_info_json).verify_nonce;
  await h.fetch(`/verify?user_id=998&nonce=${u998nonce}`);
  const u998 = await d1.prepare("SELECT user_info_json FROM users WHERE user_id='998'").first();
  const info998 = JSON.parse(u998.user_info_json);
  const nonce998 = info998.verify_nonce;
  const badSub = await h.fetch("/submit_token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      lot_number: "lot_bad_0002",
      captcha_output: "captcha_output_demo",
      pass_token: "pass_token_demo",
      gen_time: genTime,
      answer: info998.qa_expected,
      userId: "998",
      nonce: nonce998,
      initData: signInitData({ id: 998, first_name: "U998" })
    })
  });
  assert.equal(badSub.status, 400);
  const row998 = await d1.prepare("SELECT user_state FROM users WHERE user_id='998'").first();
  assert.equal(row998.user_state, "pending_turnstile", "极验返回失败不得标记已验证");
});

test("内置 50 题库随机抽题会话绑定、导入/预览/清空与清空后默认题兜底", async t => {
  const h = await startHarness();
  t.after(() => h.close());
  await h.setup();

  const d1 = await h.db();
  const cnt0 = await d1.prepare("SELECT COUNT(*) AS c FROM question_bank").first();
  assert.equal(Number(cnt0.c), 50, "首次初始化应自动内置 50 道题");

  // 非管理员不能导入题库
  await h.webhook(privateMsg(777, '/import_qa [{"q":"坏题","a":"坏"}]', 980001));
  assert.equal(Number((await d1.prepare("SELECT COUNT(*) AS c FROM question_bank").first()).c), 50);

  // 主管理员 JSON 导入（含自定义题与选择题两种格式 + 1 条格式错误）
  const payload = JSON.stringify([
    { q: "自定义专项题甲：8 加 9 等于几（只填数字）？", a: "17" },
    { q: "测试选择题：哪种颜色是植物叶子的常见颜色？", options: ["蓝色", "绿色", "黑色"], a: "绿色" },
    { q: "", a: "缺问题" }
  ]);
  await h.webhook(privateMsg(111, `/import_qa ${payload}`, 980002));
  let st = await h.mockState();
  assert.ok(st.calls.some(c => String(c.body.text || "").includes("新增：2 道") && String(c.body.text).includes("当前题库总数：52")));
  assert.equal(Number((await d1.prepare("SELECT COUNT(*) AS c FROM question_bank").first()).c), 52);

  // 选择题在题库里的存储格式与原 Guard 一致
  const selRow = await d1.prepare("SELECT question, answer FROM question_bank WHERE answer='绿色'").first();
  assert.equal(JSON.parse(selRow.question).type, "select");

  // 面板查看题库与预览
  await h.webhook({
    update_id: 980003,
    callback_query: { id: "cbqa1", from: { id: 111 }, data: "config:menu:qa", message: { message_id: 81, chat: { id: 111, type: "private" } } }
  });
  await h.webhook({
    update_id: 980004,
    callback_query: { id: "cbqa2", from: { id: 111 }, data: "config:preview_qa", message: { message_id: 81, chat: { id: 111, type: "private" } } }
  });
  st = await h.mockState();
  assert.ok(st.calls.some(c => String(c.body.text || "").includes("随机预览")));

  // 随机抽题并把正确答案与当前用户会话绑定
  await h.webhook(privateMsg(701, "/start", 980005));
  const u701 = await d1.prepare("SELECT user_state, user_info_json FROM users WHERE user_id='701'").first();
  assert.equal(u701.user_state, "pending_verification");
  const exp701 = JSON.parse(u701.user_info_json).qa_expected;
  assert.ok(exp701 && String(exp701).length > 0);

  // 错误答案不能通过
  await h.webhook(privateMsg(701, "肯定不对的错答案XYZ", 980006));
  assert.equal((await d1.prepare("SELECT user_state FROM users WHERE user_id='701'").first()).user_state, "pending_verification");
  await answerCurrentQa(h, 701, 980007);
  assert.equal((await d1.prepare("SELECT user_state FROM users WHERE user_id='701'").first()).user_state, "verified");

  // /clear_qa 清空后不再自动重灌：题库为空时临时放行并私聊提醒管理员补充，不卡死也不再用固定 1+1 题
  await h.webhook(privateMsg(111, "/clear_qa", 980008));
  assert.equal(Number((await d1.prepare("SELECT COUNT(*) AS c FROM question_bank").first()).c), 0);
  await h.webhook(privateMsg(702, "/start", 980009));
  const u702 = await d1.prepare("SELECT user_state, user_info_json FROM users WHERE user_id='702'").first();
  assert.equal(u702.user_state, "verified", "空题库时用户临时放行");
  st = await h.mockState();
  assert.ok(st.calls.some(c => Number(c.body.chat_id) === 111 && String(c.body.text).includes("题库当前为空")));
});

test("通过 .json 文件说明中的 /import_qa 上传题库（getFile + 文件下载解析）", async t => {
  const h = await startHarness();
  t.after(() => h.close());
  await h.setup();

  const fileRows = [{ q: "文件题库专项：7 乘 7 等于几（只填数字）？", a: "49" }];
  await h.mockPatch({ fileText: JSON.stringify(fileRows) });
  const base = privateMsg(111, "", 990001);
  base.message.text = undefined;
  base.message.caption = "/import_qa";
  base.message.document = { file_id: "doc_file_1", file_name: "questions.json", file_size: 80 };

  const r = await h.webhook(base);
  assert.equal(r.status, 200);
  const st = await h.mockState();
  assert.ok(st.calls.some(c => c.method === "getFile" && c.body.file_id === "doc_file_1"));
  assert.ok(st.calls.some(c => c.method === "downloadFile"));
  assert.ok(st.calls.some(c => String(c.body?.text || "").includes("新增：1 道")));

  const d1 = await h.db();
  const row = await d1.prepare("SELECT answer FROM question_bank WHERE question = ?").bind("文件题库专项：7 乘 7 等于几（只填数字）？").first();
  assert.equal(row.answer, "49");
});

test("两模块规则：旧 enable_qa_verify=false 不再抑制题库；两个开关全关直接放行；只开题库聊天内答题", async t => {
  // 1. 在 D1 预先塞入旧的 enable_qa_verify=false（复现用户之前踩坑的状态）
  const h = await startHarness({ ADMIN_GROUP_ID: "-1001234567890" });
  t.after(() => h.close());
  const d1 = await h.db();
  await d1.exec("CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT); INSERT OR REPLACE INTO config (key, value) VALUES ('enable_qa_verify', 'false');");
  await h.setup();

  await h.webhook(privateMsg(3001, "/start", 991001));
  assert.equal((await d1.prepare("SELECT user_state FROM users WHERE user_id='3001'").first()).user_state, "pending_verification", "旧总开关为 false 也不影响题库验证开启时出题");
  await answerCurrentQa(h, 3001, 991002);
  assert.equal((await d1.prepare("SELECT user_state FROM users WHERE user_id='3001'").first()).user_state, "verified");

  // 2. 关闭题库验证后，两个验证模块都关 -> /start 直接 verified，发消息直接转发
  await h.webhook({
    update_id: 991003,
    callback_query: { id: "cboff", from: { id: 111 }, data: "config:toggle:qa_bank_enabled:false", message: { message_id: 90, chat: { id: 111, type: "private" } } }
  });
  assert.equal((await d1.prepare("SELECT value FROM config WHERE key='qa_bank_enabled'").first()).value, "false");
  await h.webhook(privateMsg(3002, "/start", 991004));
  assert.equal((await d1.prepare("SELECT user_state FROM users WHERE user_id='3002'").first()).user_state, "verified");
  await h.webhook(privateMsg(3002, "直接咨询问题", 991005));
  const st = await h.mockState();
  assert.ok(st.calls.some(c => c.method === "forwardMessage"), "两开关关闭时直接转发无需验证");
});
