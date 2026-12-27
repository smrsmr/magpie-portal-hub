// magpie-portal-hub — 账号资源同步引擎（v3.2.0）
//
// 职责：
//   · 以本机配置为唯一事实来源，生成期望状态（主域名/ingress CNAME、SaaS、优选 A 集合）
//   · 对比远端 DNS / SaaS 实际状态，生成差异计划（未托管保护、首次接管需确认）
//   · 应用计划：先加后删替换 A 集合、两阶段 SaaS 验证、回读 + DoH 校验、更新本地台账与历史
//   · 定时巡检、本地变更去抖同步、只读发现账号资源并生成自动填充建议
//   · 所有凭据只在内存中由 accounts.mjs 读取；台账 / 历史 / 快照绝不包含凭据
//   · 不读写任何云端配置存储（无 configDoc / KV / R2）

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { resolveNs } from "node:dns/promises";

import { loadConfig, saveConfig, normalizeSyncConfig } from "./models.mjs";
import * as accounts from "./accounts.mjs";
import { createProviderApi, getProviderMeta } from "./providers/registry.mjs";
import { relativeHost } from "./providers/clouddns.mjs";
import { runClientEdgeScan } from "./client-edge.mjs";
import {
  normalizeHost,
  findZoneForHost,
  compareAutoFill,
  applyAutoFillSelection,
  discoverWithAccounts,
  tunnelTargetFor,
} from "./discover.mjs";

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

function cacheDir() {
  return join(homeDir(), ".cache", "magpie");
}

function ledgerPath() {
  return process.env.PORTAL_HUB_SYNC_FILE || join(cacheDir(), "portal-hub-sync.json");
}

function historyPath() {
  return process.env.PORTAL_HUB_SYNC_HISTORY || join(cacheDir(), "portal-hub-sync-history.jsonl");
}

function writeJsonAtomic(path, obj) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2), "utf8");
  renameSync(tmp, path);
}

function sha256(text) {
  return "sha256:" + createHash("sha256").update(String(text)).digest("hex").slice(0, 32);
}

function sameSet(a, b) {
  const x = Array.from(new Set((Array.isArray(a) ? a : []).map(String)));
  const y = Array.from(new Set((Array.isArray(b) ? b : []).map(String)));
  if (x.length !== y.length) return false;
  const sx = [...x].sort();
  const sy = [...y].sort();
  return sx.every((v, i) => v === sy[i]);
}

// ---------- 台账与历史 ----------

export function loadLedger() {
  try {
    const j = JSON.parse(readFileSync(ledgerPath(), "utf8"));
    return {
      version: 1,
      resources: j && typeof j.resources === "object" && !Array.isArray(j.resources) ? j.resources : {},
      policies: j && typeof j.policies === "object" && !Array.isArray(j.policies) ? j.policies : {},
      lastRun: j && j.lastRun && typeof j.lastRun === "object" ? j.lastRun : null,
      journals: Array.isArray(j?.journals) ? j.journals.filter((x) => x && x.runId).slice(-20) : [],
      lastAutoRefreshAt: Number(j?.lastAutoRefreshAt) || 0,
    };
  } catch {
    return { version: 1, resources: {}, policies: {}, lastRun: null, journals: [], lastAutoRefreshAt: 0 };
  }
}

export function saveLedger(ledger) {
  const safe = {
    version: 1,
    resources: ledger && typeof ledger.resources === "object" ? ledger.resources : {},
    policies: ledger && typeof ledger.policies === "object" && !Array.isArray(ledger.policies) ? ledger.policies : {},
    lastRun: ledger?.lastRun || null,
    journals: Array.isArray(ledger?.journals) ? ledger.journals.filter((x) => x && x.runId).slice(-20) : [],
    lastAutoRefreshAt: Number(ledger?.lastAutoRefreshAt) || 0,
  };
  writeJsonAtomic(ledgerPath(), safe);
}

export function loadHistory(limit = 20) {
  try {
    if (!existsSync(historyPath())) return [];
    const lines = readFileSync(historyPath(), "utf8").split(/\r?\n/).filter(Boolean);
    const out = [];
    for (const line of lines) {
      try {
        const e = JSON.parse(line);
        if (e && typeof e === "object") out.push(e);
      } catch {}
    }
    out.reverse();
    return out.slice(0, Math.max(1, Number(limit) || 20));
  } catch {
    return [];
  }
}

