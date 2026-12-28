import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = path.join(ROOT, "dist", "worker.js");

const MOCK_SCRIPT = `
let state, calls;
function resetState() {
  state = {
    bot: { id: 999001, username: "test_bot", first_name: "TestBot" },
    webhook: { url: "", secretToken: "", allowed_updates: [] },
    nextTopic: 5000,
    nextMsg: 9000,
    fail: {},
    groups: {
      "-1001234567890": { id: -1001234567890, title: "默认客服群", type: "supergroup", is_forum: true, botStatus: "administrator", perms: { can_manage_topics: true, can_pin_messages: true, can_delete_messages: true } }
    }
  };
  calls = [];
}
resetState();

function merge(target, patch) {
  for (const [k, v] of Object.entries(patch || {})) {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      if (!target[k] || typeof target[k] !== "object") target[k] = {};
      merge(target[k], v);
    } else target[k] = v;
  }
  return target;
}

function htmlTagError(txt) {
  const allowed = new Set(['b','strong','i','em','u','ins','s','strike','del','span','a','code','pre','blockquote','tg-emoji','tg-spoiler']);
  const re = /<(\\/?)([A-Za-z0-9\\u4e00-\\u9fff][A-Za-z0-9\\u4e00-\\u9fff_-]*)(?=[\\s>])/g;
  let m;
  while ((m = re.exec(txt))) {
    const tag = m[2].toLowerCase();
    if (!allowed.has(tag)) return 'Bad Request: can\\'t parse entities: Unsupported start tag "' + tag + '"';
  }
  const openB = (txt.match(/<b>/g) || []).length;
  const closeB = (txt.match(/<\\/b>/g) || []).length;
  const badEntity = /&(?!(amp|lt|gt|quot|#39);)/.test(txt);
  if (openB !== closeB || badEntity) return "Bad Request: can't parse entities";
  return null;
}

export default {
  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === "/__state") return Response.json({ state, calls });
    if (u.pathname === "/__patch" && req.method === "POST") {
      merge(state, await req.json());
      return Response.json({ ok: true });
    }

    if (u.hostname === "api.telegram.org" && u.pathname.includes("/file/bot")) {
      calls.push({ method: "downloadFile", url: u.href, body: {} });
      return new Response(state.fileText || "[]", { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    }

    if (u.hostname === "api.telegram.org") {
      const method = u.pathname.split("/").pop();
      const body = await req.json().catch(() => ({}));
      calls.push({ method, body, token: u.pathname.split("/")[2] });

      const failCount = Number(state.fail[method] || 0);
      if (failCount > 0) {
        state.fail[method] = failCount - 1;
        const status = Number(state.failStatus || 403);
        const code = status >= 500 ? 500 : status;
        return Response.json({ ok: false, error_code: code, description: "mock injected failure: " + method }, { status });
      }

      switch (method) {
        case "getMe": return Response.json({ ok: true, result: state.bot });
        case "getFile": return Response.json({ ok: true, result: { file_id: body.file_id, file_path: "documents/bank.json" } });
        case "setWebhook":
          state.webhook = {
            url: body.url || "",
            secretToken: body.secret_token || "",
            allowed_updates: body.allowed_updates || []
          };
          return Response.json({ ok: true, result: true });
        case "getWebhookInfo":
          return Response.json({ ok: true, result: { url: state.webhook.url, pending_update_count: 0, allowed_updates: state.webhook.allowed_updates, ...(state.webhookExtra || {}) } });
        case "deleteWebhook":
          state.webhook = { url: "", secretToken: "", allowed_updates: [] };
          state.webhookExtra = {};
          return Response.json({ ok: true, result: true });
        case "getChat": {
          const g = state.groups[String(body.chat_id)];
          if (!g) return Response.json({ ok: false, error_code: 400, description: "Bad Request: chat not found" }, { status: 400 });
          return Response.json({ ok: true, result: { id: g.id, title: g.title, type: g.type, is_forum: g.is_forum } });
        }
        case "getChatMember": {
          const g = state.groups[String(body.chat_id)] || {};
          if (Number(body.user_id) === state.bot.id) {
            return Response.json({ ok: true, result: { status: g.botStatus || "left", user: state.bot, ...g.perms } });
          }
          return Response.json({ ok: true, result: { status: "member", user: { id: body.user_id } } });
        }
        case "createForumTopic":
          state.nextTopic += 1;
          return Response.json({ ok: true, result: { message_thread_id: state.nextTopic, name: body.name } });
        case "sendMessage":
        case "editMessageText": {
          const txt = String(body.text || "");
          if (body.parse_mode === "HTML") {
            const err = htmlTagError(txt);
            if (err) return Response.json({ ok: false, error_code: 400, description: err }, { status: 400 });
          }
          state.nextMsg += 1;
          return Response.json({ ok: true, result: { message_id: body.message_id || state.nextMsg, chat: { id: body.chat_id }, text: txt } });
        }
        default:
          return Response.json({ ok: true, result: { message_id: 1 } });
      }
    }

    if (u.hostname === "gcaptcha4.geetest.com") {
      const form = new URLSearchParams(await req.text());
      const params = {};
      for (const [k, v] of form.entries()) params[k] = v;
      calls.push({ method: "geetest_validate", url: u.href, body: params });

      let sigOk = true;
      if (state.geetestCaptchaKey) {
        const keyBytes = new TextEncoder().encode(state.geetestCaptchaKey);
        const msgBytes = new TextEncoder().encode(params.lot_number || "");
        const ck = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
        const digest = new Uint8Array(await crypto.subtle.sign("HMAC", ck, msgBytes));
        const hex = Array.from(digest).map(b => b.toString(16).padStart(2, "0")).join("");
        sigOk = hex === params.sign_token && u.searchParams.get("captcha_id") === state.geetestCaptchaId;
      }
      const pass = sigOk && state.geetestForceResult !== "fail" && state.geetestReason !== "bypass status";
      return Response.json({
        status: state.geetestHttpStatusField || "success",
        result: pass ? "success" : "fail",
        reason: pass ? "" : state.geetestReason || (sigOk ? "mock rejected" : "mock invalid sign_token"),
        captcha_args: {}
      });
    }

    if (u.hostname.includes("challenges.cloudflare.com") || u.hostname.includes("google.com")) {
      const ct = req.headers.get("content-type") || "";
      const raw = await req.text();
      calls.push({ method: "captcha_siteverify", host: u.hostname, contentType: ct, raw });
      return Response.json({ success: true });
    }
    return new Response("Unexpected outbound URL: " + u.href, { status: 502 });
  }
};
`;

