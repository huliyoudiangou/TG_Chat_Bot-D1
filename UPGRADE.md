# 从旧版升级到 v4（模块化一键部署版）

本指南面向之前按 v3.x README **手工建 D1、网页粘贴单文件** 部署的用户。所有升级路径都保留原有 D1 数据。

---

## 升级前必读

1. **备份 D1**（可选但强烈建议）：

   ```bash
   npx wrangler d1 export TG_BOT_DB --remote --output backup-before-v4.sql
   ```

2. **找到你原来的三样东西**：
   - Worker 名称（例如 `tg-contact-bot`）
   - D1 数据库名称（README 默认是 `tg-bot-db`）
   - 原来的环境变量/Secrets：`BOT_TOKEN`、`ADMIN_IDS`、（若有）`ADMIN_GROUP_ID`、（若有）`TELEGRAM_WEBHOOK_SECRET` 或 Turnstile 密钥

3. **关于 Webhook Secret**：
   - 如果你以前设置过 `TELEGRAM_WEBHOOK_SECRET` Secret 且没有删除，v4 会优先继续使用它；执行 `/setup` 或网页「一键初始化 / 修复」会把它重新同步给 Telegram。
   - 如果以前没设置（或本次用新 Worker 名部署导致旧 Secret 没带过来），v4 会用 `BOT_TOKEN` 自动派生一个合法的 `secret_token`，并通过 `/setup` 自动同步给 Telegram，无需你手工拼 URL。

---

## 路径 A：继续沿用原来的 Worker 和域名（推荐）

适用于不想换 `workers.dev` 地址、不想重配 Turnstile 域名的老用户。

### 1. 准备本地仓库

```bash
git clone https://github.com/huliyoudiangou/TG_Chat_Bot-D1.git
cd TG_Chat_Bot-D1
npm install
```

### 2. 备份并修改 `wrangler.json`

先把 `database_id` 填成你原 D1 的真实 UUID（可在 Cloudflare 控制台 D1 数据库详情页找到，或运行 `npx wrangler d1 list` 查看），`name` 改成你原来的 Worker 名：

```jsonc
{
  "name": "你原来的Worker名称",
  "main": "src/index.js",
  "compatibility_date": "2025-12-01",
  "d1_databases": [
    {
      "binding": "TG_BOT_DB",
      "database_name": "你原来的D1名称",
      "database_id": "你的真实D1-UUID"
    }
  ],
  "keep_vars": true
}
```

> `wrangler.json` 已开启 `keep_vars: true`，部署时会保留你在 Cloudflare 控制台原本设置的明文变量（如原 `ADMIN_GROUP_ID`、`WORKER_URL`、Turnstile 密钥等）。Secrets 同样会保留。
>
> 也可以直接运行 `npm run setup` 交互式填写：Worker 名称和 D1 名称务必填原来的，脚本会自动查询并复用同名 D1。如果旧群 ID 已在控制台明文变量里，向导中的群 ID 直接回车留空即可；想换绑新群则部署后在目标群发 `/bind@机器人用户名`。

### 3. 确认 Secrets 存在并部署

如果你直接用 Wrangler 部署到原来的 Worker，**原有 Secrets 默认保留**（只要你不显式删除它们）。可用下面命令确认关键 Secret 存在：

```bash
npx wrangler secret list
```

如果缺少 `BOT_TOKEN` 或 `ADMIN_IDS`，先补上：

```bash
npx wrangler secret put BOT_TOKEN
npx wrangler secret put ADMIN_IDS
```

然后执行：

```bash
npm run deploy
```

它会先执行 `wrangler d1 migrations apply TG_BOT_DB --remote`，再执行 `wrangler deploy` 覆盖原 Worker 代码。`migrations/0001_init.sql` 全部使用 `IF NOT EXISTS`，不会重建或清空已有表。

### 4. 同步一次 Webhook 并体检

浏览器打开：

```text
https://你原来的Worker域名/setup
```

点击 **一键初始化 / 修复**。它会：

- 把 Telegram Webhook 从旧版根路径 `/` 更新到新版 `/webhook`（同时新版仍兼容接收根路径 `/` 的 POST）；
- 确保 Telegram 端登记的 `secret_token` 与 Worker 当前计算出的 Secret 一致；
- 重新注册命令菜单并检查群权限。

完成后私聊机器人发送 `/doctor` 确认全部核心项为 ✅。

---

## 路径 B：用 Deploy to Cloudflare 按钮全新部署一套

适合想迁到 Git 自动部署、或想保留旧 Worker 作为回滚备份的人。

1. 点 README 顶部 Deploy 按钮，在部署页填 `BOT_TOKEN` 和 `ADMIN_IDS`。新环境部署完成后可在群里发 `/bind@机器人用户名` 绑定原管理群（若沿用原 D1 则无需重新绑定）。
2. 部署页的数据库名称可以自定义，但它会**新建一个空 D1**。因此如果你舍不得老用户的话题记录、备注和配置，请优先使用上面的**路径 A**（沿用原 Worker 和原 D1，无需搬库）；路径 B 更适合新客服号，或你明确想从零开始。
3. 打开新 Worker 的 `/setup` 点 **一键初始化 / 修复**。这会把 Telegram Webhook 指向新 Worker，旧 Worker 随即不再收到消息。

> 如果你**新建了 Worker 但仍绑定旧 D1**，旧 `config` 里保存的 `unread_topic_id`、`blocked_topic_id` 与 `users.topic_id` 依然有效（群没换），无需清理。

---

## 路径 C：不想用 Git / 命令行，只想继续网页粘贴代码

1. 在任意装了 Node 20+ 的电脑上下载本仓库并运行：

   ```bash
   npm install
   npm run build
   ```

2. 打开生成的 **`dist/worker.js`**（约 110KB 的完整单文件），全选复制。
   - 不要复制根目录的 `TG_Chat_Bot-D1.js`，那只是给模块化工程用的转发入口，直接单独粘贴会找不到 `./src/index.js`。
3. 到 Cloudflare 控制台 → 原 Worker → **编辑代码**，全量替换并部署。
4. 确认 D1 绑定名是 `TG_BOT_DB`，Secrets 中有 `BOT_TOKEN` 和 `ADMIN_IDS`。
5. 打开 `https://你的Worker域名/setup` 点 **一键初始化 / 修复**。运行时的 `ensureDatabase` 兜底也会确保老库表和列齐全。

---

## 回滚

- **通过 Workers 版本回滚**：Cloudflare 控制台 → Worker → Deployments / Versions → 找到升级前版本点击 Rollback。数据库结构新增列对旧版完全兼容（旧版只读写自己认识的列）。
- **手动回滚**：本仓库 `legacy/TG_Chat_Bot-D1.v3.70.js` 保留了重构前的原版单文件，可直接粘贴回网页编辑器。
- Webhook 地址在 `/` 和 `/webhook` 之间切换不影响回滚：旧版代码对除 `/submit_token` 外的所有 POST 路径都按 Webhook 处理。
