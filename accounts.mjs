// magpie-portal-hub — 账号中心（仅本地凭据存储）
//
// 设计要点（v3.2.0）：
//   · 所有登录凭据只保存在本机 ~/.config/magpie/portal-hub-accounts.json（权限 0600）
//   · 绝不写入插件目录、页面快照、配置导出、日志或任何云端存储
//   · 对外只暴露脱敏后的账号摘要（sanitizeAccount）
//   · Cloudflare 使用最小权限 API Token；DNS 服务商使用 API 令牌 / API 凭据

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import os from "node:os";
import { randomBytes } from "node:crypto";

const PROVIDERS = {
  cloudflare: { label: "Cloudflare", kind: "cloudflare" },
  clouddns: { label: "ClouDNS", kind: "dns" },
  dnspod: { label: "DNSPod", kind: "dns" },
  aliyun: { label: "阿里云 DNS", kind: "dns" },
  digitalocean: { label: "DigitalOcean", kind: "dns" },
};

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

function accountsFile() {
  if (process.env.PORTAL_HUB_ACCOUNTS_FILE) return process.env.PORTAL_HUB_ACCOUNTS_FILE;
  return join(homeDir(), ".config", "magpie", "portal-hub-accounts.json");
}

function readJsonFile(path) {
  try {
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function writeJsonPrivate(path, obj) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2), { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, path);
  try { chmodSync(path, 0o600); } catch {}
}

export function providerMeta(provider) {
  return PROVIDERS[provider] || { label: String(provider || "未知"), kind: "dns" };
}

export function generateAccountId(provider) {
  const prefix = provider === "cloudflare" ? "cf"
    : provider === "clouddns" ? "dns"
      : provider === "dnspod" ? "dp"
        : provider === "aliyun" ? "ali"
          : provider === "digitalocean" ? "do" : "dns";
  return `${prefix}_${randomBytes(6).toString("hex")}`;
}

// ---------- 读写原始账号文件（含凭据，仅后端模块内部使用） ----------

export function loadAccountsRaw() {
  const j = readJsonFile(accountsFile());
  const list = Array.isArray(j?.accounts) ? j.accounts : [];
  return list.filter((a) => a && typeof a === "object" && a.id && a.provider);
}

export function saveAccountsRaw(accounts) {
  const list = Array.isArray(accounts) ? accounts : [];
  writeJsonPrivate(accountsFile(), { version: 1, accounts: list });
}

export function getAccountsFilePath() {
  return accountsFile();
}

// ---------- 脱敏视图（可进入快照 / API / 页面） ----------

export function sanitizeAccount(acc) {
  if (!acc || typeof acc !== "object") return null;
  const meta = providerMeta(acc.provider);
  return {
    id: String(acc.id || ""),
    provider: String(acc.provider || ""),
    kind: acc.kind === "cloudflare" ? "cloudflare" : (meta.kind || "dns"),
    label: String(acc.label || meta.label || acc.provider || ""),
    authType: String(acc.authType || "api"),
    status: acc.status === "expired" ? "expired" : acc.status === "error" ? "error" : "connected",
    zones: (Array.isArray(acc.zones) ? acc.zones : []).map((z) => ({
      id: String(z?.id || z?.name || ""),
      name: String(z?.name || z || ""),
      status: String(z?.status || ""),
    })).filter((z) => z.name),
    scopes: Array.isArray(acc.scopes) ? acc.scopes.map(String) : [],
    lastVerifiedAt: acc.lastVerifiedAt || null,
    createdAt: acc.createdAt || null,
    updatedAt: acc.updatedAt || null,
    error: acc.error ? String(acc.error).slice(0, 240) : null,
  };
}

export function listAccountsPublic() {
  return loadAccountsRaw().map(sanitizeAccount).filter(Boolean);
}

export function getAccountRaw(id) {
  const acc = loadAccountsRaw().find((a) => a.id === id);
  return acc || null;
}

export function findAccountRaw(provider, opts = {}) {
  const list = loadAccountsRaw().filter((a) => a.provider === provider);
  if (!list.length) return null;
  if (opts.connectedOnly) {
    const ok = list.find((a) => a.status === "connected");
    if (ok) return ok;
    return null;
  }
  return list[0] || null;
}

export function getCloudflareAccountRaw(preferredId) {
  if (preferredId) {
    const byId = getAccountRaw(preferredId);
    if (byId && byId.provider === "cloudflare") return byId;
  }
  return findAccountRaw("cloudflare");
}

