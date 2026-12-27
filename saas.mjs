// magpie-portal-hub — 国内优选全链路编排（Cloudflare for SaaS + ClouDNS + 拓扑文档生成）
//
// 解决手动配置 Cloudflare for SaaS 优选入口时的典型痛点：
//   · CF 发现自定义主机名已用 A 记录指向 CF IP 时拒绝 TXT 验证 → 需先临时 CNAME，证书 active 后再切回 A 记录
//   · ClouDNS 免费版 zone 根域不支持 CNAME → 自动建议 api.<zone> 子域名
//   · Worker 自定义域名 AAAA 占位 100:: 不能作为 SaaS Fallback Origin（会 522）
//   · 外部 DNS（如 DNSPod）NS 委派需要 ClouDNS 实际分配的 NS 列表
//   · 敏感凭据（CF Token / ClouDNS 密码）独立保存，绝不进入快照或配置导出

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import os from "node:os";
import { loadConfig, saveConfig, normalizeSaasConfig } from "./models.mjs";
import { PROXY_PORT } from "./tunnel.mjs";

const HOME = process.env.USERPROFILE || os.homedir();
const MAGPIE_CACHE = join(HOME, ".cache", "magpie");
const SECRETS_FILE = process.env.PORTAL_HUB_SAAS_SECRETS || join(MAGPIE_CACHE, "portal-hub-saas-secrets.json");

const CF_API_BASE = "https://api.cloudflare.com/client/v4";
const CLOUDNS_API_BASE = "https://api.cloudns.net";

// ---------- 敏感凭据存储（独立文件，不写入 config.json / 快照 / 导出） ----------

export function loadSaasSecrets() {
  try {
    const j = JSON.parse(readFileSync(SECRETS_FILE, "utf8"));
    return j && typeof j === "object" ? j : {};
  } catch {
    return {};
  }
}

