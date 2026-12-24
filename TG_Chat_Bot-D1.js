/**
 * 兼容入口（模块化开发版）。
 *
 * - Wrangler / Deploy to Cloudflare 默认使用 wrangler.json 中的 main: "src/index.js"
 * - 需要粘贴到 Cloudflare 网页编辑器的单文件版本：先执行 `npm run build`，
 *   然后复制生成的 `dist/worker.js`（已打包为单文件）。
 * - 旧版 v3.70 原始代码归档在 `legacy/TG_Chat_Bot-D1.v3.70.js` 供对照。
 */
export { default } from "./src/index.js";