export function getDnsAccountRaw() {
  return findAccountRaw("clouddns");
}

export function getConnectedAccountRaw(provider) {
  return findAccountRaw(provider, { connectedOnly: true });
}

export function hasConnectedCloudflare() {
  const a = findAccountRaw("cloudflare");
  return !!(a && a.status === "connected");
}

export function hasConnectedDns() {
  const list = loadAccountsRaw();
  if (list.some((a) => a.provider !== "cloudflare" && a.status === "connected")) return true;
  const cf = list.find((a) => a.provider === "cloudflare");
  return !!(cf && cf.status === "connected");
}

export function upsertAccount(patch) {
  if (!patch || !patch.provider || !PROVIDERS[patch.provider]) {
    throw new Error("不支持的账号服务商");
  }
  const list = loadAccountsRaw();
  const now = new Date().toISOString();
  // 多账号支持（P2）：显式 id 精确更新；addNew=true 追加新账号；否则沿用「同 provider 更新」兼容旧行为
  let idx = -1;
  if (patch.id) idx = list.findIndex((a) => a.id === patch.id);
  if (idx < 0 && patch.addNew !== true) idx = list.findIndex((a) => a.provider === patch.provider);
  const prev = idx >= 0 ? list[idx] : null;
  const meta = providerMeta(patch.provider);
  const next = {
    id: patch.id || prev?.id || generateAccountId(patch.provider),
    provider: patch.provider,
    kind: patch.kind || meta.kind,
    label: String(patch.label || prev?.label || meta.label).slice(0, 80),
    authType: String(patch.authType || prev?.authType || "api"),
    status: patch.status === "expired" || patch.status === "error" ? patch.status : "connected",
    credentials: patch.credentials && typeof patch.credentials === "object"
      ? { ...patch.credentials }
      : (prev?.credentials ? { ...prev.credentials } : {}),
    scopes: Array.isArray(patch.scopes) ? patch.scopes.map(String) : (prev?.scopes || []),
    zones: Array.isArray(patch.zones) ? patch.zones : (prev?.zones || []),
    lastVerifiedAt: patch.lastVerifiedAt || now,
    createdAt: prev?.createdAt || now,
    updatedAt: now,
    error: patch.error ? String(patch.error).slice(0, 240) : null,
  };
  if (idx >= 0) list[idx] = next;
  else list.push(next);
  saveAccountsRaw(list);
  return sanitizeAccount(next);
}

export function updateAccountStatus(id, status, patch = {}) {
  const list = loadAccountsRaw();
  const idx = list.findIndex((a) => a.id === id);
  if (idx < 0) return null;
  const next = { ...list[idx], ...patch, status, updatedAt: new Date().toISOString() };
  if (patch.zones !== undefined) next.zones = Array.isArray(patch.zones) ? patch.zones : next.zones;
  if (patch.label !== undefined) next.label = String(patch.label).slice(0, 80);
  if (patch.error !== undefined) next.error = patch.error ? String(patch.error).slice(0, 240) : null;
  if (patch.lastVerifiedAt) next.lastVerifiedAt = patch.lastVerifiedAt;
  list[idx] = next;
  saveAccountsRaw(list);
  return sanitizeAccount(next);
}

export function removeAccount(id) {
  const list = loadAccountsRaw();
  const idx = list.findIndex((a) => a.id === id);
  if (idx < 0) return null;
  const [removed] = list.splice(idx, 1);
  saveAccountsRaw(list);
  return sanitizeAccount(removed);
}

export function clearAccounts() {
  saveAccountsRaw([]);
}

// ---------- 概览 ----------

export function getAccountsOverview() {
  const accounts = listAccountsPublic();
  const isConnected = (provider) => accounts.some((a) => a.provider === provider && a.status === "connected");
  return {
    accounts,
    connected: {
      cloudflare: isConnected("cloudflare"),
      clouddns: isConnected("clouddns"),
      dnspod: isConnected("dnspod"),
      aliyun: isConnected("aliyun"),
      digitalocean: isConnected("digitalocean"),
      dns: accounts.some((a) => a.provider !== "cloudflare" && a.status === "connected"),
    },
    storage: {
      file: "~/.config/magpie/portal-hub-accounts.json",
      localOnly: true,
      cloudBackup: false,
    },
  };
}
