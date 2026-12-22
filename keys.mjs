// magpie-portal-hub — 固定密钥模块
//
// 需求4：用户使用临时域名时不需要每次换 key，而是固定 key，仅点击「重新生成」时才换。
//
// 设计：插件**自签发** key（portal-hub key），存 .cache/magpie/portal-hub-keys.json。
// 客户端带 portal-hub key 访问隧道 → 反代校验 → 通过后**裸转发** 3425。
// （网关在 127.0.0.1 上不要求鉴权，只有 LAN/远程才要求 —— 所以反代本身就是鉴权边界，
//   反代转发时不需要再带任何网关 key。）
//
// 每个 portal-hub key = 一个「客户端身份」，供需求2 的分类/图标/用量统计按 key 维度聚合。
// 重新生成 = 换 secret，旧的立即失效。

import { existsSync, mkdirSync, writeFileSync, readFileSync, renameSync, statSync } from "node:fs";
import { randomBytes, createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import os from "node:os";

const HOME = process.env.USERPROFILE || os.homedir();
const MAGPIE_CACHE = join(HOME, ".cache", "magpie");
const KEYS_FILE = join(MAGPIE_CACHE, "portal-hub-keys.json");

export function log(msg) {
  try { console.log(`[portal-hub] ${new Date().toISOString()} ${msg}`); } catch {}
}

// key 明文只在此文件（权限敏感）；hash 用于校验时避免明文比对（其实本地文件无所谓，但存 hash 更稳）
let keysCache = null; // { keys, mtimeMs, size }
let keysDirty = false;
let flushTimer = null;
const FLUSH_MS = Math.max(50, Number(process.env.PORTAL_HUB_KEYS_FLUSH_MS) || 3000);

function fileSignature() {
  try {
    const st = statSync(KEYS_FILE);
    return { mtimeMs: st.mtimeMs, size: st.size };
  } catch { return { mtimeMs: 0, size: 0 }; }
}

function readKeysFromDisk() {
  try {
    const arr = JSON.parse(readFileSync(KEYS_FILE, "utf8"));
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}

function genSecret() {
  return `ph-${randomBytes(24).toString("base64url")}`;
}

function secretHash(s) {
  return createHash("sha256").update(s).digest("hex");
}

function normalizeKey(k) {
  if (!k || typeof k !== "object") return k;
  return {
    ...k,
    enabled: k.enabled !== false,
    expiresAt: typeof k.expiresAt === "string" && k.expiresAt ? k.expiresAt : null,
    allowedModels: Array.isArray(k.allowedModels)
      ? k.allowedModels.map((x) => String(x).trim()).filter(Boolean)
      : [],
    rpmLimit: Number.isFinite(Number(k.rpmLimit)) && Number(k.rpmLimit) > 0 ? Math.floor(Number(k.rpmLimit)) : 0,
    dailyLimit: Number.isFinite(Number(k.dailyLimit)) && Number(k.dailyLimit) > 0 ? Math.floor(Number(k.dailyLimit)) : 0,
  };
}

export function loadKeys() {
  const sig = fileSignature();
  if (keysCache && keysCache.mtimeMs === sig.mtimeMs && keysCache.size === sig.size) {
    return keysCache.keys;
  }
  const keys = readKeysFromDisk().map(normalizeKey);
  keysCache = { keys, ...sig };
  return keys;
}

export function saveKeys(keys) {
  mkdirSync(MAGPIE_CACHE, { recursive: true });
  const tmp = KEYS_FILE + ".tmp";
  writeFileSync(tmp, JSON.stringify(keys, null, 2));
  renameSync(tmp, KEYS_FILE);
  const sig = fileSignature();
  keysCache = { keys, ...sig };
  keysDirty = false;
  if (flushTimer) {
    try { clearTimeout(flushTimer); } catch {}
    flushTimer = null;
  }
}

// 将内存中累计的 lastUsed / callCount 立即落盘（插件 dispose 或测试用）
export function flushKeys() {
  if (flushTimer) {
    try { clearTimeout(flushTimer); } catch {}
    flushTimer = null;
  }
  if (!keysCache || !keysDirty) return false;
  try {
    saveKeys(keysCache.keys);
    return true;
  } catch (e) {
    log(`密钥缓存落盘失败: ${e?.message}`);
    return false;
  }
}

function scheduleKeysFlush() {
  keysDirty = true;
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    if (!keysDirty || !keysCache) return;
    try { saveKeys(keysCache.keys); }
    catch (e) { try { log(`密钥缓存落盘失败: ${e?.message}`); } catch {} }
  }, FLUSH_MS);
  try { if (flushTimer.unref) flushTimer.unref(); } catch {}
}

