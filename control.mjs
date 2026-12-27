// magpie-portal-hub — 共享控制编排（浏览器面板与 Magpie 页面共用）
//
// 把「永久域名 / 隧道模式 / 立即探测」等跨模块操作集中在这里，
// 保证 panel.mjs 的 HTTP API 与 page.mjs 的 Magpie 请求处理行为一致。

import { loadConfig, saveConfig, normalizeEdgeConfig, normalizeIngressRulesConfig } from "./models.mjs";
import { tunnelState, saveTunnelState, stopTunnel, startTunnel, rawProbe, log, PROXY_PORT } from "./tunnel.mjs";
import { stopGradioTunnel, startGradioTunnel, startGradioProbe, gradioStatus } from "./gradio.mjs";
import { tryStartServiceNoElevate, tryStopServiceNoElevate, serviceStatus, readUserTunnelConfig, repairService, controlService } from "./cfservice.mjs";
import { patchUserTunnelConfig, applyHostsBlock, getHostsPath } from "./edge.mjs";
import { listKeys, getKeySecret } from "./keys.mjs";
import { buildEffectiveIngressRules, applyIngressToConfigFile, checkIngressSecurity, normalizeHostname, parseServiceEndpoint, getIngressOverview } from "./ingress.mjs";
import { runNetworkDiagnose } from "./diagnose.mjs";
import { getProxyStatus } from "./proxy.mjs";
import { recentCalls } from "./requests.mjs";
import { getLanStatus } from "./lan.mjs";
import { runClientEdgeScan, savePreferredIpsConfig, checkPreferredIps, benchmarkEntries, getPreferredIpsConfig } from "./client-edge.mjs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { lookup } from "node:dns/promises";
import * as accounts from "./accounts.mjs";
import { createProviderApi } from "./providers/registry.mjs";
import {
  discoverAndSuggestNow as syncDiscoverAndSuggestNow,
  applyAutoFillNow as syncApplyAutoFillNow,
  previewSyncNow as syncPreviewNow,
  applySyncPlanNow as syncApplyPlanNow,
  reconcileNow as syncReconcileNow,
  rollbackSyncRun as syncRollbackRun,
  runSyncNow as syncRunNow,
  saveSyncConfigPatch as syncSaveConfigPatch,
  getSyncOverview as syncGetOverview,
  getSyncRuntime as syncGetRuntime,
  loadHistory as syncLoadHistory,
  releaseResource as syncReleaseResource,
  setResourcePolicy as syncSetResourcePolicy,
  planAccountCleanup as syncPlanAccountCleanup,
  cleanupAccountResources as syncCleanupAccountResources,
  notifyDesiredChanged as syncNotifyDesiredChanged,
  startSyncScheduler as syncStartScheduler,
  stopSyncScheduler as syncStopScheduler,
  resetSyncRuntime as syncResetRuntime,
  setSyncNotifier as syncSetNotifier,
  getNotificationsState as syncGetNotificationsState,
  markNotificationsRead as syncMarkNotificationsRead,
} from "./sync.mjs";
import { generateTopologyDoc } from "./topology.mjs";

export async function probeTunnelNow() {
  const cfg = loadConfig();
  const url = cfg.tunnelMode === "gradio" ? gradioStatus().url : tunnelState.url;
  const target = url ? `${url}/portal-hub/health` : null;
  const r = target ? await rawProbe(target) : { alive: false, reason: "无地址" };
  if (cfg.tunnelMode !== "gradio") {
    tunnelState.lastProbe = Date.now();
    tunnelState.lastProbeOk = r.alive;
    saveTunnelState();
  }
  return { alive: !!r.alive, reason: r.reason || "", url: url || null, mode: cfg.tunnelMode };
}

export async function clearPermanentDomain() {
  const cfg = loadConfig();
  cfg.permanentDomain = "";
  cfg.tunnelMode = "auto";
  cfg.serviceDesired = "stopped";
  saveConfig(cfg);
  stopGradioTunnel();
  await tryStopServiceNoElevate().catch(() => {});
  tunnelState.permanent = null;
  tunnelState.url = null;
  tunnelState.alive = false;
  saveTunnelState();
  startTunnel(null);
  try { syncNotifyDesiredChanged("permanent-domain"); } catch {}
  return { permanentDomain: "", note: "已切回临时隧道", service: serviceStatus() };
}

