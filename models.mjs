// magpie-portal-hub — 模型扫描 + 白名单模块
//
// 两件事：
//   ① 扫描 Magpie 已启用的供应商模型，带上图1那种徽标元数据
//      （free=免费 / rate=倍率 / context=上下文 → "免费"、"0.5×"、"1M"）
//      数据源：.cache/magpie/providers-state.json 里供应商的 chosen 模型条目
//      （/v1/models 只有路由组，没有这些徽标，故不靠它拿元数据）
//   ② 维护模型白名单：用户在面板勾选哪些模型可走本隧道；反代层强制校验
//
// 白名单持久化到 .cache/magpie/portal-hub-config.json（绝不放插件目录）

import { existsSync, mkdirSync, writeFileSync, readFileSync, renameSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { isIP } from "node:net";
import { join } from "node:path";
import os from "node:os";

const HOME = process.env.USERPROFILE || os.homedir();
const MAGPIE_CACHE = join(HOME, ".cache", "magpie");
const PROVIDERS_STATE = join(MAGPIE_CACHE, "providers-state.json");
const PROVIDERS_CONFIG = join(HOME, ".config", "magpie", "providers.json");
const CONFIG_FILE = join(MAGPIE_CACHE, "portal-hub-config.json");
const GATEWAY = `http://127.0.0.1:${Number(process.env.PORTAL_HUB_GATEWAY_PORT || 3425)}`;

export function log(msg) {
  try { console.log(`[portal-hub] ${new Date().toISOString()} ${msg}`); } catch {}
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

function writeJsonAtomic(path, obj) {
  mkdirSync(MAGPIE_CACHE, { recursive: true });
  const tmp = path + ".tmp";
  writeFileSync(tmp, JSON.stringify(obj, null, 2));
  renameSync(tmp, path);
}

// ---------- 配置（白名单 + 永久域名） ----------

// 边缘 IP 优选配置归一化（cloudflared → Cloudflare 边缘 7844 端口）
// protocol: auto | http2 | quic；ipVersion: auto | 4 | 6；region1Ip/region2Ip: 合法 IP 或空
export function normalizeEdgeConfig(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const protocol = ["auto", "http2", "quic"].includes(String(r.protocol || "").toLowerCase())
    ? String(r.protocol).toLowerCase()
    : "auto";
  const ver = String(r.ipVersion !== undefined ? r.ipVersion : (r["edge-ip-version"] !== undefined ? r["edge-ip-version"] : "auto")).trim();
  const ipVersion = ["auto", "4", "6"].includes(ver) ? ver : "auto";
  const cleanIp = (v) => {
    const s = String(v || "").trim();
    if (!s) return "";
    return (isIP(s) === 4 || isIP(s) === 6) ? s : "";
  };
  const region1Ip = cleanIp(r.region1Ip);
  const region2Ip = cleanIp(r.region2Ip);
  return {
    enabled: !!(region1Ip || region2Ip || protocol !== "auto" || ipVersion !== "auto"),
    protocol,
    ipVersion,
    region1Ip,
    region2Ip,
  };
}

export function normalizeIngressRulesConfig(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const hostname = String(item.hostname || "").trim().toLowerCase();
    const service = String(item.service || "").trim();
    if (!hostname && !service) continue;
    const rule = { hostname, service };
    if (item.path && typeof item.path === "string" && item.path.trim()) rule.path = item.path.trim();
    if (item.note && typeof item.note === "string" && item.note.trim()) rule.note = item.note.trim().slice(0, 80);
    out.push(rule);
    if (out.length >= 50) break;
  }
  return out;
}

export function normalizePreferredIps(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const host = String(r.host || "").trim().toLowerCase().replace(/^https?:\/\//, "").split("/")[0];
  const ips = (Array.isArray(r.ips) ? r.ips : [])
    .map((x) => String(x || "").trim())
    .filter((x) => isIP(x) === 4)
    .filter((x, i, arr) => arr.indexOf(x) === i)
    .slice(0, 10);
  const baselineMs = Number.isFinite(Number(r.baselineMs)) && Number(r.baselineMs) > 0 ? Math.round(Number(r.baselineMs)) : 0;
  const alerts = Array.isArray(r.alerts)
    ? r.alerts.filter((a) => a && typeof a === "object").map((a) => ({
      level: a.level === "danger" ? "danger" : "warn",
      code: String(a.code || "preferred_ip_alert"),
      ip: a.ip ? String(a.ip) : null,
      ms: Number.isFinite(Number(a.ms)) ? Number(a.ms) : null,
      message: String(a.message || "").slice(0, 240),
    })).slice(0, 10)
    : [];
  return {
    host,
    ips,
    baselineMs,
    updatedAt: typeof r.updatedAt === "string" ? r.updatedAt : null,
    lastCheckAt: typeof r.lastCheckAt === "string" ? r.lastCheckAt : null,
    lastCheckOk: typeof r.lastCheckOk === "boolean" ? r.lastCheckOk : null,
    alerts,
  };
}

// 账号与自动同步配置归一化（v3.2.0）：不含凭据；账号凭据独立保存在 portal-hub-accounts.json
export function normalizeSyncConfig(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const b = r.bindings && typeof r.bindings === "object" ? r.bindings : {};
  const sc = r.scopes && typeof r.scopes === "object" ? r.scopes : {};
  const af = r.autofill && typeof r.autofill === "object" ? r.autofill : {};
  const str = (v) => String(v == null ? "" : v).trim();
  const lower = (v) => str(v).toLowerCase();
  const intervalSec = Number.isFinite(Number(r.intervalSec))
    ? Math.min(3600, Math.max(60, Math.round(Number(r.intervalSec))))
    : 300;
  const hhmm = (v, fallback) => {
    const m = String(v == null ? "" : v).trim().match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
    if (!m) return fallback;
    return `${String(Number(m[1])).padStart(2, "0")}:${m[2]}`;
  };
  const win = r.window && typeof r.window === "object" ? r.window : {};
  const writeGapMs = Number.isFinite(Number(r.writeGapMs))
    ? Math.min(5000, Math.max(0, Math.round(Number(r.writeGapMs))))
    : 60;
  return {
    enabled: r.enabled !== false,
    mode: r.mode === "notify" ? "notify" : "auto",
    intervalSec,
    autoRefreshPreferred: r.autoRefreshPreferred === true,
    window: {
      enabled: win.enabled === true,
      start: hhmm(win.start, "00:00"),
      end: hhmm(win.end, "23:59"),
    },
    writeGapMs,
    autofill: {
      autoFillOnLogin: af.autoFillOnLogin !== false,
      adoptMatching: af.adoptMatching !== false,
    },
    bindings: {
      cloudflareAccountId: str(b.cloudflareAccountId),
      zoneId: str(b.zoneId),
      zoneName: lower(b.zoneName),
      primaryHost: lower(b.primaryHost),
      tunnelId: str(b.tunnelId),
      tunnelName: str(b.tunnelName),
      fallbackOrigin: lower(b.fallbackOrigin),
      dnsAccountId: str(b.dnsAccountId),
      dnsProvider: str(b.dnsProvider),
      dnsZone: lower(b.dnsZone),
      preferredHost: lower(b.preferredHost),
    },
    scopes: {
      primaryDns: sc.primaryDns !== false,
      ingressDns: sc.ingressDns !== false,
      saasPreferred: sc.saasPreferred !== false,
      syncPreferredIps: sc.syncPreferredIps !== false,
    },
  };
}

export function loadConfig() {
  const c = readJson(CONFIG_FILE) || {};
  const aliases = {};
  if (c.modelAliases && typeof c.modelAliases === "object" && !Array.isArray(c.modelAliases)) {
    for (const [k, v] of Object.entries(c.modelAliases)) {
      if (typeof k === "string" && k.trim() && typeof v === "string" && v.trim()) {
        aliases[k.trim()] = v.trim();
      }
    }
  }
  return {
    allowedModels: Array.isArray(c.allowedModels) ? c.allowedModels : [],
    permanentDomain: typeof c.permanentDomain === "string" ? c.permanentDomain : "",
    // 是否只允许白名单模型（false = 放行全部，方便初次使用）
    enforceWhitelist: c.enforceWhitelist !== false,
    // 隧道模式：auto = 永久域名或 cloudflared；gradio = 实验性的 Gradio 临时隧道
    tunnelMode: c.tunnelMode === "gradio" ? "gradio" : "auto",
    // 是否自动维护本机 cloudflared 服务（默认开启）
    serviceAutoMaintain: c.serviceAutoMaintain !== false,
    // 用户期望的服务状态：手动停止后为 "stopped"，其余为 "running"
    serviceDesired: c.serviceDesired === "stopped" ? "stopped" : "running",
    // 模型别名映射：客户端请求名 → 实际网关模型 ID
    modelAliases: aliases,
    // 局域网经反代共享（可选，默认关闭）
    lanProxy: c.lanProxy === true,
    // 访问控制：来源 IP/CIDR 白名单（空 = 不限制）与 CORS 开关（默认关闭）
    ipAllowlist: Array.isArray(c.ipAllowlist)
      ? c.ipAllowlist.map((x) => String(x || "").trim()).filter(Boolean)
      : [],
    corsEnabled: c.corsEnabled === true,
    // 防休眠保活：运行期间阻止系统熄屏 / 进入 Modern Standby（默认关闭）
    keepAwake: c.keepAwake === true,
    // 边缘 IP 优选（hosts 固定 region1/region2 + cloudflared 协议/IP 版本）
    edgeConfig: normalizeEdgeConfig(c.edgeConfig),
    // 多入口 ingress 额外规则（主域名之外的备用域名 / 本地端口分流）
    ingressRules: normalizeIngressRulesConfig(c.ingressRules),
    // 客户端入口侧优选 IP 与漂移巡检状态
    preferredIps: normalizePreferredIps(c.preferredIps),
    // 账号与自动同步配置（绑定关系 / 同步规则 / 自动填充规则；不含凭据）
    syncConfig: normalizeSyncConfig(c.syncConfig),
  };
}

export function saveConfig(cfg) {
  writeJsonAtomic(CONFIG_FILE, cfg);
}

// ---------- 模型元数据抽取 ----------

// 上下文长度 → 短标签（1048576 → "1M"，200000 → "200K"）
export function ctxLabel(n) {
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n >= 1_000_000) return `${Math.round(n / 1_000_000)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}K`;
  return String(n);
}

// 倍率 → 短标签（0.5 → "0.5×"，1 → "1×"）
function rateLabel(r) {
  if (!Number.isFinite(r)) return "";
  return `${r}×`;
}

// 归一化路由组 ID：auto/qwen3-v4.1-flash ↔ auto-qwen3-v4-1-flash
function normalizeGroupKey(id) {
  return String(id || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function isRouteGroupId(id) {
  return /^(auto|group)\//i.test(String(id || ""));
}

function memberSignature(members) {
  if (!Array.isArray(members) || !members.length) return "";
  return members.map(String).sort().join("|");
}

function buildGroupConfigIndex(pj) {
  const byId = new Map();
  const byMembers = new Map();
  const groups = Array.isArray(pj?.groups) ? pj.groups : [];
  for (const g of groups) {
    if (!g || typeof g !== "object" || !g.id) continue;
    const key = normalizeGroupKey(g.id);
    if (key) byId.set(key, g);
    const sig = memberSignature(g.members);
    if (sig) byMembers.set(sig, g);
  }
  return { byId, byMembers };
}

function findGroupConfig(index, groupId, members) {
  if (!index) return null;
  const byId = index.byId.get(normalizeGroupKey(groupId));
  if (byId) return byId;
  const sig = memberSignature(members);
  return sig ? index.byMembers.get(sig) || null : null;
}

function isFreeEntry(m) {
  if (!m || typeof m !== "object") return false;
  if (m.free === true) return true;
  return m.rate !== null && m.rate !== undefined && Number(m.rate) === 0;
}

function isZeroPrice(v) {
  if (v === 0) return true;
  if (typeof v === "string" && v.trim() !== "") return Number(v) === 0;
  return false;
}

function gatewayModelIsFree(m) {
  if (!m || typeof m !== "object") return false;
  if (m.free === true) return true;
  if (m.rate !== null && m.rate !== undefined && Number(m.rate) === 0) return true;
  const p = m.pricing;
  if (p && typeof p === "object") {
    const promptZero = p.prompt !== undefined && isZeroPrice(p.prompt);
    const completionZero = p.completion !== undefined && isZeroPrice(p.completion);
    if (promptZero && completionZero) return true;
  }
  return false;
}

function groupConfigIsFree(g) {
  if (!g || typeof g !== "object") return false;
  if (String(g.routing || "").toLowerCase() === "free") return true;
  if (g.free === true) return true;
  return g.rate !== null && g.rate !== undefined && Number(g.rate) === 0;
}

function allMembersFree(members, freeMap) {
  if (!Array.isArray(members) || !members.length) return false;
  return members.every((id) => freeMap.get(String(id)) === true);
}

function buildProviderFreeMap(provs) {
  const map = new Map();
  if (!Array.isArray(provs)) return map;
  for (const p of provs) {
    if (!p || p.off === true) continue;
    const models = p.models;
    if (!models || typeof models !== "object") continue;
    for (const [mid, m] of Object.entries(models)) {
      if (!m || typeof m !== "object" || m.on === false) continue;
      const rawId = m.id || mid;
      const id = String(rawId).includes("/") ? String(rawId) : `${p.id}/${rawId}`;
      map.set(id, isFreeEntry(m));
    }
  }
  return map;
}

function collectLocalGroups(ps, pj) {
  const byKey = new Map();
  const add = (g) => {
    if (!g || typeof g !== "object" || !g.id) return;
    if (g.hidden === true || g.off === true) return;
    const key = normalizeGroupKey(g.id);
    if (!key || byKey.has(key)) return;
    byKey.set(key, g);
  };
  const stateGroups = ps?.providers?.gateway?.groups;
  if (Array.isArray(stateGroups)) for (const g of stateGroups) add(g);
  const configGroups = Array.isArray(pj?.groups) ? pj.groups : [];
  for (const g of configGroups) {
    if (!g || g.hidden === true) continue;
    if (!Array.isArray(g.members) || !g.members.length) continue;
    add(g);
  }
  return Array.from(byKey.values());
}

function resolveGroupFree(cfgGroup, members, providerFree) {
  if (groupConfigIsFree(cfgGroup)) return true;
  return allMembersFree(members, providerFree);
}

function buildRouteGroupBadges(free, context) {
  const b = [];
  if (free) b.push("免费");
  const c = ctxLabel(context);
  if (c) b.push(c);
  return b;
}

// 从 providers-state.json 抽出所有可用模型 + 徽标元数据。
// 供应商模型条目关键字段（已实测确认）：
//   id, name, free(bool), rate(float 倍率), context(int 上下文), output, on(bool 是否启用)
// 路由组模型（auto/xxx、group/xxx）优先从 /v1/models 获取，并用本地
// providers-state / providers.json 兜底，避免网关暂时不可用时把路由组误判为失效。
export async function scanModels() {
  const out = [];
  const seen = new Set();
  const seenGroups = new Set();

  const ps = readJson(PROVIDERS_STATE);
  const pj = readJson(PROVIDERS_CONFIG);
  const groupConfig = buildGroupConfigIndex(pj);
  const providerFree = new Map();

  // ① 供应商模型（带 free/rate/context 徽标）
  // 结构（实测）：provider.models 可能是数组或对象，条目含
  //   id, name, free, rate, context, output, on；provider.chosen = [选中的 modelId]
  const providers = ps?.providers?.providers;
  if (Array.isArray(providers)) {
    for (const p of providers) {
      const pid = p?.id;
      const modelsMap = p?.models;
      const chosen = p?.chosen;
      if (!pid || !modelsMap || typeof modelsMap !== "object") continue;
      if (p.off === true) continue; // 供应商已关闭
      // 只列供应商已启用（on!==false）的模型；若 chosen 非空则只列选中的
      const chosenSet = Array.isArray(chosen) && chosen.length ? new Set(chosen.map(String)) : null;
      for (const [mid, m] of Object.entries(modelsMap)) {
        if (!m || typeof m !== "object") continue;
        if (m.on === false) continue; // 未启用
        const rawId = m.id || mid;
        // 网关要求 provider/model 形式调用，白名单存这个规范形式
        const id = String(rawId).includes("/") ? String(rawId) : `${pid}/${rawId}`;
        providerFree.set(id, isFreeEntry(m));
        if (chosenSet && !chosenSet.has(String(mid)) && !chosenSet.has(String(m.id))) continue;
        if (seen.has(id)) continue;
        seen.add(id);
        out.push({
          id,
          name: m.name || rawId,
          provider: pid,
          providerName: p.name || pid,
          free: isFreeEntry(m),
          rate: Number.isFinite(m.rate) ? m.rate : null,
          context: Number.isFinite(m.context) ? m.context : null,
          enabled: true,
          badges: buildBadges(m),
        });
      }
    }
  }

  // ② 路由组模型（/v1/models 优先，本地 groups 兜底）
  const localGroups = collectLocalGroups(ps, pj);
  const localGroupByKey = new Map();
  for (const g of localGroups) localGroupByKey.set(normalizeGroupKey(g.id), g);

  const gw = await fetchGatewayModels();
  for (const m of gw) {
    if (!m || typeof m.id !== "string") continue;
    const id = m.id;
    const key = normalizeGroupKey(id);
    const localGroup = localGroupByKey.get(key) || null;
    const isGroup = isRouteGroupId(id) || !!localGroup || /routing group/i.test(String(m.magpie_label || ""));
    if (!isGroup) continue;
    if (seen.has(id) || seenGroups.has(key)) continue;
    seen.add(id);
    seenGroups.add(key);
    const cfgGroup = findGroupConfig(groupConfig, id, localGroup?.members || m.members);
    const members = Array.isArray(localGroup?.members)
      ? localGroup.members
      : (Array.isArray(cfgGroup?.members) ? cfgGroup.members : []);
    const free = gatewayModelIsFree(m) || resolveGroupFree(cfgGroup, members, providerFree);
    const context = Number.isFinite(m.context_length)
      ? m.context_length
      : (Number.isFinite(localGroup?.context)
        ? localGroup.context
        : (Number.isFinite(cfgGroup?.context) ? cfgGroup.context : null));
    out.push({
      id,
      name: m.display_name || m.name || localGroup?.name || cfgGroup?.name || id,
      provider: m.owned_by || "gateway",
      providerName: "路由组",
      free,
      rate: null,
      context,
      enabled: true,
      badges: buildRouteGroupBadges(free, context),
    });
  }

  for (const g of localGroups) {
    const id = String(g.id);
    const key = normalizeGroupKey(id);
    if (seen.has(id) || seenGroups.has(key)) continue;
    seen.add(id);
    seenGroups.add(key);
    const cfgGroup = findGroupConfig(groupConfig, id, g.members);
    const members = Array.isArray(g.members)
      ? g.members
      : (Array.isArray(cfgGroup?.members) ? cfgGroup.members : []);
    const free = groupConfigIsFree(g) || resolveGroupFree(cfgGroup, members, providerFree);
    const context = Number.isFinite(g.context)
      ? g.context
      : (Number.isFinite(cfgGroup?.context) ? cfgGroup.context : null);
    out.push({
      id,
      name: g.name || cfgGroup?.name || id,
      provider: "gateway",
      providerName: "路由组",
      free,
      rate: null,
      context,
      enabled: true,
      badges: buildRouteGroupBadges(free, context),
    });
  }

  return out;
}

function buildBadges(m) {
  const b = [];
  if (isFreeEntry(m)) b.push("免费");
  if (Number.isFinite(m.rate) && m.rate !== 1 && m.rate !== 0) b.push(rateLabel(m.rate));
  const c = ctxLabel(m.context);
  if (c) b.push(c);
  return b;
}

function fetchGatewayModels() {
  return new Promise((resolve) => {
    const req = httpRequest(`${GATEWAY}/v1/models`, { method: "GET", timeout: 5000 }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => {
        try {
          const j = JSON.parse(body);
          resolve(Array.isArray(j?.data) ? j.data : []);
        } catch { resolve([]); }
      });
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve([]));
    req.end();
  });
}

// 去掉 provider/ 前缀后的裸模型 ID
export function bareModelId(id) {
  return String(id || "").replace(/^[^/]+\//, "");
}

// 找出白名单中已不存在于当前模型列表的失效条目
// 带 provider 前缀的条目必须精确命中；裸 ID 条目可命中任意供应商的同名模型
export function findStaleModels(allowed, models) {
  if (!Array.isArray(allowed) || !allowed.length) return [];
  if (!Array.isArray(models) || !models.length) return [];
  const exact = new Set();
  const bare = new Set();
  for (const m of models) {
    const id = typeof m === "string" ? m : m?.id;
    if (!id) continue;
    const s = String(id);
    exact.add(s);
    bare.add(bareModelId(s));
  }
  return allowed.filter((raw) => {
    const a = String(raw || "");
    if (!a) return true;
    if (a.includes("/")) return !exact.has(a);
    return !exact.has(a) && !bare.has(a);
  });
}

// 从配置白名单中移除失效模型；models 为空时不清理（避免网关暂时不可用时误清）
export function pruneAllowedModels(models) {
  const cfg = loadConfig();
  const stale = findStaleModels(cfg.allowedModels, models);
  if (stale.length) {
    const staleSet = new Set(stale);
    cfg.allowedModels = cfg.allowedModels.filter((a) => !staleSet.has(a));
    saveConfig(cfg);
  }
  return { removed: stale, allowed: cfg.allowedModels };
}

// 将客户端请求的模型名按别名映射为实际网关模型 ID
export function resolveModelAlias(modelId, cfg = loadConfig()) {
  if (!modelId || typeof modelId !== "string") return modelId;
  const map = cfg.modelAliases || {};
  return Object.prototype.hasOwnProperty.call(map, modelId) ? map[modelId] : modelId;
}

// 过滤 /v1/models 响应：只返回当前允许访问的模型，并补充可用的别名条目
export function filterGatewayModels(payload, cfg = loadConfig(), keyInfo = null) {
  if (!payload || typeof payload !== "object") return payload;
  const data = Array.isArray(payload.data) ? payload.data : [];
  const filtered = data.filter((m) => m && typeof m.id === "string" && isModelAllowedForKey(m.id, keyInfo, cfg));
  const seen = new Set(filtered.map((m) => m.id));
  for (const [alias, target] of Object.entries(cfg.modelAliases || {})) {
    if (!alias || seen.has(alias)) continue;
    if (!isModelAllowedForKey(target, keyInfo, cfg)) continue;
    filtered.push({ id: alias, object: "model", created: 0, owned_by: "portal-hub-alias" });
    seen.add(alias);
  }
  return { ...payload, data: filtered };
}

// ---------- 白名单校验（反代调用） ----------

// Magpie 原生开关（plugin options）的取值来源。index.mjs 在 init 时注入
// input.magpie 的 option()/options()，这里每次校验时实时读取（开关改动无需重启）。
let magpieOptions = null;
export function setOptionsSource(m) {
  magpieOptions = m && typeof m.option === "function" ? m : null;
}

function optionOn(key) {
  try { return magpieOptions ? !!magpieOptions.option("portal-hub", key) : false; }
  catch { return false; }
}

// 单条白名单匹配：带 provider 前缀的条目只匹配同供应商；裸 ID 条目兼容任意供应商
function modelIdMatchesAllowed(requestId, entry) {
  const req = String(requestId || "");
  const a = String(entry || "");
  if (!req || !a) return false;
  if (a.includes("/")) {
    if (req.includes("/")) return a === req;
    return bareModelId(a) === req;
  }
  return bareModelId(req) === a;
}

// 判断某模型是否放行。网关可能用 `provider/model` 或裸 id，白名单也可能存任一形式。
// 带 provider 前缀的条目精确匹配同供应商；裸 ID 条目兼容任意供应商。
// 原生开关（Magpie 供应商卡片 → Plugin options）优先于白名单做进一步收窄：
//   only_free   只允许免费模型（providers-state 里 free:true / 路由组 routing:free）
//   only_groups 只允许路由组（auto/、group/ 前缀）
export function isModelAllowedForKey(modelId, keyInfo, cfg = loadConfig()) {
  if (!isModelAllowed(modelId, cfg)) return false;
  const list = Array.isArray(keyInfo?.allowedModels) ? keyInfo.allowedModels : [];
  if (!list.length) return true;
  return list.some((a) => modelIdMatchesAllowed(modelId, a));
}

export function isModelAllowed(modelId, cfg = loadConfig()) {
  if (!cfg.enforceWhitelist) {
    // 即使不强制白名单，原生开关仍然生效（用户明确在 Magpie 里开了限制）
    if (!optionOn("only_free") && !optionOn("only_groups")) return true;
  }
  if (!modelId) return false;

  if (cfg.allowedModels.length > 0) {
    let listed = false;
    for (const a of cfg.allowedModels) {
      if (modelIdMatchesAllowed(modelId, a)) { listed = true; break; }
    }
    if (!listed) return false;
  }
  if (optionOn("only_free") && !isFreeModel(modelId)) return false;
  if (optionOn("only_groups") && !/^(auto|group)\//.test(modelId)) return false;
  return true;
}

// 查某模型是否免费（供应商模型读 providers-state 的 free/rate；路由组读 providers.json 的 routing）
function isFreeModel(modelId) {
  const id = String(modelId || "");
  if (!id) return false;
  try {
    const ps = readJson(PROVIDERS_STATE);
    const provs = ps?.providers?.providers;
    const pj = readJson(PROVIDERS_CONFIG);
    const key = normalizeGroupKey(id);
    const cfgGroups = Array.isArray(pj?.groups) ? pj.groups : [];
    const cfgGroup = cfgGroups.find((g) => g && normalizeGroupKey(g.id) === key) || null;
    const stateGroups = Array.isArray(ps?.providers?.gateway?.groups) ? ps.providers.gateway.groups : [];
    const stateGroup = stateGroups.find((g) => g && normalizeGroupKey(g.id) === key) || null;
    if (isRouteGroupId(id) || cfgGroup || stateGroup) {
      if (groupConfigIsFree(cfgGroup) || groupConfigIsFree(stateGroup)) return true;
      const members = Array.isArray(stateGroup?.members)
        ? stateGroup.members
        : (Array.isArray(cfgGroup?.members) ? cfgGroup.members : []);
      return allMembersFree(members, buildProviderFreeMap(provs));
    }
    if (!Array.isArray(provs)) return false;
    const slash = id.indexOf("/");
    if (slash > 0) {
      const pid = id.slice(0, slash);
      const bare = id.slice(slash + 1);
      const p = provs.find((x) => x && String(x.id) === pid);
      if (!p) return false;
      const models = p.models;
      if (!models || typeof models !== "object") return false;
      for (const [mid, m] of Object.entries(models)) {
        if (!m || typeof m !== "object" || m.on === false) continue;
        const midStr = String(m.id || mid);
        if (midStr === bare || String(mid) === bare || midStr === id) return isFreeEntry(m);
      }
      return false;
    }
    for (const p of provs) {
      if (!p || p.off === true) continue;
      const models = p.models;
      if (!models || typeof models !== "object") continue;
      for (const [mid, m] of Object.entries(models)) {
        if (!m || typeof m !== "object" || m.on === false) continue;
        const midStr = String(m.id || mid);
        if (midStr === id || String(mid) === id) {
          if (isFreeEntry(m)) return true;
        }
      }
    }
  } catch {}
  return false;
}