export const ORIGIN = "https://worker.example.test";
export const BOT_TOKEN = "123456:TEST_TOKEN_ABCDEFGHIJKLMNOP";

export function expectedSecret(token = BOT_TOKEN) {
  return crypto.createHmac("sha256", token).update("tg-chat-bot-d1:webhook-secret:v1").digest("hex");
}

export async function startHarness(extraEnv = {}) {
  const dbId = crypto.randomUUID();
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          name: "main",
          scriptPath: DIST,
          modules: true,
          compatibilityDate: "2025-12-01",
          d1Databases: { TG_BOT_DB: dbId },
          bindings: {
            BOT_TOKEN,
            ADMIN_IDS: "111",
            ADMIN_GROUP_ID: "",
            ...extraEnv
          },
          outboundService: "mock-tg"
        },
        {
          name: "mock-tg",
          script: MOCK_SCRIPT,
          modules: true,
          compatibilityDate: "2025-12-01"
        }
      ]
    })
  );

  const mock = await mf.getWorker("mock-tg");

  return {
    mf,
    async close() {
      await mf.dispose();
    },
    async fetch(path, init = {}) {
      return mf.dispatchFetch(ORIGIN + path, init);
    },
    async db() {
      return mf.getD1Database("TG_BOT_DB", "main");
    },
    async mockState() {
      return (await mock.fetch("http://mock-tg/__state")).json();
    },
    async mockPatch(patch) {
      await mock.fetch("http://mock-tg/__patch", { method: "POST", body: JSON.stringify(patch) });
    },
    async setup() {
      const page = await this.fetch("/setup");
      const html = await page.text();
      const m = /const CSRF = "([0-9a-f]+)"/.exec(html);
      if (!m) throw new Error("setup page missing CSRF token: " + html.slice(0, 300));
      const res = await this.fetch("/api/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ORIGIN },
        body: JSON.stringify({ csrf: m[1] })
      });
      const json = await res.json();
      return { status: res.status, json, csrf: m[1] };
    },
    async webhook(update, opts = {}) {
      const headers = {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": opts.secret !== undefined ? opts.secret : expectedSecret()
      };
      const res = await this.fetch(opts.path || "/webhook", { method: "POST", headers, body: JSON.stringify(update) });
      return { status: res.status, text: await res.text() };
    }
  };
}

export function privateMsg(fromId, text, updateId = Math.floor(Math.random() * 1e8) + 1000, extra = {}) {
  return {
    update_id: updateId,
    message: {
      message_id: Math.floor(Math.random() * 100000) + 1,
      date: Math.floor(Date.now() / 1000),
      chat: { id: fromId, type: "private" },
      from: { id: fromId, first_name: `U${fromId}` },
      text,
      ...extra
    }
  };
}

export function groupMsg(groupId, fromId, text, updateId = Math.floor(Math.random() * 1e8) + 1000, extra = {}) {
  return {
    update_id: updateId,
    message: {
      message_id: Math.floor(Math.random() * 100000) + 1,
      date: Math.floor(Date.now() / 1000),
      chat: { id: groupId, type: "supergroup", title: "默认客服群" },
      from: { id: fromId, first_name: `U${fromId}` },
      text,
      ...extra
    }
  };
}

export async function waitFor(fn, timeoutMs = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await fn();
    if (v) return v;
    await new Promise(r => setTimeout(r, 60));
  }
  throw new Error("waitFor timed out");
}
