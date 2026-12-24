import { getRandomBankQuestion, getUser, updUser } from "./db.js";
import { acquireLocalLock } from "./config.js";
import { api } from "./telegram.js";

async function notifyEmptyBank(env) {
  if (!acquireLocalLock("qa_bank_empty_admin_alert", 3_600_000)) return;
  for (const adminId of String(env.ADMIN_IDS || "").split(/[,，]/).map(s => s.trim()).filter(Boolean)) {
    await api(env.BOT_TOKEN, "sendMessage", {
      chat_id: adminId,
      text: "⚠️ 题库当前为空，触发了题库验证的用户已被临时放行。\n请到 /start → 基础 → 问答题库 补充题目，或点击「恢复内置 50 题」。"
    }).catch(() => {});
  }
}

const LETTERS = "ABCDEFGH";

function shuffle(items) {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const rnd = new Uint32Array(1);
    crypto.getRandomValues(rnd);
    const j = rnd[0] % (i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function parseSelectQuestion(rawQuestion) {
  if (typeof rawQuestion !== "string") return null;
  const s = rawQuestion.trim();
  if (!s.startsWith("{")) return null;
  try {
    const obj = JSON.parse(s);
    if (obj && obj.type === "select" && typeof obj.text === "string" && Array.isArray(obj.options)) return obj;
  } catch {}
  return null;
}

function normalizeAnswerForOptions(answer, options) {
  const a = String(answer ?? "").trim();
  if (/^[A-Ha-h]$/.test(a)) {
    const idx = LETTERS.indexOf(a.toUpperCase());
    if (idx < 0 || idx >= options.length) return a;
    return String(options[idx]);
  }
  return a;
}

// 构造一次会话题目：选择题会重新洗牌选项并返回展示文本；expected 始终为正确答案的真实内容
export function buildSessionFromRow(row) {
  const sel = parseSelectQuestion(row.question);
  if (sel) {
    const opts = sel.options.map(o => String(o).trim()).filter(Boolean);
    const expected = normalizeAnswerForOptions(row.answer, opts);
    const shuffled = shuffle(opts);
    const optionLines = shuffled.map((o, i) => `${LETTERS[i]}. ${o}`).join("\n");
    return {
      prompt: sel.text.trim(),
      displayOptions: shuffled,
      questionText: `${sel.text.trim()}\n\n${optionLines}\n\n（直接回复选项字母或选项内容均可）`,
      expected,
      options: shuffled
    };
  }
  const plainPrompt = String(row.question || "").trim();
  return {
    prompt: plainPrompt,
    displayOptions: null,
    questionText: plainPrompt,
    expected: String(row.answer ?? "").trim(),
    options: null
  };
}

// 在 /verify 页面打开时抽一道题并绑定 expected_answer（页面只展示题干与选项，绝不下发正确答案）
// 刷新页面时复用同一道题，避免用户看到题目中途变化；点提交才消费 nonce 和验证状态
export async function preparePageQaForUser(userId, env) {
  const u = await getUser(userId, env);
  const info = u.user_info || {};
  if (info.qa_shown_on_page && info.qa_page_prompt && info.qa_expected !== undefined && info.qa_expected !== "") {
    return {
      prompt: String(info.qa_page_prompt),
      displayOptions: Array.isArray(info.qa_page_display_options) ? info.qa_page_display_options : null
    };
  }

  const row = await getRandomBankQuestion(env);
  if (!row) {
    await notifyEmptyBank(env);
    return null;
  }
  const s = buildSessionFromRow(row);

  await updUser(userId, {
    user_info: {
      qa_expected: s.expected,
      qa_options: s.displayOptions,
      qa_shown_on_page: true,
      qa_page_prompt: s.prompt,
      qa_page_display_options: s.displayOptions
    }
  }, env);

  return { prompt: s.prompt, displayOptions: s.displayOptions };
}

// 给用户抽取并下发一道题库问答，同时把 expected_answer 与该会话绑定
// 题库为空时临时放行并告警管理员，不再使用固定默认题兜底
export async function assignQaQuestion(userId, env, { afterCaptcha = false } = {}) {
  const row = await getRandomBankQuestion(env);
  if (!row) {
    await notifyEmptyBank(env);
    await updUser(userId, {
      user_state: "verified",
      user_info: { qa_expected: "", qa_options: null, qa_after_captcha: false, qa_shown_on_page: false, verify_nonce: "", verify_nonce_ts: 0 }
    }, env);
    await api(env.BOT_TOKEN, "sendMessage", {
      chat_id: userId,
      text: "✅ 题库正在维护，本次已为您放行，请直接发送消息以联系管理员。"
    }).catch(() => {});
    return { usedBank: false, empty: true };
  }

  const session = buildSessionFromRow(row);

  // 先落库 expected，再发题；若发送失败则 Webhook 重试会重新抽题并更新状态
  await updUser(userId, {
    user_state: "pending_verification",
    user_info: {
      qa_expected: session.expected,
      qa_options: session.options,
      qa_after_captcha: !!afterCaptcha,
      qa_shown_on_page: false,
      qa_page_prompt: "",
      qa_page_display_options: null
    }
  }, env);

  await api(env.BOT_TOKEN, "sendMessage", {
    chat_id: userId,
    text: "❓ 安全提问\n" + session.questionText
  });
  return { usedBank: true, ...session };
}

const normAns = s => String(s ?? "").trim().toLowerCase().replace(/\s+/g, "");

// 判题：支持会话内 expected_answer、忽略首尾/内部空格与大小写；选择题额外支持 A/B/C/D 字母作答
export function checkSessionAnswer(user, rawAnswer, fallbackAnswer) {
  const info = user?.user_info || {};
  const expected = info.qa_expected !== undefined && info.qa_expected !== null && String(info.qa_expected) !== ""
    ? String(info.qa_expected)
    : String(fallbackAnswer ?? "");
  const given = String(rawAnswer ?? "");

  if (normAns(given) === normAns(expected)) return true;

  const rawTrim = given.trim().toUpperCase();
  if (/^[A-H]$/.test(rawTrim) && Array.isArray(info.qa_options)) {
    const idx = LETTERS.indexOf(rawTrim);
    if (idx >= 0 && info.qa_options[idx] !== undefined) {
      return normAns(info.qa_options[idx]) === normAns(expected);
    }
  }
  return false;
}

function cleanOptionList(options) {
  if (!Array.isArray(options)) return null;
  const opts = options.map(o => String(o ?? "").trim()).filter(Boolean);
  return opts.length >= 2 && opts.length <= 8 ? opts : null;
}

// 兼容原 Guard 的 {q, a}、{question, answer}、[q, a]，以及内嵌/对象的 select 结构
export function normalizeImportItem(item) {
  let rawQ;
  let rawA;
  let explicitOptions = null;

  if (Array.isArray(item)) {
    [rawQ, rawA] = item;
  } else if (item && typeof item === "object") {
    rawQ = item.q ?? item.question;
    rawA = item.a ?? item.answer;
    if (Array.isArray(item.options)) {
      rawQ = item.text ?? item.q ?? item.question;
      explicitOptions = item.options;
    }
  } else {
    return null;
  }

  let rowQuestion = "";
  let opts = explicitOptions ? cleanOptionList(explicitOptions) : null;

  if (rawQ && typeof rawQ === "object" && rawQ.type === "select") {
    opts = cleanOptionList(rawQ.options);
    rawQ = rawQ.text;
  } else if (typeof rawQ === "string" && rawQ.trim().startsWith("{")) {
    const parsedSel = parseSelectQuestion(rawQ);
    if (parsedSel) opts = cleanOptionList(parsedSel.options);
  }

  if (opts) {
    const textPart = typeof rawQ === "string"
      ? (parseSelectQuestion(rawQ)?.text || rawQ).trim()
      : "";
    if (!textPart || textPart.length > 500) return null;
    const answer = normalizeAnswerForOptions(rawA, opts);
    if (!answer || answer.length > 120) return null;
    rowQuestion = JSON.stringify({ type: "select", text: textPart, options: opts });
    return { question: rowQuestion, answer };
  }

  const qText = String(rawQ ?? "").trim();
  const aText = String(rawA ?? "").trim();
  if (!qText || qText.length > 600 || !aText || aText.length > 120) return null;
  return { question: qText, answer: aText };
}

export function parseImportPayload(text) {
  let s = String(text || "").trim();
  if (!s) return { rows: [], invalid: 0, error: "未找到 JSON 内容。请直接附在 /import_qa 后面、回复包含 JSON 的消息，或回复一个 .json 文件发送 /import_qa。" };

  // 允许去掉 Markdown ```json 代码块包裹
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(s);
  if (fence) s = fence[1].trim();

  let parsed;
  try {
    parsed = JSON.parse(s);
  } catch (e) {
    return { rows: [], invalid: 1, error: "JSON 解析失败：" + (e?.message || e) };
  }

  const list = Array.isArray(parsed) ? parsed : (parsed && typeof parsed === "object" ? [parsed] : null);
  if (!list) return { rows: [], invalid: 1, error: "JSON 顶层必须是数组（如 [{\"q\":\"...\",\"a\":\"...\"}]）。" };

  const rows = [];
  const seen = new Set();
  let invalid = 0;
  for (const item of list) {
    const r = normalizeImportItem(item);
    if (!r || seen.has(r.question)) {
      invalid += 1; // 格式错误或同一批内重复
    } else {
      seen.add(r.question);
      rows.push(r);
    }
  }
  return { rows, invalid, error: "" };
}

export async function readImportTextFromMessage(msg, argsText, env) {
  if (argsText && argsText.trim()) return argsText.trim();

  const replied = msg.reply_to_message;
  if (replied?.text && replied.text.trim()) return replied.text.trim();

  const doc = msg.document || replied?.document;
  if (doc) {
    if (doc.file_size && Number(doc.file_size) > 2 * 1024 * 1024) throw new Error("题库文件过大（上限 2MB）");
    const file = await api(env.BOT_TOKEN, "getFile", { file_id: doc.file_id });
    if (!file?.file_path) throw new Error("Telegram getFile 未返回文件路径");
    const r = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${file.file_path}`, {
      signal: typeof AbortSignal !== "undefined" ? AbortSignal.timeout(20_000) : undefined
    });
    if (!r.ok) throw new Error(`下载题库文件失败 (HTTP ${r.status})`);
    return r.text();
  }

  return "";
}