// 列出 key（隐藏明文，给面板用）
export function listKeys() {
  return loadKeys().map((k) => ({
    id: k.id,
    name: k.name,
    masked: mask(k.secret),
    icon: k.icon || null,          // 客户端图标（dataURL，可选）
    createdAt: k.createdAt,
    lastUsed: k.lastUsed || null,
    callCount: k.callCount || 0,
    enabled: k.enabled !== false,
    expiresAt: k.expiresAt || null,
    allowedModels: Array.isArray(k.allowedModels) ? k.allowedModels : [],
    rpmLimit: Number(k.rpmLimit) > 0 ? Math.floor(Number(k.rpmLimit)) : 0,
    dailyLimit: Number(k.dailyLimit) > 0 ? Math.floor(Number(k.dailyLimit)) : 0,
  }));
}

export function mask(s) {
  if (typeof s !== "string" || s.length < 16) return "****";
  const head = s.slice(0, 12);
  const tail = s.slice(-8);
  return head + "*".repeat(Math.max(8, s.length - head.length - tail.length)) + tail;
}

// 签发一个新 key
export function createKey(name) {
  const keys = loadKeys();
  const k = {
    id: randomUUID().replace(/-/g, "").slice(0, 24),
    name: name || `客户端 ${keys.length + 1}`,
    secret: genSecret(),
    hash: null,
    createdAt: new Date().toISOString(),
    lastUsed: null,
    callCount: 0,
    enabled: true,
    expiresAt: null,
    allowedModels: [],
    rpmLimit: 0,
    dailyLimit: 0,
  };
  k.hash = secretHash(k.secret);
  keys.push(k);
  saveKeys(keys);
  log(`签发 key: ${k.name} (${k.id})`);
  return { id: k.id, name: k.name, secret: k.secret, masked: mask(k.secret) };
}

// 重新生成某 key 的 secret（旧 secret 立即失效）
export function regenerateKey(id) {
  const keys = loadKeys();
  const k = keys.find((x) => x.id === id);
  if (!k) return { ok: false, error: "key 不存在" };
  const secret = genSecret();
  k.secret = secret;
  k.hash = secretHash(secret);
  k.callCount = 0;
  k.lastUsed = null;
  rateRpm.delete(id);
  rateDaily.delete(id);
  saveKeys(keys);
  log(`重新生成 key: ${k.name} (${k.id})`);
  return { ok: true, id: k.id, secret, masked: mask(secret) };
}

// 重命名 key
export function renameKey(id, name) {
  const keys = loadKeys();
  const k = keys.find((x) => x.id === id);
  if (!k) return { ok: false, error: "key 不存在" };
  k.name = name || k.name;
  saveKeys(keys);
  return { ok: true };
}

// 设置客户端图标（dataURL 或 null 清除）
export function setKeyIcon(id, iconData) {
  const keys = loadKeys();
  const k = keys.find((x) => x.id === id);
  if (!k) return { ok: false, error: "key 不存在" };
  k.icon = iconData || null;
  saveKeys(keys);
  log(`客户端图标已更新: ${k.name}`);
  return { ok: true };
}

// 删除 key
export function deleteKey(id) {
  const keys = loadKeys().filter((x) => x.id !== id);
  rateRpm.delete(id);
  rateDaily.delete(id);
  saveKeys(keys);
  return { ok: true };
}

// 取明文（面板「复制完整」用）
export function getKeySecret(id) {
  const k = loadKeys().find((x) => x.id === id);
  return k?.secret || null;
}

// 查看明文（面板 / Magpie 页面「查看密钥」用，仅由调用方临时展示）
export function revealKey(id) {
  const k = loadKeys().find((x) => x.id === id);
  if (!k || !k.secret) return { ok: false, error: "key 不存在" };
  return { ok: true, id: k.id, name: k.name, secret: k.secret, masked: mask(k.secret) };
}

// 更新单密钥策略（只修改传入字段）
export function setKeyPolicy(id, patch = {}) {
  const keys = loadKeys();
  const k = keys.find((x) => x.id === id);
  if (!k) return { ok: false, error: "key 不存在" };
  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== "boolean") return { ok: false, error: "enabled 必须为布尔值" };
    k.enabled = patch.enabled;
  }
  if (patch.expiresAt !== undefined) {
    if (patch.expiresAt === null || patch.expiresAt === "") {
      k.expiresAt = null;
    } else {
      const t = Date.parse(String(patch.expiresAt));
      if (!Number.isFinite(t)) return { ok: false, error: "过期时间格式无效" };
      k.expiresAt = new Date(t).toISOString();
    }
  }
  if (patch.allowedModels !== undefined) {
    if (!Array.isArray(patch.allowedModels)) return { ok: false, error: "模型列表格式无效" };
    const list = [];
    for (const item of patch.allowedModels) {
      const s = String(item || "").trim();
      if (!s) continue;
      if (!list.includes(s)) list.push(s);
      if (list.length > 300) return { ok: false, error: "单密钥模型数量超过上限" };
    }
    k.allowedModels = list;
  }
  if (patch.rpmLimit !== undefined) {
    const n = Number(patch.rpmLimit);
    if (!Number.isFinite(n) || n < 0) return { ok: false, error: "RPM 限制无效" };
    k.rpmLimit = Math.floor(n);
  }
  if (patch.dailyLimit !== undefined) {
    const n = Number(patch.dailyLimit);
    if (!Number.isFinite(n) || n < 0) return { ok: false, error: "每日调用上限无效" };
    k.dailyLimit = Math.floor(n);
  }
  saveKeys(keys);
  return { ok: true, key: listKeys().find((x) => x.id === id) };
}

