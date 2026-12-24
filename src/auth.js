import { CACHE } from "./config.js";
import { getJsonCfg } from "./db.js";
import { parseIdsToSet } from "./utils.js";

export { parseIdsToSet };

export async function getAdminSets(env) {
  const now = Date.now();
  // primarySet 为空时也允许命中缓存，避免 ADMIN_IDS 缺失时每次请求都查库
  if (now - CACHE.admin.ts < CACHE.admin.ttl) {
    return { primary: CACHE.admin.primarySet, auth: CACHE.admin.authSet };
  }

  const primary = parseIdsToSet(env.ADMIN_IDS || "");
  const authList = await getJsonCfg("authorized_admins", env);
  const auth = new Set([
    ...primary,
    ...((Array.isArray(authList) ? authList : []).map(x => String(x).trim()).filter(Boolean))
  ]);

  CACHE.admin.ts = now;
  CACHE.admin.primarySet = primary;
  CACHE.admin.authSet = auth;
  return { primary, auth };
}

export async function isPrimaryAdmin(id, env) {
  if (id === undefined || id === null) return false;
  const sets = await getAdminSets(env);
  return sets.primary.has(id.toString());
}

export async function isAuthAdmin(id, env) {
  if (id === undefined || id === null) return false;
  const sets = await getAdminSets(env);
  return sets.auth.has(id.toString());
}
