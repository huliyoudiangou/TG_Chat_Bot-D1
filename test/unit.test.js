import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  deleteCfg,
  ensureDatabase,
  getAdminGroupId,
  getCfg,
  resetDbInitForTests,
  runMaintenance,
  setCfg,
  sql,
  tryRun
} from "../src/db.js";
import { resetRuntimeCaches } from "../src/config.js";
import { api, verifyTelegramInitData } from "../src/telegram.js";
import { getUMeta, maskSecret, normalizeBaseUrl, parseIdsToSet, safeRegexTest } from "../src/utils.js";
import { getCaptchaKeys, verifyGeeTestCaptcha } from "../src/verify.js";
import { BUILTIN_QA, toBankRow } from "../src/qa-bank-data.js";
import { buildSessionFromRow, checkSessionAnswer, parseImportPayload } from "../src/qa-bank.js";
import { clearQuestionBank, getQuestionBankCount, seedBuiltinQaManual, importQuestionRows } from "../src/db.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deriveSecretHex, extractWorkersDevUrl, parseDotenv, mergeDotenvText, isPlaceholderDbId } from "../scripts/setup-local.mjs";
import { parseWindowsProxyServer, detectProxy, buildCurlArgs } from "../scripts/http-util.mjs";
import { isPlaceholderDatabaseId, prepareWranglerD1ForBuild } from "../scripts/build.mjs";

function makeEnv() {
  resetDbInitForTests();
  resetRuntimeCaches();
  const raw = new DatabaseSync(":memory:");
  const allSql = [];
  const wrapStmt = (q, args = []) => ({
    async run() {
      const r = raw.prepare(q).run(...args);
      return { meta: { changes: Number(r.changes || 0), last_row_id: Number(r.lastInsertRowid || 0) }, results: [] };
    },
    async all() {
      return { results: raw.prepare(q).all(...args).map(r => ({ ...r })) };
    },
    async first() {
      const r = raw.prepare(q).get(...args);
      return r ? { ...r } : null;
    }
  });

  const binding = {
    prepare(q) {
      allSql.push(q.trim());
      return {
        ...wrapStmt(q, []),
        bind: (...args) => wrapStmt(q, args)
      };
    },
    async batch(stmts) {
      raw.exec("BEGIN");
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        raw.exec("COMMIT");
        return out;
      } catch (e) {
        raw.exec("ROLLBACK");
        throw e;
      }
    }
  };
  return { TG_BOT_DB: binding, ADMIN_IDS: "111", _raw: raw, _allSql: allSql };
}