const rateRpm = new Map();   // keyId -> [timestamps]
const rateDaily = new Map(); // keyId -> { day, count }

// 校验密钥并返回详细结果（invalid / disabled / expired / rate_limited / ok）
export function validateKeyDetailed(provided) {
  if (!provided || typeof provided !== "string") {
    return { ok: false, code: "invalid", status: 401, message: "无效或缺失的 Portal Hub 密钥。请在插件面板获取固定密钥。" };
  }
  const token = provided.replace(/^Bearer\s+/i, "").trim();
  const keys = loadKeys();
  const k = keys.find((x) => x.secret === token || (x.hash && x.hash === secretHash(token)));
  if (!k) {
    return { ok: false, code: "invalid", status: 401, message: "无效或缺失的 Portal Hub 密钥。请在插件面板获取固定密钥。" };
  }
  const key = {
    id: k.id,
    name: k.name,
    enabled: k.enabled !== false,
    expiresAt: k.expiresAt || null,
    allowedModels: Array.isArray(k.allowedModels) ? k.allowedModels : [],
    rpmLimit: k.rpmLimit || 0,
    dailyLimit: k.dailyLimit || 0,
  };
  if (k.enabled === false) {
    return { ok: false, code: "disabled", status: 403, key, message: `密钥「${k.name}」已停用` };
  }
  if (k.expiresAt) {
    const exp = Date.parse(k.expiresAt);
    if (Number.isFinite(exp) && exp <= Date.now()) {
      return { ok: false, code: "expired", status: 403, key, message: `密钥「${k.name}」已过期` };
    }
  }
  const now = Date.now();
  if (k.rpmLimit > 0) {
    const arr = (rateRpm.get(k.id) || []).filter((t) => now - t < 60_000);
    if (arr.length >= k.rpmLimit) {
      rateRpm.set(k.id, arr);
      return { ok: false, code: "rate_limited", status: 429, key, message: `密钥「${k.name}」超出每分钟调用上限（${k.rpmLimit} 次）` };
    }
    rateRpm.set(k.id, arr);
  }
  if (k.dailyLimit > 0) {
    const day = new Date(now).toISOString().slice(0, 10);
    let ds = rateDaily.get(k.id);
    if (!ds || ds.day !== day) { ds = { day, count: 0 }; rateDaily.set(k.id, ds); }
    if (ds.count >= k.dailyLimit) {
      return { ok: false, code: "rate_limited", status: 429, key, message: `密钥「${k.name}」超出每日调用上限（${k.dailyLimit} 次）` };
    }
  }
  // 通过校验后才计入调用次数与限流窗口
  if (k.rpmLimit > 0) {
    const arr = rateRpm.get(k.id) || [];
    arr.push(now);
    rateRpm.set(k.id, arr);
  }
  if (k.dailyLimit > 0) {
    const day = new Date(now).toISOString().slice(0, 10);
    let ds = rateDaily.get(k.id);
    if (!ds || ds.day !== day) { ds = { day, count: 0 }; rateDaily.set(k.id, ds); }
    ds.count += 1;
    rateDaily.set(k.id, ds);
  }
  k.lastUsed = new Date().toISOString();
  k.callCount = (k.callCount || 0) + 1;
  // 热路径不逐请求同步写盘：先更新内存缓存，防抖批量落盘
  scheduleKeysFlush();
  return { ok: true, key };
}

// 校验：客户端带来的 key 是否有效。命中则更新用量，返回 key 条目（供请求记录归属）。
export function validateKey(provided) {
  const r = validateKeyDetailed(provided);
  return r.ok ? r.key : null;
}

// 确保至少有一个 key（首次启动自动建一个「默认」）
export function ensureDefaultKey() {
  const keys = loadKeys();
  if (keys.length === 0) {
    createKey("默认客户端");
    log("已自动创建默认 key");
  }
}
