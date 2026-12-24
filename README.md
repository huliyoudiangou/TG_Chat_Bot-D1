# TG Chat Bot D1 · Telegram 双向客服机器人

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/huliyoudiangou/TG_Chat_Bot-D1)

基于 **Cloudflare Workers + D1** 的 Telegram 私聊托管 / 双向客服机器人：私聊消息自动转发到管理员群独立话题，管理员在话题里直接回复；内置人机/问答验证、CRM 备注、黑名单、协管、聚合收件箱与关键词自动回复。

> v4.0 重构重点：**一键部署、自动建库与迁移、自动绑定 Webhook、群内一键绑定管理群**。不再需要复制粘贴单文件代码，也不用再手动拼 `setWebhook` 链接。

---

## ✨ 功能一览

- **双向话题客服**：每位用户自动对应一个 Forum Topic，管理员直接回复即可转达
- **默认零密钥验证**：默认仅开启问答验证，开箱即用；Turnstile / reCAPTCHA 密钥按需选配，支持面板一键切换
- **可视化控制面板**：欢迎语、关键词回复、屏蔽词、消息类型过滤、协管、备份群、营业状态
- **CRM 与聚合收件箱**：资料卡备注（`/clear` 清除）、未读消息单卡聚合、黑名单话题联动、置顶资料卡
- **安全加固**：Webhook `secret_token` 强制校验、Mini App `initData` 验签、跨站与越权回调防护、正则 ReDoS 缓解、幂等去重与限流

---

## 🚀 方式一：Deploy to Cloudflare 一键部署（推荐）

点顶部 **Deploy to Cloudflare** 按钮，Cloudflare 会自动完成：

1. 在你的 GitHub 账号下克隆出一个新仓库；
2. **自动创建并绑定 D1 数据库**（绑定名固定为 `TG_BOT_DB`，部署按钮会把官方占位符 `"<DATABASE_ID>"` 替换为真实 UUID）；
3. 在部署配置页提示你填写变量；
4. 部署 Worker（表结构由运行时的 `ensureDatabase` 在首次访问 `/setup` 时通过 D1 绑定自动建全；若部署命令走 `npm run deploy` 且构建 Token 有 D1 权限，还会尽力执行远程 SQL migrations）；
5. 接入 **Workers Builds**：以后你往这个仓库 `git push`，就会自动构建并上线。

### 如果你不是点按钮，而是手动“导入 Git 仓库”到 Workers Builds

**请特别注意**：Cloudflare 的 **Workers Builds 导入已有 Git 仓库** 流程**不会自动创建 D1，也不会改写 `database_id`**，且默认 Deploy command 固定为 `npx wrangler deploy`（存在云端 Settings → Build 设置里，不会自动调用 `package.json` 的 `deploy` 脚本）。官方自动生成的构建 Token 默认也没有 D1 Read/Edit 权限。

本仓库对此做了兼容处理（`scripts/build.mjs` 在 `WORKERS_CI=1` 下自动解析真实 D1 ID），你只需给一次真实 D1 ID（任选一种）：

- **方式 A：加构建变量（推荐，不动仓库文件）**
  1. Cloudflare 控制台 → **Storage & Databases → D1 SQL database → Create database**，名字如 `tg-bot-db`，创建后复制 **Database ID (UUID)**。
  2. 打开你的 Worker / Builds 项目 → **Settings → Build → Build variables and secrets** → 添加普通变量：
     - 名称：`D1_DATABASE_ID`
     - 值：刚复制的 UUID
  3. 保存后回到构建记录点 **Retry build / 重新部署**（或 push 任意提交触发新构建）。之后每次自动构建都会使用它。

- **方式 B：直接改仓库配置**：把 `wrangler.json` 中 `d1_databases[0].database_id` 的 `"<DATABASE_ID>"` 改成你的真实 UUID 并 push。

> 表结构不需要构建 Token 具备 D1 权限：Worker 部署成功后，你打开 `/setup` 点击 **一键初始化 / 修复** 时，运行时会通过 D1 绑定自动 `CREATE TABLE IF NOT EXISTS` 并补齐缺失列。

### 第 1 步：在部署页面填写配置