function makeInitData(token, user, authDate = Math.floor(Date.now() / 1000)) {
  const params = new URLSearchParams({
    auth_date: String(authDate),
    query_id: "AAEtest",
    user: JSON.stringify(user)
  });
  const entries = [...params.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const dataCheck = entries.map(([k, v]) => `${k}=${v}`).join("\n");
  const secret = crypto.createHmac("sha256", "WebAppData").update(token).digest();
  const hash = crypto.createHmac("sha256", secret).update(dataCheck).digest("hex");
  params.set("hash", hash);
  return params.toString();
}

test("配置缓存：未设置的键也命中缓存、setCfg/deleteCfg 立即失效并在 D1 与 env 间正确回退", async () => {
  resetRuntimeCaches();
  const env = makeEnv();
  await ensureDatabase(env);
  env._allSql.length = 0;

  assert.equal(await getCfg("admin_group_id", env), "");
  await getCfg("admin_group_id", env);
  await getCfg("admin_group_id", env);
  assert.equal(env._allSql.filter(q => q.startsWith("SELECT * FROM config")).length, 1);

  env.ADMIN_GROUP_ID = "-100111";
  assert.equal(await getAdminGroupId(env), "-100111");
  await setCfg("admin_group_id", "-100222", env);
  assert.equal(await getAdminGroupId(env), "-100222");
  await deleteCfg("admin_group_id", env);
  assert.equal(await getAdminGroupId(env), "-100111");
  env._raw.close();
});

test("SQL 层：查询异常不再被伪装成新用户，tryRun 仅用于显式容错", async () => {
  const env = makeEnv();
  await ensureDatabase(env);
  env._raw.close();
  await assert.rejects(sql(env, "SELECT * FROM users WHERE user_id = ?", ["1"], "first"), /SQL|no such table|closed|database/i);
  const r = await tryRun(env, "DELETE FROM users WHERE user_id='1'");
  assert.equal(r, null);
});

test("旧库兼容：ensureDatabase 自动补齐缺失列且不丢历史数据", async () => {
  resetRuntimeCaches();
  const env = makeEnv();
  env._raw.exec(`CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT)`);
  env._raw.exec(`CREATE TABLE users (user_id TEXT PRIMARY KEY, user_state TEXT DEFAULT 'new')`);
  env._raw.exec(`INSERT INTO users (user_id, user_state) VALUES ('42', 'verified')`);
  await ensureDatabase(env);
  const cols = env._raw.prepare("PRAGMA table_info(users)").all().map(r => r.name);
  assert.ok(cols.includes("topic_creating") && cols.includes("topic_create_ts"));
  const u = env._raw.prepare("SELECT user_state FROM users WHERE user_id='42'").get();
  assert.equal(u.user_state, "verified");
  env._raw.close();
});

test("Cron 维护清理按 TTL 删除过期数据并保留有效数据", async () => {
  resetRuntimeCaches();
  const env = makeEnv();
  await ensureDatabase(env);
  const now = Date.now();
  env._raw.prepare("INSERT INTO processed_updates (update_id, ts) VALUES ('old', ?), ('new', ?)").run(now - 8 * 86400_000, now);
  env._raw.prepare("INSERT INTO ratelimits (key, ts, count) VALUES ('oldr', ?, 1), ('newr', ?, 1)").run(now - 20 * 60_000, now);
  env._raw.prepare("INSERT INTO messages (user_id, message_id, text, date) VALUES ('u', 'oldm', 'x', ?), ('u', 'newm', 'y', ?)").run(
    Math.floor(now / 1000) - 40 * 86400,
    Math.floor(now / 1000)
  );

  await runMaintenance(env);
  assert.equal(env._raw.prepare("SELECT COUNT(*) c FROM processed_updates").get().c, 1);
  assert.equal(env._raw.prepare("SELECT COUNT(*) c FROM ratelimits").get().c, 1);
  assert.equal(env._raw.prepare("SELECT COUNT(*) c FROM messages").get().c, 1);
  env._raw.close();
});

test("Telegram Mini App initData 验签：正确签名通过、篡改/过期拒绝", async () => {
  const token = "123456:ABC";
  const data = makeInitData(token, { id: 987, first_name: "Tester", username: "tester" });
  const parsed = await verifyTelegramInitData(data, token, 600);
  assert.equal(parsed.userId, "987");
  assert.equal(parsed.userObj.username, "tester");

  const tampered = data.replace("query_id=AAEtest", "query_id=evil");
  await assert.rejects(verifyTelegramInitData(tampered, token, 600), /hash mismatch/);

  const expired = makeInitData(token, { id: 987 }, Math.floor(Date.now() / 1000) - 3600);
  await assert.rejects(verifyTelegramInitData(expired, token, 600), /expired/);
});

test("工具函数：HTML 转义、ReDoS 拦截与 Base URL 规范化", () => {
  const meta = getUMeta({ id: 123, first_name: "<script>" }, { user_info: { note: "<b>x</b>" } }, 1700000000);
  assert.ok(!meta.card.includes("<script>"));
  assert.ok(meta.card.includes("&lt;script&gt;"));

  assert.equal(safeRegexTest("(a+)+$", "aaaa"), false);
  assert.equal(safeRegexTest("a".repeat(300), "aaaa"), false);
  assert.equal(safeRegexTest("hello", "say HELLO"), true);

  assert.equal(normalizeBaseUrl("https://abc.workers.dev/"), "https://abc.workers.dev");
  assert.equal(normalizeBaseUrl("not a url"), "");
});

test("本地部署脚本辅助函数：派生密钥、URL 提取与 dotenv 解析", () => {
  assert.equal(deriveSecretHex("123456:ABC"), crypto.createHmac("sha256", "123456:ABC").update("tg-chat-bot-d1:webhook-secret:v1").digest("hex"));
  assert.equal(extractWorkersDevUrl("Deployed to https://tg-bot.my-sub.workers.dev\n"), "https://tg-bot.my-sub.workers.dev");
  const vars = parseDotenv("# comment\nBOT_TOKEN=abc:123\nADMIN_IDS = 42 \nBROKEN\n");
  assert.deepEqual(vars, { BOT_TOKEN: "abc:123", ADMIN_IDS: "42" });

  const merged = mergeDotenvText("# header\nBOT_TOKEN=old\nOTHER=keep\n", { BOT_TOKEN: "new", ADMIN_IDS: "123" });
  assert.equal(parseDotenv(merged).BOT_TOKEN, "new");
  assert.equal(parseDotenv(merged).OTHER, "keep");
  assert.equal(parseDotenv(merged).ADMIN_IDS, "123");

  assert.equal(isPlaceholderDbId("<DATABASE_ID>"), true);
  assert.equal(isPlaceholderDbId("00000000-0000-0000-0000-000000000000"), true);
  assert.equal(isPlaceholderDbId("e53f35a0-0fe9-4ec5-a1a3-edbfb47a3fd6"), false);
});

test("代理检测与 curl 参数构造：WinINet 多协议串解析、环境变量优先、Token 不进参数只在 stdin", () => {
  assert.equal(parseWindowsProxyServer("127.0.0.1:7897"), "http://127.0.0.1:7897");
  assert.equal(parseWindowsProxyServer("http=127.0.0.1:7890;https=127.0.0.1:7897"), "http://127.0.0.1:7897");
  assert.equal(parseWindowsProxyServer("http=10.0.0.1:80;https=10.0.0.2:443"), "http://10.0.0.2:443");
  assert.equal(parseWindowsProxyServer(""), "");

  assert.equal(detectProxy({ HTTPS_PROXY: "http://127.0.0.1:9999" }, "win32"), "http://127.0.0.1:9999");
  assert.equal(detectProxy({ http_proxy: "127.0.0.1:8888" }, "linux"), "http://127.0.0.1:8888");

  const args = buildCurlArgs({
    method: "POST",
    url: "https://example.com/setup",
    headers: { Origin: "https://example.com" },
    hasBody: true,
    proxy: "http://127.0.0.1:7897"
  });
  assert.ok(args.includes("-x") && args.includes("http://127.0.0.1:7897"));
  assert.ok(args.includes("--data-binary") && args.includes("@-"));
});

test("ADMIN_IDS 解析容错：忽略误粘贴引号、中文逗号与空白", () => {
  const s = parseIdsToSet(' "123456" , 789，\'987654\' ');
  assert.ok(s.has("123456") && s.has("789") && s.has("987654"));
  assert.equal(s.size, 3);
});

test("api() 统一 HTML 解析容错：实体解析失败自动去 parse_mode 重发一次，普通 400 不误降级", async () => {
  const origFetch = globalThis.fetch;
  const bodies = [];
  let mode = "entity";
  globalThis.fetch = async (url, init) => {
    const b = JSON.parse(init.body);
    bodies.push(b);
    if (mode === "entity" && b.parse_mode === "HTML") {
      return Response.json({ ok: false, error_code: 400, description: 'Bad Request: can\'t parse entities: Unsupported start tag "用户id"' }, { status: 400 });
    }
    if (mode === "plain400") {
      return Response.json({ ok: false, error_code: 400, description: "Bad Request: chat not found" }, { status: 400 });
    }
    return Response.json({ ok: true, result: { message_id: 77 } });
  };
  try {
    const r = await api("123:tok", "sendMessage", { chat_id: "111", text: "x", parse_mode: "HTML" });
    assert.equal(r.message_id, 77);
    assert.equal(bodies.length, 2, "HTML 解析失败应只重发 1 次");
    assert.equal(bodies[0].parse_mode, "HTML");
    assert.equal(bodies[1].parse_mode, undefined);

    mode = "plain400";
    bodies.length = 0;
    await assert.rejects(api("123:tok", "sendMessage", { chat_id: "111", text: "x" }), /chat not found/);
    assert.equal(bodies.length, 1, "非 HTML 解析错误的 400 不触发纯文本降级");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Telegram 429 退避超过总时长上限后不再被外层 catch 二次快速重试", async () => {
  const origFetch = globalThis.fetch;
  const origSetTimeout = globalThis.setTimeout;
  const delays = [];
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(
      JSON.stringify({ ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 30 } }),
      { status: 429, headers: { "Content-Type": "application/json" } }
    );
  };
  globalThis.setTimeout = (cb, ms) => {
    delays.push(ms);
    queueMicrotask(cb);
    return 0;
  };
  try {
    await assert.rejects(api("123:token", "getMe"), /Too Many Requests/);
    // 单次等待被夹在 5s，两次共 10s 达到 totalWaitCapMs，随后应立即抛出，不再多睡 200ms 重试
    assert.equal(calls, 3);
    assert.deepEqual(delays, [5000, 5000]);
  } finally {
    globalThis.fetch = origFetch;
    globalThis.setTimeout = origSetTimeout;
  }
});

