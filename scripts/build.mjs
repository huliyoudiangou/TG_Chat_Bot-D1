/**
 * Workers 构建入口（package.json 的 build 脚本）。
 *
 * 1. 用 esbuild 打包单文件到 dist/worker.js（本地构建、测试、手动粘贴均使用）。
 * 2. 在 Workers Builds 环境（WORKERS_CI=1）下解析真实 D1 database_id 并写回 CI 临时工作区的 wrangler.json：
 *    - 优先级 1：Build variables 中的 D1_DATABASE_ID（用户粘贴一次 UUID 即可，无需改仓库代码）
 *    - 优先级 2：wrangler.json 里已经是真实 UUID
 *    - 优先级 3：尝试通过 wrangler d1 list / create 查找或创建同名 D1（若构建 Token 有 D1 权限）
 *    - 都找不到时给出清晰可操作的报错，而不是让 wrangler deploy 报难懂的 10181
 *
 * 注意：不在构建阶段强制跑远程 SQL migrations——默认 Workers Builds Token 没有 D1 Edit 权限；
 * 表结构由 Worker 运行时 ensureDatabase 通过 D1 绑定自动创建。
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NIL_UUID = "00000000-0000-0000-0000-000000000000";

export function isPlaceholderDatabaseId(id) {
  const s = String(id || "").trim();
  if (!s) return true;
  if (s.toLowerCase() === NIL_UUID) return true;
  return /^<[^>]+>$/.test(s);
}

export function findD1ByName(list, name) {
  if (!Array.isArray(list)) return null;
  return list.find(d => d && d.name === name) || null;
}

function defaultWranglerRunner(args, timeoutMs = 30_000) {
  const wranglerJs = path.join(ROOT_DIR, "node_modules", "wrangler", "bin", "wrangler.js");
  const r = spawnSync(process.execPath, [wranglerJs, ...args], {
    cwd: ROOT_DIR,
    encoding: "utf8",
    timeout: timeoutMs,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, CI: "true", WORKERS_CI: "1" }
  });
  return {
    code: r.status ?? 1,
    stdout: r.stdout || "",
    stderr: r.stderr || "",
    timedOut: !!r.error
  };
}

function parseJsonArray(text) {
  const start = String(text || "").indexOf("[");
  if (start < 0) return null;
  try {
    return JSON.parse(text.slice(start));
  } catch {
    return null;
  }
}

export function prepareWranglerD1ForBuild({
  configPath = path.join(ROOT_DIR, "wrangler.json"),
  env = process.env,
  wranglerRunner = defaultWranglerRunner
} = {}) {
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  const d1List = Array.isArray(config.d1_databases) ? config.d1_databases : [];
  const entry = d1List.find(d => d.binding === "TG_BOT_DB") || {
    binding: "TG_BOT_DB",
    database_name: "tg-bot-db",
    database_id: "<DATABASE_ID>"
  };
  if (!d1List.includes(entry)) d1List.push(entry);

  const dbName = String(env.D1_DATABASE_NAME || entry.database_name || "tg-bot-db").trim();
  entry.binding = "TG_BOT_DB";
  entry.database_name = dbName;

  const save = () => {
    if (!Array.isArray(config.d1_databases)) config.d1_databases = d1List;
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n", "utf8");
  };

  // 1. 显式构建变量 D1_DATABASE_ID 优先
  const envDbId = String(env.D1_DATABASE_ID || "").trim();
  if (!isPlaceholderDatabaseId(envDbId)) {
    entry.database_id = envDbId;
    save();
    return { source: "env:D1_DATABASE_ID", databaseId: envDbId, databaseName: dbName };
  }

  // 2. 配置文件里已经填了真实 UUID：直接信任（wrangler deploy 会由服务端校验存在性）
  if (!isPlaceholderDatabaseId(entry.database_id)) {
    save();
    return { source: "wrangler.json", databaseId: entry.database_id, databaseName: dbName };
  }

  // 3. 占位符状态：尽力用 wrangler CLI 查找或创建同名 D1（Token 有 D1 权限时全自动成功）
  console.log(`[build] database_id 为占位值，正在尝试查找/创建 D1 数据库 "${dbName}"...`);
  let listRes = wranglerRunner(["d1", "list", "--json"]);
  let list = listRes.code === 0 ? parseJsonArray(listRes.stdout) : null;

  if (list) {
    let found = findD1ByName(list, dbName);
    if (!found) {
      console.log(`[build] 未找到同名数据库，尝试创建 ${dbName}...`);
      const created = wranglerRunner(["d1", "create", dbName], 60_000);
      if (created.code === 0) {
        // 优先从 create 输出 JSON 提取，再兜底重新 list
        listRes = wranglerRunner(["d1", "list", "--json"]);
        list = listRes.code === 0 ? parseJsonArray(listRes.stdout) : list;
        found = findD1ByName(list, dbName);
      } else {
        console.warn(`[build] 自动创建 D1 未成功：${(created.stderr || created.stdout).slice(0, 400)}`);
      }
    }
    const uuid = found && (found.uuid || found.id);
    if (uuid && !isPlaceholderDatabaseId(uuid)) {
      entry.database_id = uuid;
      save();
      console.log(`[build] 已绑定到 D1 "${dbName}" (${uuid})`);
      return { source: "wrangler-cli", databaseId: uuid, databaseName: dbName };
    }
    if (!found) {
      console.warn("[build] 列表可用但未创建成功同名数据库。");
    }
  } else {
    console.warn(`[build] 无法列出 D1（Workers Builds 默认 Token 可能未授予 D1 Read 权限）：${(listRes.stderr || "").slice(0, 300)}`);
  }

  throw new Error(
    [
      "",
      "================ 需要指定 D1 database_id（只需配置一次）================",
      `仓库当前 ${dbName} 的 database_id 仍是占位值，且本次构建环境未自动创建/查询到 D1。`,
      "请任选一种方式处理后重新部署（无需再次改代码也能长期生效）：",
      "",
      "方式 A（推荐，1 分钟）：",
      `  1. Cloudflare 控制台 → Storage & Databases → D1 → 创建数据库（例如名为 ${dbName}），复制它的 Database ID (UUID)。`,
      "  2. 打开当前 Worker → Settings → Build → Build variables and secrets，添加一个普通变量：",
      `       名称：D1_DATABASE_ID    值：刚复制的 UUID`,
      "  3. 保存后点击 Retry build / 重新部署。构建脚本会自动把该 ID 写入部署配置。",
      "",
      "方式 B：直接把 wrangler.json 里 d1_databases[0].database_id 改成真实 UUID 后 push。",
      "方式 C：通过 README 顶部的官方 Deploy to Cloudflare 按钮新开项目（由按钮自动建库并替换占位 ID）。",
      "====================================================================="
    ].join("\n")
  );
}

export async function runBuild({ env = process.env } = {}) {
  await esbuild({
    entryPoints: [path.join(ROOT_DIR, "src", "index.js")],
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    outfile: path.join(ROOT_DIR, "dist", "worker.js")
  });
  console.log("Built dist/worker.js");

  // 仅在 Cloudflare Workers Builds（WORKERS_CI=1）下自动解析 D1，避免本地测试/GitHub Actions 误触云端 API
  if (env.WORKERS_CI === "1" || env.PREPARE_D1_FOR_BUILD === "1") {
    prepareWranglerD1ForBuild({ env });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runBuild().catch(e => {
    console.error("\n[build] 失败：\n" + (e?.message || e));
    process.exit(1);
  });
}