export function saveSaasSecrets(patch = {}) {
  const cur = loadSaasSecrets();
  for (const k of ["cfToken", "clouddnsAuthId", "clouddnsAuthPassword", "clouddnsSubAuthId", "clouddnsSubAuthPassword"]) {
    if (patch[k] === null) delete cur[k];
    else if (typeof patch[k] === "string") cur[k] = patch[k].trim();
  }
  try {
    mkdirSync(MAGPIE_CACHE, { recursive: true });
    const tmp = SECRETS_FILE + ".tmp";
    writeFileSync(tmp, JSON.stringify(cur, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, SECRETS_FILE);
  } catch {}
  return getSaasConfigOverview();
}

export function getSaasConfigOverview() {
  const cfg = loadConfig();
  const sec = loadSaasSecrets();
  return {
    config: normalizeSaasConfig(cfg.saasConfig),
    secretsConfigured: {
      cfToken: !!sec.cfToken,
      clouddns: !!(sec.clouddnsAuthId && sec.clouddnsAuthPassword) || !!(sec.clouddnsSubAuthId && sec.clouddnsSubAuthPassword),
    },
    lastOrchestration: cfg.saasConfig?.lastOrchestration || null,
  };
}

export function saveSaasConfigPatch(patch = {}, secretPatch = null) {
  const cfg = loadConfig();
  cfg.saasConfig = normalizeSaasConfig({ ...(cfg.saasConfig || {}), ...(patch || {}) });
  saveConfig(cfg);
  if (secretPatch && typeof secretPatch === "object") {
    saveSaasSecrets(secretPatch);
  }
  return getSaasConfigOverview();
}

// ---------- 通用 HTTP JSON 请求 ----------

async function apiJson(urlStr, opts = {}, fetchImpl = null) {
  const f = typeof fetchImpl === "function" ? fetchImpl : globalThis.fetch;
  if (typeof f !== "function") return { ok: false, error: "当前环境不支持 fetch" };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs || 15000);
  try {
    const res = await f(urlStr, {
      method: opts.method || "GET",
      headers: { accept: "application/json", ...(opts.headers || {}) },
      body: opts.body !== undefined ? (typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body)) : undefined,
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    return { ok: res.ok, status: res.status, json, text };
  } catch (e) {
    return { ok: false, status: 0, error: String(e?.message || e) };
  } finally {
    clearTimeout(timer);
  }
}

// ---------- Cloudflare API 客户端 ----------

export function interpretCfError(code, message = "") {
  const c = Number(code) || 0;
  if (c === 1456 || c === 1404) {
    return {
      code: c,
      message: "当前 Cloudflare zone 尚未启用 Cloudflare for SaaS（自定义主机名）。",
      advice: "请到 Cloudflare Dashboard → 对应域名 zone → SSL/TLS → Custom Hostnames 点击「Enable Cloudflare for SaaS」（免费版 100 个主机名，无需绑卡），启用后重试。",
    };
  }
  if (c === 10000 || c === 9109 || c === 1000) {
    return {
      code: c,
      message: "Cloudflare API Token 权限不足或无效。",
      advice: "需要权限：Zone:Read、DNS:Edit、SSL and Certificates:Edit，且关闭 Client IP Filtering。",
    };
  }
  if (c === 1406 || /does not CNAME to this zone/i.test(message)) {
    return {
      code: c,
      message: "自定义主机名已使用 A 记录指向 Cloudflare 优选 IP，CF 拒绝 TXT 验证。",
      advice: "需先临时改为 CNAME 指向 Fallback Origin 完成验证与签发证书，状态变为 active 后再切回 A 记录。",
    };
  }
  return { code: c, message: message || "Cloudflare API 请求失败", advice: "" };
}

export function createCfApi(token, opts = {}) {
  const fetchImpl = opts.fetchImpl || null;
  const base = opts.baseUrl || CF_API_BASE;
  const authHeaders = () => ({ authorization: `Bearer ${token}` });

  async function req(method, path, body) {
    const r = await apiJson(`${base}${path}`, { method, headers: authHeaders(), body, timeoutMs: opts.timeoutMs }, fetchImpl);
    if (r.error) return { ok: false, status: 0, error: r.error };
    const j = r.json || {};
    if (!r.ok || j.success === false) {
      const err = Array.isArray(j.errors) && j.errors[0] ? j.errors[0] : null;
      const info = interpretCfError(err?.code || r.status, err?.message || r.text || "");
      return { ok: false, status: r.status, code: info.code, error: info.message, advice: info.advice, raw: j };
    }
    return { ok: true, status: r.status, result: j.result, resultInfo: j.result_info || null };
  }

  return {
    verifyToken: () => req("GET", "/user/tokens/verify"),
    listZones: (name = "") => req("GET", `/zones${name ? `?name=${encodeURIComponent(name)}` : ""}`),
    listDnsRecords: (zoneId) => req("GET", `/zones/${zoneId}/dns_records?per_page=100`),
    getFallbackOrigin: (zoneId) => req("GET", `/zones/${zoneId}/custom_hostnames/fallback_origin`),
    setFallbackOrigin: (zoneId, origin) => req("PUT", `/zones/${zoneId}/custom_hostnames/fallback_origin`, { origin }),
    listCustomHostnames: (zoneId) => req("GET", `/zones/${zoneId}/custom_hostnames`),
    createCustomHostname: (zoneId, hostname) => req("POST", `/zones/${zoneId}/custom_hostnames`, {
      hostname,
      ssl: { method: "txt", type: "dv" },
    }),
    getCustomHostname: (zoneId, id) => req("GET", `/zones/${zoneId}/custom_hostnames/${id}`),
    deleteCustomHostname: (zoneId, id) => req("DELETE", `/zones/${zoneId}/custom_hostnames/${id}`),
  };
}

// ---------- ClouDNS API 客户端 ----------

export function createCloudDnsApi(creds = {}, opts = {}) {
  const fetchImpl = opts.fetchImpl || null;
  const base = opts.baseUrl || CLOUDNS_API_BASE;
  const auth = creds.subAuthId && creds.subAuthPassword
    ? { "sub-auth-id": creds.subAuthId, "sub-auth-password": creds.subAuthPassword }
    : { "auth-id": creds.authId || "", "auth-password": creds.authPassword || "" };

  async function call(method, path, params = {}) {
    const qs = new URLSearchParams({ ...auth, ...params });
    const sep = path.includes("?") ? "&" : "?";
    const r = await apiJson(`${base}${path}${sep}${qs.toString()}`, { method, timeoutMs: opts.timeoutMs }, fetchImpl);
    if (r.error) return { ok: false, error: r.error };
    const j = r.json;
    if (!r.ok || (j && j.status && String(j.status).toLowerCase() === "failed")) {
      return { ok: false, status: r.status, error: j?.statusDescription || r.text || "ClouDNS API 失败", raw: j };
    }
    return { ok: true, result: j };
  }

  return {
    listZones: () => call("GET", "/dns/list-zones.json", { page: "1", rows_per_page: "100" }),
    createZone: (zone, zoneType = "master") => call("GET", "/dns/create-zone.json", { domain: zone, zone_type: zoneType }),
    getZoneNs: (zone) => call("GET", "/dns/records.json", { domain_name: zone, host: "", type: "NS" }),
    listRecords: (zone) => call("GET", "/dns/records.json", { domain_name: zone }),
    addRecord: (zone, rec) => call("GET", "/dns/add-record.json", {
      domain_name: zone,
      "record-type": rec.type,
      host: rec.host || "@",
      "record-value": rec.value,
      ttl: String(rec.ttl || 300),
    }),
    deleteRecord: (zone, recordId) => call("GET", "/dns/delete-record.json", { "domain-name": zone, "record-id": String(recordId) }),
  };
}

// ClouDNS 免费版不支持在 zone 根域建 CNAME，自动建议子域名 api.<zone>
export function suggestNonRootHostname(hostname, clouddnsZone) {
  const h = String(hostname || "").trim().toLowerCase();
  const z = String(clouddnsZone || "").trim().toLowerCase();
  if (!h || !z) return { hostname: h, adjusted: false, reason: "" };
  if (h === z) {
    return {
      hostname: `api.${z}`,
      adjusted: true,
      reason: `ClouDNS 免费版不允许在 zone 根域 ${z} 上创建 CNAME，已自动调整为子域名 api.${z}`,
    };
  }
  return { hostname: h, adjusted: false, reason: "" };
}

// 校验 Fallback Origin（拦截 100:: 等 Worker 占位地址）
export function validateFallbackOrigin(origin) {
  const s = String(origin || "").trim().toLowerCase().replace(/^https?:\/\//, "").split("/")[0];
  if (!s) return { ok: false, error: "Fallback Origin 不能为空" };
  if (s.includes("::") || s === "100::") {
    return {
      ok: false,
      error: "Fallback Origin 不能使用 Worker 自定义域名的占位 AAAA（100::），会返回 522。请改为隧道入口域名（如 gw.example.com）。",
    };
  }
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(s)) {
    return { ok: false, error: "Fallback Origin 域名格式无效" };
  }
  return { ok: true, hostname: s };
}

// 外部 DNS（如 DNSPod）NS 委派记录清单
export function buildDelegationInstructions(clouddnsZone, nsList = []) {
  const z = String(clouddnsZone || "").trim().toLowerCase();
  if (!z) return { zone: "", records: [], note: "未配置 ClouDNS 子域 zone" };
  const sub = z.includes(".") ? z.split(".")[0] : z;
  const records = (Array.isArray(nsList) && nsList.length ? nsList : ["ns71.cloudns.net", "ns72.cloudns.com", "ns73.cloudns.net", "ns74.cloudns.uk"])
    .map((ns) => ({ host: sub, type: "NS", value: ns }));
  return {
    zone: z,
    parentHint: z.split(".").slice(1).join("."),
    records,
    note: `在上级 DNS（如 DNSPod/腾讯云）为 ${z.split(".").slice(1).join(".")} 添加以下 NS 委派记录（不影响其他子域）：`,
  };
}

function extractVerificationValues(hostnameObj) {
  const txts = [];
  const ownership = hostnameObj?.ownership_verification;
  if (ownership?.name && ownership?.value) {
    txts.push({ name: ownership.name, type: "TXT", value: ownership.value });
  }
  const sslRecs = Array.isArray(hostnameObj?.ssl?.validation_records) ? hostnameObj.ssl.validation_records : [];
  for (const r of sslRecs) {
    if (r?.txt_name && r?.txt_value) {
      txts.push({ name: r.txt_name, type: "TXT", value: r.txt_value });
    }
  }
  return txts;
}

// 生成配置计划（不发起网络请求）
export function planSaasSetup(input = {}) {
  const cfZone = String(input.cfZone || "").trim().toLowerCase();
  const fallbackOriginRaw = String(input.fallbackOrigin || "").trim().toLowerCase();
  const clouddnsZone = String(input.clouddnsZone || "").trim().toLowerCase();
  const rawHostname = String(input.customHostname || (clouddnsZone ? `api.${clouddnsZone}` : "")).trim().toLowerCase();
  const preferredIps = (Array.isArray(input.preferredIps) ? input.preferredIps : [])
    .map((x) => String(x || "").trim())
    .filter((x) => /^(\d{1,3}\.){3}\d{1,3}$/.test(x))
    .slice(0, 5);

  const warnings = [];
  const fo = validateFallbackOrigin(fallbackOriginRaw);
  if (!fo.ok) warnings.push({ level: "danger", code: "invalid_fallback_origin", message: fo.error });

  const sug = suggestNonRootHostname(rawHostname, clouddnsZone);
  if (sug.adjusted) warnings.push({ level: "warn", code: "root_cname_adjusted", message: sug.reason });

  if (!cfZone) warnings.push({ level: "danger", code: "missing_cf_zone", message: "缺少 Cloudflare 托管 zone（如 example.com）" });
  if (!fo.ok) warnings.push({ level: "danger", code: "missing_fallback_origin", message: "缺少有效的 Fallback Origin（隧道入口域名）" });
  if (!sug.hostname) warnings.push({ level: "danger", code: "missing_custom_hostname", message: "缺少 SaaS 自定义主机名" });

  return {
    ok: warnings.every((w) => w.level !== "danger"),
    cfZone,
    fallbackOrigin: fo.ok ? fo.hostname : fallbackOriginRaw,
    clouddnsZone,
    customHostname: sug.hostname,
    hostnameAdjusted: sug.adjusted,
    preferredIps,
    warnings,
  };
}

// 两阶段编排：CF SaaS 配置 → ClouDNS 临时 CNAME + TXT 验证 → 轮询证书 active → 切回优选 IP A 记录
export async function orchestrateSaasSetup(input = {}, opts = {}) {
  const plan = planSaasSetup(input);
  const steps = [];
  const logStep = (step, ok, detail) => steps.push({ step, ok: !!ok, detail: String(detail || "") });
  if (!plan.ok) {
    return { ok: false, status: "invalid_plan", error: plan.warnings.map((w) => w.message).join("；"), plan, steps };
  }

  const sec = loadSaasSecrets();
  const cfToken = input.cfToken || sec.cfToken || "";
  const cfApi = opts.cfApi || (cfToken ? createCfApi(cfToken, { fetchImpl: opts.fetchImpl }) : null);
  if (!cfApi) {
    return { ok: false, status: "missing_cf_token", error: "缺少 Cloudflare API Token", plan, steps };
  }

  const clouddnsCreds = {
    authId: input.clouddnsAuthId || sec.clouddnsAuthId || "",
    authPassword: input.clouddnsAuthPassword || sec.clouddnsAuthPassword || "",
    subAuthId: input.clouddnsSubAuthId || sec.clouddnsSubAuthId || "",
    subAuthPassword: input.clouddnsSubAuthPassword || sec.clouddnsSubAuthPassword || "",
  };
  const clouddnsApi = opts.clouddnsApi || ((clouddnsCreds.authId && clouddnsCreds.authPassword) || (clouddnsCreds.subAuthId && clouddnsCreds.subAuthPassword)
    ? createCloudDnsApi(clouddnsCreds, { fetchImpl: opts.fetchImpl })
    : null);

  // 1. 校验 CF Token 与 Zone
  let zoneId = input.zoneId || "";
  if (!zoneId) {
    const vr = await cfApi.verifyToken();
    if (!vr.ok) {
      logStep("verify_cf_token", false, vr.error || "Token 校验失败");
      return { ok: false, status: "cf_auth_failed", error: vr.error, advice: vr.advice, plan, steps };
    }
    logStep("verify_cf_token", true, "Token 有效");
    const zr = await cfApi.listZones(plan.cfZone);
    if (!zr.ok || !Array.isArray(zr.result) || !zr.result[0]) {
      logStep("find_zone", false, zr.error || `未找到 zone ${plan.cfZone}`);
      return { ok: false, status: "zone_not_found", error: zr.error || `未找到 zone ${plan.cfZone}`, plan, steps };
    }
    zoneId = zr.result[0].id;
    logStep("find_zone", true, `zone ${plan.cfZone} (${zoneId})`);
  }

  // 2. 设置 Fallback Origin（拦截 100::）
  const foRes = await cfApi.setFallbackOrigin(zoneId, plan.fallbackOrigin);
  if (!foRes.ok) {
    logStep("set_fallback_origin", false, foRes.error);
    return { ok: false, status: "fallback_origin_failed", error: foRes.error, advice: foRes.advice, plan, steps };
  }
  logStep("set_fallback_origin", true, `Fallback Origin = ${plan.fallbackOrigin}`);

  // 3. 创建或查找自定义主机名
  let hostObj = null;
  const listRes = await cfApi.listCustomHostnames(zoneId);
  if (listRes.ok && Array.isArray(listRes.result)) {
    hostObj = listRes.result.find((h) => String(h?.hostname || "").toLowerCase() === plan.customHostname) || null;
  }
  if (!hostObj) {
    const cr = await cfApi.createCustomHostname(zoneId, plan.customHostname);
    if (!cr.ok) {
      logStep("create_custom_hostname", false, cr.error);
      return { ok: false, status: "custom_hostname_failed", error: cr.error, advice: cr.advice, plan, steps };
    }
    hostObj = cr.result;
    logStep("create_custom_hostname", true, `已创建 ${plan.customHostname} (id=${hostObj?.id || "?"})`);
  } else {
    logStep("create_custom_hostname", true, `已存在 ${plan.customHostname} (id=${hostObj?.id || "?"})`);
  }

  const verificationTxts = extractVerificationValues(hostObj);
  let clouddnsRecords = [];

  // 4. ClouDNS：写入验证 TXT + 临时 CNAME（指向 fallbackOrigin）
  if (clouddnsApi && plan.clouddnsZone) {
    const relHost = plan.customHostname.endsWith("." + plan.clouddnsZone)
      ? (plan.customHostname.slice(0, -(plan.clouddnsZone.length + 1)) || "@")
      : "@";
    for (const txt of verificationTxts) {
      // TXT name 可能是完整域名（_cf-custom-hostname.api.cf.example.com）或相对名
      const hostPart = txt.name.toLowerCase().endsWith("." + plan.clouddnsZone)
        ? txt.name.slice(0, -(plan.clouddnsZone.length + 1))
        : txt.name;
      const add = await clouddnsApi.addRecord(plan.clouddnsZone, { type: "TXT", host: hostPart, value: txt.value, ttl: 300 });
      clouddnsRecords.push({ zone: plan.clouddnsZone, type: "TXT", host: hostPart, value: txt.value, ok: add.ok, error: add.ok ? null : add.error });
    }
    const cnameRes = await clouddnsApi.addRecord(plan.clouddnsZone, { type: "CNAME", host: relHost, value: plan.fallbackOrigin, ttl: 300 });
    clouddnsRecords.push({ zone: plan.clouddnsZone, type: "CNAME", host: relHost, value: plan.fallbackOrigin, ok: cnameRes.ok, error: cnameRes.ok ? null : cnameRes.error });
    logStep("clouddns_temp_records", cnameRes.ok, `已写入 ${verificationTxts.length} 条 TXT 与临时 CNAME ${relHost} → ${plan.fallbackOrigin}`);
  } else {
    logStep("clouddns_temp_records", true, "未提供 ClouDNS 凭据，已跳过写入（返回验证 TXT 清单供手动添加）");
  }

  // 5. 轮询 CF Custom Hostname 状态直到 active（可注入 poll 配置用于测试）
  const maxPolls = Math.max(1, Number(opts.pollAttempts) || 1);
  const pollIntervalMs = Math.max(0, Number(opts.pollIntervalMs) || 0);
  const sleep = typeof opts.sleep === "function"
    ? opts.sleep
    : (ms) => new Promise((r) => setTimeout(r, ms));
  let active = !!(hostObj.status === "active" && hostObj.ssl?.status === "active");
  for (let i = 0; i < maxPolls && !active; i++) {
    if (pollIntervalMs > 0) await sleep(pollIntervalMs);
    const gr = await cfApi.getCustomHostname(zoneId, hostObj.id);
    if (gr.ok && gr.result) {
      hostObj = gr.result;
      active = !!(hostObj.status === "active" && hostObj.ssl?.status === "active");
    }
  }
  logStep("poll_ssl_active", active, active ? "自定义主机名与 SSL 证书已 active" : `当前状态 status=${hostObj?.status || "pending"} / ssl=${hostObj?.ssl?.status || "pending"}`);

  // 6. 证书 active 后，切回优选 IP A 记录
  let switchedToPreferred = false;
  const targetIps = plan.preferredIps.length ? plan.preferredIps : (Array.isArray(input.preferredIps) ? input.preferredIps : []);
  if (active && clouddnsApi && plan.clouddnsZone && targetIps.length) {
    const syncRes = await syncPreferredIpsToCloudDns({
      clouddnsApi,
      zone: plan.clouddnsZone,
      host: plan.customHostname,
      ips: targetIps,
    });
    switchedToPreferred = syncRes.ok;
    logStep("switch_to_preferred_a", syncRes.ok, syncRes.note || syncRes.error || "切换 A 记录完成");
  } else if (active) {
    logStep("switch_to_preferred_a", false, "尚未提供优选 IP 或 ClouDNS 凭据，待补充后执行切换");
  }

  // 7. 生成 ingress 规则与 NS 委派说明
  const ingressRule = { hostname: plan.customHostname, service: `http://127.0.0.1:${PROXY_PORT}` };
  let nsList = [];
  if (clouddnsApi && plan.clouddnsZone) {
    const nsRes = await clouddnsApi.getZoneNs(plan.clouddnsZone);
    if (nsRes.ok && nsRes.result && typeof nsRes.result === "object") {
      nsList = Object.values(nsRes.result).map((r) => r?.value).filter(Boolean);
    }
  }
  const delegation = plan.clouddnsZone ? buildDelegationInstructions(plan.clouddnsZone, nsList) : null;

  const status = active ? (switchedToPreferred ? "completed" : "ssl_active_awaiting_a_switch") : "pending_verification";
  const result = {
    ok: status === "completed" || status === "ssl_active_awaiting_a_switch",
    status,
    plan,
    zoneId,
    customHostname: plan.customHostname,
    fallbackOrigin: plan.fallbackOrigin,
    clouddnsZone: plan.clouddnsZone,
    verificationTxts,
    clouddnsRecords,
    ingressRule,
    delegation,
    preferredIps: targetIps,
    steps,
    at: new Date().toISOString(),
  };

  // 记录上次编排结果（不含任何密钥）
  try {
    const cfg = loadConfig();
    cfg.saasConfig = normalizeSaasConfig({
      ...(cfg.saasConfig || {}),
      cfZone: plan.cfZone,
      fallbackOrigin: plan.fallbackOrigin,
      customHostname: plan.customHostname,
      clouddnsZone: plan.clouddnsZone,
      preferredIps: targetIps,
      lastOrchestration: {
        status: result.status,
        ok: result.ok,
        at: result.at,
        customHostname: result.customHostname,
        fallbackOrigin: result.fallbackOrigin,
        clouddnsZone: result.clouddnsZone,
      },
    });
    saveConfig(cfg);
  } catch {}
  return result;
}

// 同步最新优选 IP 到 ClouDNS（删除该主机名下旧 A 记录，写入新 A 记录）
export async function syncPreferredIpsToCloudDns({ clouddnsApi, zone, host, ips = [] }) {
  const z = String(zone || "").trim().toLowerCase();
  const h = String(host || "").trim().toLowerCase();
  const cleanIps = (Array.isArray(ips) ? ips : [])
    .map((x) => String(x || "").trim())
    .filter((x) => /^(\d{1,3}\.){3}\d{1,3}$/.test(x))
    .slice(0, 5);
  if (!clouddnsApi || !z || !h || !cleanIps.length) {
    return { ok: false, error: "缺少 ClouDNS 客户端、zone、host 或有效 IP" };
  }
  const relHost = h.endsWith("." + z) ? h.slice(0, -(z.length + 1)) : "@";
  const listRes = await clouddnsApi.listRecords(z);
  const records = listRes.ok && listRes.result && typeof listRes.result === "object" ? Object.values(listRes.result) : [];
  const removed = [];
  for (const rec of records) {
    if (!rec || !rec.id) continue;
    const recHost = String(rec.host || "").toLowerCase();
    const isTargetHost = recHost === relHost || recHost === "@" && relHost === "@";
    if (!isTargetHost) continue;
    if (String(rec.type || "").toUpperCase() === "A" || String(rec.type || "").toUpperCase() === "CNAME") {
      await clouddnsApi.deleteRecord(z, rec.id);
      removed.push(rec.id);
    }
  }
  const added = [];
  for (const ip of cleanIps) {
    const add = await clouddnsApi.addRecord(z, { type: "A", host: relHost, value: ip, ttl: 300 });
    if (add.ok) added.push(ip);
  }
  return {
    ok: added.length > 0,
    zone: z,
    host: h,
    relHost,
    removedCount: removed.length,
    added,
    note: added.length
      ? `已将 ${h} 的 A 记录更新为 ${added.join(", ")}（移除旧记录 ${removed.length} 条）`
      : "未能写入任何 A 记录",
  };
}

// ---------- 接入拓扑与排障文档生成（HTML / Markdown） ----------

function escHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function generateTopologyDoc(input = {}) {
  const format = String(input.format || "html").toLowerCase() === "md" ? "md" : "html";
  const cfg = input.config || loadConfig();
  const ingress = Array.isArray(input.ingress) ? input.ingress : (cfg.ingressRules || []);
  const pref = input.preferredIps || cfg.preferredIps || {};
  const saas = input.saasConfig || cfg.saasConfig || {};
  const proxyPort = Number(input.proxyPort) || PROXY_PORT;
  const gatewayPort = Number(input.gatewayPort) || 3425;
  const primaryDomain = String(cfg.permanentDomain || "").replace(/^https?:\/\//, "").replace(/\/+$/, "");
  const customHostname = saas.customHostname || pref.host || "";
  const preferredIps = Array.isArray(pref.ips) && pref.ips.length ? pref.ips : (Array.isArray(saas.preferredIps) ? saas.preferredIps : []);
  const clouddnsZone = saas.clouddnsZone || "";
  const fallbackOrigin = saas.fallbackOrigin || primaryDomain;
  const cfZone = saas.cfZone || "";

  const entries = [];
  if (customHostname) entries.push({ name: "优选加速入口（ClouDNS 优选 IP → CF SaaS → 隧道）", url: `https://${customHostname}/v1`, auth: "Portal Hub ph- 密钥", note: preferredIps.length ? `优选 IP：${preferredIps.join(", ")}` : "尚未配置优选 IP" });
  if (primaryDomain) entries.push({ name: "隧道直连入口（备用 / 内部）", url: `https://${primaryDomain}/v1`, auth: "Portal Hub ph- 密钥", note: "Cloudflare Tunnel 直接回源" });
  entries.push({ name: "本机反代入口", url: `http://127.0.0.1:${proxyPort}/v1`, auth: "Portal Hub ph- 密钥", note: "cloudflared 回源目标" });
  entries.push({ name: "LAN 反代入口（若开启）", url: "http://<本机局域网IP>:3487/v1", auth: "Portal Hub ph- 密钥", note: "lanProxy=true 时监听" });

  const chain = [
    `客户端（LoopForge / Codex / Claude Code）`,
    `DNS：${clouddnsZone || cfZone || "外部 DNS"}${preferredIps.length ? `（A 记录 → 优选 IP ${preferredIps.slice(0, 3).join(" / ")}）` : ""}`,
    `Cloudflare 边缘${customHostname ? `（SaaS Custom Hostname：${customHostname}）` : ""}`,
    `Fallback Origin：${fallbackOrigin || "gw.example.com"}`,
    `Cloudflare Tunnel（cloudflared 服务）`,
    `Portal Hub 反代 127.0.0.1:${proxyPort}（ph- 密钥 + 模型白名单 + 日志）`,
    `Magpie 网关 127.0.0.1:${gatewayPort}`,
  ];

  const troubleshoot = [
    ["401 无效或缺失的 Portal Hub 密钥", "API Key 未使用 ph- 固定密钥（误用了 Gateway key 或 Worker token）", "在 Portal Hub 密钥页重新查看/签发 ph- 密钥"],
    ["401 no API key was sent (Magpie 网关)", "反代转发未剥离 Cloudflare 请求头（cf-ray / cdn-loop / x-forwarded-host / via）或直连网关缺 Gateway key", "升级 Portal Hub 至 v1.1.0+ 或在 hosts 排除相关头"],
    ["530 / Error 1033", "cloudflared 服务未运行或命名隧道无连接", "在服务页启动/修复 cloudflared 服务，检查边缘 IP 优选"],
    ["522 回源超时", "SaaS Fallback Origin 指向 Worker 自定义域名（AAAA 100::）", "Fallback Origin 改为隧道入口域名（如 gw.example.com）"],
    ["1000 / 1014 DNS 错误", "域名未托管到 CF 或直接 CNAME 到非法目标", "使用 Cloudflare for SaaS Custom Hostname + ClouDNS 子域委派"],
    ["请求超时 / context deadline exceeded", "本机 HTTP_PROXY 劫持且 NO_PROXY 缺失，或 VPN 单向路由 / 服务器出网白名单拦截", "补齐 NO_PROXY，或在 Clash TUN 中将 cloudflared.exe 设为 DIRECT"],
  ];

  if (format === "md") {
    const lines = [
      "# Portal Hub 国内优选地址接入拓扑文档",
      "",
      "## 1. 整体链路",
      "",
      ...chain.map((c, i) => `${i + 1}. ${c}`),
      "",
      "## 2. 入口与鉴权",
      "",
      "| 入口 | Base URL | 鉴权方式 | 说明 |",
      "|---|---|---|---|",
      ...entries.map((e) => `| ${e.name} | \`${e.url}\` | ${e.auth} | ${e.note} |`),
      "",
      "## 3. 维护操作",
      "",
      "- 更新优选 IP：在 Portal Hub「客户端入口优选」重新扫描并保存，或同步写入 ClouDNS A 记录。",
      "- 修改多入口：在「多入口 Ingress 管理」维护 ingress 规则并保存同步。",
      "- 定期巡检：在「客户端入口优选」点击「巡检优选」确认延迟未劣化。",
      "",
      "## 4. 故障排查",
      "",
      "| 现象 | 常见原因 | 处理建议 |",
      "|---|---|---|",
      ...troubleshoot.map((t) => `| ${t[0]} | ${t[1]} | ${t[2]} |`),
      "",
    ];
    return { format: "md", title: "Portal Hub 国内优选地址接入拓扑文档", content: lines.join("\n") };
  }

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Portal Hub 国内优选地址接入拓扑文档</title>
<style>
:root{--bg:#f5f6f8;--card:#fff;--fg:#1b1b21;--muted:#646673;--line:#e4e6ec;--accent:#4f46e5;--ok:#15803d;--warn:#b45309;}
body{margin:0;padding:24px;background:var(--bg);color:var(--fg);font-family:-apple-system,"Segoe UI","Microsoft YaHei",system-ui,sans-serif;line-height:1.6;}
.wrap{max-width:980px;margin:0 auto;}
h1{font-size:24px;margin:0 0 6px;}h2{font-size:17px;margin:22px 0 10px;}
.sub{color:var(--muted);font-size:13px;margin-bottom:18px;}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px 18px;margin-bottom:14px;}
.flow{display:flex;flex-direction:column;gap:8px;}
.node{padding:10px 14px;border-radius:10px;background:#eef2ff;border:1px solid #c7d2fe;font-weight:600;}
.node.alt{background:#ecfdf5;border-color:#a7f3d0;}
.arrow{text-align:center;color:var(--accent);font-weight:700;}
table{width:100%;border-collapse:collapse;font-size:13px;}
th,td{border:1px solid var(--line);padding:8px 10px;text-align:left;vertical-align:top;}
th{background:#f8f9fb;}
code{font-family:ui-monospace,Consolas,monospace;background:#f1f2f6;padding:2px 6px;border-radius:6px;font-size:12px;}
.badge{display:inline-block;padding:2px 8px;border-radius:999px;font-size:12px;background:#eef2ff;color:var(--accent);margin-right:6px;}
</style>
</head>
<body><div class="wrap">
<h1>Portal Hub 国内优选地址接入拓扑文档</h1>
<p class="sub">生成时间：${escHtml(new Date().toISOString())} · 适用于 LoopForge / Codex / Claude Code 等 OpenAI 兼容客户端</p>

<div class="card">
  <h2>1. 整体链路</h2>
  <div class="flow">
    ${chain.map((c, i) => `${i > 0 ? '<div class="arrow">↓</div>' : ''}<div class="node${i === 0 || i === chain.length - 1 ? ' alt' : ''}">${escHtml(c)}</div>`).join("")}
  </div>
</div>

<div class="card">
  <h2>2. 入口与鉴权配置</h2>
  <table>
    <thead><tr><th>入口</th><th>Base URL</th><th>鉴权方式</th><th>说明</th></tr></thead>
    <tbody>
      ${entries.map((e) => `<tr><td>${escHtml(e.name)}</td><td><code>${escHtml(e.url)}</code></td><td>${escHtml(e.auth)}</td><td>${escHtml(e.note)}</td></tr>`).join("")}
    </tbody>
  </table>
  <p><span class="badge">安全提醒</span>所有入口均必须使用 Portal Hub 签发的 <code>ph-</code> 固定密钥；请勿将 ingress 指向本机网关端口 ${escHtml(gatewayPort)}。</p>
</div>

<div class="card">
  <h2>3. 当前 Ingress 规则</h2>
  <table>
    <thead><tr><th>Hostname</th><th>Service</th></tr></thead>
    <tbody>
      ${ingress.length
        ? ingress.map((r) => `<tr><td><code>${escHtml(r.hostname || "(catch-all)")}</code></td><td><code>${escHtml(r.service || "http_status:404")}</code></td></tr>`).join("")
        : `<tr><td colspan="2">主域名 ${escHtml(primaryDomain || "未配置")} → http://127.0.0.1:${escHtml(proxyPort)}</td></tr>`}
    </tbody>
  </table>
</div>

<div class="card">
  <h2>4. 故障排查速查表</h2>
  <table>
    <thead><tr><th>现象</th><th>常见原因</th><th>处理建议</th></tr></thead>
    <tbody>
      ${troubleshoot.map((t) => `<tr><td>${escHtml(t[0])}</td><td>${escHtml(t[1])}</td><td>${escHtml(t[2])}</td></tr>`).join("")}
    </tbody>
  </table>
</div>
</div></body></html>`;

  return { format: "html", title: "Portal Hub 国内优选地址接入拓扑文档", content: html };
}