export async function applyPermanentDomain(domainRaw) {
  const domain = String(domainRaw || "").trim().replace(/\/+$/, "");
  if (!domain) return clearPermanentDomain();

  const cfg = loadConfig();
  cfg.permanentDomain = domain;
  cfg.tunnelMode = "auto";
  cfg.serviceDesired = "running";
  saveConfig(cfg);
  stopGradioTunnel();
  try { syncNotifyDesiredChanged("permanent-domain"); } catch {}

  await stopTunnel();
  tunnelState.permanent = domain;
  tunnelState.url = domain;
  tunnelState.alive = false;
  saveTunnelState();

  const svcRes = await tryStartServiceNoElevate().catch(() => ({ ok: false, error: "服务状态检查失败" }));
  let note = "永久域名已保存";
  if (svcRes.ok) note = "永久域名已激活，cloudflared 服务运行中";
  else if (svcRes.needsElevation) note = "永久域名已保存；cloudflared 服务未运行，请在下方点击“启动”并确认管理员授权";
  else if (/未安装|未找到/.test(svcRes.error || "")) note = "永久域名已保存；未检测到 cloudflared 服务，请点击“修复服务”";
  else note = `永久域名已保存（${svcRes.error || "服务未启动"}）`;

  rawProbe(`${domain}/portal-hub/health`).then((r) => {
    try {
      tunnelState.lastProbe = Date.now();
      tunnelState.lastProbeOk = r.alive;
      tunnelState.alive = r.alive;
      saveTunnelState();
    } catch {}
  }).catch(() => {});

  return { permanentDomain: domain, note, service: serviceStatus() };
}

export async function enableGradioMode() {
  const cfg = loadConfig();
  cfg.tunnelMode = "gradio";
  saveConfig(cfg);
  try { await stopTunnel(); } catch (e) { try { log(`切换 Gradio 停止临时隧道失败: ${e?.message}`); } catch {} }
  stopGradioTunnel();
  startGradioTunnel(null);
  startGradioProbe();
  return { mode: "gradio", gradio: gradioStatus() };
}

export async function enableAutoMode() {
  const cfg = loadConfig();
  cfg.tunnelMode = "auto";
  saveConfig(cfg);
  stopGradioTunnel();
  tunnelState.permanent = cfg.permanentDomain || null;
  startTunnel(null);
  return { mode: "auto" };
}

// ---------- 边缘 IP 优选（测速结果由 edge.mjs 提供；这里负责保存 + 生效） ----------

// 保存边缘优选配置：更新 ~/.cloudflared/config.yml（protocol / edge-ip-version）、
// 写入 hosts 托管块，并重启 cloudflared 服务。
// Windows 下通过 repairService() 提权同步到 SYSTEM 配置目录、写 hosts 并重启服务。
export async function applyEdgeConfig(patch = {}) {
  const cfg = loadConfig();
  const edgeConfig = normalizeEdgeConfig({ ...cfg.edgeConfig, ...(patch || {}) });
  cfg.edgeConfig = edgeConfig;
  saveConfig(cfg);

  const cfgPatch = patchUserTunnelConfig(edgeConfig);

  if (process.platform !== "win32") {
    const hostsRes = applyHostsBlock(getHostsPath(), edgeConfig);
    const svcRes = await controlService("restart", { elevate: true }).catch(() => ({ ok: false, error: "重启服务失败" }));
    const parts = [edgeConfig.enabled ? "边缘优选已保存" : "已清除边缘优选"];
    if (!cfgPatch.ok) parts.push(`config.yml 未更新（${cfgPatch.error}）`);
    if (!hostsRes.ok) parts.push(`hosts 未更新（${hostsRes.error}）`);
    if (!svcRes.ok) parts.push(`服务重启失败（${svcRes.error || "未知"}）`);
    return { ok: true, edgeConfig, note: parts.join("；"), service: serviceStatus() };
  }

  const svcRes = await repairService().catch((e) => ({ ok: false, error: String(e?.message || e) }));
  let note;
  if (svcRes.ok) {
    note = edgeConfig.enabled
      ? "边缘优选已应用，cloudflared 服务已重启"
      : "已清除边缘优选，cloudflared 服务已重启";
  } else if (svcRes.canceled) {
    note = "已取消管理员授权，配置已保存但尚未生效";
  } else {
    note = `配置已保存，但应用失败：${svcRes.error || "请点击“修复服务”重试"}`;
  }
  return {
    ok: !!svcRes.ok,
    canceled: !!svcRes.canceled,
    edgeConfig,
    note,
    service: serviceStatus(),
    error: svcRes.ok ? undefined : (svcRes.error || undefined),
  };
}

