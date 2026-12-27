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

import { loadConfig, saveConfig, normalizeSyncConfig } from "./models.mjs";
import * as accounts from "./accounts.mjs";
import { createProviderApi } from "./providers/registry.mjs";
import { relativeHost } from "./providers/clouddns.mjs";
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
      lastRun: j && j.lastRun && typeof j.lastRun === "object" ? j.lastRun : null,
    };
  } catch {
    return { version: 1, resources: {}, lastRun: null };
  }
}

export function saveLedger(ledger) {
  const safe = {
    version: 1,
    resources: ledger && typeof ledger.resources === "object" ? ledger.resources : {},
    lastRun: ledger?.lastRun || null,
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
  stopSyncScheduler();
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
      items.push({
        key: dnsKey(dnsProvider, dnsAccountId, dnsZone, "A", prefHost),
        group: dnsProvider === "cloudflare" ? "Cloudflare DNS · 优选入口" : "ClouDNS · 优选入口",
        kind: "dns_a_set",
        provider: dnsProvider,
        accountId: dnsAccountId,
        zoneId: dnsZoneId,
        zoneName: dnsZone,
        name: prefHost,
        recordType: "A",
        desired: { type: "A", name: prefHost, values: ips, ttl: 60 },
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
  const dns = accounts.getConnectedAccountRaw("clouddns");
  if (dns) return dns;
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
    const dnsApi = injectedDnsApi || (dnsAccount?.credentials ? createProviderApi("clouddns", dnsAccount.credentials, { fetchImpl }) : null);
    if (dnsApi && dnsZoneName && typeof dnsApi.listRecords === "function") {
      const r = await dnsApi.listRecords(dnsZoneName);
      if (r?.ok && Array.isArray(r.result)) {
        dnsRecords = r.result.map((rec) => ({ ...rec, zoneName: dnsZoneName }));
      } else if (r) {
        if (r.status === 401 || r.status === 403) dnsAuthExpired = true;
        errors.push({ source: "dns", stage: "listRecords", message: r.error || "读取 ClouDNS 记录失败" });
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
      group: res.provider === "cloudflare" ? "Cloudflare · 待清理" : "ClouDNS · 待清理",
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
    const key = dnsKey(isCf ? "cloudflare" : "clouddns", accountId, dnsZoneName || "", rec.type, rec.name);
    ledger.resources[key] = {
      key,
      provider: isCf ? "cloudflare" : "clouddns",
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
  } = input;
  if (!plan || !Array.isArray(plan.items)) {
    return { ok: false, status: "error", errors: [{ message: "缺少同步计划" }], applied: [], skipped: [], conflicts: [] };
  }

  const started = Date.now();
  const ledger = inputLedger || loadLedger();
  if (!ledger.resources || typeof ledger.resources !== "object") ledger.resources = {};
  const confirmed = new Set((Array.isArray(confirmations) ? confirmations : []).map(String));
  const iso = new Date(now).toISOString();
  const results = [];
  const errors = [];
  const skipped = [];
  const conflicts = [];
  let appliedCount = 0;
  let waiting = false;
  let dohVerified = null;

  const upsert = (key, patch) => {
    const prev = ledger.resources[key] || {};
    ledger.resources[key] = { ...prev, ...patch, key };
    return ledger.resources[key];
  };

  const resolveDns = () => {
    const b = cfg?.syncConfig?.bindings || {};
    const isCf = b.dnsProvider === "cloudflare";
    return {
      isCf,
      provider: isCf ? "cloudflare" : "clouddns",
      zoneName: normalizeHost(b.dnsZone || ""),
      zoneId: isCf ? (b.zoneId || "") : "",
      accountId: isCf ? (b.cloudflareAccountId || "") : (b.dnsAccountId || ""),
    };
  };

  for (const item of plan.items) {
    if (item.action === "noop") {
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

    if (item.action === "delete") {
      try {
        const ids = Array.isArray(item.remoteIds) ? item.remoteIds : [];
        if (item.provider === "cloudflare") {
          if (!cfApi) throw new Error("缺少 Cloudflare API");
          for (const id of ids) {
            const r = await cfApi.deleteDnsRecord(item.zoneId, id);
            if (!r?.ok) throw new Error(r?.error || "删除 Cloudflare 记录失败");
          }
        } else {
          if (!dnsApi) throw new Error("缺少 DNS API");
          for (const id of ids) {
            const r = await dnsApi.deleteRecord(item.zoneName, id);
            if (!r?.ok) throw new Error(r?.error || "删除 DNS 记录失败");
          }
        }
        delete ledger.resources[item.key];
        results.push({ key: item.key, status: "deleted", summary: item.summary || "已删除" });
        appliedCount++;
      } catch (e) {
        const msg = String(e?.message || e);
        errors.push({ key: item.key, message: msg });
        results.push({ key: item.key, status: "error", message: msg });
      }
      continue;
    }

    if (item.kind === "cf_dns") {
      try {
        if (!cfApi) throw new Error("缺少 Cloudflare API");
        const existingIds = Array.isArray(item.actualRecords) ? item.actualRecords.map((r) => String(r.id || "")).filter(Boolean) : [];
        let res;
        if (item.action === "update" && existingIds[0]) {
          res = await cfApi.updateDnsRecord(item.zoneId, existingIds[0], item.desired);
        } else {
          res = await cfApi.createDnsRecord(item.zoneId, item.desired);
        }
        if (!res?.ok) throw new Error(res?.error || "写入 Cloudflare DNS 失败");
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
        results.push({ key: item.key, status: "applied", id: recId });
        appliedCount++;
      } catch (e) {
        const msg = String(e?.message || e);
        errors.push({ key: item.key, message: msg });
        results.push({ key: item.key, status: "error", message: msg });
      }
      continue;
    }

    if (item.kind === "cf_saas_fallback") {
      try {
        if (!cfApi) throw new Error("缺少 Cloudflare API");
        const res = await cfApi.setFallbackOrigin(item.zoneId, item.desired.origin);
        if (!res?.ok) throw new Error(res?.error || "设置 Fallback Origin 失败");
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
        results.push({ key: item.key, status: "applied" });
        appliedCount++;
      } catch (e) {
        const msg = String(e?.message || e);
        errors.push({ key: item.key, message: msg });
        results.push({ key: item.key, status: "error", message: msg });
      }
      continue;
    }

    if (item.kind === "cf_saas_host") {
      try {
        if (!cfApi) throw new Error("缺少 Cloudflare API");
        let ch = item.actualCustomHostname || null;
        if (!ch) {
          const created = await cfApi.createCustomHostname(item.zoneId, item.desired.hostname);
          if (!created?.ok) throw new Error(created?.error || "创建 Custom Hostname 失败");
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
          results.push({ key: item.key, status: "applied", stage: "active" });
          appliedCount++;
        }
      } catch (e) {
        const msg = String(e?.message || e);
        errors.push({ key: item.key, message: msg });
        results.push({ key: item.key, status: "error", message: msg });
      }
      continue;
    }

    if (item.kind === "dns_a_set") {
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
            if (!r?.ok) throw new Error(r?.error || "读取 Cloudflare DNS 失败");
            return (r.result || []).filter((rec) => normalizeHost(rec.name) === item.name && String(rec.type).toUpperCase() === "A");
          }
          if (!dnsApi || !zoneName) throw new Error("缺少 DNS API 或 zone");
          const r = await dnsApi.listRecords(zoneName);
          if (!r?.ok) throw new Error(r?.error || "读取 DNS 记录失败");
          return (r.result || []).filter((rec) => normalizeHost(rec.name) === item.name && String(rec.type).toUpperCase() === "A");
        };

        let current = [];
        try { current = await listCurrent(); } catch { current = Array.isArray(item.actualRecords) ? item.actualRecords : []; }
        const actualIps = current.map((r) => String(r.content || r.value || "").trim()).filter(Boolean);
        const missing = desiredIps.filter((ip) => !actualIps.includes(ip));
        const extra = current.filter((r) => !desiredIps.includes(String(r.content || r.value || "").trim()));

        // 先加后删：避免无记录空窗
        const addRecord = async (ip) => {
          if (isCf) return cfApi.createDnsRecord(zoneId, { type: "A", name: item.name, content: ip, ttl, proxied: false });
          return dnsApi.addRecord(zoneName, { type: "A", host: relativeHost(item.name, zoneName), value: ip, ttl });
        };
        const delRecord = async (rec) => {
          if (isCf) return cfApi.deleteDnsRecord(zoneId, rec.id);
          return dnsApi.deleteRecord(zoneName, rec.id);
        };

        // 同名存在未托管 CNAME / AAAA（已确认接管）：先删除互斥记录再写入 A 集合
        const conflictingOther = Array.isArray(item.otherRecords) ? item.otherRecords.filter((r) => r && r.id) : [];
        for (const rec of conflictingOther) {
          const r = await delRecord(rec);
          if (!r?.ok) throw new Error(r?.error || `删除同名冲突记录 ${rec.type || ""} 失败`);
        }

        for (const ip of missing) {
          const r = await addRecord(ip);
          if (!r?.ok) throw new Error(r?.error || `写入 A 记录 ${ip} 失败`);
        }
        for (const rec of extra) {
          const r = await delRecord(rec);
          if (!r?.ok) throw new Error(r?.error || `删除旧 A 记录 ${rec.content || rec.id} 失败`);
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

        const wasDrift = item.action === "replace_set" || item.action === "update";
        const prev = ledger.resources[item.key];
        upsert(item.key, {
          provider: isCf ? "cloudflare" : "clouddns",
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
          stage: "active",
          lastAppliedAt: iso,
          driftCount: (prev?.driftCount || 0) + (wasDrift ? 1 : 0),
          lastDriftAt: wasDrift ? iso : (prev?.lastDriftAt || null),
        });
        const st = itemDoh === false ? "propagating" : "applied";
        results.push({ key: item.key, status: st, dohVerified: itemDoh, ips: afterIps });
        appliedCount++;
      } catch (e) {
        const msg = String(e?.message || e);
        errors.push({ key: item.key, message: msg });
        results.push({ key: item.key, status: "error", message: msg });
      }
      continue;
    }

    results.push({ key: item.key, status: "skipped", summary: "未识别的资源类型" });
    skipped.push({ key: item.key, reason: "unknown_kind" });
  }

  const durationMs = Math.max(0, Date.now() - started);
  const blockedCount = skipped.filter((s) => s && s.reason === "blocked").length;
  let status = "synced";
  if (errors.length && appliedCount === 0) status = "error";
  else if (errors.length) status = "partial";
  else if (waiting) status = "waiting";
  else if (conflicts.length) status = "conflict";
  else if (blockedCount > 0) status = "blocked";
  else if (plan.count === 0) status = "synced";
  else if (appliedCount === 0 && skipped.length > 0) status = "conflict";

  const runId = `run_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  ledger.lastRun = { id: runId, trigger, status, finishedAt: iso };
  saveLedger(ledger);

  const message = status === "synced"
    ? (appliedCount ? `同步完成（${appliedCount} 项变更）` : "已一致，无需变更")
    : status === "waiting"
      ? "已写入验证记录，等待 Cloudflare 证书 active"
      : status === "blocked"
        ? (skipped.find((s) => s && s.reason === "blocked")?.message || "部分资源被阻塞，已跳过写入")
        : status === "conflict"
          ? `有 ${conflicts.length || skipped.length} 项冲突需要确认接管`
          : errors[0]?.message || "同步存在错误";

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

// ---------- 对账 / 预览 / 手动应用 ----------

function resolveAccountInputs(cfg, opts = {}) {
  const cfAccount = opts.cfAccount !== undefined ? opts.cfAccount : accounts.getConnectedAccountRaw("cloudflare");
  const dnsAccount = opts.dnsAccount !== undefined ? opts.dnsAccount : resolveDnsAccountRaw(cfg, cfAccount);
  return { cfAccount, dnsAccount };
}

function markAuthExpired(remote) {
  try {
    if (remote?.authExpired?.cloudflare) {
      const cf = accounts.getCloudflareAccountRaw();
      if (cf) accounts.updateAccountStatus(cf.id, "expired", { error: "Cloudflare 登录已失效" });
    }
    if (remote?.authExpired?.dns) {
      const dns = accounts.getDnsAccountRaw();
      if (dns) accounts.updateAccountStatus(dns.id, "expired", { error: "ClouDNS 登录已失效" });
    }
  } catch {}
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
    : (dnsAccount?.credentials ? createProviderApi("clouddns", dnsAccount.credentials, { fetchImpl: opts.fetchImpl }) : null));
  if (!cfApi) return { ok: false, status: "unlinked", error: "Cloudflare 账号缺少凭据" };
  if (!dnsApi && (sc.scopes.syncPreferredIps || sc.scopes.saasPreferred)) {
    return { ok: false, status: "unlinked", error: "尚未登录 DNS 账号" };
  }

  const desired = buildDesiredState(cfg, { dnsProvider });
  const remote = await fetchRemoteState({ cfg, cfAccount, dnsAccount, cfApi, dnsApi, fetchImpl: opts.fetchImpl });
  if (!remote.ok) {
    markAuthExpired(remote);
    runtime.lastStatus = "auth_expired";
    runtime.lastError = remote.errors?.[0]?.message || "账号登录已失效";
    return { ok: false, status: "auth_expired", error: runtime.lastError, remote };
  }
  const ledger = loadLedger();
  const plan = buildPlan({ desired, remote, ledger, cfg, now: opts.now || Date.now() });
  return { ok: true, cfg, cfAccount, dnsAccount, dnsProvider, cfApi, dnsApi, desired, remote, ledger, plan };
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
  });
  runtime.lastRun = result.runId;
  runtime.lastStatus = result.status;
  runtime.lastSyncAt = new Date().toISOString();
  runtime.lastDurationMs = result.durationMs;
  runtime.lastError = result.errors?.[0]?.message || null;
  runtime.nextCheckAt = new Date(Date.now() + (prep.cfg.syncConfig?.intervalSec || 300) * 1000).toISOString();
  return { ...result, plan: sanitizePlan(prep.plan), overview: getSyncOverview() };
}

export async function reconcileNow(opts = {}) {
  const prep = await prepareReconcile(opts);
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
    runtime.nextCheckAt = new Date(Date.now() + (prep.cfg.syncConfig?.intervalSec || 300) * 1000).toISOString();
    return {
      ok: true,
      status: runtime.lastStatus,
      plan: sanitizePlan(prep.plan),
      applied: [],
      skipped: [],
      errors: [],
      conflicts: prep.plan.conflictCount ? prep.plan.items.filter((i) => i.action === "conflict").map((i) => i.key) : [],
      waiting: false,
      message: prep.plan.count === 0 ? "已一致" : `发现 ${prep.plan.count} 项待同步（仅提示模式）`,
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
    trigger: opts.trigger || "manual",
  });
  runtime.lastRun = result.runId;
  runtime.lastStatus = result.status;
  runtime.lastSyncAt = new Date().toISOString();
  runtime.lastDurationMs = result.durationMs;
  runtime.lastError = result.errors?.[0]?.message || null;
  runtime.nextCheckAt = new Date(Date.now() + (prep.cfg.syncConfig?.intervalSec || 300) * 1000).toISOString();
  return { ...result, plan: sanitizePlan(prep.plan), overview: getSyncOverview() };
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
  };
}

export function getSyncOverview() {
  let cfg;
  try { cfg = loadConfig(); } catch { cfg = { syncConfig: normalizeSyncConfig() }; }
  const sc = normalizeSyncConfig(cfg.syncConfig);
  const ledger = loadLedger();
  const history = loadHistory(10);
  const accountsPub = accounts.listAccountsPublic();
  const cfAcc = accounts.getCloudflareAccountRaw();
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
      sub = "连接 Cloudflare 与 ClouDNS 账号后，域名、隧道、优选入口与 DNS 解析自动填充；换电脑只需登录同一账号即可从账号现有资源自动填充。";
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
  } else if (runtime.lastStatus === "error" || runtime.lastStatus === "partial") {
    status = runtime.lastStatus === "partial" ? "drift" : "error";
    headline = runtime.lastStatus === "partial" ? "部分资源同步失败" : "同步失败";
    sub = runtime.lastError || "请查看同步历史与资源状态后重试。";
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
      group: res.provider === "cloudflare" ? "Cloudflare" : "ClouDNS",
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
    }));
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
      const intervalMs = Math.max(1000, Number(process.env.PORTAL_HUB_SYNC_INTERVAL_MS || (cfg.syncConfig.intervalSec || 300) * 1000));
      if (Date.now() - schedulerLastTickAt < intervalMs) return;
      schedulerLastTickAt = Date.now();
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
    } catch {}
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