test("Workers Builds D1 ID 解析：环境变量优先、真实 ID 保留、列表查找成功、无权限时给出清晰指引", () => {
  const realA = "11111111-2222-3333-4444-555555555555";
  const realB = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  assert.equal(isPlaceholderDatabaseId(""), true);
  assert.equal(isPlaceholderDatabaseId("<DATABASE_ID>"), true);
  assert.equal(isPlaceholderDatabaseId("00000000-0000-0000-0000-000000000000"), true);
  assert.equal(isPlaceholderDatabaseId(realA), false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tg-d1-build-"));
  try {
    const cfgPath = path.join(dir, "wrangler.json");
    const writeCfg = id => fs.writeFileSync(cfgPath, JSON.stringify({ name: "x", d1_databases: [{ binding: "TG_BOT_DB", database_name: "tg-bot-db", database_id: id }] }), "utf8");
    const readId = () => JSON.parse(fs.readFileSync(cfgPath, "utf8")).d1_databases[0].database_id;

    // 1. D1_DATABASE_ID 优先，不调用 runner
    writeCfg("<DATABASE_ID>");
    let r = prepareWranglerD1ForBuild({
      configPath: cfgPath,
      env: { D1_DATABASE_ID: realB },
      wranglerRunner: () => { throw new Error("should not call runner"); }
    });
    assert.equal(r.source, "env:D1_DATABASE_ID");
    assert.equal(readId(), realB);

    // 2. wrangler.json 已是真实 UUID：保留且不调用 runner
    writeCfg(realA);
    r = prepareWranglerD1ForBuild({
      configPath: cfgPath,
      env: {},
      wranglerRunner: () => { throw new Error("should not call runner"); }
    });
    assert.equal(r.source, "wrangler.json");
    assert.equal(readId(), realA);

    // 3. 占位 ID + 构建 Token 可列库：自动匹配同名 D1
    writeCfg("<DATABASE_ID>");
    r = prepareWranglerD1ForBuild({
      configPath: cfgPath,
      env: {},
      wranglerRunner: () => ({ code: 0, stdout: JSON.stringify([{ name: "tg-bot-db", uuid: realB }]), stderr: "" })
    });
    assert.equal(r.source, "wrangler-cli");
    assert.equal(readId(), realB);

    // 4. 占位 ID + Token 无 D1 权限：给出含 D1_DATABASE_ID 的明确报错而不是难懂的 10181
    writeCfg("<DATABASE_ID>");
    assert.throws(() => prepareWranglerD1ForBuild({
      configPath: cfgPath,
      env: {},
      wranglerRunner: () => ({ code: 1, stdout: "", stderr: "authentication error" })
    }), /D1_DATABASE_ID/);
    assert.equal(readId(), "<DATABASE_ID>");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("验证码密钥读取：D1 内 Bot 保存值优先并支持单项回退到 Secrets，打码不泄露全文", async () => {
  const env = makeEnv();
  await ensureDatabase(env);
  env.TURNSTILE_SITE_KEY = "env-site-key-123456";
  env.TURNSTILE_SECRET_KEY = "env-secret-key-abcdef";

  let keys = await getCaptchaKeys(env, "turnstile");
  assert.equal(keys.siteKey, "env-site-key-123456");
  assert.equal(keys.secretKey, "env-secret-key-abcdef");

  await setCfg("turnstile_secret_key", "bot-d1-secret-xyz", env);
  keys = await getCaptchaKeys(env, "turnstile");
  assert.equal(keys.siteKey, "env-site-key-123456", "未在 Bot 覆盖的字段回退环境变量");
  assert.equal(keys.secretKey, "bot-d1-secret-xyz", "Bot 保存的值优先于环境变量");

  assert.equal(maskSecret(""), "未配置");
  assert.ok(!maskSecret("0x4AAAAAAA_SECRET_KEY_SUPER_PRIVATE_12345").includes("SUPER_PRIVATE"));
  assert.ok(maskSecret("abcdefghijklmnop").endsWith("mnop"));
  env._raw.close();
});

test("极验 4.0 二次校验：HMAC-SHA256 签名与表单格式正确，严格判定 bypass/失败/参数非法", async () => {
  const captchaId = "647f5ed2ed8acb4be36784e01556bb71";
  const captchaKey = "b09a7aafbfd83f73b35a9b530d0337bf";
  const lotNumber = "4dc3cfc2cdff448cad8d13107198d473";
  const genTime = String(Math.floor(Date.now() / 1000));

  const origFetch = globalThis.fetch;
  let captured = null;
  let nextPayload = { status: "success", result: "success", reason: "" };
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), contentType: init.headers["Content-Type"], raw: init.body.toString() };
    return Response.json(nextPayload);
  };
  try {
    const base = { captchaId, captchaKey, lotNumber, captchaOutput: "out-demo", passToken: "pass-demo", genTime };
    const r1 = await verifyGeeTestCaptcha(base);
    assert.equal(r1.passed, true);
    const expectedSig = crypto.createHmac("sha256", captchaKey).update(lotNumber, "utf8").digest("hex");
    const sent = new URLSearchParams(captured.raw);
    assert.equal(captured.url, `https://gcaptcha4.geetest.com/validate?captcha_id=${captchaId}`);
    assert.equal(captured.contentType, "application/x-www-form-urlencoded");
    assert.equal(sent.get("sign_token"), expectedSig);
    assert.equal(sent.get("lot_number"), lotNumber);
    assert.ok(!captured.raw.includes(captchaKey), "请求体绝不能携带 captcha_key 明文");

    nextPayload = { status: "success", result: "success", reason: "bypass status" };
    const rBypass = await verifyGeeTestCaptcha(base);
    assert.equal(rBypass.passed, false);
    assert.equal(rBypass.bypassed, true);

    nextPayload = { status: "success", result: "fail", reason: "pass_token expire" };
    assert.equal((await verifyGeeTestCaptcha(base)).passed, false);

    nextPayload = { status: "error", code: "-50005", msg: "illegal gen_time" };
    assert.equal((await verifyGeeTestCaptcha(base)).passed, false);

    captured = null;
    const badLocal = await verifyGeeTestCaptcha({ ...base, genTime: "not-a-number" });
    assert.equal(badLocal.passed, false);
    assert.equal(captured, null, "本地参数非法不应发出远程请求");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("问答题库：内置 50 道合法唯一、0002 SQL 迁移与运行时种子一致且清空后不重灌", async () => {
  assert.equal(BUILTIN_QA.length, 50);
  const builtinRows = BUILTIN_QA.map(toBankRow);
  assert.equal(new Set(builtinRows.map(r => r.question)).size, 50);
  for (const item of BUILTIN_QA) {
    if (item.options) assert.ok(item.options.includes(item.a));
  }

  // 真实执行 SQL 迁移文件验证语法和内置条数
  const sqliteRaw = new DatabaseSync(":memory:");
  const m1 = fs.readFileSync(new URL("../migrations/0001_init.sql", import.meta.url), "utf8");
  const m2 = fs.readFileSync(new URL("../migrations/0002_question_bank.sql", import.meta.url), "utf8");
  sqliteRaw.exec(m1);
  sqliteRaw.exec(m2);
  assert.equal(sqliteRaw.prepare("SELECT COUNT(*) AS c FROM question_bank").get().c, 50);
  sqliteRaw.close();

  // 运行时 ensureDatabase 自动播种 + 去重恢复 + 清空后即使重置 isolate 也不再自动灌入
  const env = makeEnv();
  await ensureDatabase(env);
  assert.equal(await getQuestionBankCount(env), 50);
  const again = await seedBuiltinQaManual(env);
  assert.equal(again.added, 0);
  assert.equal(again.duplicates, 50);

  await clearQuestionBank(env);
  assert.equal(await getQuestionBankCount(env), 0);
  resetDbInitForTests();
  resetRuntimeCaches();
  await ensureDatabase(env);
  assert.equal(await getQuestionBankCount(env), 0, "清空后新 isolate 不得重新自动播种");
  await seedBuiltinQaManual(env);
  assert.equal(await getQuestionBankCount(env), 50);
  env._raw.close();
});

test("问答会话判题：会话 expected_answer 隔离、选项字母或文本作答、导入格式归一", async () => {
  const row = { question: JSON.stringify({ type: "select", text: "太阳从哪边升起？", options: ["东边", "西边"] }), answer: "东边" };
  let sawLetterMatch = false;
  for (let i = 0; i < 20; i++) {
    const s = buildSessionFromRow(row);
    assert.equal(s.expected, "东边");
    assert.ok(Array.isArray(s.options) && s.options.length === 2);
    const idx = s.options.indexOf("东边");
    const letter = ["A", "B"][idx];
    const fakeUser = { user_info: { qa_expected: s.expected, qa_options: s.options } };
    assert.ok(checkSessionAnswer(fakeUser, letter, "2"), "字母作答应映射到洗牌后的正确选项");
    assert.ok(checkSessionAnswer(fakeUser, " 东 边 ", "2"));
    assert.ok(!checkSessionAnswer(fakeUser, s.options[1 - idx], "2"));
    if (letter === "B") sawLetterMatch = true;
  }
  assert.ok(sawLetterMatch, "随机洗牌至少一次把正确项放到 B 位（20 次概率 > 99.9999%）");

  assert.ok(checkSessionAnswer({ user_info: { qa_expected: "17" } }, " 17 "), "纯数字答案忽略首尾空格");
  assert.ok(!checkSessionAnswer({ user_info: {} }, "3", "2"), "无会话 expected 时回退默认答案");

  const parsed = parseImportPayload('```json\n[{"q":"天空什么颜色？","a":"蓝色"},{"question":"2+2=?","answer":4},["7+1=?","8"],{"q":"1+1=？","type":"select","options":["1","2"],"a":"B"}]\n```');
  assert.equal(parsed.error, "");
  assert.equal(parsed.invalid, 0);
  assert.equal(parsed.rows.length, 4);
  assert.equal(parsed.rows[1].answer, "4");
  assert.equal(parsed.rows[2].question, "7+1=?");
  assert.equal(parsed.rows[3].answer, "2", "选择题答案字母 B 应归一为选项文本");
  assert.equal(JSON.parse(parsed.rows[3].question).type, "select");

  const bad = parseImportPayload("not json");
  assert.ok(bad.error && bad.rows.length === 0);
});