// 保存并应用多入口 ingress 规则：更新 ~/.cloudflared/config.yml，并尝试同步/重启 cloudflared 服务
export async function applyIngressRules(extraRules = []) {
  const cfg = loadConfig();
  cfg.ingressRules = normalizeIngressRulesConfig(extraRules);
  saveConfig(cfg);
  try { syncNotifyDesiredChanged("ingress"); } catch {}

  const effective = buildEffectiveIngressRules({
    permanentDomain: cfg.permanentDomain || tunnelState.permanent || "",
    extraRules: cfg.ingressRules,
    proxyPort: PROXY_PORT,
  });
  const patchRes = applyIngressToConfigFile(effective);
  const security = checkIngressSecurity({
    ingress: effective,
    proxyPort: PROXY_PORT,
    gatewayPort: Number(process.env.PORTAL_HUB_GATEWAY_PORT || 3425),
    permanentDomain: cfg.permanentDomain || tunnelState.permanent || "",
    keys: listKeys(),
  });

  if (process.platform !== "win32") {
    const svcRes = await controlService("restart", { elevate: true }).catch(() => ({ ok: false, error: "重启服务失败" }));
    const parts = ["多入口 ingress 已保存"];
    if (!patchRes.ok) parts.push(`config.yml 未更新（${patchRes.error}）`);
    if (!svcRes.ok) parts.push(`服务重启失败（${svcRes.error || "未知"}）`);
    return { ok: true, ingressRules: cfg.ingressRules, effectiveIngress: effective, security, note: parts.join("；"), service: serviceStatus() };
  }

  const svcRes = await repairService().catch((e) => ({ ok: false, error: String(e?.message || e) }));
  let note;
  if (!patchRes.ok) note = `配置已保存，但 config.yml 更新失败：${patchRes.error}`;
  else if (svcRes.ok) note = `多入口 ingress 已应用（${effective.length} 条规则），cloudflared 服务已同步并重启`;
  else if (svcRes.canceled) note = "已取消管理员授权，配置已保存但尚未同步到服务";
  else note = `配置已保存，但同步服务失败：${svcRes.error || "请点击“修复服务”重试"}`;
  return {
    ok: !!svcRes.ok && patchRes.ok,
    canceled: !!svcRes.canceled,
    ingressRules: cfg.ingressRules,
    effectiveIngress: effective,
    security,
    note,
    service: serviceStatus(),
    error: patchRes.ok ? (svcRes.ok ? undefined : (svcRes.error || undefined)) : patchRes.error,
  };
}

// 综合网络与安全诊断
export function runNetworkDiagnoseNow() {
  const cfg = loadConfig();
  const tc = readUserTunnelConfig();
  const keys = listKeys();
  const svc = serviceStatus();
  const proxyStatus = getProxyStatus();
  let recent = [];
  try { recent = recentCalls(200, 512 * 1024).filter((r) => (Number(r.status) || 0) >= 400).slice(0, 50); } catch {}
  const diag = runNetworkDiagnose({
    env: process.env,
    permanentDomain: cfg.permanentDomain || tunnelState.permanent || "",
    ingress: tc.ingress || [],
    proxyPort: PROXY_PORT,
    gatewayPort: Number(process.env.PORTAL_HUB_GATEWAY_PORT || 3425),
    keys,
    proxyStatus,
    service: svc,
    recentRequests: recent,
  });
  // 合并优选 IP 漂移告警
  const prefAlerts = Array.isArray(cfg.preferredIps?.alerts) ? cfg.preferredIps.alerts : [];
  if (prefAlerts.length) {
    diag.warnings = [...(diag.warnings || []), ...prefAlerts];
    diag.ok = diag.warnings.every((w) => w.level !== "danger");
    diag.summary = `发现 ${diag.warnings.length} 项诊断提示：${diag.warnings.map((w) => w.message).join("；")}`;
  }
  return diag;
}

// ---------- 客户端入口优选与多入口对比测速（v2.3.0） ----------

export async function runClientEdgeScanNow(opts = {}) {
  return runClientEdgeScan(opts);
}

export function savePreferredIpsNow(opts = {}) {
  const pref = savePreferredIpsConfig(opts);
  try { syncNotifyDesiredChanged("preferred-ips"); } catch {}
  return { ok: true, preferredIps: pref, note: `已保存优选 IP（${pref.host || "未填域名"}：${pref.ips.length} 个）` };
}

export async function checkPreferredIpsNow(opts = {}) {
  const r = await checkPreferredIps(opts);
  if (!r.ok && r.error) return r;
  return {
    ...r,
    note: r.ok
      ? `优选 IP 巡检通过（${r.okCount}/${r.ips.length} 可用）`
      : `优选 IP 发现 ${r.alerts.length} 项告警：${r.alerts.map((a) => a.message).join("；")}`,
  };
}

// 自动收集当前可对比的入口（主域名、额外 ingress 域名、优选入口、LAN 反代、本地反代）
export function collectBenchmarkEntries(extra = []) {
  const cfg = loadConfig();
  const entries = [];
  const push = (id, label, url, pinIp) => {
    if (!url) return;
    const clean = String(url).replace(/\/+$/, "");
    if (entries.some((e) => e.id === id || (e.url === clean && !pinIp && !e.pinIp))) return;
    entries.push({ id, label, url: clean, ...(pinIp ? { pinIp } : {}) });
  };
  if (cfg.permanentDomain) push("primary", "主域名", cfg.permanentDomain);
  for (const r of cfg.ingressRules || []) {
    if (r.hostname && !r.hostname.includes("*") && /^https?:\/\//i.test(r.service || "")) {
      // 仅把指向本反代端口的额外域名纳入对比
      try {
        const u = new URL(r.service);
        if (Number(u.port) === PROXY_PORT) push(`ingress:${r.hostname}`, `入口 ${r.hostname}`, `https://${r.hostname}`);
      } catch {}
    }
  }
  const pref = getPreferredIpsConfig();
  if (pref.host && pref.ips && pref.ips.length) {
    push("preferred", `优选入口 ${pref.host}`, `https://${pref.host}`, pref.ips[0]);
  }
  const lan = getLanStatus();
  if (lan && lan.lanProxyEnabled && lan.lanProxyUrl) {
    push("lan", "LAN 反代", lan.lanProxyUrl.replace(/\/v1$/, ""));
  }
  push("local", "本地反代", `http://127.0.0.1:${PROXY_PORT}`);
  for (const item of Array.isArray(extra) ? extra : []) {
    if (item && item.url) entries.push(item);
  }
  return entries;
}