export function appendHistory(entry) {
  try {
    const existing = [];
    if (existsSync(historyPath())) {
      const lines = readFileSync(historyPath(), "utf8").split(/\r?\n/).filter(Boolean);
      for (const line of lines.slice(-80)) {
        try { existing.push(JSON.parse(line)); } catch {}
      }
    }
    existing.push(entry);
    const keep = existing.slice(-50);
    mkdirSync(dirname(historyPath()), { recursive: true });
    const tmp = `${historyPath()}.tmp`;
    writeFileSync(tmp, keep.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
    renameSync(tmp, historyPath());
  } catch {}
}

// ---------- 运行态 ----------

const runtime = {
  running: false,
  discovering: false,
  lastPlan: null,
  lastPlanAt: 0,
  lastRun: null,
  lastStatus: null,
  lastSyncAt: null,
  lastDurationMs: null,
  lastError: null,
  nextCheckAt: null,
  discovered: null,
  pendingReason: null,
  pendingOpts: null,
  lastNotifiedKey: null,
  consecutiveFailures: 0,
  nextRetryAt: 0,
  lastBackoffMs: 0,
  waitPollAttempt: 0,
  waitPollDelayMs: 0,
  propagatePollAttempt: 0,
  lastNs: null,
};

export function getSyncRuntime() {
  return { ...runtime, lastPlan: runtime.lastPlan ? sanitizePlan(runtime.lastPlan) : null, discovered: sanitizeDiscovered(runtime.discovered) };
}

export function resetSyncRuntime() {
  runtime.running = false;
  runtime.discovering = false;
  runtime.lastPlan = null;
  runtime.lastPlanAt = 0;
  runtime.lastRun = null;
  runtime.lastStatus = null;
  runtime.lastSyncAt = null;
  runtime.lastDurationMs = null;
  runtime.lastError = null;
  runtime.nextCheckAt = null;
  runtime.discovered = null;
  runtime.pendingReason = null;
  runtime.pendingOpts = null;
  runtime.lastNotifiedKey = null;
  runtime.consecutiveFailures = 0;
  runtime.nextRetryAt = 0;
  runtime.lastBackoffMs = 0;
  runtime.waitPollAttempt = 0;
  runtime.waitPollDelayMs = 0;
  runtime.propagatePollAttempt = 0;
  runtime.lastNs = null;
  stopSyncScheduler();
}

const WAIT_POLL_DELAYS = [10_000, 30_000, 60_000, 300_000];
const RETRY_BACKOFF_DELAYS = [5000, 15_000, 60_000, 300_000];

function hhmmToMinutes(v, fallback) {
  const m = String(v == null ? "" : v).trim().match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
  if (!m) return fallback;
  return Number(m[1]) * 60 + Number(m[2]);
}

// 同步窗口（P2）：仅在启用 window.enabled 时生效；跨午夜窗口（start > end）按 24 小时环绕判断
export function isWithinSyncWindow(cfg = {}, now = Date.now()) {
  const w = normalizeSyncConfig(cfg?.syncConfig).window;
  if (!w || !w.enabled) return true;
  const d = new Date(now);
  const cur = d.getHours() * 60 + d.getMinutes();
  const s = hhmmToMinutes(w.start, 0);
  const e = hhmmToMinutes(w.end, 1439);
  if (s === e) return true;
  if (s < e) return cur >= s && cur < e;
  return cur >= s || cur < e;
}

export function nextSyncWindowStart(cfg = {}, now = Date.now()) {
  const w = normalizeSyncConfig(cfg?.syncConfig).window;
  if (!w || !w.enabled) return now;
  const d = new Date(now);
  const cur = d.getHours() * 60 + d.getMinutes();
  const s = hhmmToMinutes(w.start, 0);
  const e = hhmmToMinutes(w.end, 1439);
  if (s === e) return now;
  const inWin = s < e ? (cur >= s && cur < e) : (cur >= s || cur < e);
  if (inWin) return now;
  const next = new Date(d.getTime());
  next.setHours(Math.floor(s / 60), s % 60, 0, 0);
  if (next.getTime() <= now) next.setDate(next.getDate() + 1);
  return next.getTime();
}

export function scheduleNextCheck(status, cfg = {}, now = Date.now()) {
  const intervalSec = Math.max(60, Number(cfg?.syncConfig?.intervalSec) || 300);
  if (status === "waiting") {
    const override = Number(process.env.PORTAL_HUB_SYNC_WAIT_POLL_MS || 0);
    const idx = Math.min(WAIT_POLL_DELAYS.length - 1, Math.max(0, runtime.waitPollAttempt || 0));
    const delay = override > 0 ? override : WAIT_POLL_DELAYS[idx];
    runtime.waitPollAttempt = (runtime.waitPollAttempt || 0) + 1;
    runtime.waitPollDelayMs = delay;
    runtime.nextCheckAt = new Date(now + delay).toISOString();
    return delay;
  }
  runtime.waitPollAttempt = 0;
  runtime.waitPollDelayMs = 0;
  if (status === "propagating") {
    const override = Number(process.env.PORTAL_HUB_SYNC_PROPAGATE_POLL_MS || 0);
    const delay = override > 0 ? override : 15_000;
    runtime.propagatePollAttempt = (runtime.propagatePollAttempt || 0) + 1;
    runtime.nextCheckAt = new Date(now + delay).toISOString();
    return delay;
  }
  runtime.propagatePollAttempt = 0;
  const delay = intervalSec * 1000;
  runtime.nextCheckAt = new Date(now + delay).toISOString();
  return delay;
}

function hasTransientSyncError(errors = []) {
  return (Array.isArray(errors) ? errors : []).some((e) => {
    const s = Number(e && e.status);
    return s === 429 || s >= 500 || s === 0;
  });
}

// ---------- 应用内通知中心（P1，无凭据） ----------

function notificationsPath() {
  return process.env.PORTAL_HUB_SYNC_NOTIFICATIONS || join(cacheDir(), "portal-hub-sync-notifications.json");
}

let syncNotifier = null;

export function setSyncNotifier(fn) {
  syncNotifier = typeof fn === "function" ? fn : null;
}

export function loadNotifications() {
  try {
    const j = JSON.parse(readFileSync(notificationsPath(), "utf8"));
    const list = Array.isArray(j?.items) ? j.items : (Array.isArray(j) ? j : []);
    return list
      .filter((it) => it && typeof it === "object" && it.id)
      .map((it) => ({
        id: String(it.id),
        at: it.at || null,
        level: ["ok", "info", "warn", "error"].includes(it.level) ? it.level : "info",
        type: String(it.type || "sync").slice(0, 40),
        title: String(it.title || "自动同步").slice(0, 120),
        message: String(it.message || "").slice(0, 400),
        runId: it.runId ? String(it.runId).slice(0, 80) : null,
        read: it.read === true,
      }))
      .slice(0, 50);
  } catch {
    return [];
  }
}

export function saveNotifications(items) {
  const list = (Array.isArray(items) ? items : []).slice(0, 50);
  writeJsonAtomic(notificationsPath(), { version: 1, items: list });
}

export function pushSyncNotification(input = {}) {
  const now = Number(input.at) || Date.now();
  const dedupeKey = input.dedupeKey ? String(input.dedupeKey) : "";
  if (dedupeKey) {
    if (runtime.lastNotifiedKey === dedupeKey) return null;
    runtime.lastNotifiedKey = dedupeKey;
  }
  const item = {
    id: `ntf_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    at: new Date(now).toISOString(),
    level: ["ok", "info", "warn", "error"].includes(input.level) ? input.level : "info",
    type: String(input.type || "sync").slice(0, 40),
    title: String(input.title || "自动同步").slice(0, 120),
    message: String(input.message || "").slice(0, 400),
    runId: input.runId ? String(input.runId).slice(0, 80) : null,
    read: false,
  };
  try {
    const items = loadNotifications();
    items.unshift(item);
    saveNotifications(items);
  } catch {}
  if (syncNotifier) {
    try { syncNotifier({ ...item }); } catch {}
  }
  return item;
}

export function markNotificationsRead(opts = {}) {
  const items = loadNotifications();
  const all = opts === true || opts?.all === true;
  const id = opts && typeof opts === "object" && opts.id ? String(opts.id) : "";
  const idSet = opts && Array.isArray(opts.ids) ? new Set(opts.ids.map(String)) : null;
  let changed = 0;
  for (const it of items) {
    if (!it || it.read) continue;
    if (all || (id && it.id === id) || (idSet && idSet.has(it.id))) {
      it.read = true;
      changed += 1;
    }
  }
  if (changed) {
    try { saveNotifications(items); } catch {}
  }
  return { ...getNotificationsState(50), changed };
}

export function getNotificationsState(limit = 20) {
  const items = loadNotifications();
  const unread = items.filter((it) => !it.read).length;
  return {
    unread,
    total: items.length,
    items: items.slice(0, Math.max(1, Number(limit) || 20)),
  };
}

function sanitizeDiscovered(d) {
  if (!d || typeof d !== "object") return null;
  return {
    ok: !!d.ok,
    error: d.error || null,
    candidate: d.candidate || null,
    diff: d.diff || null,
    evidence: Array.isArray(d.evidence) ? d.evidence : [],
    errors: Array.isArray(d.errors) ? d.errors : [],
    discoveredAt: d.discoveredAt || null,
    sources: d.sources || null,
  };
}

// ---------- Key / 哈希 ----------

function cfDnsKey(accountId, zoneId, type, name) {
  return `cloudflare:${accountId || "default"}:${zoneId || "default"}:${type}:${normalizeHost(name)}`;
}

function cfSaasFallbackKey(accountId, zoneId) {
  return `cloudflare:${accountId || "default"}:${zoneId || "default"}:SAAS_FALLBACK`;
}

function cfSaasHostKey(accountId, zoneId, host) {
  return `cloudflare:${accountId || "default"}:${zoneId || "default"}:SAAS_HOST:${normalizeHost(host)}`;
}

function dnsKey(provider, accountId, zoneName, type, name) {
  return `${provider || "clouddns"}:${accountId || "default"}:${normalizeHost(zoneName)}:${type}:${normalizeHost(name)}`;
}

function isCustomHostnameActive(ch) {
  if (!ch) return false;
  const ssl = String(ch.ssl?.status || "").toLowerCase();
  const st = String(ch.status || "").toLowerCase();
  if (ssl) return ssl === "active";
  return st === "active" || st === "active_redeploying";
}

// ---------- 期望状态构建 ----------

export function buildDesiredState(cfg = {}, opts = {}) {
  const sc = normalizeSyncConfig(cfg?.syncConfig);
  const b = sc.bindings;
  const scopes = sc.scopes;
  const cfAccountId = b.cloudflareAccountId || opts.cloudflareAccountId || "";
  const zoneId = b.zoneId || opts.zoneId || "";
  const zoneName = normalizeHost(b.zoneName || opts.zoneName || "");
  const primaryHost = normalizeHost(cfg?.permanentDomain || b.primaryHost || "");
  const tunnelId = b.tunnelId || opts.tunnelId || "";
  const tunnelTarget = tunnelTargetFor(tunnelId);
  const items = [];

  // 1. 主域名 CNAME
  if (scopes.primaryDns && primaryHost && zoneId) {
    const base = {
      key: cfDnsKey(cfAccountId, zoneId, "CNAME", primaryHost),
      group: "Cloudflare · 主域名与入口",
      kind: "cf_dns",
      provider: "cloudflare",
      accountId: cfAccountId,
      zoneId,
      zoneName,
      name: primaryHost,
      recordType: "CNAME",
    };
    if (!tunnelTarget) {
      items.push({ ...base, desired: { type: "CNAME", name: primaryHost, content: "", proxied: true, ttl: 1 }, blocked: true, reason: "缺少隧道 ID，无法同步主域名 CNAME" });
    } else {
      items.push({ ...base, desired: { type: "CNAME", name: primaryHost, content: tunnelTarget, proxied: true, ttl: 1 } });
    }
  }

  // 2. 多入口 ingress CNAME（仅同 Cloudflare zone 的显式 hostname）
  if (scopes.ingressDns && zoneId && tunnelTarget) {
    const gatewayPort = Number(process.env.PORTAL_HUB_GATEWAY_PORT || 3425);
    for (const rule of Array.isArray(cfg?.ingressRules) ? cfg.ingressRules : []) {
      const h = normalizeHost(rule?.hostname || "");
      if (!h || h.includes("*") || h === primaryHost) continue;
      if (zoneName && !(h === zoneName || h.endsWith(`.${zoneName}`))) continue;
      const service = String(rule?.service || "");
      let dangerous = false;
      try {
        const u = new URL(service);
        dangerous = Number(u.port) === gatewayPort && ["127.0.0.1", "localhost", "::1"].includes(u.hostname.toLowerCase());
      } catch {
        dangerous = service.includes(`:${gatewayPort}`);
      }
      const base = {
        key: cfDnsKey(cfAccountId, zoneId, "CNAME", h),
        group: "Cloudflare · 主域名与入口",
        kind: "cf_dns",
        provider: "cloudflare",
        accountId: cfAccountId,
        zoneId,
        zoneName,
        name: h,
        recordType: "CNAME",
      };
      if (dangerous) {
        items.push({ ...base, desired: { type: "CNAME", name: h, content: tunnelTarget, proxied: true, ttl: 1 }, blocked: true, reason: "安全拦截：ingress 指向网关端口，已跳过同步" });
      } else {
        items.push({ ...base, desired: { type: "CNAME", name: h, content: tunnelTarget, proxied: true, ttl: 1 } });
      }
    }
  }

  // 3. Cloudflare for SaaS：Fallback Origin 与 Custom Hostname
  const fallbackOrigin = normalizeHost(cfg?.permanentDomain || b.fallbackOrigin || primaryHost || "");
  const invalidFallback = !fallbackOrigin || fallbackOrigin.includes("::") || fallbackOrigin === "100::";
  if (scopes.saasPreferred && zoneId && fallbackOrigin) {
    items.push({
      key: cfSaasFallbackKey(cfAccountId, zoneId),
      group: "Cloudflare for SaaS",
      kind: "cf_saas_fallback",
      provider: "cloudflare",
      accountId: cfAccountId,
      zoneId,
      zoneName,
      name: "Fallback Origin",
      recordType: "SaaS",
      desired: { origin: fallbackOrigin },
      ...(invalidFallback ? { blocked: true, reason: "Fallback Origin 不能使用 100:: 占位地址" } : {}),
    });
  }
  const prefHost = normalizeHost(cfg?.preferredIps?.host || "");
  if (scopes.saasPreferred && zoneId && prefHost && !invalidFallback) {
    items.push({
      key: cfSaasHostKey(cfAccountId, zoneId, prefHost),
      group: "Cloudflare for SaaS",
      kind: "cf_saas_host",
      provider: "cloudflare",
      accountId: cfAccountId,
      zoneId,
      zoneName,
      name: prefHost,
      recordType: "SaaS",
      desired: { hostname: prefHost, fallbackOrigin },
    });
  }

  // 4. 优选入口 A 记录集合
  if (scopes.syncPreferredIps && prefHost) {
    const ips = (Array.isArray(cfg?.preferredIps?.ips) ? cfg.preferredIps.ips : [])
      .map((x) => String(x || "").trim())
      .filter((x) => isIP(x) === 4)
      .filter((x, i, arr) => arr.indexOf(x) === i)
      .slice(0, 10);
    if (ips.length) {
      const dnsProvider = b.dnsProvider || opts.dnsProvider || "clouddns";
      const dnsAccountId = b.dnsAccountId || opts.dnsAccountId || "";
      const dnsZone = b.dnsZone || opts.dnsZone || "";
      const dnsZoneId = dnsProvider === "cloudflare" ? (opts.dnsZoneId || zoneId || "") : "";
      const meta = getProviderMeta(dnsProvider);
      const ttl = Math.max(60, Number(meta.minTtl) || 60);
      items.push({
        key: dnsKey(dnsProvider, dnsAccountId, dnsZone, "A", prefHost),
        group: dnsProvider === "cloudflare" ? "Cloudflare DNS · 优选入口" : `${meta.label || dnsProvider} · 优选入口`,
        kind: "dns_a_set",
        provider: dnsProvider,
        accountId: dnsAccountId,
        zoneId: dnsZoneId,
        zoneName: dnsZone,
        name: prefHost,
        recordType: "A",
        desired: { type: "A", name: prefHost, values: ips, ttl },
      });
    }
  }

  return items;
}

// ---------- 远端读取 ----------

function resolveDnsProvider(cfg, dnsAccount) {
  const b = cfg?.syncConfig?.bindings || {};
  if (b.dnsProvider) return b.dnsProvider;
  if (dnsAccount?.provider) return dnsAccount.provider;
  if (b.dnsAccountId) return "clouddns";
  return "clouddns";
}

export function resolveDnsAccountRaw(cfg, cfAccount) {
  const b = cfg?.syncConfig?.bindings || {};
  if (b.dnsProvider === "cloudflare") return cfAccount || null;
  if (b.dnsAccountId) {
    const byId = accounts.getAccountRaw(b.dnsAccountId);
    if (byId && byId.status === "connected") return byId;
  }
  if (b.dnsProvider && b.dnsProvider !== "clouddns" && b.dnsProvider !== "cloudflare") {
    const preferred = accounts.getConnectedAccountRaw(b.dnsProvider);
    if (preferred) return preferred;
  }
  const dns = accounts.getConnectedAccountRaw("clouddns");
  if (dns) return dns;
  for (const prov of ["dnspod", "aliyun", "digitalocean"]) {
    const other = accounts.getConnectedAccountRaw(prov);
    if (other) return other;
  }
  if (cfAccount && cfAccount.status === "connected") return { ...cfAccount, provider: "cloudflare" };
  return null;
}

export async function fetchRemoteState(input = {}) {
  const {
    cfg = {},
    cfAccount = null,
    dnsAccount = null,
    cfApi: injectedCfApi = null,
    dnsApi: injectedDnsApi = null,
    fetchImpl = null,
  } = input;
  const sc = normalizeSyncConfig(cfg?.syncConfig);
  const b = sc.bindings;
  const errors = [];
  let cfAuthExpired = false;
  let dnsAuthExpired = false;

  const cfApi = injectedCfApi || (cfAccount?.credentials ? createProviderApi("cloudflare", cfAccount.credentials, { fetchImpl }) : null);
  let zoneId = b.zoneId || "";
  let zoneName = normalizeHost(b.zoneName || "");

  if (cfApi && !zoneId && zoneName && typeof cfApi.listZones === "function") {
    const zRes = await cfApi.listZones();
    if (zRes?.ok) {
      const found = (zRes.result || []).find((z) => normalizeHost(z.name) === zoneName);
      if (found) zoneId = found.id;
    } else if (zRes?.status === 401 || zRes?.status === 403) {
      cfAuthExpired = true;
      errors.push({ source: "cloudflare", stage: "listZones", message: zRes.error || "认证失败" });
    }
  }

  let cfDnsRecords = [];
  if (cfApi && zoneId && typeof cfApi.listDnsRecords === "function") {
    const r = await cfApi.listDnsRecords(zoneId);
    if (r?.ok && Array.isArray(r.result)) cfDnsRecords = r.result.map((rec) => ({ ...rec, zoneId }));
    else if (r) {
      if (r.status === 401 || r.status === 403) cfAuthExpired = true;
      errors.push({ source: "cloudflare", stage: "listDnsRecords", message: r.error || "读取 Cloudflare DNS 失败" });
    }
  }

  let saas = { available: false, fallbackOrigin: "", customHostnames: [] };
  if (sc.scopes.saasPreferred && cfApi && zoneId && typeof cfApi.getFallbackOrigin === "function") {
    const fb = await cfApi.getFallbackOrigin(zoneId);
    if (fb?.ok) {
      let customHostnames = [];
      if (typeof cfApi.listCustomHostnames === "function") {
        const ch = await cfApi.listCustomHostnames(zoneId);
        if (ch?.ok && Array.isArray(ch.result)) customHostnames = ch.result;
      }
      saas = {
        available: true,
        zoneId,
        fallbackOrigin: normalizeHost(fb.result?.origin || ""),
        customHostnames,
      };
    } else if (fb) {
      if (fb.status === 401 || fb.status === 403) cfAuthExpired = true;
      if (fb.code === 1456 || fb.code === 1404 || fb.status === 404) {
        saas = { available: false, zoneId, code: fb.code || 0, error: fb.error || "Cloudflare for SaaS 未启用" };
      } else {
        errors.push({ source: "cloudflare", stage: "saas", message: fb.error || "读取 Cloudflare for SaaS 失败" });
      }
    }
  }

  const dnsProvider = resolveDnsProvider(cfg, dnsAccount);
  const dnsZoneName = normalizeHost(b.dnsZone || "");
  let dnsRecords = [];
  let dnsZoneId = "";
  if (dnsProvider === "cloudflare") {
    let api = cfApi;
    let zId = b.zoneName && normalizeHost(b.zoneName) === dnsZoneName ? zoneId : "";
    if (api && !zId && dnsZoneName && typeof api.listZones === "function") {
      const zRes = await api.listZones();
      if (zRes?.ok) {
        const found = (zRes.result || []).find((z) => normalizeHost(z.name) === dnsZoneName);
        if (found) zId = found.id;
      }
    }
    dnsZoneId = zId;
    if (api && zId && typeof api.listDnsRecords === "function") {
      const r = await api.listDnsRecords(zId);
      if (r?.ok && Array.isArray(r.result)) {
        dnsRecords = r.result.map((rec) => ({ ...rec, zoneName: dnsZoneName, zoneId: zId }));
      } else if (r) {
        if (r.status === 401 || r.status === 403) dnsAuthExpired = true;
        errors.push({ source: "dns", stage: "listDnsRecords", message: r.error || "读取 DNS 记录失败" });
      }
    }
  } else {
    const dnsApi = injectedDnsApi || (dnsAccount?.credentials ? createProviderApi(dnsProvider, dnsAccount.credentials, { fetchImpl }) : null);
    if (dnsApi && dnsZoneName && typeof dnsApi.listRecords === "function") {
      const r = await dnsApi.listRecords(dnsZoneName);
      if (r?.ok && Array.isArray(r.result)) {
        dnsRecords = r.result.map((rec) => ({ ...rec, zoneName: dnsZoneName }));
      } else if (r) {
        if (r.status === 401 || r.status === 403) dnsAuthExpired = true;
        errors.push({ source: "dns", stage: "listRecords", message: r.error || "读取 DNS 记录失败" });
      }
    }
  }

  return {
    ok: !(cfAuthExpired || dnsAuthExpired),
    cfDnsRecords,
    saas,
    dnsRecords,
    dnsZoneName,
    dnsZoneId,
    cfZoneId: zoneId,
    authExpired: { cloudflare: cfAuthExpired, dns: dnsAuthExpired },
    errors,
  };
}

// ---------- 差异计划 ----------

function summarizeDesired(item) {
  if (!item) return "";
  if (item.kind === "cf_dns") return `${item.desired.type} ${item.name} → ${item.desired.content}${item.desired.proxied ? "（Proxied）" : ""}`;
  if (item.kind === "cf_saas_fallback") return `Fallback Origin = ${item.desired.origin}`;
  if (item.kind === "cf_saas_host") return `Custom Hostname ${item.desired.hostname}`;
  if (item.kind === "dns_a_set") return `A ${item.name} = ${(item.desired.values || []).join(" / ")}（TTL ${item.desired.ttl || 60}）`;
  return "";
}

function summarizeActual(item, remote) {
  if (!item) return "";
  if (item.kind === "cf_dns") {
    const rec = (remote.cfDnsRecords || []).find((r) => normalizeHost(r.name) === item.name && r.type === item.desired.type);
    return rec ? `${rec.type} ${rec.name} → ${rec.content}${rec.proxied ? "（Proxied）" : ""}` : "未配置";
  }
  if (item.kind === "cf_saas_fallback") return remote.saas?.fallbackOrigin || "未配置";
  if (item.kind === "cf_saas_host") {
    const ch = (remote.saas?.customHostnames || []).find((c) => normalizeHost(c.hostname) === item.name);
    if (!ch) return "未配置";
    const ssl = ch.ssl?.status || ch.status || "";
    return `${isCustomHostnameActive(ch) ? "Active" : (ssl || "pending")}`;
  }
  if (item.kind === "dns_a_set") {
    const recs = (remote.dnsRecords || []).filter((r) => normalizeHost(r.name) === item.name && r.type === "A");
    return recs.length ? recs.map((r) => r.content).join(" / ") : "未配置";
  }
  return "";
}

export function buildPlan({ desired = [], remote = {}, ledger = {}, cfg = {}, now = Date.now() } = {}) {
  const resources = ledger?.resources && typeof ledger.resources === "object" ? ledger.resources : {};
  const items = [];
  const desiredKeys = new Set();

  for (const item of Array.isArray(desired) ? desired : []) {
    desiredKeys.add(item.key);
    const prev = resources[item.key] || null;
    const managed = !!prev?.managed;

    if (item.blocked) {
      items.push({
        ...item,
        action: "blocked",
        risk: "blocked",
        managed,
        requiresConfirm: false,
        summary: item.reason || "已跳过",
        actual: null,
      });
      continue;
    }

    if (item.kind === "cf_dns") {
      const all = (remote.cfDnsRecords || []).filter((r) => normalizeHost(r.name) === item.name);
      const sameType = all.filter((r) => String(r.type || "").toUpperCase() === item.desired.type);
      const rec = sameType[0] || null;
      if (rec) {
        const sameContent = String(rec.content || "").toLowerCase() === String(item.desired.content || "").toLowerCase();
        const sameProxied = rec.proxied === undefined ? true : !!rec.proxied === !!item.desired.proxied;
        if (sameContent && sameProxied) {
          items.push({
            ...item,
            action: managed ? "noop" : "adopt",
            risk: "auto",
            managed,
            requiresConfirm: false,
            actual: { record: rec, content: rec.content, proxied: !!rec.proxied },
            actualRecords: sameType,
            summary: managed ? "已一致" : "发现匹配记录，可自动接管",
          });
        } else {
          items.push({
            ...item,
            action: managed ? "update" : "conflict",
            risk: managed ? "auto" : "confirm",
            managed,
            requiresConfirm: !managed,
            actual: { record: rec, content: rec.content, proxied: !!rec.proxied },
            actualRecords: sameType,
            summary: managed
              ? `更新 CNAME → ${item.desired.content}`
              : `已有未托管 CNAME（${rec.content}），需确认接管`,
          });
        }
      } else if (all.some((r) => ["A", "AAAA"].includes(String(r.type || "").toUpperCase()))) {
        items.push({
          ...item,
          action: "conflict",
          risk: "confirm",
          managed,
          requiresConfirm: true,
          actual: { records: all },
          actualRecords: all,
          summary: `同名存在 ${all.map((r) => r.type).join("/")} 记录，需确认接管替换`,
        });
      } else {
        items.push({
          ...item,
          action: "create",
          risk: "auto",
          managed,
          requiresConfirm: false,
          actual: null,
          actualRecords: [],
          summary: `新增 ${item.desired.type} ${item.name} → ${item.desired.content}`,
        });
      }
      continue;
    }

    if (item.kind === "cf_saas_fallback") {
      if (remote.saas && remote.saas.available === false) {
        items.push({
          ...item,
          action: "blocked",
          risk: "blocked",
          managed,
          requiresConfirm: false,
          actual: null,
          summary: remote.saas.error || "Cloudflare for SaaS 未启用，无法设置 Fallback Origin",
        });
        continue;
      }
      const actualOrigin = normalizeHost(remote.saas?.fallbackOrigin || "");
      if (actualOrigin === item.desired.origin) {
        items.push({
          ...item,
          action: managed ? "noop" : "adopt",
          risk: "auto",
          managed,
          requiresConfirm: false,
          actual: actualOrigin,
          summary: managed ? "已一致" : "Fallback Origin 已一致，可自动接管",
        });
      } else {
        items.push({
          ...item,
          action: actualOrigin ? "update" : "create",
          risk: "auto",
          managed,
          requiresConfirm: false,
          actual: actualOrigin || null,
          summary: `设置 Fallback Origin = ${item.desired.origin}`,
        });
      }
      continue;
    }

    if (item.kind === "cf_saas_host") {
      if (remote.saas && remote.saas.available === false) {
        items.push({
          ...item,
          action: "blocked",
          risk: "blocked",
          managed,
          requiresConfirm: false,
          actual: null,
          summary: remote.saas.error || "Cloudflare for SaaS 未启用，无法创建 Custom Hostname",
        });
        continue;
      }
      const ch = (remote.saas?.customHostnames || []).find((c) => normalizeHost(c.hostname) === item.name) || null;
      const active = isCustomHostnameActive(ch);
      const stage = active ? "active" : "pending_validation";
      if (!ch) {
        items.push({
          ...item,
          action: "create",
          risk: "auto",
          managed,
          requiresConfirm: false,
          actual: null,
          actualCustomHostname: null,
          saasActive: false,
          saasStage: stage,
          waiting: true,
          summary: `创建 Custom Hostname ${item.name} 并写入验证记录`,
        });
      } else if (active) {
        const done = managed && prev?.stage === "active";
        items.push({
          ...item,
          action: done ? "noop" : (managed ? "update" : "adopt"),
          risk: "auto",
          managed,
          requiresConfirm: false,
          actual: { hostname: item.name, status: ch.status || "active", ssl: ch.ssl?.status || "active" },
          actualCustomHostname: ch,
          saasActive: true,
          saasStage: "active",
          summary: done ? "证书 Active，已一致" : "Custom Hostname 证书已 Active",
        });
      } else {
        items.push({
          ...item,
          action: "update",
          risk: "auto",
          managed,
          requiresConfirm: false,
          actual: { hostname: item.name, status: ch.status || "", ssl: ch.ssl?.status || "" },
          actualCustomHostname: ch,
          saasActive: false,
          saasStage: "pending_validation",
          waiting: true,
          summary: "证书验证中，补齐验证 TXT / 临时 CNAME",
        });
      }
      continue;
    }

    if (item.kind === "dns_a_set") {
      const allSameName = (remote.dnsRecords || []).filter((r) => normalizeHost(r.name) === item.name);
      const actualRecords = allSameName.filter((r) => String(r.type || "").toUpperCase() === "A");
      const actualIps = actualRecords.map((r) => String(r.content || r.value || "").trim()).filter(Boolean);
      const desiredIps = item.desired.values || [];
      const equal = sameSet(actualIps, desiredIps);
      const verifyCnameKey = dnsKey(item.provider, item.accountId, item.zoneName, "CNAME", item.name);
      const verifyCnameRes = resources[verifyCnameKey];
      const managedVerifyCname = !!(verifyCnameRes && verifyCnameRes.managed && verifyCnameRes.kind === "dns_verify");
      const otherRecords = actualRecords.length === 0
        ? allSameName.filter((r) => {
          const t = String(r.type || "").toUpperCase();
          if (t === "A") return false;
          if (t === "CNAME" && managedVerifyCname) return false;
          return t === "CNAME" || t === "AAAA";
        })
        : [];
      const base = {
        ...item,
        managed,
        actualRecords,
        otherRecords,
        actualIps,
        actual: actualIps.length ? actualIps.join(" / ") : null,
      };
      if (equal) {
        items.push({
          ...base,
          action: managed ? "noop" : "adopt",
          risk: "auto",
          requiresConfirm: false,
          summary: managed ? "已一致" : "发现匹配 A 记录集合，可自动接管",
        });
      } else if (actualRecords.length === 0 && otherRecords.length > 0 && !managed) {
        items.push({
          ...base,
          action: "conflict",
          risk: "confirm",
          requiresConfirm: true,
          summary: `同名存在 ${otherRecords.map((r) => r.type).join("/")} 记录，需确认接管替换`,
        });
      } else if (actualRecords.length === 0) {
        items.push({
          ...base,
          action: "create",
          risk: "auto",
          requiresConfirm: false,
          summary: `新增 ${desiredIps.length} 条 A 记录（${desiredIps.join(" / ")}）`,
        });
      } else if (managed) {
        items.push({
          ...base,
          action: "replace_set",
          risk: "auto",
          requiresConfirm: false,
          summary: `替换 A 记录集合（云端 ${actualIps.length} 条 → 本地 ${desiredIps.length} 条）`,
        });
      } else {
        items.push({
          ...base,
          action: "conflict",
          risk: "confirm",
          requiresConfirm: true,
          summary: `云端已有 ${actualRecords.length} 条 A 记录与本地不一致，需确认接管并替换`,
        });
      }
      continue;
    }

    items.push({ ...item, action: "create", risk: "auto", managed, requiresConfirm: false, summary: summarizeDesired(item) });
  }

  // 两阶段：若存在未 active 的 Custom Hostname，则优选 A 记录本轮暂不写入
  const pendingSaas = items.find((i) => i.kind === "cf_saas_host" && (i.saasActive === false || i.action === "blocked"));
  if (pendingSaas) {
    for (const it of items) {
      if (it.kind === "dns_a_set" && it.action !== "blocked") {
        it.action = "blocked";
        it.risk = "blocked";
        it.requiresConfirm = false;
        it.waiting = true;
        it.summary = "等待 Custom Hostname 证书 active 后切换为优选 A 记录";
      }
    }
  }

  // 清理台账中已不再期望的托管记录（删除必须确认）
  for (const [key, res] of Object.entries(resources)) {
    if (!res || !res.managed) continue;
    if (desiredKeys.has(key)) continue;
    if (res.kind !== "cf_dns" && res.kind !== "dns_a_set") continue;
    items.push({
      key,
      group: res.provider === "cloudflare" ? "Cloudflare · 待清理" : `${getProviderMeta(res.provider).label || "DNS"} · 待清理`,
      kind: res.kind,
      provider: res.provider,
      accountId: res.accountId || "",
      zoneId: res.zoneId || "",
      zoneName: res.zoneName || "",
      name: res.name || "",
      recordType: res.recordType || "",
      action: "delete",
      risk: "confirm",
      managed: true,
      requiresConfirm: true,
      desired: null,
      actual: res.desired || null,
      actualRecords: [],
      remoteIds: res.remoteIds || [],
      summary: `清理已移除的托管记录 ${res.name || key}（需确认）`,
    });
  }

  const phaseOrder = { cf_dns: 1, cf_saas_fallback: 2, cf_saas_host: 3, dns_a_set: 4, delete: 5 };
  items.sort((a, b) => (phaseOrder[a.kind] || 9) - (phaseOrder[b.kind] || 9));

  const changes = items.filter((i) => i.action !== "noop");
  const conflictCount = items.filter((i) => i.action === "conflict").length;
  const blockedCount = items.filter((i) => i.action === "blocked").length;
  const waitingCount = items.filter((i) => i.waiting).length;
  const requiresConfirm = changes.some((i) => i.requiresConfirm);

  return {
    id: `plan_${Number(now).toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    createdAt: new Date(now).toISOString(),
    items,
    changes,
    count: changes.length,
    conflictCount,
    blockedCount,
    waitingCount,
    requiresConfirm,
  };
}

export function sanitizePlan(plan) {
  if (!plan || typeof plan !== "object") return null;
  const cleanItem = (it) => ({
    key: it.key,
    group: it.group,
    kind: it.kind,
    provider: it.provider,
    zoneName: it.zoneName || "",
    name: it.name,
    recordType: it.recordType,
    action: it.action,
    risk: it.risk,
    managed: !!it.managed,
    requiresConfirm: !!it.requiresConfirm,
    desired: it.desired ?? null,
    actual: it.actual ?? null,
    summary: it.summary || "",
    waiting: !!it.waiting,
    saasStage: it.saasStage || "",
  });
  return {
    id: plan.id,
    createdAt: plan.createdAt,
    count: plan.count || 0,
    conflictCount: plan.conflictCount || 0,
    blockedCount: plan.blockedCount || 0,
    waitingCount: plan.waitingCount || 0,
    requiresConfirm: !!plan.requiresConfirm,
    items: (plan.items || []).map(cleanItem),
  };
}

// ---------- DoH 校验 ----------

async function defaultDohLookup(host) {
  if (process.env.PORTAL_HUB_SYNC_DOH === "0") return null;
  if (typeof globalThis.fetch !== "function") return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  try {
    const res = await globalThis.fetch(
      `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=A`,
      { headers: { accept: "application/dns-json" }, signal: ctrl.signal }
    );
    if (!res.ok) return null;
    const j = await res.json();
    const answers = Array.isArray(j?.Answer) ? j.Answer : [];
    return answers
      .filter((a) => a && (a.type === 1 || a.type === "1"))
      .map((a) => String(a.data || "").trim())
      .filter((ip) => isIP(ip) === 4);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ---------- SaaS 验证记录 ----------

async function ensureSaasValidationRecords(ctx) {
  const {
    cfApi,
    dnsApi,
    dnsProvider,
    dnsZoneName,
    dnsZoneId,
    hostname,
    fallbackOrigin,
    customHostname,
    ledger,
    parentKey,
    accountId,
    now,
  } = ctx;
  const written = [];
  const iso = new Date(now).toISOString();
  const txts = [];
  const own = customHostname?.ownership_verification;
  if (own && own.name && own.value) {
    txts.push({ type: "TXT", name: normalizeHost(own.name), value: String(own.value) });
  }
  const dcvList = Array.isArray(customHostname?.ssl?.validation_records) ? customHostname.ssl.validation_records : [];
  for (const rec of dcvList) {
    const name = normalizeHost(rec?.txt_name || rec?.name || "");
    const value = String(rec?.txt_value || rec?.value || "");
    if (name && value) txts.push({ type: "TXT", name, value });
  }

  const isCf = dnsProvider === "cloudflare";
  const listRecords = async () => {
    if (isCf) {
      if (!cfApi || !dnsZoneId) return [];
      const r = await cfApi.listDnsRecords(dnsZoneId);
      return r?.ok && Array.isArray(r.result) ? r.result : [];
    }
    if (!dnsApi || !dnsZoneName) return [];
    const r = await dnsApi.listRecords(dnsZoneName);
    return r?.ok && Array.isArray(r.result) ? r.result : [];
  };
  const addRecord = async (rec) => {
    if (isCf) {
      if (!cfApi || !dnsZoneId) return { ok: false, error: "缺少 Cloudflare Zone ID" };
      return cfApi.createDnsRecord(dnsZoneId, { type: rec.type, name: rec.name, content: rec.value, ttl: 60, proxied: false });
    }
    if (!dnsApi || !dnsZoneName) return { ok: false, error: "缺少 DNS Zone" };
    return dnsApi.addRecord(dnsZoneName, { type: rec.type, host: relativeHost(rec.name, dnsZoneName), value: rec.value, ttl: 60 });
  };

  let existing = [];
  try { existing = await listRecords(); } catch {}

  const ensureRec = async (rec, kind) => {
    const found = existing.find((r) => normalizeHost(r.name) === normalizeHost(rec.name) && String(r.type || "").toUpperCase() === rec.type && String(r.content || r.value || "") === rec.value);
    let id = found?.id || "";
    if (!found) {
      const res = await addRecord(rec);
      if (!res?.ok) return { ok: false, error: res?.error || "写入验证记录失败" };
      id = String(res.result?.id || "");
    }
    const key = dnsKey(isCf ? "cloudflare" : (dnsProvider || "clouddns"), accountId, dnsZoneName || "", rec.type, rec.name);
    ledger.resources[key] = {
      key,
      provider: isCf ? "cloudflare" : (dnsProvider || "clouddns"),
      accountId: accountId || "",
      zoneId: dnsZoneId || "",
      zoneName: dnsZoneName || "",
      kind: "dns_verify",
      recordType: rec.type,
      name: normalizeHost(rec.name),
      managed: true,
      parentKey,
      remoteIds: id ? [id] : [],
      desired: { type: rec.type, name: normalizeHost(rec.name), value: rec.value, ttl: 60 },
      appliedHash: sha256(JSON.stringify(rec)),
      stage: "pending_validation",
      lastAppliedAt: iso,
    };
    const entry = { key, type: rec.type, name: normalizeHost(rec.name), value: rec.value, id };
    written.push(entry);
    return { ok: true, ...entry };
  };

  for (const txt of txts) {
    await ensureRec(txt, "dns_verify");
  }

  // 临时 CNAME：仅当 hostname 尚无 A/CNAME 时写入（DNS 规范不允许 CNAME 与 A 共存）
  if (fallbackOrigin) {
    const hasHostRecord = existing.some((r) => normalizeHost(r.name) === normalizeHost(hostname) && ["A", "CNAME"].includes(String(r.type || "").toUpperCase()));
    if (!hasHostRecord) {
      await ensureRec({ type: "CNAME", name: hostname, value: fallbackOrigin }, "dns_verify");
    }
  }

  return written;
}

// ---------- 应用计划 ----------

export async function applyPlan(input = {}) {
  const {
    plan,
    cfg = {},
    ledger: inputLedger = null,
    cfApi = null,
    dnsApi = null,
    confirmations = [],
    verifyDoh = undefined,
    now = Date.now(),
    trigger = "manual",
    note = "",
    force = false,
  } = input;
  if (!plan || !Array.isArray(plan.items)) {
    return { ok: false, status: "error", errors: [{ message: "缺少同步计划" }], applied: [], skipped: [], conflicts: [] };
  }

  const started = Date.now();
  const ledger = inputLedger || loadLedger();
  if (!ledger.resources || typeof ledger.resources !== "object") ledger.resources = {};
  const confirmed = new Set((Array.isArray(confirmations) ? confirmations : []).map(String));
  const iso = new Date(now).toISOString();
  const runId = `run_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const results = [];
  const errors = [];
  const skipped = [];
  const conflicts = [];
  const journalEntries = [];
  let appliedCount = 0;
  let waiting = false;
  let dohVerified = null;
  let driftRepairs = 0;
  let propagatingCount = 0;

  const upsert = (key, patch) => {
    const prev = ledger.resources[key] || {};
    ledger.resources[key] = { ...prev, ...patch, key };
    return ledger.resources[key];
  };

  const cloneLedgerEntry = (key) => (ledger.resources[key] ? JSON.parse(JSON.stringify(ledger.resources[key])) : null);
  const pushJournal = (item, rollbackable, before = {}, rollbackReason = "") => {
    const afterLedger = cloneLedgerEntry(item.key);
    journalEntries.push({
      key: item.key,
      kind: item.kind,
      provider: item.provider || (item.kind === "cf_dns" ? "cloudflare" : ""),
      accountId: item.accountId || "",
      zoneId: item.zoneId || "",
      zoneName: item.zoneName || "",
      name: item.name || "",
      recordType: item.recordType || "",
      action: item.action,
      rollbackable: !!rollbackable,
      rollbackReason: rollbackable ? "" : (rollbackReason || "该资源类型暂不支持自动回滚"),
      before,
      after: {
        appliedHash: afterLedger?.appliedHash || "",
        desired: afterLedger?.desired || item.desired || null,
      },
    });
  };

  const resolveDns = () => {
    const b = cfg?.syncConfig?.bindings || {};
    const provider = b.dnsProvider || "clouddns";
    const isCf = provider === "cloudflare";
    return {
      isCf,
      provider,
      zoneName: normalizeHost(b.dnsZone || ""),
      zoneId: isCf ? (b.zoneId || "") : "",
      accountId: isCf ? (b.cloudflareAccountId || "") : (b.dnsAccountId || ""),
    };
  };

  const apiErr = (res, fallback) => {
    const e = new Error(res?.error || fallback);
    e.status = res && typeof res.status === "number" ? res.status : -1;
    return e;
  };

  // 写入限速（P2）：同一轮同步内相邻远端写操作之间保持最小间隔，避免触发服务商限流
  const writeGapMs = (() => {
    const env = process.env.PORTAL_HUB_SYNC_WRITE_GAP_MS;
    if (env !== undefined && env !== "") {
      const n = Number(env);
      return Number.isFinite(n) ? Math.max(0, Math.round(n)) : 60;
    }
    return normalizeSyncConfig(cfg?.syncConfig).writeGapMs;
  })();
  let lastWriteAt = 0;
  const paceWrite = async () => {
    if (!writeGapMs) return;
    const t = Date.now();
    const wait = lastWriteAt ? Math.max(0, lastWriteAt + writeGapMs - t) : 0;
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastWriteAt = Date.now();
  };

  for (const item of plan.items) {
    if (item.action === "noop") {
      // 解析生效宽限期（propagating）：API 回读已一致但公共 DoH 尚未更新时，宽限期内不重复写，仅等待生效
      const prevProp = ledger.resources[item.key];
      if (item.kind === "dns_a_set" && prevProp && prevProp.stage === "propagating") {
        const desiredIps = Array.isArray(item.desired?.values) ? item.desired.values : [];
        const dohFn = verifyDoh === false ? null : (typeof verifyDoh === "function" ? verifyDoh : defaultDohLookup);
        const graceMs = Math.max(0, Number(process.env.PORTAL_HUB_SYNC_PROPAGATE_GRACE_MS ?? 90_000));
        const since = Date.parse(prevProp.propagatingSince || "") || 0;
        const inGrace = since > 0 && (now - since) <= graceMs;
        let dohOk = null;
        if (typeof dohFn === "function" && desiredIps.length) {
          try {
            const dohIps = await dohFn(item.name);
            if (Array.isArray(dohIps)) dohOk = sameSet(dohIps, desiredIps);
          } catch {}
        }
        if (dohOk === true) {
          prevProp.stage = "active";
          prevProp.propagatingSince = null;
          results.push({ key: item.key, status: "unchanged", summary: "解析已生效" });
          continue;
        }
        if (inGrace) {
          propagatingCount += 1;
          results.push({ key: item.key, status: "propagating", summary: "已写入 DNS，等待解析生效" });
          continue;
        }
        // 宽限期已过：API 回读已一致，按已同步处理并清除 propagating 标记
        prevProp.stage = "active";
        prevProp.propagatingSince = null;
      }
      results.push({ key: item.key, status: "unchanged", summary: item.summary || "已一致" });
      continue;
    }
    if (item.action === "blocked") {
      results.push({ key: item.key, status: "blocked", summary: item.summary || item.reason || "已跳过" });
      skipped.push({ key: item.key, reason: "blocked", message: item.summary || item.reason || "已跳过" });
      continue;
    }
    if (item.requiresConfirm && !confirmed.has(item.key)) {
      if (item.action === "conflict" || item.action === "delete") conflicts.push(item.key);
      results.push({ key: item.key, status: "needs_confirm", summary: item.summary || "需要确认" });
      skipped.push({ key: item.key, reason: "needs_confirm", message: item.summary || "需要确认" });
      continue;
    }

    if (item.action === "adopt") {
      const actualIds = Array.isArray(item.actualRecords) ? item.actualRecords.map((r) => String(r.id || "")).filter(Boolean) : [];
      if (item.kind === "cf_saas_host" && item.actualCustomHostname?.id) actualIds.push(String(item.actualCustomHostname.id));
      upsert(item.key, {
        provider: item.provider,
        accountId: item.accountId || "",
        zoneId: item.zoneId || "",
        zoneName: item.zoneName || "",
        kind: item.kind,
        name: item.name,
        recordType: item.recordType,
        managed: true,
        remoteIds: actualIds,
        desired: item.desired,
        appliedHash: sha256(JSON.stringify(item.desired)),
        stage: item.saasStage || "active",
        lastAppliedAt: iso,
        driftCount: ledger.resources[item.key]?.driftCount || 0,
        lastDriftAt: ledger.resources[item.key]?.lastDriftAt || null,
      });
      results.push({ key: item.key, status: "adopted", summary: item.summary || "已接管" });
      appliedCount++;
      continue;
    }

    // 按资源粒度的同步策略（P2）：notify = 仅提示，manual = 暂停自动写入；手动同步 / 确认后仍可写入
    const itemPolicy = item.policy || (ledger.policies && ledger.policies[item.key]) || "auto";
    if (itemPolicy !== "auto" && force !== true && !confirmed.has(item.key)) {
      const pmsg = itemPolicy === "notify" ? "该资源策略为仅提示，未自动写入远端" : "该资源策略为手动（已暂停自动写入）";
      results.push({ key: item.key, status: "pending", policy: itemPolicy, summary: pmsg });
      skipped.push({ key: item.key, reason: "policy", policy: itemPolicy, message: pmsg });
      continue;
    }

    if (item.action === "delete") {
      const prevForDelete = cloneLedgerEntry(item.key);
      try {
        const ids = Array.isArray(item.remoteIds) ? item.remoteIds : [];
        if (item.provider === "cloudflare") {
          if (!cfApi) throw new Error("缺少 Cloudflare API");
          for (const id of ids) {
            await paceWrite();
            const r = await cfApi.deleteDnsRecord(item.zoneId, id);
            if (!r?.ok) throw apiErr(r, "删除 Cloudflare 记录失败");
          }
        } else {
          if (!dnsApi) throw new Error("缺少 DNS API");
          for (const id of ids) {
            await paceWrite();
            const r = await dnsApi.deleteRecord(item.zoneName, id);
            if (!r?.ok) throw apiErr(r, "删除 DNS 记录失败");
          }
        }
        delete ledger.resources[item.key];
        pushJournal(item, false, { ledger: prevForDelete }, "删除类清理不提供自动回滚");
        results.push({ key: item.key, status: "deleted", summary: item.summary || "已删除" });
        appliedCount++;
      } catch (e) {
        const msg = String(e?.message || e);
        errors.push({ key: item.key, message: msg, status: e && typeof e.status === "number" ? e.status : -1 });
        results.push({ key: item.key, status: "error", message: msg });
      }
      continue;
    }

    if (item.kind === "cf_dns") {
      const prevCfDns = cloneLedgerEntry(item.key);
      try {
        if (!cfApi) throw new Error("缺少 Cloudflare API");
        const existingIds = Array.isArray(item.actualRecords) ? item.actualRecords.map((r) => String(r.id || "")).filter(Boolean) : [];
        let res;
        if (item.action === "update" && existingIds[0]) {
          await paceWrite();
          res = await cfApi.updateDnsRecord(item.zoneId, existingIds[0], item.desired);
        } else {
          await paceWrite();
          res = await cfApi.createDnsRecord(item.zoneId, item.desired);
        }
        if (!res?.ok) throw apiErr(res, "写入 Cloudflare DNS 失败");
        const recId = String(res.result?.id || existingIds[0] || "");
        upsert(item.key, {
          provider: "cloudflare",
          accountId: item.accountId || "",
          zoneId: item.zoneId,
          zoneName: item.zoneName || "",
          kind: "cf_dns",
          name: item.name,
          recordType: item.recordType,
          managed: true,
          remoteIds: recId ? [recId] : [],
          desired: item.desired,
          appliedHash: sha256(JSON.stringify(item.desired)),
          stage: "active",
          lastAppliedAt: iso,
        });
        const rbCf = (item.action === "create" && !prevCfDns) || (item.action === "update" && !!prevCfDns && prevCfDns.managed === true);
        pushJournal(item, rbCf, { ledger: prevCfDns }, rbCf ? "" : "首次接管或未托管记录变更不支持自动回滚");
        results.push({ key: item.key, status: "applied", id: recId });
        appliedCount++;
      } catch (e) {
        const msg = String(e?.message || e);
        errors.push({ key: item.key, message: msg, status: e && typeof e.status === "number" ? e.status : -1 });
        results.push({ key: item.key, status: "error", message: msg });
      }
      continue;
    }

    if (item.kind === "cf_saas_fallback") {
      const prevFallback = cloneLedgerEntry(item.key);
      try {
        if (!cfApi) throw new Error("缺少 Cloudflare API");
        await paceWrite();
        const res = await cfApi.setFallbackOrigin(item.zoneId, item.desired.origin);
        if (!res?.ok) throw apiErr(res, "设置 Fallback Origin 失败");
        upsert(item.key, {
          provider: "cloudflare",
          accountId: item.accountId || "",
          zoneId: item.zoneId,
          zoneName: item.zoneName || "",
          kind: "cf_saas_fallback",
          name: item.name,
          recordType: "SaaS",
          managed: true,
          remoteIds: [],
          desired: item.desired,
          appliedHash: sha256(JSON.stringify(item.desired)),
          stage: "active",
          lastAppliedAt: iso,
        });
        pushJournal(item, false, { ledger: prevFallback }, "Cloudflare for SaaS 变更暂不支持自动回滚");
        results.push({ key: item.key, status: "applied" });
        appliedCount++;
      } catch (e) {
        const msg = String(e?.message || e);
        errors.push({ key: item.key, message: msg, status: e && typeof e.status === "number" ? e.status : -1 });
        results.push({ key: item.key, status: "error", message: msg });
      }
      continue;
    }

    if (item.kind === "cf_saas_host") {
      const prevSaasHost = cloneLedgerEntry(item.key);
      try {
        if (!cfApi) throw new Error("缺少 Cloudflare API");
        let ch = item.actualCustomHostname || null;
        if (!ch) {
          const created = await cfApi.createCustomHostname(item.zoneId, item.desired.hostname);
          if (!created?.ok) throw apiErr(created, "创建 Custom Hostname 失败");
          ch = created.result || {};
        } else if (!isCustomHostnameActive(ch) && ch.id && typeof cfApi.getCustomHostname === "function") {
          const polled = await cfApi.getCustomHostname(item.zoneId, ch.id);
          if (polled?.ok && polled.result) ch = polled.result;
        }
        const active = isCustomHostnameActive(ch);
        if (!active) {
          const dnsInfo = resolveDns();
          await ensureSaasValidationRecords({
            cfApi,
            dnsApi,
            dnsProvider: dnsInfo.provider,
            dnsZoneName: dnsInfo.zoneName,
            dnsZoneId: dnsInfo.zoneId,
            hostname: item.desired.hostname,
            fallbackOrigin: item.desired.fallbackOrigin,
            customHostname: ch,
            ledger,
            parentKey: item.key,
            accountId: dnsInfo.accountId,
            now,
          });
          upsert(item.key, {
            provider: "cloudflare",
            accountId: item.accountId || "",
            zoneId: item.zoneId,
            zoneName: item.zoneName || "",
            kind: "cf_saas_host",
            name: item.name,
            recordType: "SaaS",
            managed: true,
            remoteIds: ch.id ? [String(ch.id)] : [],
            customHostnameId: ch.id || null,
            desired: item.desired,
            appliedHash: sha256(JSON.stringify(item.desired)),
            stage: "pending_validation",
            lastAppliedAt: iso,
          });
          pushJournal(item, false, { ledger: prevSaasHost }, "Cloudflare for SaaS 变更暂不支持自动回滚");
          waiting = true;
          results.push({ key: item.key, status: "waiting", message: "已写入验证记录，等待证书 active" });
          appliedCount++;
        } else {
          // 切换到 A 记录前，删除此前写入的临时 CNAME（保留验证 TXT）
          const dnsInfo = resolveDns();
          for (const [k, res] of Object.entries(ledger.resources)) {
            if (!res || res.parentKey !== item.key) continue;
            if (res.kind !== "dns_verify" || res.recordType !== "CNAME") continue;
            const ids = Array.isArray(res.remoteIds) ? res.remoteIds : [];
            try {
              if (dnsInfo.provider === "cloudflare" && cfApi && dnsInfo.zoneId) {
                for (const id of ids) await cfApi.deleteDnsRecord(dnsInfo.zoneId, id);
              } else if (dnsApi && dnsInfo.zoneName) {
                for (const id of ids) await dnsApi.deleteRecord(dnsInfo.zoneName, id);
              }
              delete ledger.resources[k];
            } catch {}
          }
          upsert(item.key, {
            provider: "cloudflare",
            accountId: item.accountId || "",
            zoneId: item.zoneId,
            zoneName: item.zoneName || "",
            kind: "cf_saas_host",
            name: item.name,
            recordType: "SaaS",
            managed: true,
            remoteIds: ch.id ? [String(ch.id)] : [],
            customHostnameId: ch.id || null,
            desired: item.desired,
            appliedHash: sha256(JSON.stringify(item.desired)),
            stage: "active",
            lastAppliedAt: iso,
          });
          pushJournal(item, false, { ledger: prevSaasHost }, "Cloudflare for SaaS 变更暂不支持自动回滚");
          results.push({ key: item.key, status: "applied", stage: "active" });
          appliedCount++;
        }
      } catch (e) {
        const msg = String(e?.message || e);
        errors.push({ key: item.key, message: msg, status: e && typeof e.status === "number" ? e.status : -1 });
        results.push({ key: item.key, status: "error", message: msg });
      }
      continue;
    }

    if (item.kind === "dns_a_set") {
      const prevDnsSet = cloneLedgerEntry(item.key);
      const prevDriftRes = ledger.resources[item.key];
      const wasDrift = item.action === "replace_set" || item.action === "update";
      const recentDrifts = (Array.isArray(prevDriftRes?.driftHistory) ? prevDriftRes.driftHistory : [])
        .map((t) => Number(t))
        .filter((t) => Number.isFinite(t) && now - t <= 24 * 60 * 60 * 1000);
      if (wasDrift && recentDrifts.length >= 3 && force !== true) {
        const pauseMsg = "检测到云端记录被反复修改，已暂停自动修复，请检查是否有其它工具在管理该域名";
        if (prevDriftRes) {
          prevDriftRes.autoRepairPaused = true;
          prevDriftRes.autoRepairPausedAt = iso;
        }
        errors.push({ key: item.key, message: pauseMsg, status: -1, paused: true });
        results.push({ key: item.key, status: "error", message: pauseMsg, paused: true });
        continue;
      }
      try {
        const isCf = item.provider === "cloudflare";
        const zoneName = normalizeHost(item.zoneName || cfg?.syncConfig?.bindings?.dnsZone || "");
        const zoneId = item.zoneId || (isCf ? cfg?.syncConfig?.bindings?.zoneId || "" : "");
        const desiredIps = Array.isArray(item.desired?.values) ? item.desired.values : [];
        const ttl = Number(item.desired?.ttl) || 60;

        const listCurrent = async () => {
          if (isCf) {
            if (!cfApi || !zoneId) throw new Error("缺少 Cloudflare API 或 Zone ID");
            const r = await cfApi.listDnsRecords(zoneId);
            if (!r?.ok) throw apiErr(r, "读取 Cloudflare DNS 失败");
            return (r.result || []).filter((rec) => normalizeHost(rec.name) === item.name && String(rec.type).toUpperCase() === "A");
          }
          if (!dnsApi || !zoneName) throw new Error("缺少 DNS API 或 zone");
          const r = await dnsApi.listRecords(zoneName);
          if (!r?.ok) throw apiErr(r, "读取 DNS 记录失败");
          return (r.result || []).filter((rec) => normalizeHost(rec.name) === item.name && String(rec.type).toUpperCase() === "A");
        };

        let current = [];
        try { current = await listCurrent(); } catch { current = Array.isArray(item.actualRecords) ? item.actualRecords : []; }
        const actualIps = current.map((r) => String(r.content || r.value || "").trim()).filter(Boolean);
        const beforeRemoteIps = actualIps.slice();
        const missing = desiredIps.filter((ip) => !actualIps.includes(ip));
        const extra = current.filter((r) => !desiredIps.includes(String(r.content || r.value || "").trim()));

        // 先加后删：避免无记录空窗
        const addRecord = async (ip) => {
          await paceWrite();
          if (isCf) return cfApi.createDnsRecord(zoneId, { type: "A", name: item.name, content: ip, ttl, proxied: false });
          return dnsApi.addRecord(zoneName, { type: "A", host: relativeHost(item.name, zoneName), value: ip, ttl });
        };
        const delRecord = async (rec) => {
          await paceWrite();
          if (isCf) return cfApi.deleteDnsRecord(zoneId, rec.id);
          return dnsApi.deleteRecord(zoneName, rec.id);
        };

        // 同名存在未托管 CNAME / AAAA（已确认接管）：先删除互斥记录再写入 A 集合
        const conflictingOther = Array.isArray(item.otherRecords) ? item.otherRecords.filter((r) => r && r.id) : [];
        for (const rec of conflictingOther) {
          const r = await delRecord(rec);
          if (!r?.ok) throw apiErr(r, `删除同名冲突记录 ${rec.type || ""} 失败`);
        }

        for (const ip of missing) {
          const r = await addRecord(ip);
          if (!r?.ok) throw apiErr(r, `写入 A 记录 ${ip} 失败`);
        }
        for (const rec of extra) {
          const r = await delRecord(rec);
          if (!r?.ok) throw apiErr(r, `删除旧 A 记录 ${rec.content || rec.id} 失败`);
        }

        // 回读 API 校验
        let after = [];
        try { after = await listCurrent(); } catch (e) { throw new Error(String(e?.message || e)); }
        const afterIps = after.map((r) => String(r.content || r.value || "").trim()).filter(Boolean);
        const apiVerified = sameSet(afterIps, desiredIps);
        if (!apiVerified) {
          throw new Error(`写入后回读校验不一致：期望 ${desiredIps.join(",")}，实际 ${afterIps.join(",")}`);
        }

        // DoH 校验（可注入；默认失败时降级不阻塞）
        let itemDoh = null;
        const dohFn = verifyDoh === false ? null : (typeof verifyDoh === "function" ? verifyDoh : defaultDohLookup);
        if (typeof dohFn === "function") {
          try {
            const dohIps = await dohFn(item.name);
            if (Array.isArray(dohIps)) {
              itemDoh = sameSet(dohIps, desiredIps);
              dohVerified = itemDoh;
            }
          } catch {}
        }

        const prev = ledger.resources[item.key];
        upsert(item.key, {
          provider: item.provider || (isCf ? "cloudflare" : "clouddns"),
          accountId: item.accountId || cfg?.syncConfig?.bindings?.dnsAccountId || "",
          zoneId: isCf ? zoneId : "",
          zoneName,
          kind: "dns_a_set",
          name: item.name,
          recordType: "A",
          managed: true,
          remoteIds: after.map((r) => String(r.id || "")).filter(Boolean),
          desired: { type: "A", name: item.name, values: desiredIps, ttl },
          appliedHash: sha256(JSON.stringify(desiredIps)),
          stage: itemDoh === false ? "propagating" : "active",
          propagatingSince: itemDoh === false ? iso : null,
          lastAppliedAt: iso,
          driftCount: (prev?.driftCount || 0) + (wasDrift ? 1 : 0),
          lastDriftAt: wasDrift ? iso : (prev?.lastDriftAt || null),
          driftHistory: wasDrift ? [...recentDrifts, now].slice(-20) : (Array.isArray(prev?.driftHistory) ? prev.driftHistory.slice(-20) : []),
          autoRepairPaused: false,
          autoRepairPausedAt: null,
        });
        const hasOtherConflict = Array.isArray(item.otherRecords) && item.otherRecords.length > 0;
        const rbSet = (!hasOtherConflict && item.action === "create" && !prevDnsSet)
          || (item.action === "replace_set" && !!prevDnsSet && prevDnsSet.managed === true && !hasOtherConflict);
        pushJournal(item, rbSet, { ledger: prevDnsSet, actualIps: beforeRemoteIps }, rbSet ? "" : "首次接管或同名冲突替换不支持自动回滚");
        if (wasDrift) driftRepairs += 1;
        const st = itemDoh === false ? "propagating" : "applied";
        if (itemDoh === false) propagatingCount += 1;
        results.push({ key: item.key, status: st, dohVerified: itemDoh, ips: afterIps });
        appliedCount++;
      } catch (e) {
        const msg = String(e?.message || e);
        errors.push({ key: item.key, message: msg, status: e && typeof e.status === "number" ? e.status : -1 });
        results.push({ key: item.key, status: "error", message: msg });
      }
      continue;
    }

    results.push({ key: item.key, status: "skipped", summary: "未识别的资源类型" });
    skipped.push({ key: item.key, reason: "unknown_kind" });
  }

  const durationMs = Math.max(0, Date.now() - started);
  const blockedCount = skipped.filter((s) => s && s.reason === "blocked").length;
  const policySkipped = skipped.filter((s) => s && s.reason === "policy").length;
  let status = "synced";
  if (errors.length && appliedCount === 0) status = "error";
  else if (errors.length) status = "partial";
  else if (waiting) status = "waiting";
  else if (conflicts.length) status = "conflict";
  else if (blockedCount > 0) status = "blocked";
  else if (plan.count === 0) status = "synced";
  else if (appliedCount === 0 && policySkipped > 0 && policySkipped === skipped.length) status = "pending";
  else if (appliedCount === 0 && skipped.length > policySkipped) status = "conflict";
  if (status === "synced" && propagatingCount > 0) status = "propagating";

  if (journalEntries.length) {
    if (!Array.isArray(ledger.journals)) ledger.journals = [];
    ledger.journals.push({ runId, at: iso, trigger, status, entries: journalEntries });
    if (ledger.journals.length > 20) ledger.journals = ledger.journals.slice(-20);
  }
  ledger.lastRun = { id: runId, trigger, status, finishedAt: iso };
  saveLedger(ledger);

  const baseMessage = status === "synced"
    ? (appliedCount ? `同步完成（${appliedCount} 项变更）` : "已一致，无需变更")
    : status === "waiting"
      ? "已写入验证记录，等待 Cloudflare 证书 active"
      : status === "blocked"
        ? (skipped.find((s) => s && s.reason === "blocked")?.message || "部分资源被阻塞，已跳过写入")
        : status === "conflict"
          ? `有 ${conflicts.length || skipped.length} 项冲突需要确认接管`
          : status === "pending"
            ? `有 ${policySkipped} 项资源按策略仅提示 / 暂停，未自动写入远端`
            : status === "propagating"
              ? "已写入 DNS，等待解析生效（TTL 60 秒）"
              : errors[0]?.message || "同步存在错误";
  const message = note ? `${baseMessage}；${note}` : baseMessage;

  appendHistory({
    id: runId,
    at: iso,
    trigger,
    status,
    changes: appliedCount,
    conflicts: conflicts.length,
    errors: errors.length,
    message,
    durationMs,
  });

  // 应用内通知（无凭据；状态类去重，手动/变更类每次记录）
  try {
    if (status === "conflict") {
      pushSyncNotification({
        level: "warn",
        type: "conflict",
        title: `有 ${conflicts.length || skipped.length} 项冲突需确认接管`,
        message,
        runId,
        dedupeKey: ["manual", "auto-fill", "auto-refresh"].includes(trigger) ? "" : `conflict:${conflicts.join(",")}:${message}`,
      });
    } else if (status === "waiting") {
      pushSyncNotification({
        level: "info",
        type: "waiting",
        title: "等待 Cloudflare 证书验证",
        message,
        runId,
        dedupeKey: ["manual", "auto-fill", "auto-refresh"].includes(trigger) ? "" : `waiting:${message}`,
      });
    } else if (status === "blocked") {
      pushSyncNotification({
        level: "warn",
        type: "blocked",
        title: "部分资源被阻塞，已跳过写入",
        message,
        runId,
        dedupeKey: ["manual", "auto-fill", "auto-refresh"].includes(trigger) ? "" : `blocked:${message}`,
      });
    } else if (status === "error" || status === "partial") {
      pushSyncNotification({
        level: "error",
        type: "error",
        title: status === "partial" ? "部分资源同步失败" : "同步失败",
        message,
        runId,
        dedupeKey: ["manual", "auto-fill", "auto-refresh"].includes(trigger) ? "" : `error:${message}`,
      });
    } else if (status === "synced" && appliedCount > 0) {
      if (trigger === "auto-refresh") {
        pushSyncNotification({ level: "ok", type: "auto-refresh", title: "优选 IP 已自动刷新并同步", message, runId });
      } else if (trigger === "auto-fill") {
        pushSyncNotification({ level: "ok", type: "autofill", title: "自动填充配置已同步", message, runId });
      } else if (["local-change", "preferred-ips", "permanent-domain", "ingress"].includes(trigger)) {
        pushSyncNotification({ level: "ok", type: "synced", title: "本地变更已同步到远端", message, runId });
      } else if (driftRepairs > 0) {
        pushSyncNotification({ level: "ok", type: "drift", title: "云端漂移已修复", message, runId });
      } else {
        pushSyncNotification({ level: "ok", type: "synced", title: "同步完成", message, runId });
      }
    } else if (status === "pending" && policySkipped > 0) {
      pushSyncNotification({
        level: "info",
        type: "policy",
        title: "部分资源按策略未自动写入",
        message,
        runId,
        dedupeKey: ["manual", "auto-fill", "auto-refresh"].includes(trigger) ? "" : `policy:${policySkipped}:${message}`,
      });
    } else if (status === "propagating") {
      pushSyncNotification({
        level: "info",
        type: "propagating",
        title: "已写入 DNS，等待解析生效",
        message,
        runId,
        dedupeKey: ["manual", "auto-fill", "auto-refresh"].includes(trigger) ? "" : `propagating:${message}`,
      });
    }
  } catch {}

  return {
    ok: errors.length === 0 && conflicts.length === 0,
    status,
    runId,
    planId: plan.id,
    applied: results,
    skipped,
    errors,
    conflicts,
    waiting,
    dohVerified,
    durationMs,
    message,
    ledger,
  };
}

// ---------- 回滚（P1） ----------

export async function rollbackSyncRun(runId, opts = {}) {
  const targetId = String(runId || "").trim();
  if (!targetId) return { ok: false, error: "缺少 runId" };
  const ledger = loadLedger();
  const journals = Array.isArray(ledger.journals) ? ledger.journals : [];
  const journal = journals.find((j) => j && j.runId === targetId);
  if (!journal) return { ok: false, error: "未找到对应的同步运行记录（历史记录可能已轮转）" };
  if (journal.rolledBackAt) return { ok: false, error: "该运行记录已回滚，不能重复回滚" };
  const entries = Array.isArray(journal.entries) ? journal.entries : [];
  if (!entries.length) return { ok: false, error: "该运行没有可回滚的变更" };

  for (const e of entries) {
    if (!e || !e.rollbackable) {
      return { ok: false, error: `该运行包含不可自动回滚的变更：${e?.name || e?.key || ""}（${e?.rollbackReason || "不支持"}）` };
    }
    const cur = ledger.resources[e.key];
    if (!cur || !cur.managed) {
      return { ok: false, error: `资源已不再由 Hub 托管，无法回滚：${e.name || e.key}` };
    }
    if (e.after?.appliedHash && cur.appliedHash && cur.appliedHash !== e.after.appliedHash) {
      return { ok: false, error: `记录已被后续同步修改，无法回滚：${e.name || e.key}` };
    }
  }

  const cfg = opts.cfg || loadConfig();
  const cfAccount = opts.cfAccount !== undefined ? opts.cfAccount : accounts.getConnectedAccountRaw("cloudflare");
  const cfApi = opts.cfApi || (cfAccount?.credentials ? createProviderApi("cloudflare", cfAccount.credentials, { fetchImpl: opts.fetchImpl }) : null);
  const resolveDnsApiFor = (entry) => {
    if (opts.dnsApi) return opts.dnsApi;
    if (entry.provider === "cloudflare") return cfApi;
    const acc = opts.dnsAccount
      || (entry.accountId ? accounts.getAccountRaw(entry.accountId) : null)
      || resolveDnsAccountRaw(cfg, cfAccount);
    if (!acc) return null;
    if (acc.provider === "cloudflare") return cfApi;
    return acc.credentials ? createProviderApi(acc.provider, acc.credentials, { fetchImpl: opts.fetchImpl }) : null;
  };

  const started = Date.now();
  const now = Date.now();
  const iso = new Date(now).toISOString();
  const results = [];
  const errors = [];

  for (const e of entries) {
    const cur = ledger.resources[e.key];
    try {
      if (e.kind === "cf_dns") {
        if (!cfApi) throw new Error("缺少 Cloudflare API");
        const zoneId = cur.zoneId || e.zoneId || "";
        const curIds = Array.isArray(cur.remoteIds) ? cur.remoteIds : [];
        if (!e.before?.ledger) {
          for (const id of curIds) {
            const r = await cfApi.deleteDnsRecord(zoneId, id);
            if (!r?.ok) throw new Error(r?.error || "回滚删除 Cloudflare 记录失败");
          }
          delete ledger.resources[e.key];
          results.push({ key: e.key, action: "reverted_delete", name: e.name });
        } else {
          const beforeLedger = JSON.parse(JSON.stringify(e.before.ledger));
          const beforeDesired = beforeLedger.desired;
          if (!beforeDesired) throw new Error("缺少回滚前快照");
          let r;
          if (curIds[0]) r = await cfApi.updateDnsRecord(zoneId, curIds[0], beforeDesired);
          else r = await cfApi.createDnsRecord(zoneId, beforeDesired);
          if (!r?.ok) throw new Error(r?.error || "回滚 Cloudflare DNS 失败");
          const restoredId = String(r.result?.id || curIds[0] || "");
          ledger.resources[e.key] = {
            ...beforeLedger,
            remoteIds: restoredId ? [restoredId] : (beforeLedger.remoteIds || []),
            lastAppliedAt: iso,
            rolledBackAt: iso,
          };
          results.push({ key: e.key, action: "reverted_update", name: e.name });
        }
        continue;
      }

      if (e.kind === "dns_a_set") {
        const isCf = e.provider === "cloudflare";
        const dnsApi = resolveDnsApiFor(e);
        const zoneName = normalizeHost(cur.zoneName || e.zoneName || "");
        const zoneId = cur.zoneId || e.zoneId || "";
        if (isCf && !cfApi) throw new Error("缺少 Cloudflare API");
        if (!isCf && !dnsApi) throw new Error("缺少 DNS API");
        const beforeLedger = e.before?.ledger ? JSON.parse(JSON.stringify(e.before.ledger)) : null;
        const beforeVals = Array.isArray(e.before?.actualIps)
          ? e.before.actualIps.map((x) => String(x || "").trim()).filter(Boolean)
          : (Array.isArray(beforeLedger?.desired?.values) ? beforeLedger.desired.values.slice() : []);
        const ttl = Number(beforeLedger?.desired?.ttl) || Number(cur.desired?.ttl) || 60;
        const name = e.name || cur.name || "";

        const listCurrent = async () => {
          if (isCf) {
            if (!cfApi || !zoneId) throw new Error("缺少 Cloudflare API 或 Zone ID");
            const r = await cfApi.listDnsRecords(zoneId);
            if (!r?.ok) throw new Error(r?.error || "读取 Cloudflare DNS 失败");
            return (r.result || []).filter((rec) => normalizeHost(rec.name) === normalizeHost(name) && String(rec.type).toUpperCase() === "A");
          }
          if (!dnsApi || !zoneName) throw new Error("缺少 DNS API 或 zone");
          const r = await dnsApi.listRecords(zoneName);
          if (!r?.ok) throw new Error(r?.error || "读取 DNS 记录失败");
          return (r.result || []).filter((rec) => normalizeHost(rec.name) === normalizeHost(name) && String(rec.type).toUpperCase() === "A");
        };
        const addRec = async (ip) => (isCf
          ? cfApi.createDnsRecord(zoneId, { type: "A", name, content: ip, ttl, proxied: false })
          : dnsApi.addRecord(zoneName, { type: "A", host: relativeHost(name, zoneName), value: ip, ttl }));
        const delRec = async (rec) => (isCf
          ? cfApi.deleteDnsRecord(zoneId, rec.id)
          : dnsApi.deleteRecord(zoneName, rec.id));

        const current = await listCurrent();
        const curIps = current.map((r) => String(r.content || r.value || "").trim()).filter(Boolean);
        const missing = beforeVals.filter((ip) => !curIps.includes(ip));
        const extra = current.filter((r) => !beforeVals.includes(String(r.content || r.value || "").trim()));
        for (const ip of missing) {
          const r = await addRec(ip);
          if (!r?.ok) throw new Error(r?.error || `回滚写入 A 记录 ${ip} 失败`);
        }
        for (const rec of extra) {
          const r = await delRec(rec);
          if (!r?.ok) throw new Error(r?.error || `回滚删除 A 记录 ${rec.content || rec.id} 失败`);
        }
        const after = await listCurrent();
        const afterIps = after.map((r) => String(r.content || r.value || "").trim()).filter(Boolean);
        if (!sameSet(afterIps, beforeVals)) {
          throw new Error(`回滚后回读校验不一致：期望 ${beforeVals.join(",") || "空"}，实际 ${afterIps.join(",") || "空"}`);
        }
        if (!beforeLedger) {
          delete ledger.resources[e.key];
          results.push({ key: e.key, action: "reverted_delete", name, ips: afterIps });
        } else {
          ledger.resources[e.key] = {
            ...beforeLedger,
            remoteIds: after.map((r) => String(r.id || "")).filter(Boolean),
            lastAppliedAt: iso,
            rolledBackAt: iso,
          };
          results.push({ key: e.key, action: "reverted_update", name, ips: afterIps });
        }
        continue;
      }

      throw new Error(`暂不支持回滚资源类型 ${e.kind}`);
    } catch (err) {
      errors.push({ key: e.key, message: String(err?.message || err) });
    }
  }

  if (errors.length) {
    saveLedger(ledger);
    return { ok: false, error: errors[0].message, errors, results };
  }

  journal.rolledBackAt = iso;
  const rbRunId = `run_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const durationMs = Math.max(0, Date.now() - started);
  ledger.lastRun = { id: rbRunId, trigger: "rollback", status: "synced", finishedAt: iso, rollbackOf: journal.runId };
  saveLedger(ledger);
  const message = `已回滚运行 ${journal.runId}（${results.length} 项变更）`;
  appendHistory({
    id: rbRunId,
    at: iso,
    trigger: "rollback",
    status: "synced",
    changes: results.length,
    conflicts: 0,
    errors: 0,
    message,
    durationMs,
    rollbackOf: journal.runId,
  });
  try {
    pushSyncNotification({ level: "ok", type: "rollback", title: "已回滚同步运行", message, runId: rbRunId });
  } catch {}
  return { ok: true, runId: journal.runId, rollbackRunId: rbRunId, rolledBack: results, durationMs, message };
}

// ---------- 对账 / 预览 / 手动应用 ----------

function resolveAccountInputs(cfg, opts = {}) {
  const b = cfg?.syncConfig?.bindings || {};
  const cfAccount = opts.cfAccount !== undefined
    ? opts.cfAccount
    : (accounts.getCloudflareAccountRaw(b.cloudflareAccountId) || accounts.getConnectedAccountRaw("cloudflare"));
  const dnsAccount = opts.dnsAccount !== undefined ? opts.dnsAccount : resolveDnsAccountRaw(cfg, cfAccount);
  return { cfAccount, dnsAccount };
}

function markAuthExpired(remote, cfg = null) {
  try {
    const b = cfg?.syncConfig?.bindings || {};
    if (remote?.authExpired?.cloudflare) {
      const cf = accounts.getCloudflareAccountRaw(b.cloudflareAccountId);
      if (cf) accounts.updateAccountStatus(cf.id, "expired", { error: "Cloudflare 登录已失效" });
    }
    if (remote?.authExpired?.dns) {
      const dns = resolveDnsAccountRaw(cfg || {}, accounts.getCloudflareAccountRaw(b.cloudflareAccountId)) || accounts.getDnsAccountRaw();
      if (dns && dns.provider !== "cloudflare") accounts.updateAccountStatus(dns.id, "expired", { error: `${getProviderMeta(dns.provider).label || "DNS"} 登录已失效` });
    }
  } catch {}
}

export async function checkZoneNsDelegation(dnsApi, zoneName, opts = {}) {
  const empty = { checked: false, delegated: null, zoneNs: [], observed: [] };
  if (process.env.PORTAL_HUB_SYNC_NS_CHECK === "0") return empty;
  if (!dnsApi || typeof dnsApi.getZoneNs !== "function" || !zoneName) return empty;
  let zoneNs = [];
  try {
    const r = await dnsApi.getZoneNs(zoneName);
    if (r?.ok && Array.isArray(r.result)) {
      zoneNs = r.result.map((s) => String(s || "").trim().toLowerCase().replace(/\.$/, "")).filter(Boolean);
    }
  } catch {}
  if (!zoneNs.length) return empty;
  const lookup = typeof opts.nsLookup === "function" ? opts.nsLookup : (host) => resolveNs(host);
  let observed = [];
  try {
    const res = await lookup(zoneName);
    observed = (Array.isArray(res) ? res : []).map((s) => String(s || "").trim().toLowerCase().replace(/\.$/, "")).filter(Boolean);
  } catch {
    return { checked: false, delegated: null, zoneNs, observed: [], note: "未能在线校验 NS 委派" };
  }
  if (!observed.length) return { checked: false, delegated: null, zoneNs, observed: [] };
  const delegated = observed.some((ns) => zoneNs.includes(ns));
  return { checked: true, delegated, zoneNs, observed };
}

async function prepareReconcile(opts = {}) {
  const cfg = opts.cfg || loadConfig();
  const { cfAccount, dnsAccount } = resolveAccountInputs(cfg, opts);
  if (!cfAccount) {
    return { ok: false, status: "unlinked", error: "尚未登录 Cloudflare 账号" };
  }
  const sc = normalizeSyncConfig(cfg.syncConfig);
  const dnsProvider = resolveDnsProvider(cfg, dnsAccount);
  const cfApi = opts.cfApi || (cfAccount.credentials ? createProviderApi("cloudflare", cfAccount.credentials, { fetchImpl: opts.fetchImpl }) : null);
  const dnsApi = opts.dnsApi || (dnsProvider === "cloudflare"
    ? cfApi
    : (dnsAccount?.credentials ? createProviderApi(dnsProvider, dnsAccount.credentials, { fetchImpl: opts.fetchImpl }) : null));
  if (!cfApi) return { ok: false, status: "unlinked", error: "Cloudflare 账号缺少凭据" };
  if (!dnsApi && (sc.scopes.syncPreferredIps || sc.scopes.saasPreferred)) {
    return { ok: false, status: "unlinked", error: "尚未登录 DNS 账号" };
  }

  const desired = buildDesiredState(cfg, { dnsProvider });
  const remote = await fetchRemoteState({ cfg, cfAccount, dnsAccount, cfApi, dnsApi, fetchImpl: opts.fetchImpl });
  if (!remote.ok) {
    markAuthExpired(remote, cfg);
    runtime.lastStatus = "auth_expired";
    runtime.lastError = remote.errors?.[0]?.message || "账号登录已失效";
    pushSyncNotification({
      level: "error",
      type: "auth_expired",
      title: "账号登录已失效，同步已暂停",
      message: runtime.lastError,
      dedupeKey: `auth_expired:${runtime.lastError}`,
    });
    return { ok: false, status: "auth_expired", error: runtime.lastError, remote };
  }
  const ledger = loadLedger();
  const plan = buildPlan({ desired, remote, ledger, cfg, now: opts.now || Date.now() });
  const pols = ledger.policies && typeof ledger.policies === "object" ? ledger.policies : {};
  if (Array.isArray(plan.items)) {
    plan.items = plan.items.map((it) => ({ ...it, policy: pols[it.key] || "auto" }));
  }
  // NS 委派检查（P1 补齐）：未委派到当前 DNS 服务商时，委派生效前不同步该 zone 的解析（非 Cloudflare / 无 getZoneNs 适配器时跳过）
  const dnsZoneName = normalizeHost(sc.bindings.dnsZone || "");
  let ns = { checked: false, delegated: null, zoneNs: [], observed: [] };
  if (dnsProvider !== "cloudflare" && dnsZoneName) {
    ns = await checkZoneNsDelegation(dnsApi, dnsZoneName, opts);
  }
  runtime.lastNs = ns;
  if (ns.checked && ns.delegated === false && Array.isArray(plan.items)) {
    const label = getProviderMeta(dnsProvider).label || dnsProvider;
    const summary = `DNS zone ${dnsZoneName} 的 NS 尚未委派到 ${label}（当前 NS：${(ns.observed || []).join(", ") || "未知"}），委派生效前不同步该 zone 的解析`;
    plan.items = plan.items.map((it) => {
      if (it.kind !== "dns_a_set" || it.action === "noop" || it.action === "adopt" || it.action === "blocked") return it;
      return { ...it, action: "blocked", reason: "ns_not_delegated", blockedByNs: true, requiresConfirm: false, waiting: false, summary };
    });
    const changes = plan.items.filter((i) => i.action !== "noop");
    plan.changes = changes;
    plan.count = changes.length;
    plan.blockedCount = plan.items.filter((i) => i.action === "blocked").length;
    plan.conflictCount = plan.items.filter((i) => i.action === "conflict").length;
    plan.waitingCount = plan.items.filter((i) => i.waiting).length;
    plan.requiresConfirm = changes.some((i) => i.requiresConfirm);
  }
  return { ok: true, cfg, cfAccount, dnsAccount, dnsProvider, cfApi, dnsApi, desired, remote, ledger, plan, ns };
}

export async function previewSyncNow(opts = {}) {
  const prep = await prepareReconcile(opts);
  if (!prep.ok) return prep;
  runtime.lastPlan = prep.plan;
  runtime.lastPlanAt = Date.now();
  runtime.lastError = null;
  runtime.lastStatus = prep.plan.count === 0 ? "synced" : (prep.plan.conflictCount > 0 ? "conflict" : (prep.cfg.syncConfig?.mode === "notify" ? "pending" : "drift"));
  return { ok: true, status: runtime.lastStatus, plan: sanitizePlan(prep.plan), overview: getSyncOverview() };
}

function finalizeRuntimeAfterApply(result, cfg = {}) {
  runtime.lastRun = result.runId;
  runtime.lastStatus = result.status;
  runtime.lastSyncAt = new Date().toISOString();
  runtime.lastDurationMs = result.durationMs;
  runtime.lastError = result.errors?.[0]?.message || null;
  if (result.status === "error" || result.status === "partial") {
    if (hasTransientSyncError(result.errors)) {
      runtime.consecutiveFailures = (runtime.consecutiveFailures || 0) + 1;
      const idx = Math.min(RETRY_BACKOFF_DELAYS.length - 1, runtime.consecutiveFailures - 1);
      const backoffMs = RETRY_BACKOFF_DELAYS[idx];
      runtime.nextRetryAt = Date.now() + backoffMs;
      runtime.lastBackoffMs = backoffMs;
      result.backoffMs = backoffMs;
      result.retryAt = new Date(runtime.nextRetryAt).toISOString();
    } else {
      runtime.consecutiveFailures = 0;
      runtime.nextRetryAt = 0;
      runtime.lastBackoffMs = 0;
    }
  } else {
    runtime.consecutiveFailures = 0;
    runtime.nextRetryAt = 0;
    runtime.lastBackoffMs = 0;
  }
  scheduleNextCheck(result.status, cfg);
}

export async function applySyncPlanNow(planId, confirmations = [], opts = {}) {
  // planId 必须对应最近一次预览生成的计划，避免用过期预览误确认
  if (planId && runtime.lastPlan?.id !== planId) {
    return { ok: false, status: "stale", error: "同步计划已更新，请重新预览后再应用", plan: runtime.lastPlan ? sanitizePlan(runtime.lastPlan) : null };
  }
  const prep = await prepareReconcile(opts);
  if (!prep.ok) return prep;
  runtime.lastPlan = prep.plan;
  runtime.lastPlanAt = Date.now();
  const result = await applyPlan({
    plan: prep.plan,
    cfg: prep.cfg,
    ledger: prep.ledger,
    cfApi: prep.cfApi,
    dnsApi: prep.dnsApi,
    confirmations,
    verifyDoh: opts.verifyDoh,
    trigger: opts.trigger || "manual",
    force: opts.force !== false,
  });
  finalizeRuntimeAfterApply(result, prep.cfg);
  return { ...result, plan: sanitizePlan(prep.plan), overview: getSyncOverview() };
}

// ---------- 优选 IP 自动刷新（P1） ----------

export async function maybeAutoRefreshPreferred(cfg = {}, opts = {}) {
  const sc = normalizeSyncConfig(cfg?.syncConfig);
  if (sc.autoRefreshPreferred !== true) return { updated: false, reason: "disabled" };
  if (opts.autoRefresh === false) return { updated: false, reason: "skipped" };
  const host = normalizeHost(cfg?.preferredIps?.host || "");
  const currentIps = (Array.isArray(cfg?.preferredIps?.ips) ? cfg.preferredIps.ips : [])
    .map((x) => String(x || "").trim())
    .filter(Boolean);
  if (!host || !currentIps.length) return { updated: false, reason: "no-preferred" };

  const ledger = loadLedger();
  const now = opts.now || Date.now();
  const cooldown = Math.max(0, Number(process.env.PORTAL_HUB_SYNC_REFRESH_COOLDOWN_MS ?? 15 * 60_000));
  const last = Number(ledger.lastAutoRefreshAt || 0);
  if (opts.forceRefresh !== true && last && now - last < cooldown) {
    return { updated: false, reason: "cooldown", nextAt: last + cooldown };
  }

  const prevBaseline = Number(cfg?.preferredIps?.baselineMs) || 0;
  let scan = null;
  try {
    if (typeof opts.autoRefreshScan === "function") {
      scan = await opts.autoRefreshScan({ host, ips: currentIps.slice(), baselineMs: prevBaseline });
    } else {
      scan = await runClientEdgeScan({
        host,
        limit: 5,
        timeoutMs: Math.min(5000, Number(opts.autoRefreshTimeoutMs || process.env.PORTAL_HUB_SYNC_REFRESH_TIMEOUT_MS) || 1500),
        probe: typeof opts.probe === "function" ? opts.probe : undefined,
      });
    }
  } catch (e) {
    return { updated: false, reason: "scan-error", error: String(e?.message || e) };
  }
  ledger.lastAutoRefreshAt = now;
  saveLedger(ledger);
  if (!scan?.ok || !Array.isArray(scan.results) || !scan.results.length) {
    return { updated: false, reason: "scan-failed", error: scan?.error || "未获取到可用优选 IP" };
  }
  const ranked = scan.results
    .filter((r) => r && isIP(String(r.ip || "")) === 4 && Number.isFinite(Number(r.ms ?? r.avgMs)))
    .map((r) => ({ ip: String(r.ip), ms: Math.round(Number(r.ms ?? r.avgMs)) }))
    .sort((a, b) => a.ms - b.ms || a.ip.localeCompare(b.ip));
  if (!ranked.length) return { updated: false, reason: "no-results" };
  const top = ranked.slice(0, 3);
  const bestMs = top[0].ms;
  const newIps = top.map((r) => r.ip);
  const same = newIps.length === currentIps.length && newIps.every((ip, i) => ip === currentIps[i]);
  const ratioRaw = Number(process.env.PORTAL_HUB_SYNC_REFRESH_IMPROVE_RATIO || 0.85);
  const thresholdRatio = Math.min(0.99, Math.max(0.5, Number.isFinite(ratioRaw) ? ratioRaw : 0.85));
  const better = !prevBaseline || bestMs < Math.round(prevBaseline * thresholdRatio);
  if (same || !better) {
    return { updated: false, reason: "no-better", bestMs, prevBaseline, host, ips: newIps };
  }
  const updatedAt = new Date(now).toISOString();
  // 更新传入配置对象（内存）并持久化本机配置；IP 集合变化时清空旧巡检告警
  const prefPatch = { host, ips: newIps, baselineMs: bestMs, updatedAt, lastCheckAt: null, lastCheckOk: null, alerts: [] };
  if (cfg && typeof cfg === "object") {
    cfg.preferredIps = { ...(cfg.preferredIps || {}), ...prefPatch };
  }
  const fresh = loadConfig();
  fresh.preferredIps = { ...(fresh.preferredIps || {}), ...prefPatch };
  saveConfig(fresh);
  if (typeof opts.onPreferredUpdated === "function") {
    try { opts.onPreferredUpdated(fresh.preferredIps); } catch {}
  }
  return { updated: true, host, beforeIps: currentIps, ips: newIps, bestMs, prevBaseline };
}

export async function reconcileNow(opts = {}) {
  // 自动刷新优选 IP（仅在设置开启时；默认关闭；受冷却时间与阈值保护）
  let refreshInfo = null;
  if (opts.autoRefresh !== false) {
    try {
      const baseCfg = opts.cfg || loadConfig();
      refreshInfo = await maybeAutoRefreshPreferred(baseCfg, opts);
    } catch (e) {
      refreshInfo = { updated: false, reason: "error", error: String(e?.message || e) };
    }
  }
  const refreshNote = refreshInfo?.updated ? `已自动刷新优选 IP（${refreshInfo.ips.join(" / ")}，最佳 ${refreshInfo.bestMs}ms）` : "";
  const effectiveTrigger = refreshInfo?.updated ? "auto-refresh" : (opts.trigger || "manual");
  const effectiveOpts = refreshInfo?.updated && opts.cfg
    ? { ...opts, cfg: opts.cfg }
    : opts;
  const prep = await prepareReconcile(effectiveOpts);
  if (!prep.ok) {
    if (prep.status === "unlinked") runtime.lastStatus = "unlinked";
    return prep;
  }
  runtime.lastPlan = prep.plan;
  runtime.lastPlanAt = Date.now();
  runtime.lastError = null;
  const mode = prep.cfg.syncConfig?.mode === "notify" ? "notify" : "auto";

  if (mode === "notify" && opts.force !== true) {
    runtime.lastStatus = prep.plan.count === 0 ? "synced" : "pending";
    scheduleNextCheck(runtime.lastStatus, prep.cfg);
    return {
      ok: true,
      status: runtime.lastStatus,
      plan: sanitizePlan(prep.plan),
      applied: [],
      skipped: [],
      errors: [],
      conflicts: prep.plan.conflictCount ? prep.plan.items.filter((i) => i.action === "conflict").map((i) => i.key) : [],
      waiting: false,
      autoRefresh: refreshInfo,
      message: ((prep.plan.count === 0 ? "已一致" : `发现 ${prep.plan.count} 项待同步（仅提示模式）`) + (refreshNote ? `；${refreshNote}` : "")),
    };
  }

  const result = await applyPlan({
    plan: prep.plan,
    cfg: prep.cfg,
    ledger: prep.ledger,
    cfApi: prep.cfApi,
    dnsApi: prep.dnsApi,
    confirmations: opts.confirmations || [],
    verifyDoh: opts.verifyDoh,
    trigger: effectiveTrigger,
    note: refreshNote,
    force: opts.force === true,
  });
  finalizeRuntimeAfterApply(result, prep.cfg);
  return { ...result, autoRefresh: refreshInfo, plan: sanitizePlan(prep.plan), overview: getSyncOverview() };
}

export async function runSyncNow(opts = {}) {
  return reconcileNow({ ...opts, trigger: opts.trigger || "manual", force: true });
}

// ---------- 发现与自动填充 ----------

export async function discoverAndSuggestNow(opts = {}) {
  if (runtime.discovering) return { ok: false, busy: true, error: "正在发现账号资源，请稍候" };
  runtime.discovering = true;
  try {
    const cfg = opts.cfg || loadConfig();
    const { cfAccount, dnsAccount } = resolveAccountInputs(cfg, opts);
    if (!cfAccount) return { ok: false, error: "尚未登录 Cloudflare 账号" };
    const apis = opts.apis || null;
    const res = await discoverWithAccounts({
      cfAccount,
      dnsAccount,
      config: cfg,
      apis,
      fetchImpl: opts.fetchImpl,
      nsLookup: opts.nsLookup,
    });
    if (!res.ok && res.authExpired) {
      if (cfAccount?.id) accounts.updateAccountStatus(cfAccount.id, "expired", { error: res.error || "Cloudflare 登录已失效" });
      if (dnsAccount?.id && dnsAccount.provider !== "cloudflare") accounts.updateAccountStatus(dnsAccount.id, "expired", { error: res.error || "DNS 登录已失效" });
    }
    if (res.ok) {
      const dnsProv = res.sources?.dns?.provider || dnsAccount?.provider || "clouddns";
      if (res.candidate?.bindings) {
        res.candidate.bindings.dnsProvider = res.candidate.bindings.dnsProvider || dnsProv;
        if (dnsProv === "cloudflare") res.candidate.bindings.dnsProvider = "cloudflare";
      }
    }
    runtime.discovered = { ...res, at: Date.now() };
    return res;
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  } finally {
    runtime.discovering = false;
  }
}

export async function applyAutoFillNow(opts = {}) {
  let disc = runtime.discovered;
  if (!disc || !disc.ok || opts.fresh === true) {
    disc = await discoverAndSuggestNow(opts);
  }
  if (!disc || !disc.ok) return disc || { ok: false, error: "未发现可填充配置" };
  const cfg = loadConfig();
  const applied = applyAutoFillSelection({
    selection: opts.selection,
    candidate: disc.candidate,
    localConfig: cfg,
  });
  saveConfig(applied.config);
  const result = {
    ok: true,
    applied: applied.applied,
    skipped: applied.skipped,
    diff: applied.diff,
    config: normalizeSyncConfig(applied.config.syncConfig),
  };
  if (opts.sync === false) {
    return { ...result, sync: null, overview: getSyncOverview() };
  }
  const syncRes = await reconcileNow({
    ...opts,
    cfg: applied.config,
    trigger: "auto-fill",
    force: true,
    confirmations: opts.confirmations || [],
  });
  return { ...result, sync: syncRes, overview: getSyncOverview() };
}

// ---------- 配置 / 资源操作 ----------

export function saveSyncConfigPatch(patch = {}) {
  const cfg = loadConfig();
  const cur = normalizeSyncConfig(cfg.syncConfig);
  const p = patch && typeof patch === "object" ? patch : {};
  const next = normalizeSyncConfig({
    ...cur,
    ...p,
    window: { ...cur.window, ...(p.window && typeof p.window === "object" ? p.window : {}) },
    bindings: { ...cur.bindings, ...(p.bindings && typeof p.bindings === "object" ? p.bindings : {}) },
    scopes: { ...cur.scopes, ...(p.scopes && typeof p.scopes === "object" ? p.scopes : {}) },
    autofill: { ...cur.autofill, ...(p.autofill && typeof p.autofill === "object" ? p.autofill : {}) },
  });
  cfg.syncConfig = next;
  saveConfig(cfg);
  if (p.enabled === true) notifyDesiredChanged("config-enabled");
  return next;
}

export function releaseResource(key) {
  const ledger = loadLedger();
  const k = String(key || "");
  if (!k || !ledger.resources[k]) return { ok: false, error: "未找到对应的托管记录" };
  delete ledger.resources[k];
  saveLedger(ledger);
  return { ok: true, key: k };
}

// 按资源粒度的同步策略（P2）：auto = 自动同步；notify = 仅提示；manual = 暂停自动写入（手动同步仍可写入）
export function setResourcePolicy(key, policy) {
  const k = String(key || "").trim();
  if (!k) return { ok: false, error: "缺少资源 key" };
  const p = String(policy || "auto").trim();
  if (!["auto", "notify", "manual"].includes(p)) return { ok: false, error: "不支持的资源同步策略" };
  const ledger = loadLedger();
  if (!ledger.policies || typeof ledger.policies !== "object" || Array.isArray(ledger.policies)) ledger.policies = {};
  if (p === "auto") delete ledger.policies[k];
  else ledger.policies[k] = p;
  saveLedger(ledger);
  return { ok: true, key: k, policy: p };
}

// ---------- 断开账号时的托管资源清理计划（仅 managed=true；未托管记录绝不触碰） ----------

export function planAccountCleanup(accountId) {
  const id = String(accountId || "");
  const ledger = loadLedger();
  const raw = id ? accounts.getAccountRaw(id) : null;
  const provider = raw?.provider || "";
  const items = Object.values(ledger.resources || {})
    .filter((res) => {
      if (!res || !res.managed) return false;
      if (res.kind !== "cf_dns" && res.kind !== "dns_a_set") return false;
      if (res.accountId && id && res.accountId === id) return true;
      if (!res.accountId && provider && res.provider === provider) return true;
      return false;
    })
    .map((res) => ({
      key: res.key,
      name: res.name || "",
      recordType: res.recordType || "",
      provider: res.provider || "",
      accountId: res.accountId || "",
      zoneId: res.zoneId || "",
      zoneName: res.zoneName || "",
      remoteIds: Array.isArray(res.remoteIds) ? res.remoteIds.slice() : [],
      desired: res.desired || null,
    }));
  return {
    accountId: id,
    provider,
    count: items.length,
    items,
    note: items.length ? `将删除 ${items.length} 项 Hub 托管记录（不触碰未托管记录）` : "没有需要清理的 Hub 托管记录",
  };
}

export async function cleanupAccountResources(rawAccount, opts = {}) {
  if (!rawAccount || !rawAccount.id) return { ok: false, error: "缺少账号信息" };
  const plan = planAccountCleanup(rawAccount.id);
  if (opts.dryRun === true) return { ok: true, dryRun: true, cleanupPlan: plan };
  if (!plan.items.length) return { ok: true, deleted: [], errors: [], cleanupPlan: plan, message: "没有需要清理的托管记录" };
  const provider = rawAccount.provider || "";
  const ledger = loadLedger();
  let cfApi = opts.cfApi || null;
  let dnsApi = opts.dnsApi || null;
  const getCf = () => {
    if (cfApi) return cfApi;
    if (!rawAccount.credentials) return null;
    cfApi = createProviderApi("cloudflare", rawAccount.credentials, { fetchImpl: opts.fetchImpl });
    return cfApi;
  };
  const getDns = (itemProv) => {
    if (dnsApi) return dnsApi;
    if (itemProv === "cloudflare") return getCf();
    if (!rawAccount.credentials) return null;
    dnsApi = createProviderApi(itemProv || provider, rawAccount.credentials, { fetchImpl: opts.fetchImpl });
    return dnsApi;
  };
  const deleted = [];
  const errors = [];
  for (const item of plan.items) {
    try {
      const isCf = item.provider === "cloudflare";
      if (isCf) {
        const api = getCf();
        if (!api) throw new Error("缺少 Cloudflare API");
        const ids = item.remoteIds || [];
        if (!ids.length) throw new Error("缺少远端记录 ID，无法清理");
        for (const id of ids) {
          const r = await api.deleteDnsRecord(item.zoneId || "", id);
          if (!r?.ok) throw new Error(r?.error || "删除 Cloudflare 记录失败");
        }
      } else if (item.recordType === "A") {
        const api = getDns(item.provider);
        if (!api) throw new Error("缺少 DNS API");
        const normName = String(item.name || "").toLowerCase().replace(/\.$/, "");
        let ids = [];
        if (typeof api.listRecords === "function") {
          const lr = await api.listRecords(item.zoneName);
          if (lr?.ok && Array.isArray(lr.result)) {
            ids = lr.result
              .filter((r) => String(r.type || "").toUpperCase() === "A" && String(r.name || "").toLowerCase().replace(/\.$/, "") === normName)
              .map((r) => String(r.id || ""))
              .filter(Boolean);
          }
        }
        if (!ids.length) ids = item.remoteIds || [];
        for (const id of ids) {
          const r = await api.deleteRecord(item.zoneName, id);
          if (!r?.ok) throw new Error(r?.error || "删除 DNS 记录失败");
        }
      } else {
        throw new Error("不支持的清理记录类型");
      }
      delete ledger.resources[item.key];
      deleted.push(item.key);
    } catch (e) {
      errors.push({ key: item.key, message: String(e?.message || e) });
    }
  }
  if (deleted.length) saveLedger(ledger);
  return {
    ok: errors.length === 0,
    deleted,
    errors,
    cleanupPlan: plan,
    message: errors.length ? `部分清理失败：${errors[0].message}` : `已清理 ${deleted.length} 项托管记录`,
  };
}

// ---------- 概览（无凭据，供快照 / API） ----------

function formatResourceDesired(item) {
  if (!item) return "";
  if (item.kind === "cf_dns") return `${item.desired?.type || item.recordType || "CNAME"} ${item.name} → ${item.desired?.content || ""}`;
  if (item.kind === "cf_saas_fallback") return `Fallback Origin = ${item.desired?.origin || ""}`;
  if (item.kind === "cf_saas_host") return `Custom Hostname ${item.name}（证书有效）`;
  if (item.kind === "dns_a_set") return `${item.name} → ${(item.desired?.values || []).join(" / ")}（TTL ${item.desired?.ttl || 60}）`;
  return summarizeDesired(item);
}

function formatResourceActual(item) {
  if (!item) return "";
  if (item.actual == null) return "未配置";
  if (Array.isArray(item.actualIps) && item.actualIps.length) return `${item.name} → ${item.actualIps.join(" / ")}`;
  if (typeof item.actual === "string") return item.actual;
  if (item.actual.content) return `${item.actual.type || item.recordType || "CNAME"} ${item.name} → ${item.actual.content}`;
  if (item.actual.hostname) return `${item.actual.hostname} · ${item.actual.ssl || item.actual.status || "pending"}`;
  return "未配置";
}

function planItemToResource(item, mode, overallStatus) {
  let status = "synced";
  let statusText = "已同步";
  if (item.action === "noop" || item.action === "adopt") {
    status = "synced"; statusText = "已同步";
  } else if (item.action === "blocked") {
    status = "blocked"; statusText = item.waiting ? "等待验证" : "已跳过";
  } else if (item.action === "conflict" || (item.requiresConfirm && item.action !== "delete")) {
    status = "conflict"; statusText = "需确认接管";
  } else if (item.action === "delete") {
    status = "pending_delete"; statusText = "待清理（需确认）";
  } else if (item.waiting) {
    status = "waiting"; statusText = "等待证书验证";
  } else {
    status = mode === "notify" ? "pending" : "drift";
    statusText = mode === "notify" ? "待同步" : "待同步";
  }
  return {
    key: item.key,
    group: item.group || "",
    name: item.name || "",
    recordType: item.recordType || "",
    desired: formatResourceDesired(item),
    actual: formatResourceActual(item),
    status,
    statusText,
    managed: !!item.managed,
    stage: item.saasStage || "",
    message: item.summary || "",
    requiresConfirm: !!item.requiresConfirm,
    provider: item.provider || "",
    zoneName: item.zoneName || "",
    policy: item.policy || "auto",
  };
}

export function getSyncOverview() {
  let cfg;
  try { cfg = loadConfig(); } catch { cfg = { syncConfig: normalizeSyncConfig() }; }
  const sc = normalizeSyncConfig(cfg.syncConfig);
  const ledger = loadLedger();
  const journalMap = new Map((Array.isArray(ledger.journals) ? ledger.journals : []).map((j) => [j.runId, j]));
  const history = loadHistory(10).map((h) => {
    const j = journalMap.get(h.id);
    const entries = Array.isArray(j?.entries) ? j.entries : [];
    const nonRb = entries.find((e) => e && !e.rollbackable);
    return {
      ...h,
      rollbackable: !!(j && !j.rolledBackAt && entries.length && !nonRb && h.status === "synced"),
      rolledBackAt: j?.rolledBackAt || null,
      rollbackReason: j && !j.rolledBackAt && nonRb ? (nonRb.rollbackReason || "包含不支持自动回滚的变更") : null,
    };
  });
  const accountsPub = accounts.listAccountsPublic();
  const cfAcc = accounts.getCloudflareAccountRaw(sc.bindings.cloudflareAccountId);
  const dnsAcc = resolveDnsAccountRaw(cfg, cfAcc);
  const cfConnected = !!(cfAcc && cfAcc.status === "connected");
  const dnsConnected = !!(dnsAcc && dnsAcc.status === "connected");
  const anyExpired = (cfAcc && cfAcc.status === "expired") || (dnsAcc && dnsAcc.status === "expired");
  const mode = sc.mode === "notify" ? "notify" : "auto";

  let status = "synced";
  let headline = "本地设置已全部同步";
  let sub = "本机配置与远端 DNS 解析一致；账号信息只保存在本机，后续本地改动会自动同步远端。";

  if (!cfConnected || !dnsConnected) {
    if (anyExpired) {
      status = "auth_expired";
      headline = "账号登录已失效，同步已暂停";
      sub = "本地变更不会丢失；重新登录后自动补推，无需重填配置。";
    } else {
      status = "unlinked";
      headline = "登录账号，自动填充并同步设置";
      sub = "连接 Cloudflare 与 DNS 账号后，域名、隧道、优选入口与 DNS 解析自动填充；换电脑只需登录同一账号即可从账号现有资源自动填充。";
    }
  } else if (runtime.running) {
    status = "syncing";
    headline = "正在同步设置与解析…";
    sub = "正在写入远端并校验";
  } else if (runtime.discovering) {
    status = "discovering";
    headline = "正在发现账号资源…";
    sub = "只读读取 Cloudflare 与 DNS 账号现有资源，用于自动填充本机配置";
  } else if (!sc.enabled) {
    status = "paused";
    headline = "自动同步已关闭";
    sub = "账号保持连接，本地修改不会自动写入远端；可随时开启或手动点击「立即同步」。";
  } else if (runtime.lastStatus === "auth_expired") {
    status = "auth_expired";
    headline = "账号登录已失效，同步已暂停";
    sub = "本地变更不会丢失；重新登录后自动补推。";
  } else if (runtime.lastStatus === "conflict" || (runtime.lastPlan && runtime.lastPlan.conflictCount > 0)) {
    status = "conflict";
    headline = `发现 ${runtime.lastPlan?.conflictCount || 1} 项冲突需要确认`;
    sub = "存在未托管记录与本地期望不一致；确认接管后才会写入远端，未托管记录不会被自动覆盖。";
  } else if (runtime.lastStatus === "waiting") {
    status = "waiting";
    headline = "等待 Cloudflare 证书验证";
    sub = "已写入验证 TXT / 临时 CNAME，证书 active 后会自动切换为优选 A 记录。";
  } else if (runtime.lastStatus === "blocked") {
    status = "blocked";
    headline = "部分资源被阻塞，已跳过写入";
    sub = (runtime.lastPlan?.items?.find((i) => i.action === "blocked" && i.summary)?.summary) || "请检查 Cloudflare for SaaS 是否启用、Fallback Origin 是否为占位地址或 ingress 安全规则。";
  } else if (runtime.lastStatus === "propagating") {
    status = "propagating";
    const provLabel = getProviderMeta(sc.bindings.dnsProvider || dnsAcc?.provider || "clouddns").label || "DNS";
    headline = "已写入 DNS，等待解析生效";
    sub = `已写入 ${provLabel}，等待解析生效（TTL 60 秒）；宽限期内不会重复写入。`;
  } else if (runtime.lastStatus === "error" || runtime.lastStatus === "partial") {
    status = runtime.lastStatus === "partial" ? "drift" : "error";
    if (/反复修改/.test(runtime.lastError || "")) {
      headline = "云端记录被反复修改，已暂停自动修复";
      sub = "检测到云端记录在 24 小时内被反复改回（超过 3 次），已暂停自动修复；可点击「立即修复」手动继续一次，或检查是否有其它工具在管理该域名。";
    } else {
      headline = runtime.lastStatus === "partial" ? "部分资源同步失败" : "同步失败";
      sub = runtime.lastError || "请查看同步历史与资源状态后重试。";
    }
  } else if (runtime.lastStatus === "pending") {
    status = "pending";
    headline = `有 ${runtime.lastPlan?.count || 0} 项本地变更等待同步`;
    sub = "当前为仅提示模式，确认后将写入远端 DNS。";
  } else if (runtime.lastStatus === "drift") {
    status = "drift";
    headline = `发现 ${runtime.lastPlan?.count || 0} 项待同步变更`;
    sub = "远端 DNS / SaaS 与本地期望不一致，可点击「立即修复」按本地配置同步。";
  } else if (runtime.lastStatus === "synced") {
    status = "synced";
    headline = "本地设置已全部同步";
    sub = "本机配置与远端 DNS 解析一致；账号信息只保存在本机，后续本地改动会自动同步远端。";
  } else if (runtime.lastPlan && runtime.lastPlan.count > 0) {
    status = mode === "notify" ? "pending" : "drift";
    headline = mode === "notify" ? `有 ${runtime.lastPlan.count} 项本地变更等待同步` : `发现 ${runtime.lastPlan.count} 项待同步变更`;
    sub = mode === "notify" ? "当前为仅提示模式，确认后将写入远端 DNS。" : "远端 DNS / SaaS 与本地期望不一致，可点击「立即修复」。";
  } else if (!runtime.lastSyncAt) {
    status = "pending";
    headline = "账号已连接，等待首次同步";
    sub = "点击「立即同步」或「预览自动填充」开始对账。";
  }

  let resources = [];
  if (runtime.lastPlan && Array.isArray(runtime.lastPlan.items)) {
    resources = runtime.lastPlan.items.map((it) => planItemToResource(it, mode, status));
  } else {
    resources = Object.values(ledger.resources).map((res) => ({
      key: res.key,
      group: res.provider === "cloudflare" ? "Cloudflare" : (getProviderMeta(res.provider).label || "DNS"),
      name: res.name || "",
      recordType: res.recordType || "",
      desired: res.kind === "dns_a_set" ? `${res.name} → ${(res.desired?.values || []).join(" / ")}` : (res.desired ? JSON.stringify(res.desired) : ""),
      actual: res.stage === "pending_validation" ? "等待证书验证" : "已同步",
      status: res.stage === "pending_validation" ? "waiting" : "synced",
      statusText: res.stage === "pending_validation" ? "等待证书验证" : "已同步",
      managed: !!res.managed,
      stage: res.stage || "",
      message: res.kind === "dns_verify" ? "验证记录" : "",
      requiresConfirm: false,
      provider: res.provider || "",
      zoneName: res.zoneName || "",
      policy: (ledger.policies && ledger.policies[res.key]) || "auto",
    }));
  }

  // 解析生效宽限期：台账中 stage=propagating 的资源在概览中标为「等待解析生效」
  if (Array.isArray(resources) && resources.length) {
    resources = resources.map((r) => {
      const lr = r && r.key ? ledger.resources[r.key] : null;
      if (lr && lr.stage === "propagating" && !["conflict", "error", "blocked"].includes(r.status)) {
        return { ...r, status: "propagating", statusText: "等待解析生效", message: r.message || "已写入 DNS，等待解析生效（TTL 60 秒）" };
      }
      return r;
    });
  }

  const disc = runtime.discovered;
  return {
    status,
    headline,
    sub,
    lastSyncAt: runtime.lastSyncAt || ledger.lastRun?.finishedAt || null,
    nextCheckAt: runtime.nextCheckAt || null,
    lastDurationMs: runtime.lastDurationMs,
    lastError: runtime.lastError || null,
    accounts: accountsPub,
    bindings: sc.bindings,
    config: sc,
    autofill: {
      hasSuggestion: !!(disc && disc.ok && disc.candidate),
      items: disc?.diff?.items || [],
      evidence: disc?.evidence || [],
      discoveredAt: disc?.discoveredAt || null,
      errors: disc?.errors || [],
    },
    resources,
    plan: sanitizePlan(runtime.lastPlan),
    history,
    notifications: getNotificationsState(20),
    policies: ledger.policies || {},
    ns: runtime.lastNs || null,
    retryAt: runtime.nextRetryAt ? new Date(runtime.nextRetryAt).toISOString() : null,
    backoffMs: runtime.lastBackoffMs || 0,
    consecutiveFailures: runtime.consecutiveFailures || 0,
    waitPollDelayMs: runtime.waitPollDelayMs || 0,
  };
}

// ---------- 调度与去抖 ----------

let schedulerTimers = { startup: null, interval: null, debounce: null };
let schedulerLastTickAt = 0;

export function startSyncScheduler(opts = {}) {
  stopSyncScheduler();
  const startupMs = Math.max(0, Number(process.env.PORTAL_HUB_SYNC_STARTUP_MS ?? 15000));
  schedulerTimers.startup = setTimeout(() => {
    schedulerTimers.startup = null;
    requestSync("startup").catch(() => {});
  }, startupMs);
  try { if (schedulerTimers.startup.unref) schedulerTimers.startup.unref(); } catch {}

  const tickMs = Math.max(1000, Number(process.env.PORTAL_HUB_SYNC_TICK_MS || 30000));
  schedulerTimers.interval = setInterval(() => {
    try {
      const cfg = loadConfig();
      if (!cfg.syncConfig?.enabled) return;
      if (!accounts.hasConnectedCloudflare()) return;
      const now = Date.now();
      if (!isWithinSyncWindow(cfg, now)) {
        runtime.nextCheckAt = new Date(nextSyncWindowStart(cfg, now)).toISOString();
        return;
      }
      // 等待证书验证 / 解析生效：按退避提前轮询
      if ((runtime.lastStatus === "waiting" || runtime.lastStatus === "propagating") && runtime.nextCheckAt) {
        const due = Date.parse(runtime.nextCheckAt);
        if (Number.isFinite(due) && now >= due) {
          schedulerLastTickAt = now;
          requestSync("timer").catch(() => {});
        }
        return;
      }
      const intervalMs = Math.max(1000, Number(process.env.PORTAL_HUB_SYNC_INTERVAL_MS || (cfg.syncConfig.intervalSec || 300) * 1000));
      if (now - schedulerLastTickAt < intervalMs) return;
      schedulerLastTickAt = now;
      requestSync("timer").catch(() => {});
    } catch {}
  }, tickMs);
  try { if (schedulerTimers.interval.unref) schedulerTimers.interval.unref(); } catch {}
  return { ok: true, startupMs, tickMs };
}

export function stopSyncScheduler() {
  for (const k of ["startup", "interval", "debounce"]) {
    if (schedulerTimers[k]) {
      try { clearTimeout(schedulerTimers[k]); } catch {}
      try { clearInterval(schedulerTimers[k]); } catch {}
      schedulerTimers[k] = null;
    }
  }
}

export function notifyDesiredChanged(reason = "local-change") {
  try {
    const cfg = loadConfig();
    if (!cfg.syncConfig?.enabled) return false;
    if (!accounts.hasConnectedCloudflare()) return false;
    const ms = Math.max(10, Number(process.env.PORTAL_HUB_SYNC_DEBOUNCE_MS ?? 1500));
    if (schedulerTimers.debounce) clearTimeout(schedulerTimers.debounce);
    schedulerTimers.debounce = setTimeout(() => {
      schedulerTimers.debounce = null;
      requestSync(reason).catch(() => {});
    }, ms);
    try { if (schedulerTimers.debounce.unref) schedulerTimers.debounce.unref(); } catch {}
    return true;
  } catch {
    return false;
  }
}

export async function requestSync(reason = "manual", opts = {}) {
  if (runtime.running) {
    runtime.pendingReason = reason;
    runtime.pendingOpts = opts;
    return { ok: false, busy: true, status: "syncing" };
  }
  // 自动同步总开关关闭时，定时 / 启动 / 去抖触发不自动写入；显式 force / manual 仍可手动同步
  if (reason !== "manual" && opts.force !== true) {
    try {
      const cfg = opts.cfg || loadConfig();
      if (cfg.syncConfig?.enabled === false) {
        return { ok: true, skipped: true, status: "paused", message: "自动同步已关闭" };
      }
      // 同步窗口（P2）：自动触发仅在窗口内执行，窗口外延后到下一次窗口开始；手动同步不受限制
      const now = Date.now();
      if (!isWithinSyncWindow(cfg, now)) {
        const next = nextSyncWindowStart(cfg, now);
        runtime.nextCheckAt = new Date(next).toISOString();
        return {
          ok: true,
          skipped: true,
          status: "window",
          deferredTo: new Date(next).toISOString(),
          message: `当前不在同步窗口内，已延后到 ${new Date(next).toLocaleString()}`,
        };
      }
    } catch {}
  }
  // 429 / 5xx / 网络错误退避期内跳过定时触发；手动 force 可立即重试
  if (reason !== "manual" && opts.force !== true && runtime.nextRetryAt && Date.now() < runtime.nextRetryAt) {
    return {
      ok: false,
      skipped: true,
      status: "backoff",
      retryAt: new Date(runtime.nextRetryAt).toISOString(),
      message: `服务商暂时不可用，退避重试中（${Math.ceil((runtime.nextRetryAt - Date.now()) / 1000)} 秒后）`,
    };
  }
  runtime.running = true;
  try {
    let res = await reconcileNow({ ...opts, trigger: reason });
    let guard = 0;
    while (runtime.pendingReason && guard++ < 3) {
      const nextReason = runtime.pendingReason;
      const nextOpts = runtime.pendingOpts || {};
      runtime.pendingReason = null;
      runtime.pendingOpts = null;
      res = await reconcileNow({ ...nextOpts, trigger: nextReason });
    }
    return res;
  } finally {
    runtime.running = false;
  }
}
