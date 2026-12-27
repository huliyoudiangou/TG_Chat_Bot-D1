#!/usr/bin/env node
/**
 * 本地 OAuth 直连部署 / 快速更新脚本：
 *  - 首次：npm run setup —— 交互向导（自动建/复用 D1、写真实 database_id、迁移、原子传 Secrets 与代码、自动绑 Webhook）
 *  - 再次：npm run deploy:quick（或 node scripts/setup-local.mjs --update）—— 零提问快速更新代码并自检 Webhook
 *  - 自动识别 HTTPS_PROXY 或 Windows 系统代理（如 127.0.0.1:7897），通过 curl 访问 Telegram 与 Worker，
 *    解决“浏览器能开但终端直连 api.telegram.org / workers.dev 超时”导致自动绑 Webhook 失败的问题。
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { detectProxy, curlRequest } from "./http-util.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(path.join(ROOT, "package.json"));
const ALLOWED_UPDATES = ["message", "edited_message", "callback_query"];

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

export function mergeDotenvText(raw, pairs) {
  const lines = String(raw || "").split(/\r?\n/);
  const done = new Set();
  const next = lines.map(line => {
    const m = /^([A-Z_][A-Z0-9_]*)\s*=/.exec(line.trim());
    if (m && Object.prototype.hasOwnProperty.call(pairs, m[1])) {
      done.add(m[1]);
      return `${m[1]}=${pairs[m[1]]}`;
    }
    return line;
  }).filter((line, i) => !(i === lines.length - 1 && line.trim() === ""));
  for (const [k, v] of Object.entries(pairs)) {
    if (!done.has(k)) next.push(`${k}=${v}`);
  }
  return next.join("\n") + "\n";
}

export function isPlaceholderDbId(id) {
  const s = String(id || "").trim().toLowerCase();
  return !s || s === "00000000-0000-0000-0000-000000000000" || /^<[^>]+>$/.test(s);
}

function getWranglerJs() {
  try {
    const pkgPath = require.resolve("wrangler/package.json");
    return path.join(path.dirname(pkgPath), "bin", "wrangler.js");
  } catch {
    throw new Error("未找到本地 wrangler，请先运行 npm install。");
  }
}

function runWrangler(args, { inherit = true, capture = false, printCapture = false, stdInput } = {}) {
  const wranglerJs = getWranglerJs();
  const usePipe = capture || stdInput !== undefined || !inherit;
  const r = spawnSync(process.execPath, [wranglerJs, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    input: stdInput !== undefined ? stdInput : undefined,
    stdio: usePipe ? ["pipe", "pipe", "pipe"] : "inherit",
    timeout: 180_000
  });
  const stdout = r.stdout || "";
  const stderr = r.stderr || "";
  if (printCapture) {
    if (stdout) output.write(stdout);
    if (stderr) process.stderr.write(stderr);
  }
  return { code: r.status ?? 1, stdout, stderr, error: r.error };
}

function ensureLogin() {
  const who = runWrangler(["whoami"], { capture: true, inherit: false });
  if (who.code === 0) {
    console.log("✅ 已检测到 Cloudflare 登录状态");
    return;
  }
  console.log("\n🔐 尚未登录 Cloudflare，正在打开浏览器进行 OAuth 授权（请在浏览器中点 Allow/允许）...");
  const login = runWrangler(["login"]);
  if (login.code !== 0) throw new Error("Cloudflare OAuth 登录失败，可手动执行 npx wrangler login 后重试。");
}

function parseD1ListJson(text) {
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start < 0 || end < start) return [];
  try {
    const arr = JSON.parse(text.slice(start, end + 1));
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function listDatabases() {
  const r = runWrangler(["d1", "list", "--json"], { inherit: false, capture: true });
  if (r.code !== 0) throw new Error("无法查询 D1 列表：" + (r.stderr || r.stdout).slice(0, 400));
  return parseD1ListJson(r.stdout);
}

async function finishWebhookAndHealth({ botToken, publicUrl, proxy }) {
  const webhookUrl = `${publicUrl}/webhook`;
  let webhookOk = false;

  if (botToken) {
    console.log("\n🔗 正在自动绑定 Telegram Webhook" + (proxy ? `（通过代理 ${proxy}）` : "（直连）") + "...");
    try {
      const r = curlRequest({
        method: "POST",
        url: `https://api.telegram.org/bot${botToken}/setWebhook`,
        proxy,
        jsonBody: { url: webhookUrl, secret_token: deriveSecretHex(botToken), allowed_updates: ALLOWED_UPDATES, max_connections: 40 }
      });
      const d = r.json();
      if (r.status === 200 && d?.ok) webhookOk = true;
      else console.warn("Telegram setWebhook 返回异常：", d?.description || r.text.slice(0, 200));

      const infoR = curlRequest({ method: "POST", url: `https://api.telegram.org/bot${botToken}/getWebhookInfo`, proxy });
      const info = infoR.json()?.result;
      if (info) {
        if (info.last_error_message) console.warn(`提示：Telegram 记录最近投递错误：${info.last_error_message}（刚绑定或偶发错误可观察）`);
      }
    } catch (e) {
      console.warn("本地经 Telegram API 设置 Webhook 失败：", e?.message || e);
    }
  }

  // 再尽力调用一次云端初始化接口（负责注册命令菜单、群权限体检；首次调用还会标记初始化完成）
  try {
    const page = curlRequest({ url: `${publicUrl}/setup`, proxy, timeoutSec: 25 });
    const csrf = /const CSRF = "([0-9a-f]+)"/.exec(page.text)?.[1];
    if (csrf) {
      const apiRes = curlRequest({
        method: "POST",
        url: `${publicUrl}/api/setup`,
        proxy,
        headers: { Origin: publicUrl },
        jsonBody: { csrf },
        timeoutSec: 60
      });
      const report = apiRes.json();
      if (report && Array.isArray(report.checks)) {
        const wCheck = report.checks.find(c => c.key === "webhook");
        if (wCheck?.ok) webhookOk = true;
      }
    }
  } catch (e) {
    console.warn("云端初始化接口调用跳过：", e?.message || e);
  }

  // 健康检查
  let healthOk = false;
  try {
    const h = curlRequest({ url: `${publicUrl}/healthz`, proxy, timeoutSec: 20 });
    healthOk = h.status === 200 && h.json()?.ok === true;
  } catch {}

  let botLink = "";
  if (botToken) {
    try {
      const me = curlRequest({ method: "POST", url: `https://api.telegram.org/bot${botToken}/getMe`, proxy });
      const username = me.json()?.result?.username;
      if (username) botLink = `https://t.me/${username}`;
    } catch {}
  }

  return { webhookOk, healthOk, botLink, webhookUrl, checkedToken: !!botToken };
}

function printSummary({ publicUrl, webhookOk, healthOk, botLink, webhookUrl, hasGroup, checkedToken }) {
  console.log("\n" + "═".repeat(62));
  console.log("🎉 部署完成！");
  console.log("Worker 地址 : " + publicUrl);
  let whText = webhookOk
    ? `✅ 已绑定 ${webhookUrl}`
    : !checkedToken && healthOk
      ? `✅ 保持原有绑定（本次未改 Token，代码更新不影响 Telegram Webhook）`
      : `⚠️ 请打开 ${publicUrl}/setup 点击「一键初始化 / 修复」`;
  console.log("Webhook 状态: " + whText);
  console.log("数据库状态  : " + (healthOk ? "✅ 健康检查通过" : `ℹ️ 可打开 ${publicUrl}/healthz 或 /setup 查看`));
  if (botLink) console.log("机器人入口  : " + botLink);
  console.log("\n下一步：");
  const steps = ["私聊机器人发送 /start 打开控制面板（建议复制上面机器人入口直接点击）。"];
  if (!hasGroup) steps.push("把机器人拉进开启话题的超级群并设为管理员，在群里发送 /bind 自动绑定群（无需查 -100 群 ID）。");
  steps.push("以后代码更新只需在本目录执行 npm run deploy:quick（免提问、约 15 秒更新完）。");
  steps.forEach((s, i) => console.log(`${i + 1}. ${s}`));
  console.log("═".repeat(62) + "\n");
}

async function runQuickUpdate(proxy) {
  const configPath = path.join(ROOT, "wrangler.json");
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  const dbId = config.d1_databases?.[0]?.database_id;
  if (isPlaceholderDbId(dbId)) {
    throw new Error("本地 wrangler.json 还没有真实 database_id（看起来还没完成首次部署）。请直接运行 npm run setup 走一次首次向导。");
  }

  console.log("\n⚡ 快速更新模式：沿用现有数据库与线上 Secrets，免输入直接更新代码...");
  ensureLogin();

  console.log("🗄️ 检查远程迁移...");
  const mig = runWrangler(["d1", "migrations", "apply", "TG_BOT_DB", "--remote", "--force"], { inherit: true });
  if (mig.code !== 0) throw new Error("远程迁移失败，已停止。");

  console.log("☁️ 正在上传 Worker 代码（保留线上原有 Secrets）...");
  const dep = runWrangler(["deploy"], { capture: true, inherit: false, printCapture: true });
  if (dep.code !== 0) throw new Error("wrangler deploy 失败。");

  const publicUrl = extractWorkersDevUrl(dep.stdout + "\n" + dep.stderr);
  if (!publicUrl) throw new Error("部署成功但未从输出识别到 Worker URL，请查看上方部署日志获取地址。");
  const cleanUrl = publicUrl.replace(/\/+$/, "");

  const localVarsPath = path.join(ROOT, ".dev.vars");
  const localVars = fs.existsSync(localVarsPath) ? parseDotenv(fs.readFileSync(localVarsPath, "utf8")) : {};
  const res = await finishWebhookAndHealth({ botToken: localVars.BOT_TOKEN || "", publicUrl: cleanUrl, proxy });
  printSummary({ ...res, publicUrl: cleanUrl, hasGroup: !!(config.vars?.ADMIN_GROUP_ID || localVars.ADMIN_GROUP_ID) });
}

async function runFullSetup(proxy) {
  const localVarsPath = path.join(ROOT, ".dev.vars");
  const localVars = fs.existsSync(localVarsPath) ? parseDotenv(fs.readFileSync(localVarsPath, "utf8")) : {};
  const configPath = path.join(ROOT, "wrangler.json");
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));

  console.log("\n🚀 TG Chat Bot D1 · 首次一键部署向导");
  console.log(`   网络模式：${proxy ? `自动使用系统代理 ${proxy}` : "直连（未检测到系统代理）"}`);
  ensureLogin();

  const rl = readline.createInterface({ input, output });
  const ask = async (label, def = "") => {
    const ans = (await rl.question(def ? `${label} [${def}]: ` : `${label}: `)).trim();
    return ans || def;
  };

  try {
    const workerName = await ask("Worker 名称", config.name || "tg-chat-bot-d1");
    const dbName = await ask("D1 数据库名称", config.d1_databases?.[0]?.database_name || "tg-bot-db");

    let botToken = process.env.BOT_TOKEN || localVars.BOT_TOKEN || "";
    let adminIds = process.env.ADMIN_IDS || localVars.ADMIN_IDS || "";

    if (/^\d+:[A-Za-z0-9_-]{20,}$/.test(botToken)) {
      const keep = await rl.question(`检测到已保存的 BOT_TOKEN（${botToken.slice(0, 6)}...${botToken.slice(-4)}），直接回车保留，粘贴新值可更换: `);
      botToken = keep.trim() || botToken;
    }
    while (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(botToken)) {
      if (botToken) console.log("⚠️ BOT_TOKEN 格式看起来不对，请重新粘贴完整 Token。");
      botToken = await ask("机器人 BOT_TOKEN（从 @BotFather 获取）", "");
    }

    if (/^\d+(\s*[,，]\s*\d+)*$/.test(adminIds)) {
      const keep = await rl.question(`检测到已保存的管理员 ADMIN_IDS [${adminIds}]，直接回车保留，输入新值可更换: `);
      adminIds = (keep.trim() || adminIds).replace(/，/g, ",").replace(/\s+/g, "");
    }
    while (!/^\d+(\s*[,，]\s*\d+)*$/.test(adminIds)) {
      if (adminIds) console.log("⚠️ ADMIN_IDS 应为数字 ID，多个用英文逗号分隔（例如 123456789）。");
      adminIds = await ask("主管理员 ADMIN_IDS（你的 TG 数字 ID）", "");
    }
    adminIds = adminIds.replace(/，/g, ",").replace(/\s+/g, "");
    const adminGroupId = await ask("管理群 ID（可选，直接回车留空，部署后在群里发 /bind 自动绑定）", config.vars?.ADMIN_GROUP_ID || process.env.ADMIN_GROUP_ID || "");

    // 提前把密钥存到本地 .dev.vars（已被 .gitignore 忽略），下次重跑或快速更新可自动预填
    fs.writeFileSync(localVarsPath, mergeDotenvText(fs.existsSync(localVarsPath) ? fs.readFileSync(localVarsPath, "utf8") : "# Local secrets (gitignored)\n", { BOT_TOKEN: botToken, ADMIN_IDS: adminIds }), { encoding: "utf8", mode: 0o600 });

    console.log("\n📦 检查或创建 D1 数据库...");
    let dbs = listDatabases();
    let found = dbs.find(d => d.name === dbName);
    if (!found) {
      // --update-config 让 Wrangler 自动写入绑定、不弹 (Y/n) 交互询问；随后由本脚本统一覆写标准配置
      const created = runWrangler(["d1", "create", dbName, "--update-config", "--binding", "TG_BOT_DB"], {
        inherit: false,
        capture: true,
        printCapture: true,
        stdInput: "n\n"
      });
      if (created.code !== 0) throw new Error("创建 D1 数据库失败：" + (created.stderr || created.stdout).slice(0, 400));
      dbs = listDatabases();
      found = dbs.find(d => d.name === dbName);
    } else {
      console.log(`复用已有同名 D1：${dbName}`);
    }
    const dbId = found?.uuid || found?.id;
    if (!dbId) throw new Error("未能获取 D1 database_id");
    console.log(`✅ D1 就绪：${dbName} (${dbId})`);

    // 写回干净标准的 wrangler.json（单 D1 绑定 TG_BOT_DB）
    config.name = workerName;
    config.main = "src/index.js";
    config.compatibility_date = config.compatibility_date || "2025-12-01";
    config.d1_databases = [{ binding: "TG_BOT_DB", database_name: dbName, database_id: dbId }];
    config.keep_vars = true;
    if (!config.triggers) config.triggers = { crons: ["17 * * * *"] };
    if (adminGroupId) {
      config.vars = { ...(config.vars || {}), ADMIN_GROUP_ID: adminGroupId.trim() };
    } else if (config.vars && "ADMIN_GROUP_ID" in config.vars) {
      delete config.vars.ADMIN_GROUP_ID;
    }
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n", "utf8");

    console.log("\n🗄️ 执行远程 D1 migrations...");
    const mig = runWrangler(["d1", "migrations", "apply", "TG_BOT_DB", "--remote", "--force"]);
    if (mig.code !== 0) throw new Error("D1 migrations 执行失败，已停止部署。");

    console.log("\n☁️ 部署 Worker 与 Secrets（一次原子完成）...");
    const wranglerDir = path.join(ROOT, ".wrangler");
    fs.mkdirSync(wranglerDir, { recursive: true });
    const secretsFile = path.join(wranglerDir, `.setup-secrets-${process.pid}.json`);
    let depOut = "";
    try {
      fs.writeFileSync(secretsFile, JSON.stringify({ BOT_TOKEN: botToken, ADMIN_IDS: adminIds }), { encoding: "utf8", mode: 0o600 });
      const dep = runWrangler(["deploy", "--secrets-file", secretsFile], { capture: true, inherit: false, printCapture: true });
      if (dep.code !== 0) throw new Error("wrangler deploy 失败，请查看上方日志。");
      depOut = dep.stdout + "\n" + dep.stderr;
    } finally {
      fs.rmSync(secretsFile, { force: true });
    }

    let publicUrl = extractWorkersDevUrl(depOut);
    if (!publicUrl) {
      // 代理环境或通过自定义域名部署时兜底询问
      publicUrl = await ask("请确认 Worker 公网访问 URL（通常上方日志已打印，可粘贴或输入 https://...workers.dev）", "");
    }
    if (!publicUrl.startsWith("https://")) throw new Error("公网地址必须以 https:// 开头");
    publicUrl = publicUrl.replace(/\/+$/, "");

    const res = await finishWebhookAndHealth({ botToken, publicUrl, proxy });
    printSummary({ ...res, publicUrl, hasGroup: !!adminGroupId });
  } finally {
    rl.close();
  }
}

async function main() {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log("首次完整部署: npm run setup\n免提问快速更新（保留线上 Secrets 和数据库）: npm run deploy:quick\n环境变量 BOT_TOKEN / ADMIN_IDS 可预填首次提示。");
    return;
  }
  const proxy = detectProxy();
  if (process.argv.includes("--update")) await runQuickUpdate(proxy);
  else await runFullSetup(proxy);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(e => {
    console.error("\n❌ 部署中断：", e?.message || e);
    process.exit(1);
  });
}