export async function benchmarkEntriesNow(opts = {}) {
  const entries = Array.isArray(opts.entries) && opts.entries.length
    ? opts.entries
    : collectBenchmarkEntries();
  return benchmarkEntries(entries, { rounds: opts.rounds, timeoutMs: opts.timeoutMs, probe: opts.probe });
}

// ---------- 端到端自检 ----------

function requestJson(urlStr, opts = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let settled = false;
    const done = (r) => {
      if (settled) return;
      settled = true;
      resolve({ ms: Date.now() - started, status: 0, body: "", error: "", ...r });
    };
    try {
      const u = new URL(urlStr);
      const mod = u.protocol === "https:" ? httpsRequest : httpRequest;
      const req = mod(u, {
        method: opts.method || "GET",
        headers: opts.headers || {},
        timeout: opts.timeout || 6000,
      }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => done({
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode || 0,
          body: Buffer.concat(chunks).toString("utf8"),
        }));
      });
      req.on("timeout", () => req.destroy(new Error("请求超时")));
      req.on("error", (e) => done({ ok: false, error: e?.message || String(e) }));
      if (opts.body) req.write(opts.body);
      req.end();
    } catch (e) {
      done({ ok: false, error: e?.message || String(e) });
    }
  });
}

// 端到端自检：本地反代健康 → 公网隧道健康 → 指定/首个可用密钥公网 /v1/models
// 返回分段耗时与失败归因，供页面 / 面板排障使用。
export async function runSelfCheck(opts = {}) {
  const cfg = loadConfig();
  const tunnelUrl = cfg.tunnelMode === "gradio"
    ? (gradioStatus().url || "")
    : (tunnelState.permanent || cfg.permanentDomain || tunnelState.url || "");
  const stages = [];

  const local = await requestJson(`http://127.0.0.1:${PROXY_PORT}/portal-hub/health`, { timeout: 3000 });
  stages.push({
    id: "local", label: "本地反代", ok: !!local.ok, ms: local.ms, status: local.status,
    detail: local.ok ? "健康检查通过" : (local.error || `HTTP ${local.status}`),
  });

  let tunnelOk = false;
  if (tunnelUrl) {
    const t = await requestJson(`${tunnelUrl.replace(/\/+$/, "")}/portal-hub/health`, { timeout: 6000 });
    tunnelOk = !!t.ok;
    stages.push({
      id: "tunnel", label: "隧道健康", ok: tunnelOk, ms: t.ms, status: t.status,
      detail: tunnelOk ? "公网健康检查通过" : (t.error || `HTTP ${t.status}`),
    });
  } else {
    stages.push({ id: "tunnel", label: "隧道健康", ok: false, ms: 0, status: 0, detail: "没有可用的隧道地址" });
  }

  let key = null;
  if (opts.keyId) {
    key = listKeys().find((k) => k.id === opts.keyId) || null;
  } else {
    key = listKeys().find((k) => k.enabled !== false && (!k.expiresAt || Date.parse(k.expiresAt) > Date.now())) || null;
  }
  const secret = key ? getKeySecret(key.id) : null;
  if (!tunnelUrl || !secret) {
    stages.push({
      id: "auth", label: "公网鉴权", ok: false, ms: 0, status: 0,
      detail: !tunnelUrl ? "无隧道地址，无法测试公网鉴权" : "没有可用密钥",
    });
  } else {
    const r = await requestJson(`${tunnelUrl.replace(/\/+$/, "")}/v1/models`, {
      timeout: 8000,
      headers: { authorization: `Bearer ${secret}`, accept: "application/json" },
    });
    let modelCount = 0;
    let modelFound = null;
    let parseError = "";
    try {
      const j = JSON.parse(r.body || "{}");
      const ids = Array.isArray(j?.data) ? j.data.map((m) => String(m?.id || "")) : [];
      modelCount = ids.length;
      if (opts.model) {
        const bare = (s) => String(s).replace(/^[^/]+\//, "");
        modelFound = ids.some((id) => id === opts.model || bare(id) === bare(opts.model));
      }
    } catch { parseError = "响应不是合法 JSON"; }
    let ok = !!r.ok;
    let detail = ok ? `模型列表 ${modelCount} 个` : (r.error || `HTTP ${r.status}${r.body ? `：${r.body.slice(0, 120)}` : ""}`);
    if (ok && parseError) { ok = false; detail = parseError; }
    if (ok && opts.model && modelFound === false) {
      ok = false;
      detail = `模型 ${opts.model} 不在当前密钥可见列表中（共 ${modelCount} 个）`;
    }
    stages.push({ id: "auth", label: "公网鉴权", ok, ms: r.ms, status: r.status, detail });
  }

  const ok = stages.every((s) => s.ok);
  const parts = stages.map((s) => `${s.label}${s.ok ? "✓" : "✗"}${s.ms ? ` ${s.ms}ms` : ""}${s.ok ? (s.id === "auth" ? `（${s.detail}）` : "") : `（${s.detail}）`}`);
  return {
    ok,
    at: new Date().toISOString(),
    tunnelUrl: tunnelUrl || null,
    keyName: key?.name || null,
    stages,
    summary: `${ok ? "自检通过" : "自检失败"}：${parts.join(" · ")}`,
  };
}

// 永久域名配置体检：检查 config.yml 语法字段、全部 ingress 规则指向反代端口、多域名 DNS 解析、安全防呆与隧道连接数
export async function checkDomainConfig(opts = {}) {
  const cfg = loadConfig();
  const domain = String(cfg.permanentDomain || tunnelState.permanent || "").trim().replace(/\/+$/, "");
  const tc = readUserTunnelConfig();
  const issues = [];
  const ingress = Array.isArray(tc.ingress) ? tc.ingress : [];
  if (!domain) issues.push("尚未配置永久域名");
  if (!tc.exists) {
    issues.push(`未找到 cloudflared 配置文件：${tc.path}`);
  } else {
    if (!tc.tunnel) issues.push("config.yml 缺少 tunnel 字段");
    if (!tc.credentialsExists) issues.push(`凭据文件不存在：${tc.credentialsFile || "未配置"}`);
    if (!tc.hostname) issues.push("config.yml 缺少 hostname");
    else if (domain) {
      const wantHost = domain.replace(/^https?:\/\//, "").split("/")[0].toLowerCase();
      const gotHost = String(tc.hostname).replace(/^https?:\/\//, "").split("/")[0].toLowerCase();
      if (gotHost !== wantHost) issues.push(`hostname ${tc.hostname} 与永久域名 ${domain} 不一致`);
    }
    if (!tc.service) {
      issues.push("config.yml 缺少 ingress service");
    } else {
      let ingressPort = null;
      try {
        const u = new URL(tc.service);
        if (u.hostname !== "127.0.0.1" && u.hostname !== "localhost") issues.push(`ingress service ${tc.service} 未指向本机`);
        ingressPort = Number(u.port) || (u.protocol === "https:" ? 443 : 80);
      } catch { issues.push(`ingress service 格式无效：${tc.service}`); }
      if (ingressPort !== null && ingressPort !== PROXY_PORT) {
        issues.push(`ingress service ${tc.service} 未指向反代端口 ${PROXY_PORT}`);
      }
    }
    // 校验其余多入口 ingress 规则（自定义主机名 / 额外域名 / 本地端口分流）
    if (ingress.length > 1) {
      for (const r of ingress.slice(1)) {
        if (!r.hostname) continue;
        if (!r.service) {
          issues.push(`ingress ${r.hostname} 缺少 service 配置`);
          continue;
        }
        const ep = parseServiceEndpoint(r.service);
        if (ep.kind === "invalid") {
          issues.push(`ingress ${r.hostname} 的 service 格式无效：${r.service}`);
        } else if (ep.kind === "url" && !ep.isLocal) {
          issues.push(`ingress ${r.hostname} 的 service ${r.service} 未指向本机`);
        }
      }
    }
  }

  // 主域名 + 多入口 DNS 解析检查
  const dnsHosts = [];
  if (domain) dnsHosts.push(domain.replace(/^https?:\/\//, "").split("/")[0]);
  for (const r of ingress) {
    if (r.hostname && !r.hostname.includes("*") && !dnsHosts.includes(r.hostname)) dnsHosts.push(r.hostname);
  }
  const lookupFn = typeof opts.lookup === "function" ? opts.lookup : lookup;
  const dnsLookup = async (host) => {
    try {
      let timer = null;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("DNS 查询超时")), 2000);
        try { if (timer.unref) timer.unref(); } catch {}
      });
      const res = await Promise.race([lookupFn(host, { all: true }), timeout]);
      clearTimeout(timer);
      return { ok: true, addresses: res.map((x) => x.address), error: "" };
    } catch (e) {
      return { ok: false, addresses: [], error: String(e?.message || e).slice(0, 200) };
    }
  };
  let dns = { ok: false, addresses: [], error: "" };
  const ingressChecks = [];
  for (const host of dnsHosts) {
    const res = await dnsLookup(host);
    if (!dns.ok && host === dnsHosts[0]) dns = res;
    ingressChecks.push({ hostname: host, dns: res });
  }

  const security = checkIngressSecurity({
    ingress,
    proxyPort: PROXY_PORT,
    gatewayPort: Number(process.env.PORTAL_HUB_GATEWAY_PORT || 3425),
    permanentDomain: domain,
    keys: listKeys(),
  });

  const svc = serviceStatus();
  const ok = issues.length === 0;
  return {
    ok,
    domain: domain || null,
    issues,
    dns,
    ingressChecks,
    security,
    service: { installed: svc.installed, state: svc.state, connections: svc.connections },
    config: tc,
    summary: ok
      ? `永久域名配置检查通过（${domain || "无主域名"}，共 ${Math.max(1, ingress.filter((r) => r.hostname).length)} 个入口，隧道连接 ${svc.connections ?? "未知"}）`
      : `发现 ${issues.length} 个问题：${issues.join("；")}`,
  };
}

// ---------- 账号与自动同步（v3.2.0） ----------

function sanitizeDiscovery(res) {
  if (!res || typeof res !== "object") return null;
  return {
    ok: !!res.ok,
    error: res.error || null,
    candidate: res.candidate || null,
    diff: res.diff || null,
    evidence: Array.isArray(res.evidence) ? res.evidence : [],
    errors: Array.isArray(res.errors) ? res.errors : [],
    discoveredAt: res.discoveredAt || null,
    sources: res.sources || null,
  };
}

export function getAccountsOverviewNow() {
  return accounts.getAccountsOverview();
}

export async function connectAccountCredentialsNow(payload = {}, opts = {}) {
  const provider = String(payload.provider || "");
  if (!["cloudflare", "clouddns", "dnspod", "aliyun", "digitalocean"].includes(provider)) return { ok: false, error: "不支持的账号服务商" };
  let credentials = {};
  let authType = "api";
  let label = String(payload.label || "").trim();

  if (provider === "cloudflare") {
    if (payload.token) {
      credentials = { authType: "token", token: String(payload.token).trim() };
      authType = "token";
    } else if (payload.accessToken) {
      credentials = {
        authType: "oauth",
        accessToken: String(payload.accessToken).trim(),
        refreshToken: payload.refreshToken ? String(payload.refreshToken) : "",
        expiresAt: payload.expiresAt || null,
      };
      authType = "oauth";
    } else {
      return { ok: false, error: "请提供 Cloudflare API Token" };
    }
    if (!label) label = "Cloudflare 账号";
  } else if (provider === "clouddns") {
    if (payload.subAuthId && payload.subAuthPassword) {
      credentials = { subAuthId: String(payload.subAuthId).trim(), subAuthPassword: String(payload.subAuthPassword) };
    } else if (payload.authId && payload.authPassword) {
      credentials = { authId: String(payload.authId).trim(), authPassword: String(payload.authPassword) };
    } else {
      return { ok: false, error: "请提供 ClouDNS auth-id 与 API 密码" };
    }
    authType = "api";
    if (!label) {
      const id = credentials.subAuthId || credentials.authId || "";
      label = id ? `${id.slice(0, 3)}***` : "ClouDNS 账号";
    }
  } else if (provider === "dnspod") {
    const token = String(payload.token || payload.loginToken || "").trim();
    const authId = String(payload.authId || "").trim();
    const authToken = String(payload.authToken || "").trim();
    if (token) {
      if (token.includes(",")) credentials = { token };
      else if (authId) credentials = { authId, authToken: token };
      else credentials = { token };
    } else if (authId && authToken) {
      credentials = { authId, authToken };
    } else {
      return { ok: false, error: "请提供 DNSPod Token（ID,Token）" };
    }
    authType = "api";
    if (!label) {
      const id = String(credentials.token || credentials.authId || "").split(",")[0];
      label = id ? `${id.slice(0, 3)}***` : "DNSPod 账号";
    }
  } else if (provider === "aliyun") {
    const accessKeyId = String(payload.accessKeyId || "").trim();
    const accessKeySecret = String(payload.accessKeySecret || "").trim();
    if (!accessKeyId || !accessKeySecret) return { ok: false, error: "请提供阿里云 AccessKey ID 与 AccessKey Secret" };
    credentials = { accessKeyId, accessKeySecret };
    authType = "api";
    if (!label) label = `${accessKeyId.slice(0, 4)}***`;
  } else {
    const token = String(payload.token || payload.accessToken || "").trim();
    if (!token) return { ok: false, error: "请提供 DigitalOcean Personal Access Token" };
    credentials = { token };
    authType = "token";
    if (!label) label = `do-${token.slice(0, 4)}***`;
  }

  let api;
  try {
    api = createProviderApi(provider, credentials, { fetchImpl: opts.fetchImpl, baseUrl: opts.baseUrl });
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }

  const verify = provider === "cloudflare" ? await api.verifyToken() : await api.verify();
  if (!verify?.ok) {
    return { ok: false, error: verify?.error || `${provider} 登录校验失败`, advice: verify?.advice || "" };
  }

  let zones = [];
  try {
    const zRes = await api.listZones();
    if (zRes?.ok && Array.isArray(zRes.result)) zones = zRes.result;
  } catch {}

  const scopes = provider === "cloudflare"
    ? ["Zone:Read", "DNS:Edit", "Cloudflare Tunnel:Edit", "SSL and Certificates:Edit"]
    : provider === "clouddns"
      ? ["DNS 记录读写", "Zone / NS 查询"]
      : provider === "dnspod"
        ? ["DNS 记录读写", "域名列表"]
        : provider === "aliyun"
          ? ["DNS 记录读写", "域名列表"]
          : ["DNS 记录读写", "域名列表"];

  const account = accounts.upsertAccount({
    id: payload.accountId ? String(payload.accountId) : undefined,
    addNew: payload.addNew === true,
    provider,
    authType,
    label,
    credentials,
    status: "connected",
    zones,
    scopes,
    lastVerifiedAt: new Date().toISOString(),
    error: null,
  });

  let discovered = null;
  if (opts.autoDiscover !== false) {
    try {
      const cfg = loadConfig();
      if (cfg.syncConfig?.autofill?.autoFillOnLogin !== false) {
        discovered = await syncDiscoverAndSuggestNow({ ...opts });
      }
    } catch {}
  }

  return { ok: true, account, discovered: discovered ? sanitizeDiscovery(discovered) : null };
}

export function startAccountConnectNow(provider, mode, opts = {}) {
  if (provider !== "cloudflare") return { ok: false, needsCredentials: true, provider };
  if (mode && mode !== "oauth") return { ok: false, needsCredentials: true, provider };
  const session = accounts.createOAuthSession("cloudflare", {
    panelPort: opts.panelPort,
    clientId: opts.clientId,
    authorizeUrl: opts.authorizeUrl,
    tokenUrl: opts.tokenUrl,
    redirectUri: opts.redirectUri,
  });
  if (!session.configured) {
    return { ok: false, needsCredentials: true, configured: false, error: "未配置 Cloudflare OAuth 客户端，请使用 API Token 连接" };
  }
  return { ok: true, mode: "oauth", configured: true, authorizeUrl: session.authorizeUrl, state: session.state };
}

export async function handleOAuthCallbackNow(provider = "cloudflare", params = {}, opts = {}) {
  const session = accounts.consumeOAuthSession(params.state);
  if (!session) return { ok: false, error: "OAuth state 无效或已过期" };
  if (params.error) return { ok: false, error: String(params.error_description || params.error) };
  if (!params.code) return { ok: false, error: "缺少授权码 code" };
  const fetchImpl = typeof opts.fetchImpl === "function" ? opts.fetchImpl : globalThis.fetch;
  if (typeof fetchImpl !== "function") return { ok: false, error: "当前环境不支持 fetch" };
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: String(params.code),
    redirect_uri: session.redirectUri,
    client_id: session.clientId,
    code_verifier: session.verifier,
  });
  let tokenJson = null;
  try {
    const res = await fetchImpl(session.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: body.toString(),
    });
    const text = await res.text();
    try { tokenJson = text ? JSON.parse(text) : null; } catch {}
    if (!res.ok || !tokenJson?.access_token) {
      return { ok: false, error: tokenJson?.error_description || tokenJson?.error || "OAuth 换取 Token 失败" };
    }
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
  const expiresAt = tokenJson.expires_in ? new Date(Date.now() + Number(tokenJson.expires_in) * 1000).toISOString() : null;
  return connectAccountCredentialsNow({
    provider: "cloudflare",
    accessToken: tokenJson.access_token,
    refreshToken: tokenJson.refresh_token || "",
    expiresAt,
    label: "Cloudflare 账号",
  }, { ...opts, fetchImpl });
}

