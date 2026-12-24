/**
 * 在 `npm run deploy`（postdeploy）后尽力执行远程 SQL migrations。
 * Workers Builds 默认 Token 没有 D1 Edit 权限时只打印警告并以退出码 0 结束：
 * Worker 运行时的 ensureDatabase 会通过 D1 绑定自动建表与补列，不依赖此步骤。
 */
import path from "node:path";
import { spawnSync } from "node:child_process";
import { ROOT_DIR } from "./build.mjs";

if (process.env.SKIP_REMOTE_MIGRATIONS !== "1") {
  const wranglerJs = path.join(ROOT_DIR, "node_modules", "wrangler", "bin", "wrangler.js");
  const r = spawnSync(process.execPath, [wranglerJs, "d1", "migrations", "apply", "TG_BOT_DB", "--remote", "--force"], {
    cwd: ROOT_DIR,
    encoding: "utf8",
    timeout: 90_000,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, CI: "true" }
  });

  const out = (r.stdout || "") + (r.stderr || "");
  process.stdout.write(out);
  if (r.status === 0) {
    console.log("[postdeploy] 远程 D1 migrations 已是最新或执行成功。");
  } else {
    console.warn("\n[postdeploy] 远程 SQL migrations 未执行（通常因构建 Token 无 D1 权限，或刚部署尚未初始化）：");
    console.warn("Worker 已部署成功；表结构会在首次访问 /setup 时通过 D1 绑定自动创建，不影响使用。请继续打开 /setup 初始化。\n");
  }
}
process.exit(0);
