/**
 * 跨平台 HTTP / 代理工具：
 * - 浏览器能访问 Telegram / workers.dev 而终端不能，通常因为 Windows 系统代理未传给 CLI 工具。
 * - 自动读取环境变量代理或 Windows 注册表系统代理，通过 curl 显式 -x 发送请求。
 * - 请求体一律通过 stdin 传给 curl（--data-binary @-），避免 Token 等敏感内容拼在 curl 参数里。
 */
import { spawnSync } from "node:child_process";

export function parseWindowsProxyServer(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";

  // WinINet 多协议格式: "http=127.0.0.1:7890;https=127.0.0.1:7890" 或 "socks=127.0.0.1:1080"
  let host = s;
  if (s.includes("=")) {
    const parts = s.split(";").map(p => p.trim()).filter(Boolean);
    const pick =
      parts.find(p => p.toLowerCase().startsWith("https=")) ||
      parts.find(p => p.toLowerCase().startsWith("http=")) ||
      parts[0];
    host = (pick.split("=")[1] || "").trim();
  }
  if (!host) return "";
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(host)) return host;
  return `http://${host}`;
}

function regQueryValue(name) {
  const r = spawnSync("reg.exe", ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings", "/v", name], {
    encoding: "utf8",
    windowsHide: true
  });
  return r.status === 0 ? r.stdout : "";
}

export function detectProxy(env = process.env, platform = process.platform) {
  for (const k of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]) {
    const v = String(env[k] || "").trim();
    if (v) return v.includes("://") ? v : `http://${v}`;
  }

  if (platform === "win32") {
    const enableOut = regQueryValue("ProxyEnable");
    const m = /ProxyEnable\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)/i.exec(enableOut);
    const enabled = m ? parseInt(m[1], m[1].toLowerCase().startsWith("0x") ? 16 : 10) === 1 : false;
    if (enabled) {
      const serverOut = regQueryValue("ProxyServer");
      const s = /ProxyServer\s+REG_SZ\s+(.+)$/im.exec(serverOut);
      if (s) return parseWindowsProxyServer(s[1]);
    }
  }
  return "";
}

export function buildCurlArgs({ method = "GET", url, headers = {}, hasBody = false, proxy = "", timeoutSec = 25 }) {
  const args = ["-sS", "--max-time", String(timeoutSec), "-X", method, "-w", "\n%{http_code}"];
  if (proxy) args.push("-x", proxy);
  for (const [k, v] of Object.entries(headers)) args.push("-H", `${k}: ${v}`);
  if (hasBody) args.push("--data-binary", "@-");
  args.push(url);
  return args;
}

export function curlRequest({ method = "GET", url, headers = {}, jsonBody, bodyText, proxy = detectProxy(), timeoutSec = 25 }) {
  const bin = process.platform === "win32" ? "curl.exe" : "curl";
  let body;
  const h = { ...headers };
  if (jsonBody !== undefined) {
    body = JSON.stringify(jsonBody);
    if (!Object.keys(h).some(k => k.toLowerCase() === "content-type")) h["Content-Type"] = "application/json";
  } else if (bodyText !== undefined) {
    body = bodyText;
  }

  const args = buildCurlArgs({ method, url, headers: h, hasBody: body !== undefined, proxy, timeoutSec });
  const r = spawnSync(bin, args, {
    input: body !== undefined ? Buffer.from(body, "utf8") : undefined,
    stdio: ["pipe", "pipe", "pipe"],
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
    windowsHide: true
  });

  if (r.error) throw new Error(`curl 启动失败: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`网络请求失败 (curl ${r.status}): ${(r.stderr || "").trim().slice(0, 300)}`);

  const raw = String(r.stdout || "");
  const nl = raw.lastIndexOf("\n");
  const status = nl >= 0 ? Number(raw.slice(nl + 1).trim()) || 0 : 0;
  const text = nl >= 0 ? raw.slice(0, nl) : raw;
  return {
    status,
    text,
    json() {
      try {
        return JSON.parse(text);
      } catch {
        return null;
      }
    }
  };
}
