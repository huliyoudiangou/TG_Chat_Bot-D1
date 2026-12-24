#!/usr/bin/env node
/**
 * 本地交互式一键部署脚本（方案 A 的命令行补充）：
 * - wrangler login（未登录时自动打开浏览器 OAuth）
 * - 自动创建或复用 D1、回填 database_id 到 wrangler.json
 * - 执行远程 D1 migrations、通过 --secrets-file 原子部署代码与 Secrets
 * - 自动设置 Telegram Webhook（失败时给出 Worker 网页 /setup 兜底）
 *
 * 跨平台实现：直接以 Node 执行本地 node_modules/wrangler/bin/wrangler.js，不依赖 shell/npx 管道。
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(path.join(ROOT, "package.json"));

export function deriveSecretHex(token) {
  return crypto.createHmac("sha256", token).update("tg-chat-bot-d1:webhook-secret:v1").digest("hex");
}

export function extractWorkersDevUrl(text) {
  const m = /https:\/\/[a-zA-Z0-9-]+\.[a-zA-Z0-9-]+\.workers\.dev/.exec(text || "");
  return m ? m[0] : "";
}

export function parseDotenv(text) {
  const out = {};
  for (const line of String(text || "").split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith("#")) continue;
    const m = /^([A-Z_][A-Z0-9_]*)\s*=\s*(.*)$/.exec(s);
    if (!m) continue;
    out[m[1]] = m[2].replace(/^['"]|['"]$/g, "");
  }
  return out;
}

function getWranglerJs() {
  try {
    const pkgPath = require.resolve("wrangler/package.json");
    return path.join(path.dirname(pkgPath), "bin", "wrangler.js");
  } catch {
    console.error("未找到本地 wrangler，请先执行 npm install。");
    process.exit(1);
  }
}

const WRANGLER_JS = getWranglerJs();

function runWrangler(args, { inherit = true, capture = false } = {}) {
  const r = spawnSync(process.execPath, [WRANGLER_JS, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: capture ? ["pipe", "pipe", "pipe"] : inherit ? "inherit" : ["ignore", "pipe", "pipe"]
  });
  if (capture && r.stdout) output.write(r.stdout);
  if (capture && r.stderr) process.stderr.write(r.stderr);
  return { code: r.status ?? 1, stdout: r.stdout || "", stderr: r.stderr || "" };
}

async function main() {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(`用法：npm run setup\n\n交互式完成 Cloudflare 登录、D1 创建/复用、Secrets 上传、远程迁移、Worker 部署和 Webhook 绑定。\n也可提前用环境变量 BOT_TOKEN、ADMIN_IDS、ADMIN_GROUP_ID 预填提示答案。`);
    return;
  }

  const localVarsPath = path.join(ROOT, ".dev.vars");
  const localVars = fs.existsSync(localVarsPath) ? parseDotenv(fs.readFileSync(localVarsPath, "utf8")) : {};
  const configPath = path.join(ROOT, "wrangler.json");
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));

  console.log("\n🚀 TG Chat Bot D1 · 交互式部署向导\n");

  // 1. 检查登录
  const who = runWrangler(["whoami"], { capture: true });
  if (who.code !== 0) {
    console.log("尚未登录 Cloudflare，正在启动浏览器 OAuth 登录...");
    const login = runWrangler(["login"]);
    if (login.code !== 0) throw new Error("Cloudflare 登录失败，请手动执行 npx wrangler login 后重试。");
  }

  const rl = readline.createInterface({ input, output });
  const ask = async (label, def = "") => {
    const ans = (await rl.question(def ? `${label} [${def}]: ` : `${label}: `)).trim();
    return ans || def;
  };

  let botToken = process.env.BOT_TOKEN || localVars.BOT_TOKEN || "";
  let adminIds = process.env.ADMIN_IDS || localVars.ADMIN_IDS || "";

  try {
    const workerName = await ask("Worker 名称", config.name || "tg-chat-bot-d1");
    const dbName = await ask("D1 数据库名称", config.d1_databases?.[0]?.database_name || "tg-bot-db");

    while (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(botToken)) {
      if (botToken) console.log("⚠️ BOT_TOKEN 格式看起来不对，请重新输入。");
      botToken = await ask("机器人 BOT_TOKEN（从 @BotFather 获取）", "");
    }
    while (!/^\d+(\s*[,，]\s*\d+)*$/.test(adminIds)) {
      if (adminIds) console.log("⚠️ ADMIN_IDS 应为数字 ID，多个用英文逗号分隔。");
      adminIds = await ask("主管理员 ADMIN_IDS（你的 TG 数字 ID）", "");
    }
    adminIds = adminIds.replace(/，/g, ",").replace(/\s+/g, "");
    const adminGroupId = await ask("管理群 ID（可选，回车留空，部署后在群里发 /bind 自动绑定）", config.vars?.ADMIN_GROUP_ID || process.env.ADMIN_GROUP_ID || "");

    // 2. 创建或复用 D1
    console.log("\n📦 检查 D1 数据库...");
    let list = runWrangler(["d1", "list", "--json"], { inherit: false });
    if (list.code !== 0) throw new Error("无法列出 D1 数据库：" + list.stderr);
    const parseArr = s => JSON.parse(s.slice(s.indexOf("[")));
    let dbs = parseArr(list.stdout);
    let found = dbs.find(d => d.name === dbName);

    if (!found) {
      const created = runWrangler(["d1", "create", dbName]);
      if (created.code !== 0) throw new Error("创建 D1 数据库失败，请检查名称是否合法或 Cloudflare 权限。");
      list = runWrangler(["d1", "list", "--json"], { inherit: false });
      dbs = parseArr(list.stdout);
      found = dbs.find(d => d.name === dbName);
    }
    const dbId = found?.uuid || found?.id;
    if (!dbId) throw new Error("未能获取 D1 database_id");
    console.log(`✅ D1 就绪：${dbName} (${dbId})`);

    // 3. 写回 wrangler.json（保留 d1 绑定名 TG_BOT_DB）
    config.name = workerName;
    config.main = "src/index.js";
    config.d1_databases = [{ ...(config.d1_databases?.[0] || {}), binding: "TG_BOT_DB", database_name: dbName, database_id: dbId }];
    config.keep_vars = true;
    if (adminGroupId) {
      config.vars = { ...(config.vars || {}), ADMIN_GROUP_ID: adminGroupId };
    } else if (config.vars && "ADMIN_GROUP_ID" in config.vars) {
      // 留空时不写入空字符串覆盖线上已有的明文变量；配合 keep_vars: true 保留控制台原值
      delete config.vars.ADMIN_GROUP_ID;
    }
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n", "utf8");

    // 4. 远程迁移
    console.log("\n🗄️ 执行远程 D1 migrations...");
    const mig = runWrangler(["d1", "migrations", "apply", "TG_BOT_DB", "--remote", "--force"]);
    if (mig.code !== 0) throw new Error("D1 migrations 执行失败，已停止部署。");

    // 5. 部署代码与 Secrets（单次 deploy 原子绑定 secrets）
    console.log("\n☁️ 部署 Worker 与 Secrets...");
    const wranglerDir = path.join(ROOT, ".wrangler");
    fs.mkdirSync(wranglerDir, { recursive: true });
    const secretsFile = path.join(wranglerDir, `.setup-secrets-${process.pid}.json`);
    const secrets = { BOT_TOKEN: botToken, ADMIN_IDS: adminIds };
    try {
      fs.writeFileSync(secretsFile, JSON.stringify(secrets), { encoding: "utf8", mode: 0o600 });
      const dep = runWrangler(["deploy", "--secrets-file", secretsFile], { capture: true });
      if (dep.code !== 0) throw new Error("wrangler deploy 失败");
      const combinedOut = dep.stdout + "\n" + dep.stderr;
      const detectedUrl = extractWorkersDevUrl(combinedOut);
      let publicUrl = detectedUrl;
      if (!publicUrl) publicUrl = await ask("未自动识别到 workers.dev 地址，请输入 Worker 公网访问 URL（如 https://xxx.workers.dev）", "");
      if (!publicUrl.startsWith("https://")) throw new Error("公网地址必须以 https:// 开头");
      publicUrl = publicUrl.replace(/\/+$/, "");

      // 6. 从本地直接 setWebhook；本机网络访问不了 Telegram 时改走 Cloudflare 上的 /setup
      console.log("\n🔗 自动绑定 Telegram Webhook...");
      const secretToken = deriveSecretHex(botToken);
      const webhookUrl = `${publicUrl}/webhook`;
      let webhookOk = false;
      try {
        const r = await fetch(`https://api.telegram.org/bot${botToken}/setWebhook`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            url: webhookUrl,
            secret_token: secretToken,
            allowed_updates: ["message", "edited_message", "callback_query"]
          })
        });
        const d = await r.json();
        webhookOk = !!d?.ok;
        if (!webhookOk) console.warn("setWebhook 返回错误：", d?.description || d);
      } catch (e) {
        console.warn("本机访问 api.telegram.org 失败，改由云端 /setup 完成绑定：", e?.message || e);
      }

      if (!webhookOk) {
        try {
          const pageRes = await fetch(`${publicUrl}/setup`);
          const html = await pageRes.text();
          const csrf = /const CSRF = "([0-9a-f]+)"/.exec(html)?.[1];
          if (csrf) {
            const sr = await fetch(`${publicUrl}/api/setup`, {
              method: "POST",
              headers: { "Content-Type": "application/json", Origin: publicUrl },
              body: JSON.stringify({ csrf })
            });
            const report = await sr.json();
            webhookOk = report.checks?.some(c => c.key === "webhook" && c.ok) || false;
          }
        } catch (e) {
          console.warn("云端初始化请求失败：", e?.message || e);
        }
      }

      let botLink = "";
      try {
        const meR = await fetch(`https://api.telegram.org/bot${botToken}/getMe`);
        const meD = await meR.json();
        if (meD?.result?.username) botLink = `https://t.me/${meD.result.username}`;
      } catch {}

      console.log("\n" + "─".repeat(60));
      console.log("🎉 部署流程结束！");
      console.log("Worker 地址 : " + publicUrl);
      console.log("Webhook 状态: " + (webhookOk ? `✅ 已绑定 ${webhookUrl}` : `⚠️ 请打开 ${publicUrl}/setup 点击「一键初始化 / 修复」`));
      console.log("健康检查    : " + `${publicUrl}/healthz`);
      if (botLink) console.log("机器人入口  : " + botLink);
      console.log("\n下一步：");
      console.log("1. 私聊机器人发送 /start 打开控制面板。");
      if (!adminGroupId) console.log("2. 把机器人拉进开启话题的超级群并设为管理员，在群里发送 /bind 自动绑定群（无需查 -100 群 ID）。");
      console.log("3. 以后更新代码，在本地执行 npm run deploy（或在 Cloudflare 连接 Git 自动部署）。");
      console.log("─".repeat(60) + "\n");
    } finally {
      fs.rmSync(secretsFile, { force: true });
    }
  } finally {
    rl.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(e => {
    console.error("\n❌ 部署中断：", e?.message || e);
    process.exit(1);
  });
}
