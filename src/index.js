import { claimUpdate, ensureDatabase, releaseUpdateClaim, runMaintenance } from "./db.js";
import { isTelegramWebhook } from "./telegram.js";
import { handleUpdate } from "./bot.js";
import { handleTokenSubmit, handleVerifyPage } from "./verify.js";
import {
  handleReadonlyDoctorApi,
  handleSetupApi,
  renderLandingPage,
  renderSetupPage,
  runHealth
} from "./setup.js";
import { jsonResponse } from "./utils.js";

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    try {
      if (req.method === "GET" || req.method === "HEAD") {
        if (path === "/healthz") {
          const h = await runHealth(env);
          return jsonResponse(h, h.ok ? 200 : 503);
        }
        if (path === "/") return renderLandingPage();
        if (path === "/setup") {
          // 页面本身不依赖外部参数；表未建时先尽力确保 schema，失败仍渲染页面让按钮给出明确诊断
          await ensureDatabase(env, ctx).catch(() => {});
          return await renderSetupPage(req, env);
        }
        if (path === "/verify") {
          await ensureDatabase(env, ctx).catch(() => {});
          return await handleVerifyPage(url, env);
        }
      }

      if (req.method === "POST") {
        if (path === "/api/setup") return await handleSetupApi(req, env, ctx);
        if (path === "/api/doctor") return await handleReadonlyDoctorApi(req, env, ctx);

        if (path === "/submit_token") {
          try {
            await ensureDatabase(env, ctx);
          } catch (e) {
            return jsonResponse({ success: false, error: "数据库暂不可用" }, 503);
          }
          return await handleTokenSubmit(req, env);
        }

        // 兼容旧版把 webhook 设在根路径 / 的部署；新部署统一使用 /webhook
        if (path === "/webhook" || path === "/") {
          if (!(await isTelegramWebhook(req, env))) {
            return new Response("Forbidden", { status: 403 });
          }

          let update;
          try {
            update = await req.json();
          } catch {
            return new Response("Bad Request", { status: 400 });
          }
          if (!update || typeof update !== "object" || Array.isArray(update)) {
            return new Response("Bad Request", { status: 400 });
          }

          try {
            await ensureDatabase(env, ctx);
          } catch (e) {
            console.error("Database not ready:", e?.message || e);
            return new Response("Service Unavailable", { status: 503, headers: { "Retry-After": "5" } });
          }

          let claim;
          try {
            claim = await claimUpdate(update, env);
          } catch (e) {
            console.error("Update claim failed:", e?.message || e);
            return new Response("Service Unavailable", { status: 503, headers: { "Retry-After": "5" } });
          }

          // 已处理过的 update 直接确认，不重复执行业务
          if (!claim.claimed) return new Response("OK", { status: 200 });

          try {
            // 同步处理完再返回 200；失败时释放幂等占位并返回 5xx，让 Telegram 重推而不是静默丢消息
            await handleUpdate(update, env, ctx, url.origin);
            return new Response("OK", { status: 200 });
          } catch (e) {
            console.error("Update handling failed:", update.update_id, e?.stack || e);
            if (e?.isTelegramClientError) {
              // 永久性 Telegram 4xx 错误（非 429）：重推也只会反复失败。保留幂等位并确认 200，避免单条毒消息卡死整个 Bot 队列
              console.warn("Skip non-retryable Telegram 4xx update without retry:", update.update_id, e.message);
              return new Response("OK (non-retryable skipped)", { status: 200 });
            }
            // 网络 / 5xx / 数据库等临时故障：释放幂等占位并返回 500 让 Telegram 稍后重推
            await releaseUpdateClaim(claim.id, env);
            return new Response("Internal Error", { status: 500 });
          }
        }
      }

      return new Response("404 Not Found", { status: 404 });
    } catch (e) {
      console.error("Critical Worker Error:", e);
      return new Response("Internal Server Error", { status: 500 });
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        await ensureDatabase(env, ctx);
        await runMaintenance(env);
      })().catch(e => console.error("Scheduled maintenance failed:", e?.message || e))
    );
  }
};