export async function reconnectAccountNow(accountId, opts = {}) {
  const raw = accounts.getAccountRaw(accountId);
  if (!raw) return { ok: false, error: "账号不存在" };
  let api;
  try {
    api = createProviderApi(raw.provider, raw.credentials, { fetchImpl: opts.fetchImpl, baseUrl: opts.baseUrl });
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
  const verify = raw.provider === "cloudflare" ? await api.verifyToken() : await api.verify();
  if (!verify?.ok) {
    const updated = accounts.updateAccountStatus(raw.id, "expired", { error: verify?.error || "重新校验失败" });
    return { ok: false, error: verify?.error || "重新校验失败", account: updated };
  }
  let zones = raw.zones || [];
  try {
    const zRes = await api.listZones();
    if (zRes?.ok && Array.isArray(zRes.result)) zones = zRes.result;
  } catch {}
  const updated = accounts.updateAccountStatus(raw.id, "connected", {
    zones,
    lastVerifiedAt: new Date().toISOString(),
    error: null,
  });
  return { ok: true, account: updated };
}

export async function disconnectAccountNow(accountId, opts = {}) {
  const raw = accounts.getAccountRaw(accountId);
  if (!raw) return { ok: false, error: "账号不存在" };
  if (opts.cleanup === true) {
    const plan = syncPlanAccountCleanup(accountId);
    if (opts.cleanupConfirm !== true) {
      return {
        ok: true,
        account: accounts.sanitizeAccount(raw),
        cleanup: { requested: true, stage: "plan", needsConfirm: true, items: plan.items, note: plan.note },
        note: "清理计划已生成（仅列出 Hub 托管记录）；请携带 cleanupConfirm:true 二次确认后执行断开与清理",
      };
    }
    const cleanupRes = await syncCleanupAccountResources(raw, {
      fetchImpl: opts.fetchImpl,
      cfApi: opts.cfApi,
      dnsApi: opts.dnsApi,
    });
    if (!cleanupRes.ok) {
      return {
        ok: false,
        error: cleanupRes.message || cleanupRes.errors?.[0]?.message || "清理托管资源失败，账号未断开",
        cleanup: { ...cleanupRes, stage: "failed" },
      };
    }
    const removed = accounts.removeAccount(accountId);
    return {
      ok: true,
      account: removed,
      cleanup: { ...cleanupRes, stage: "done" },
      note: `已断开账号并清理 ${cleanupRes.deleted.length} 项托管记录`,
    };
  }
  const removed = accounts.removeAccount(accountId);
  return { ok: true, account: removed, cleanup: null, note: "已断开账号并删除本机凭据；远端 DNS 记录与台账保留" };
}

export async function discoverAutoFillNow(opts = {}) {
  const res = await syncDiscoverAndSuggestNow(opts);
  return sanitizeDiscovery(res) || { ok: false, error: "未发现可填充配置" };
}

export async function applyAutoFillNowControl(opts = {}) {
  return syncApplyAutoFillNow(opts);
}

export function getSyncStateNow() {
  return syncGetOverview();
}

export async function previewSyncPlanNow(opts = {}) {
  const res = await syncPreviewNow(opts);
  if (!res.ok) return res;
  return {
    ok: true,
    status: res.status,
    plan: res.plan,
    overview: res.overview,
    message: res.plan?.count ? `发现 ${res.plan.count} 项待同步变更` : "已一致，无需变更",
  };
}

export async function applySyncPlanNow(planId, confirmations = [], opts = {}) {
  const res = await syncApplyPlanNow(planId, confirmations, opts);
  return {
    ...res,
    message: res.message || (res.ok ? "同步完成" : (res.error || "同步失败")),
  };
}

export async function runSyncNow(opts = {}) {
  const res = await syncRunNow(opts);
  return {
    ...res,
    message: res.message || (res.ok === false ? (res.error || "同步失败") : (res.status === "synced" ? "已一致" : "同步完成")),
  };
}

export function saveSyncConfigNow(patch = {}) {
  const next = syncSaveConfigPatch(patch);
  return { ok: true, syncConfig: next, overview: syncGetOverview() };
}

export async function syncResourceNow(payload = {}, opts = {}) {
  const key = String(payload.key || "");
  if (!key) return { ok: false, error: "缺少资源 key" };
  if (payload.op === "release") {
    const r = syncReleaseResource(key);
    return r.ok ? { ok: true, message: "已释放托管（不删除远端记录）", overview: syncGetOverview() } : r;
  }
  if (payload.op === "policy") {
    const r = syncSetResourcePolicy(key, payload.policy);
    if (!r.ok) return r;
    const label = r.policy === "notify" ? "仅提示" : (r.policy === "manual" ? "手动（暂停自动写入）" : "自动同步");
    return { ok: true, message: `该资源同步策略已设为：${label}`, policy: r.policy, overview: syncGetOverview() };
  }
  if (payload.op === "sync") {
    const res = await syncReconcileNow({ ...opts, force: true, confirmations: [key], trigger: "manual" });
    return {
      ...res,
      message: res.message || (res.ok ? "已同步该资源" : (res.error || "同步失败")),
    };
  }
  return { ok: false, error: "不支持的操作" };
}

export function getSyncHistoryNow(limit = 20) {
  return syncLoadHistory(limit);
}

export async function rollbackSyncRunNow(runId, opts = {}) {
  return syncRollbackRun(runId, opts);
}

export function startSyncSchedulerNow(opts = {}) {
  return syncStartScheduler(opts);
}

export function stopSyncSchedulerNow() {
  syncStopScheduler();
}

export function resetSyncRuntimeNow() {
  syncResetRuntime();
}

export function getSyncRuntimeNow() {
  return syncGetRuntime();
}

export function setSyncNotifierNow(fn) {
  syncSetNotifier(fn);
}

export function getSyncNotificationsNow(limit = 20) {
  return syncGetNotificationsState(limit);
}

export function markSyncNotificationsReadNow(opts = {}) {
  return syncMarkNotificationsRead(opts);
}

export function getSyncTopologyNow(opts = {}) {
  return generateTopologyDoc(opts);
}