部署页面只需要填写 **2 个 Secret**（外加可选的仓库名 / Worker 名 / D1 名）：

| 字段 | 必填 | 说明 |
|---|---|---|
| `BOT_TOKEN` | ✅ 必填 | 找 [@BotFather](https://t.me/BotFather) 用 `/newbot` 创建的机器人 Token |
| `ADMIN_IDS` | ✅ 必填 | 你自己的 Telegram **数字用户 ID**（主管理员）。可用 [@userinfobot](https://t.me/userinfobot) 查询；多个主管理员用英文逗号分隔 |

管理群 ID **不需要在部署时填写**，第 3 步在群里发一条 `/bind` 命令即可自动绑定。仓库 `wrangler.json` 开启了 `keep_vars: true`，也不会在后续部署时误删你在 Cloudflare 控制台手动添加的其他明文变量。

**不需要再填的变量：**

- `WORKER_URL`：自动从访问请求或 Webhook 信息推导；只有绑定特殊子路径自定义域名时才需要手动覆盖。
- `TELEGRAM_WEBHOOK_SECRET`：未手动指定时，自动由 `BOT_TOKEN` 经 HMAC-SHA256 派生（64 位 hex，符合 Telegram 字符规范）。
- `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY` / `RECAPTCHA_*`：默认不开启第三方人机验证码，无需提前准备。

### 第 2 步：打开初始化页，一键绑定 Webhook

部署完成后，打开 Cloudflare 给出的 Worker 地址（例如 `https://tg-chat-bot-d1.xxx.workers.dev`）：

1. 点击首页的 **进入初始化 / 体检页面**（或直接访问 `/setup`）；
2. 点击 **一键初始化 / 修复**。

页面会自动完成并逐项展示结果：

- D1 表结构检查与初始化；
- `BOT_TOKEN` 有效性验证（`getMe`）；
- 自动 `setWebhook` 到 `https://你的域名/webhook`，带上派生的 `secret_token` 和所需 `allowed_updates`；
- Bot 命令菜单注册；
- 管理群类型 / 话题开关 / Bot 权限检查（未设置群 ID 时给出 `/bind` 提示）。

> 安全设计：接口不接受浏览器传入的外部 Webhook 地址，只绑定到当前 Worker 自身域名；同时校验同源 `Origin`、CSRF Token 与 IP 频率限制。首次初始化成功后，网页进入保护模式，之后只接受主管理员私聊 `/web` 获取的专属链接（或你自行设置的 `SETUP_TOKEN`）。

### 第 3 步：在 Telegram 里绑定管理群（免查 `-100` 群 ID）

1. 把你的机器人拉进一个**已开启「话题 / Topics」的超级群组**，并设为群管理员（勾选「管理话题」，建议也允许置顶和删除消息）；
2. 在该群里发送：

   ```text
   /bind@你的机器人用户名
   ```

只有 `ADMIN_IDS` 中的**主管理员**才能执行绑定（不会响应编辑消息重复触发，也不会把命令误转发给客户）。绑定成功后会收到确认消息。

> 如果你已在 Cloudflare 控制台手动设置了 `ADMIN_GROUP_ID` 环境变量，可以跳过这一步；也可以在群里执行 `/bind` 换绑到新群。**换绑群时会自动重置未读/黑名单聚合话题，并把老用户的 `topic_id` 清空，使老用户下次发言在新群自动新建话题（旧群历史话题保留不删除）。**

### 第 4 步：开始使用

私聊你的机器人发送 `/start`，主管理员即可打开控制面板。

---

## 🤖 管理命令与日常运维

| 入口 | 命令 / 操作 | 权限 | 作用 |
|---|---|---|---|
| 群内 | `/bind@机器人用户名` | 主管理员 | 绑定或换绑当前话题超级群为管理群 |
| 私聊 | `/start` | 主管理员 | 打开控制面板（自动清理残留输入状态） |
| 私聊 | `/doctor` | 主管理员 | **只读体检**：检查 D1、Token、群权限、验证码密钥、Webhook 地址，可点按钮一键修复 |
| 私聊 | `/setup` | 主管理员 | **直接执行初始化 / 修复 Webhook** 并输出体检报告（收不到消息时最先试这个） |
| 私聊 | `/web` | 主管理员 | 获取带专属密钥的网页体检链接（首次初始化后网页受保护，凭此链接进入） |
| 私聊 | `/reset <用户ID>` | 主管理员 | 强制某用户重新进行验证 |
| 私聊 | `/import_qa` | 主管理员 | 导入问答题库：直接跟 JSON 数组、回复 JSON 消息，或回复/附带 `.json` 文件发送（支持原 Guard `{q,a}`、`{question,answer}`、`options` 选择题格式） |
| 私聊 | `/clear_qa` | 主管理员 | 清空题库（不会自动重灌；空库期间用户临时放行并提醒管理员补充） |
| 私聊 / 群 | `/help` | 协管及以上 | 查看帮助 |

也可以在控制面板里点击 **🩺 系统体检** 直接查看体检结果或触发 Webhook 修复。

### 📚 问答题库（支持随机抽题与选择题）

移植并升级了 Telegram Guard 的题库机制：

- **D1 `question_bank` 表存储 + `ORDER BY RANDOM()` 随机抽题**：首次初始化自动内置 **50 道题**（30 道数字答案题 + 20 道选择题）。
- **只有两个独立验证模块**：`人机验证`（`enable_verify`）与 `题库验证`（`qa_bank_enabled`），不再有额外的“问题验证”总开关或手动固定默认题。四种组合：①都开→同一验证页上方人机验证、下方题库题，底部统一「提交验证」一次校验通过；②只开人机验证→只做滑块/验证，通过即放行；③只开题库验证→直接在 Bot 聊天里随机抽一道题库题回复作答；④全关→免验证直接发消息。
- **一页式合并校验细节**：答错题时只提示改答案，不消耗人机验证 token；正确答案只存服务端不下发网页；刷新页面保持同一题；已发出去未打开的旧缓存页面自动回退为在聊天里补答（仅限已通过人机验证的会话），不会卡死。
- **会话级正确答案绑定**：抽题后把正确答案（`qa_expected`）存到该用户的 `user_info_json` 中（只存服务端、不下发到网页），不同用户同时抽不同题不会串答案；刷新验证页复用同一道题。
- **选择题支持字母作答**：`options` 每次展示都会随机洗牌并标注 `A/B/C/D`，用户回复**选项字母或选项文字内容**均可判对。
- **后台管理**：私聊 `/start` → **基础** 可直接切换「人机验证」「题库验证」；点 **📚 问答题库** 可预览 5 题、去重恢复内置 50 题、二次确认清空。若题库被清空，空库期间触发的用户会被临时放行并私聊提醒管理员补充，绝不使用固定题卡人。
- **批量导入格式**（`question_bank` 选择题材列与 Guard 兼容）：

  ```json
  [
    { "q": "3+4=?", "a": "7" },
    { "q": "地球围绕什么转？", "options": ["月亮", "太阳", "火星"], "a": "太阳" }
  ]
  ```

  同一批内或数据库中已存在的相同题目会自动去重跳过。题目很多时建议存成 `.json` 文件发给机器人并在说明里写 `/import_qa`，避免 Telegram 单条消息 4096 字限制。

### 健康检查端点

- `GET /healthz`：轻量检查 D1 连接、表是否存在、`BOT_TOKEN` 与 `ADMIN_IDS` 是否设置。就绪返回 `200`，未就绪返回 `503`。
- `GET /setup`：网页初始化与体检界面。

---

## 🔐 选配：开启 Turnstile、Google reCAPTCHA 或极验 GeeTest 4.0

默认配置是 `enable_verify=false`、`enable_qa_verify=true`（只问答题）。如果要开启人机验证码，支持三家服务：**Cloudflare Turnstile**、**Google reCAPTCHA v2**、**极验行为验证 4.0（GeeTest GT4）**。密钥可以直接在 Telegram Bot 里填，不用去 Cloudflare 添加 Secrets。

### 方式 A：直接在 Bot 面板里填密钥（推荐）

1. 私聊机器人 `/start` → **📝 基础** → **🔑 人机验证密钥（Bot 内直接填写）**（面板里有各平台后台链接按钮）；
2. 获取对应平台的两个值：
   - **Turnstile**：后台 Add site（Managed 模式）时 **Hostname 必须填 Worker 域名**（如 `xxx.workers.dev`，不带 `https://`），拿到 `Site Key` 和 `Secret Key`；
   - **reCAPTCHA v2**：创建 Checkbox 站点并加白域名，拿到 `Site Key` 和 `Secret Key`；
   - **极验 GeeTest 4.0**：在极验业务后台开通「行为验」产品 → 创建「业务模块」（**应用地址请填你的 Worker 公网地址**，如 `https://xxx.workers.dev`）→ 新增客户端为 **Web/H5** 的业务场景，拿到 **`captcha_id`（验证 ID）** 和 **`captcha_key`（验证私钥）**。极验后台也有「🌐 极验 4.0 业务后台登录」直达按钮。
     > 注意：本功能接入的是 **极验 4.0 规范**，不是旧版 3.0（3.0 的 `challenge`/`validate`/`seccode` 参数不通用）。极验 4.0 商业账号按官方说明需注册申请开通，具体免费额度/试用政策以极验官网为准。
3. 回到 Bot 点击对应的 **📝 按钮**：
   - 第 1 条消息发送公开 ID（`Site Key` 或 `captcha_id`）；
   - 第 2 条消息发送私钥（`Secret Key` 或 `captcha_key`）——收到后 Bot 会**自动尝试撤回这条含密钥的消息**，只显示打码后的首尾几位；
4. 密钥保存在 D1 `config` 表中。点确认消息下方的 **✅ 立即开启此验证码**（或在密钥页点「启用」）即可生效，无需改环境变量、无需重新部署。

其他细节：

- 优先级：**D1 中 Bot 保存的值 → 同名环境变量 Secrets 回退**。密钥页也提供「清除 Bot 内保存的密钥」按钮。
- 面板「验证码模式」会在**所有已配齐密钥的平台**（Turnstile → reCAPTCHA → 极验 → 关闭）之间轮换，不会误切到缺密钥模式。
- 极验服务端二次校验严格按官方 4.0 规范计算 `HMAC-SHA256(captcha_key, lot_number)` 并请求 `https://gcaptcha4.geetest.com/validate`，只有 `status=success`、`result=success` 且 `reason` 不为 `bypass status` 才判定通过；失败或极验服务异常时不会放行用户。
- 验证失败时前端会自动重置对应平台的验证组件，方便用户重试。管理员可用 `/doctor` 查看密钥配置状态。

### 方式 B：通过 Cloudflare Secrets 配置（同样兼容）

1. 在对应平台后台创建好应用，允许域名/应用地址填 Worker 地址；
2. 在 Worker → **Settings → Variables and Secrets** 添加 Secret：
   - Turnstile：`TURNSTILE_SITE_KEY` + `TURNSTILE_SECRET_KEY`
   - reCAPTCHA：`RECAPTCHA_SITE_KEY` + `RECAPTCHA_SECRET_KEY`
   - 极验 4.0：`GEETEST_CAPTCHA_ID` + `GEETEST_CAPTCHA_KEY`
3. 私聊机器人 `/start` → **基础 → 验证码模式** 点击切换即可。

---

## 💻 方式二：本地一条命令交互式部署

适合想在自己电脑上完成全部部署、或想不用 GitHub 直接托管部署的人。

准备：安装 **Node.js 20 或更高版本**（推荐 22+）。

```bash
git clone https://github.com/huliyoudiangou/TG_Chat_Bot-D1.git
cd TG_Chat_Bot-D1
npm install
npm run setup
```

交互式向导会自动：

1. 检查 Cloudflare 登录（未登录自动弹出浏览器 OAuth 授权）；
2. 询问 Worker 名称、D1 名称、`BOT_TOKEN`、`ADMIN_IDS`、可选 `ADMIN_GROUP_ID`；
3. 自动创建或复用同名 D1，把真实 `database_id` 写入 `wrangler.json`；
4. 执行远程 D1 migrations；
5. 使用临时 `--secrets-file` 一次性部署代码与 Secrets（文件用完立即删除，不会写入仓库）；
6. 自动调用 Telegram `setWebhook`（若本机网络访问不了 Telegram，会自动改调云端的 `/setup` 接口完成绑定）；
7. 打印 Worker 地址、健康检查地址和机器人私聊链接。

之后更新代码只需在本地运行：

```bash
npm run deploy
```

> ⚠️ **注意**：仓库自带的 `wrangler.json` 里 `database_id` 是官方占位符 `"<DATABASE_ID>"`（供 Deploy 按钮识别替换，或由 Workers Builds 构建脚本通过 `D1_DATABASE_ID` 替换）。本地直接执行 `npm run deploy` 前请先运行一次 `npm run setup` 自动写入真实 D1 ID，或手动填入真实 `database_id`。

也可以纯手动执行 Wrangler（先改好 `wrangler.json` 的 `database_id` 和 `BOT_TOKEN` 等 Secrets）：

```bash
npx wrangler secret put BOT_TOKEN
npx wrangler secret put ADMIN_IDS
npm run deploy
```

---

## 🔄 从旧版（v3.x 手工粘贴版）升级

升级**不会清空 D1 里的用户、备注、话题 ID 或面板配置**：

- 表结构迁移使用 `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS`；
- 运行时 `ensureDatabase` 对每个 isolate 只做一次结构兜底，会检查并补齐旧库缺失的 `topic_creating`、`topic_create_ts` 列；
- 默认开启的问答验证不会覆盖数据库 `config` 表里已有的 `enable_verify` / `captcha_mode` 设置。

详细步骤与回滚方法见 [UPGRADE.md](UPGRADE.md)。最省事的方式是：

1. 用 `npm run setup` 时把 **Worker 名称填成你原来的 Worker 名**、**D1 名称填成原来的 D1 名**（脚本会复用同名数据库并覆盖原 Worker 代码），`ADMIN_GROUP_ID` 填原来的群 ID；
2. 部署结束后打开 `https://原Worker域名/setup` 点一次 **一键初始化 / 修复**（会自动重绑到 `/webhook` 并设置匹配的 `secret_token`）。

升级前建议先做一次 D1 备份：

```bash
npx wrangler d1 export TG_BOT_DB --remote --output backup.sql
```

---

## 📝 可选环境变量完整参考

业务面板里的设置（存在 D1 `config` 表）优先级高于同名环境变量；`ADMIN_IDS` 只来自环境变量。配置优先级：**D1 `config` 值 → 环境变量 → 代码默认值**。

| 变量 | 默认值 | 说明 |
|---|---|---|
| `BOT_TOKEN` | 无（必填） | Telegram Bot Token |
| `ADMIN_IDS` | 无（必填） | 主管理员 ID，逗号分隔；决定谁能 `/start` 开面板、`/bind`、`/doctor` |
| `ADMIN_GROUP_ID` | `""` | 初始管理群 ID；被群内 `/bind` 写入 D1 的绑定覆盖 |
| `WORKER_URL` | 自动推导 | 自定义公网 Base URL（不带末尾斜杠）；特殊反向代理或子路径场景才需要 |
| `TELEGRAM_WEBHOOK_SECRET` | 自动 HMAC 派生 | 自定义 Telegram `secret_token`（只能用 `A-Za-z0-9_-`，1–256 位）；改后需重新运行 `/setup` 或网页初始化同步给 Telegram |
| `SETUP_TOKEN` | 不设置 | 可选额外口令。设置后网页初始化/体检 API 必须提供此口令 |
| `ENABLE_VERIFY` | `"false"` | 首次初始化时数据库尚无配置行的默认值；建议在面板里改 |
| `ENABLE_QA_VERIFY` | `"true"` | 问答验证默认开关（同上，面板修改后存 D1） |
| `CAPTCHA_MODE` | `"turnstile"` | 可选 `turnstile`、`recaptcha` 或 `geetest` |
| `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY` | 空 | Turnstile 密钥对（必须成对；也可在 Bot 面板填） |
| `RECAPTCHA_SITE_KEY` / `RECAPTCHA_SECRET_KEY` | 空 | reCAPTCHA v2 密钥对（必须成对；也可在 Bot 面板填） |
| `GEETEST_CAPTCHA_ID` / `GEETEST_CAPTCHA_KEY` | 空 | 极验 4.0 的 `captcha_id` 与 `captcha_key`（可在 Bot 面板直接填） |

常用欢迎语、问答题目/答案、屏蔽词等都在 Telegram 控制面板修改，无需改环境变量。

---

## 🗂️ 重构后的项目结构

```text
.
├── src/
│   ├── index.js        # Worker 入口（fetch / scheduled）、路由、幂等认领与失败释放
│   ├── config.js       # 默认配置、限流/话题锁常量、isolate 缓存与本地锁
│   ├── db.js           # D1 封装、配置缓存、单飞 schema 兜底、用户与限流、定时清理
│   ├── telegram.js     # Telegram API 重试退避、Webhook 密钥派生、setWebhook、initData 验签
│   ├── auth.js         # 主管理员 / 协管集合与权限判断
│   ├── setup.js        # /setup 网页、CSRF 与专属 key、体检、自动 Webhook 初始化、/healthz
│   ├── verify.js       # Mini App 验证页与 /submit_token、问答验证
│   ├── relay.js        # 话题创建锁、消息转发/自愈重试、资料卡、未读聚合、黑名单、备份
│   ├── admin.js        # 控制面板、回调鉴权、管理员回复中继、备注状态机
│   └── bot.js          # update 分发、/bind /doctor /setup /web 等命令与私聊状态机
├── migrations/
│   └── 0001_init.sql   # 版本化 D1 初始迁移
├── scripts/
│   ├── setup-local.mjs # 跨平台交互式本地部署脚本
│   ├── build.mjs       # esbuild 打包 + Workers Builds 下自动解析真实 D1 database_id
│   └── optional-migrations.mjs # postdeploy 尽力执行远程 SQL 迁移（无权限也不阻塞上线）
├── test/               # node:sqlite 单元测试 + Miniflare(workerd/D1) 端到端测试
├── legacy/             # 归档的旧版 v3.70 单文件代码，便于对照
├── wrangler.json       # Workers Builds / Deploy 按钮 / Wrangler 共用配置
└── .dev.vars.example   # Deploy 按钮读取它来提示必填 Secrets
```

### 本次一并修掉的旧版隐患

- **不再每次请求跑一遍全量建表**：旧版每个请求都 `ctx.waitUntil(dbInit)`，新版按 isolate 单飞初始化一次；正式部署提供版本化 `migrations/`，同时运行时 schema 兜底不依赖构建 Token 的 D1 权限，首次访问 `/setup` 即可自动建表/补列。
- **不再提前标记已处理然后秒回 200 丢消息**：改为处理完成后再返回 200；异常时删除 `processed_updates` 占位并返回 500 让 Telegram 重推，同时释放话题失败锁。验证码已发出的非关键副作用（reaction、收件箱卡片）不会导致重复转发。
- **查询 SQL 报错不再被当成“新用户”**：`sql()` 出错直接抛出进入重试流程，不再返回 `null` 触发假新用户逻辑。
- **防呆与安全补丁**：
  - 群回调 `inbox:del`、`note:set` 等按钮补齐管理员鉴权和 `answerCallbackQuery`；
  - 清理配置状态统一走 `setCfg` / `deleteCfg` 主动失效缓存（旧版裸 `DELETE` 后 60 秒内可能继续读到旧状态）；
  - `admin_state` 写入/删除及时清缓存，`/start` 自动清理残留表单输入状态；
  - 验证开启但缺密钥或缺 HTTPS 地址时，不再静默把用户标记为已验证；
  - Turnstile Token 校验通过后再消费 nonce，避免第三方接口临时抖动白白作废 nonce；
  - 拆分了“待答问题”与“已通过人机验证待答问题”标记，中途开启验证码后旧的待答用户不能靠答题直接绕过；
  - 用户编辑历史私聊消息同样执行封禁、验证状态、限流和屏蔽词检查，堵住 `edited_message` 风控绕过；
  - `/verify` 对 `nonce` 做严格字符白名单 + 安全 JS 编码 + 脚本 nonce CSP，杜绝反射型 XSS；
  - 自定义问答按纯文本发送，含未闭合 HTML 标签的欢迎语自动降级纯文本，避免 Telegram `can't parse entities` 造成死循环重试；
  - 初始化失败不写入 `setup_initialized`，不会把部署者自己锁在网页重试门外；体检页里的网页按钮自动携带专属管理 key；
  - 屏蔽词删除回调改用列表索引，超长中文规则不会让 `callback_data` 超过 Telegram 64 字节上限；
  - 分散概率 `now % N` 清理改为 Cloudflare Cron Trigger（每小时一次）+ D1 原子抢锁兜底；
  - 本地防重锁改用带过期时间的 `Map`，不再依赖游离 `setTimeout`。

---

## ✅ 本地开发与测试

```bash
npm install

# 单元测试 + 基于真实 workerd 与 D1 的端到端测试（出站 Telegram API 已 Mock）
npm test

# 生成可直接粘贴到 Cloudflare 网页编辑器的单文件 bundle：dist/worker.js
npm run build

# 本地开发（另起终端，可用 .dev.vars 放置本地变量）
npm run db:migrations:apply:local
npm run dev

# Wrangler 打包与配置干跑检查（不实际上传）
npx wrangler deploy --dry-run
```

如果仍想用最原始的“网页里粘贴代码”方式：执行 `npm run build`，把生成的 **`dist/worker.js`**（不是根目录的 `TG_Chat_Bot-D1.js` 兼容入口）完整粘贴进去，绑定 `TG_BOT_DB` 并设置 `BOT_TOKEN`、`ADMIN_IDS` Secrets，然后访问 `https://你的域名/setup` 一键初始化即可。注意手动粘贴不会自动注册 Cron，建议改用一键部署或 `npm run setup`。

---

## ❓ 常见问题

| 现象 | 排查与解决 |
|---|---|
| 私聊 `/start` 没反应 | 在浏览器打开 `https://你的Worker域名/setup`，点一次 **一键初始化 / 修复**；若机器人本来还能收到部分消息，直接在私聊发 `/setup` 重绑 Webhook。也可以查 Cloudflare Workers Logs 看 `Forbidden`（secret 不匹配）或 `BOT_TOKEN` 报错 |
| `/start` 提示 Forbidden 或状态 403 | 升级后旧 Webhook 带的还是老 secret。访问 `/setup` 点 **一键初始化 / 修复**，或已有通道时私聊发 `/setup` |
| 在群里发 `/bind` 没反应 | ① 必须用 `ADMIN_IDS` 里的主管理员账号发；② 建议发 `/bind@你的机器人用户名`（带机器人用户名可在 Bot 隐私模式下必达）；③ 确认发的是新消息而非编辑旧消息 |
| `/bind` 提示不能绑定 | 按提示把群升级为超级群、开启「话题 Topics」、把 Bot 设为管理员并勾选「管理话题」后重发 `/bind` |
| 点菜单/按钮报错或无权 | 控制面板修改仅主管理员可用；协管可以回复话题、屏蔽、备注。确认你的 ID 在 `ADMIN_IDS` 内且没有多余字符 |
| 换了管理群后老用户消息去了旧群 | v4 的 `/bind` 换绑会自动清空老用户 `topic_id`，让他们下次发言在新群建话题。若手动在 D1 改的 `admin_group_id` 则不会自动清理，请走 `/bind` 或在面板「管理群」操作 |
| 想开验证码但切不过去 | 先把对应的两个 `*_SITE_KEY` / `*_SECRET_KEY` 添加到 Worker Secrets，再回面板点「验证码模式」。面板只轮换已配好密钥的模式 |
| 人机验证页提示域名不合法 | 到 Turnstile / reCAPTCHA 后台把当前访问 `/verify` 的域名（Worker 域名或自定义域名）加入允许列表 |

---

## 许可证与致谢

- 许可证：[MIT](LICENSE)
- 原始项目：[moistrr/TGbot-D1](https://github.com/moistrr/TGbot-D1)
- 二开版本：[huliyoudiangou/TG_Chat_Bot-D1](https://github.com/huliyoudiangou/TG_Chat_Bot-D1)
