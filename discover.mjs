// magpie-portal-hub — 账号资源只读发现与自动填充
//
// 设计约束（v3.2.0）：
//   · 只读读取 Cloudflare（zone / 隧道 / DNS / SaaS）与 DNS 账号（zone / NS / A 记录）
//   · 推导本机配置候选（主域名、隧道绑定、ingress、优选入口与优选 IP）
//   · 不修改任何远端资源；不读写云端配置存储；不包含凭据
//   · 模型白名单 / 别名 / ph- 密钥等纯本机配置不参与自动填充

import { isIP } from "node:net";
import { resolveNs } from "node:dns/promises";
import { createProviderApi } from "./providers/registry.mjs";

const DEFAULT_PROXY_PORT = Number(process.env.PORTAL_HUB_PROXY_PORT || 3486);

export function normalizeHost(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .split("/")[0]
    .replace(/:\d+$/, "")
    .replace(/\.$/, "");
}

export function tunnelTargetFor(tunnelId) {
  return tunnelId ? `${String(tunnelId).toLowerCase()}.cfargotunnel.com` : "";
}

export function extractTunnelId(target) {
  const m = String(target || "").trim().toLowerCase().match(/^([a-f0-9-]{8,})\.cfargotunnel\.com\.?$/);
  return m ? m[1] : null;
}

export function findZoneForHost(host, zones = []) {
  const h = normalizeHost(host);
  if (!h) return null;
  let best = null;
  let bestLen = -1;
  for (const z of Array.isArray(zones) ? zones : []) {
    const name = normalizeHost(typeof z === "string" ? z : z?.name);
    if (!name) continue;
    if (h === name || h.endsWith(`.${name}`)) {
      if (name.length > bestLen) {
        best = typeof z === "string" ? { id: z, name: z } : z;
        bestLen = name.length;
      }
    }
  }
  return best;
}

function sameArray(a, b) {
  const x = Array.isArray(a) ? a.map(String) : [];
  const y = Array.isArray(b) ? b.map(String) : [];
  if (x.length !== y.length) return false;
  const sx = [...x].sort();
  const sy = [...y].sort();
  return sx.every((v, i) => v === sy[i]);
}

function isEmptyVal(v) {
  if (Array.isArray(v)) return v.length === 0;
  return !String(v == null ? "" : v).trim();
}

// ---------- 候选推导（纯函数，便于测试） ----------

export function deriveAutoFill(input = {}) {
  const {
    cfAccount = null,
    dnsAccount = null,
    zones = [],
    tunnels = [],
    cfRecords = [],
    saas = null,
    dnsZones = [],
    dnsRecords = [],
    existingConfig = {},
  } = input;

  const existingDomain = normalizeHost(existingConfig.permanentDomain || "");
  const existingPref = existingConfig.preferredIps || {};
  const existingPrefHost = normalizeHost(existingPref.host || "");
  const existingIngress = Array.isArray(existingConfig.ingressRules) ? existingConfig.ingressRules : [];
  const existingBindings = existingConfig.syncConfig?.bindings || {};

  const cfCnames = cfRecords.filter((r) => {
    const type = String(r.type || "").toUpperCase();
    const content = String(r.content || "").toLowerCase();
    return type === "CNAME" && content.endsWith(".cfargotunnel.com");
  });

  const tunnelNamedHub = tunnels.find((t) => String(t.name || "").toLowerCase() === "portal-hub") || null;
  let primaryRec = cfCnames.find((r) => normalizeHost(r.name) === existingDomain) || null;
  if (!primaryRec && tunnelNamedHub) {
    primaryRec = cfCnames.find((r) => extractTunnelId(r.content) === tunnelNamedHub.id) || null;
  }
  if (!primaryRec && cfCnames.length) primaryRec = cfCnames[0];

  const primaryHost = normalizeHost(primaryRec?.name || existingDomain || (zones[0] ? `gw.${normalizeHost(zones[0].name)}` : ""));
  const tunnelIdFromCname = primaryRec ? extractTunnelId(primaryRec.content) : null;
  const tunnelId = tunnelIdFromCname || tunnelNamedHub?.id || tunnels[0]?.id || existingBindings.tunnelId || "";
  const tunnel = tunnels.find((t) => t.id === tunnelId) || (tunnelId ? { id: tunnelId, name: existingBindings.tunnelName || "" } : null);
  const zone = findZoneForHost(primaryHost, zones) || zones[0] || null;

  // 其它指向同一隧道的 CNAME 推导为 ingress 规则（保留本机已有 service/note；通配符只记录不自动建）
  const ingressByHost = new Map(existingIngress.filter((r) => r && r.hostname).map((r) => [normalizeHost(r.hostname), r]));
  const ingressRules = [];
  const wildcardCnames = [];
  let skippedOtherTunnel = 0;
  for (const r of cfCnames) {
    const h = normalizeHost(r.name);
    if (!h) continue;
    const recTunnelId = extractTunnelId(r.content);
    if (tunnelId && recTunnelId && recTunnelId !== tunnelId) { skippedOtherTunnel += 1; continue; }
    if (h.includes("*")) {
      if (wildcardCnames.length < 10) wildcardCnames.push(h);
      continue;
    }
    if (h === primaryHost) continue;
    if (ingressRules.some((x) => x.hostname === h)) continue;
    const prev = ingressByHost.get(h);
    const comment = String(r.comment || "").trim();
    const markerNote = comment && /portal-hub|hub-ingress/i.test(comment) ? comment : "";
    ingressRules.push({
      hostname: h,
      service: prev?.service || `http://127.0.0.1:${DEFAULT_PROXY_PORT}`,
      ...((prev?.note || markerNote) ? { note: prev?.note || markerNote } : {}),
    });
    if (ingressRules.length >= 50) break;
  }

  // DNS A 记录集合 → 优选入口与优选 IP
  const aByHost = new Map();
  for (const r of Array.isArray(dnsRecords) ? dnsRecords : []) {
    if (String(r.type || "").toUpperCase() !== "A") continue;
    const host = normalizeHost(r.name);
    const ip = String(r.content || r.value || "").trim();
    if (!host || isIP(ip) !== 4) continue;
    if (!aByHost.has(host)) aByHost.set(host, { ips: [], zoneName: normalizeHost(r.zoneName || "") });
    const entry = aByHost.get(host);
    if (!entry.ips.includes(ip)) entry.ips.push(ip);
    if (!entry.zoneName && r.zoneName) entry.zoneName = normalizeHost(r.zoneName);
  }
  const prefHosts = Array.from(aByHost.keys()).sort((a, b) => {
    const aa = a.startsWith("api.") ? 0 : 1;
    const bb = b.startsWith("api.") ? 0 : 1;
    if (aa !== bb) return aa - bb;
    const diff = b.startsWith("api.") && a.startsWith("api.")
      ? (aByHost.get(b)?.ips.length || 0) - (aByHost.get(a)?.ips.length || 0)
      : 0;
    if (diff !== 0) return diff;
    return a.localeCompare(b);
  });
  let preferredHost = "";
  if (existingPrefHost && aByHost.has(existingPrefHost)) preferredHost = existingPrefHost;
  else {
    const apiHosts = prefHosts.filter((h) => h.startsWith("api."));
    preferredHost = apiHosts[0] || prefHosts[0] || existingPrefHost || "";
  }
  if (!preferredHost && dnsZones.length) {
    preferredHost = `api.${normalizeHost(dnsZones[0].name || dnsZones[0])}`;
  }
  const prefEntry = aByHost.get(preferredHost) || null;
  const preferredIps = prefEntry ? prefEntry.ips.slice(0, 10) : [];
  const dnsZone = findZoneForHost(preferredHost, dnsZones)
    || (prefEntry?.zoneName ? (dnsZones.find((z) => normalizeHost(z.name || z) === prefEntry.zoneName) || { id: prefEntry.zoneName, name: prefEntry.zoneName }) : null)
    || (existingBindings.dnsZone ? { id: existingBindings.dnsZone, name: existingBindings.dnsZone } : null)
    || dnsZones[0]
    || null;

  const dnsProvider = dnsAccount?.provider || existingBindings.dnsProvider || "clouddns";
  const bindings = {
    cloudflareAccountId: cfAccount?.id || existingBindings.cloudflareAccountId || "",
    zoneId: zone?.id || existingBindings.zoneId || "",
    zoneName: normalizeHost(zone?.name || existingBindings.zoneName || ""),
    primaryHost: primaryHost || normalizeHost(existingBindings.primaryHost || ""),
    tunnelId: tunnel?.id || tunnelId || "",
    tunnelName: tunnel?.name || existingBindings.tunnelName || "",
    fallbackOrigin: normalizeHost(saas?.fallbackOrigin || primaryHost || existingBindings.fallbackOrigin || ""),
    dnsAccountId: dnsAccount?.id || existingBindings.dnsAccountId || "",
    dnsProvider,
    dnsZone: normalizeHost(dnsZone?.name || dnsZone || existingBindings.dnsZone || ""),
    preferredHost: preferredHost || normalizeHost(existingBindings.preferredHost || ""),
  };

  const evidence = [];
  if (primaryHost) {
    evidence.push({
      field: "permanentDomain",
      label: "主域名",
      value: primaryHost,
      source: primaryRec ? "cloudflare_dns" : "cloudflare_zone",
      detail: primaryRec
        ? `Cloudflare DNS：${primaryRec.name} CNAME → ${primaryRec.content}`
        : (zone ? `Cloudflare Zone ${zone.name} 推荐入口` : "来自本机 / 建议值"),
    });
  }
  if (tunnel) {
    evidence.push({
      field: "tunnel",
      label: "隧道绑定",
      value: tunnel.name || tunnel.id,
      source: "cloudflare_tunnel",
      detail: `Cloudflare Tunnel：${tunnel.name || tunnel.id}${tunnel.id ? `（${String(tunnel.id).slice(0, 8)}…）` : ""}`,
    });
  }
  if (ingressRules.length || wildcardCnames.length || skippedOtherTunnel > 0) {
    const detailParts = [`Cloudflare DNS 中识别 ${ingressRules.length} 条指向当前隧道的显式 CNAME`];
    if (wildcardCnames.length) detailParts.push(`跳过 ${wildcardCnames.length} 条通配符（${wildcardCnames.slice(0, 3).join(", ")}）`);
    if (skippedOtherTunnel > 0) detailParts.push(`忽略 ${skippedOtherTunnel} 条其它隧道 CNAME`);
    evidence.push({
      field: "ingressRules",
      label: "多入口 ingress",
      value: ingressRules.map((r) => r.hostname),
      source: "cloudflare_dns",
      detail: detailParts.join("；"),
    });
  }
  if (preferredHost) {
    evidence.push({
      field: "preferredIps",
      label: "优选入口与优选 IP",
      value: preferredIps.length ? `${preferredHost}（${preferredIps.length} 个 IP）` : preferredHost,
      source: dnsProvider === "cloudflare" ? "cloudflare_dns" : "clouddns",
      detail: prefEntry
        ? `${bindings.dnsZone || "DNS zone"}：${preferredHost} A × ${preferredIps.length}（${preferredIps.join(", ")}）`
        : `${bindings.dnsZone || "DNS zone"} 建议优选入口`,
    });
  }
  if (bindings.dnsZone) {
    evidence.push({
      field: "dnsZone",
      label: "DNS Zone",
      value: bindings.dnsZone,
      source: dnsProvider === "cloudflare" ? "cloudflare" : "clouddns",
      detail: `DNS 账号 ${dnsProvider} · zone ${bindings.dnsZone}`,
    });
  }

  return {
    permanentDomain: primaryHost,
    ingressRules,
    wildcards: wildcardCnames,
    preferredIps: {
      host: preferredHost,
      ips: preferredIps,
      baselineMs: Number(existingPref.baselineMs) || 0,
    },
    tunnel: tunnel ? { id: tunnel.id || tunnelId, name: tunnel.name || "" } : null,
    zone: zone ? { id: zone.id || "", name: normalizeHost(zone.name || "") } : null,
    saas: saas || null,
    bindings,
    evidence,
  };
}

// ---------- 与本机配置对比 ----------

export function compareAutoFill(localConfig = {}, candidate = {}) {
  const localIngress = Array.isArray(localConfig.ingressRules) ? localConfig.ingressRules.map((r) => normalizeHost(r?.hostname)).filter(Boolean) : [];
  const discIngress = Array.isArray(candidate.ingressRules) ? candidate.ingressRules.map((r) => normalizeHost(r?.hostname)).filter(Boolean) : [];
  const rawItems = [
    {
      field: "permanentDomain",
      label: "主域名",
      local: normalizeHost(localConfig.permanentDomain || ""),
      discovered: normalizeHost(candidate.permanentDomain || ""),
    },
    {
      field: "preferredHost",
      label: "优选入口",
      local: normalizeHost(localConfig.preferredIps?.host || ""),
      discovered: normalizeHost(candidate.preferredIps?.host || ""),
    },
    {
      field: "preferredIps",
      label: "优选 IP",
      local: Array.isArray(localConfig.preferredIps?.ips) ? localConfig.preferredIps.ips.slice() : [],
      discovered: Array.isArray(candidate.preferredIps?.ips) ? candidate.preferredIps.ips.slice() : [],
    },
    {
      field: "ingressRules",
      label: "多入口 ingress",
      local: localIngress,
      discovered: discIngress,
    },
    {
      field: "tunnel",
      label: "隧道绑定",
      local: String(localConfig.syncConfig?.bindings?.tunnelName || localConfig.syncConfig?.bindings?.tunnelId || ""),
      discovered: String(candidate.tunnel?.name || candidate.bindings?.tunnelName || candidate.bindings?.tunnelId || ""),
    },
  ];

  const items = rawItems.map((it) => {
    const isArr = Array.isArray(it.local) || Array.isArray(it.discovered);
    const same = isArr ? sameArray(it.local, it.discovered) : String(it.local) === String(it.discovered);
    const localEmpty = isEmptyVal(it.local);
    const discEmpty = isEmptyVal(it.discovered);
    let status = "same";
    let recommended = "local";
    if (same) {
      status = "same";
      recommended = "local";
    } else if (localEmpty && !discEmpty) {
      status = "new";
      recommended = "discovered";
    } else if (!localEmpty && discEmpty) {
      status = "local_only";
      recommended = "local";
    } else {
      status = "diff";
      recommended = "local";
    }
    return { ...it, status, recommended };
  });

  const localEmpty = !normalizeHost(localConfig.permanentDomain || "")
    && !normalizeHost(localConfig.preferredIps?.host || "")
    && !(Array.isArray(localConfig.preferredIps?.ips) && localConfig.preferredIps.ips.length)
    && !(Array.isArray(localConfig.ingressRules) && localConfig.ingressRules.length);
  const hasDiff = items.some((i) => i.status === "new" || i.status === "diff");
  const hasConflict = items.some((i) => i.status === "diff");
  const suggestedCount = items.filter((i) => i.status === "new" || i.status === "diff").length;

  return {
    items,
    hasDiff,
    hasConflict,
    localEmpty,
    requiresConfirm: localEmpty || hasConflict,
    suggestedCount,
  };
}

// ---------- 应用自动填充选择（仅本地配置，不写远端） ----------

export function applyAutoFillSelection({ selection, candidate, localConfig = {} } = {}) {
  const updated = {
    ...localConfig,
    preferredIps: { ...(localConfig.preferredIps || {}) },
    ingressRules: Array.isArray(localConfig.ingressRules) ? localConfig.ingressRules.map((r) => ({ ...r })) : [],
    syncConfig: {
      ...(localConfig.syncConfig || {}),
      bindings: { ...(localConfig.syncConfig?.bindings || {}) },
    },
  };
  const diff = compareAutoFill(localConfig, candidate || {});
  const diffMap = new Map(diff.items.map((i) => [i.field, i]));
  const applied = [];
  const skipped = [];

  const want = (field) => {
    if (selection === undefined || selection === null) {
      const d = diffMap.get(field);
      return !!(d && d.status === "new");
    }
    if (Array.isArray(selection)) return selection.includes(field);
    if (typeof selection === "object") {
      const v = selection[field];
      return v === true || v === "discovered" || v === "adopt";
    }
    return false;
  };

  const cand = candidate || {};
  if (want("permanentDomain") && cand.permanentDomain) {
    updated.permanentDomain = normalizeHost(cand.permanentDomain);
    applied.push("permanentDomain");
  } else {
    skipped.push("permanentDomain");
  }

  const candPrefHost = normalizeHost(cand.preferredIps?.host || "");
  const candIps = Array.isArray(cand.preferredIps?.ips) ? cand.preferredIps.ips.filter((ip) => isIP(ip) === 4) : [];
  const adoptHost = want("preferredHost") && candPrefHost;
  const adoptIps = want("preferredIps") && candIps.length > 0;
  const prevPrefHost = normalizeHost(localConfig.preferredIps?.host || "");
  const prevPrefIps = Array.isArray(localConfig.preferredIps?.ips) ? localConfig.preferredIps.ips : [];
  if (adoptHost) {
    updated.preferredIps.host = candPrefHost;
    applied.push("preferredHost");
  } else skipped.push("preferredHost");
  if (adoptIps) {
    updated.preferredIps.ips = candIps.slice(0, 10);
    updated.preferredIps.updatedAt = new Date().toISOString();
    applied.push("preferredIps");
  } else skipped.push("preferredIps");
  const nextPrefHost = normalizeHost(updated.preferredIps.host || "");
  const nextPrefIps = Array.isArray(updated.preferredIps.ips) ? updated.preferredIps.ips : [];
  if (nextPrefHost !== prevPrefHost
    || nextPrefIps.length !== prevPrefIps.length
    || nextPrefIps.some((ip, i) => ip !== prevPrefIps[i])) {
    // 优选入口或 IP 集合变化：清除旧巡检状态与告警，避免指向旧 IP 的陈旧告警
    updated.preferredIps.lastCheckAt = null;
    updated.preferredIps.lastCheckOk = null;
    updated.preferredIps.alerts = [];
    updated.preferredIps.baselineMs = 0;
  }

  if (want("ingressRules") && Array.isArray(cand.ingressRules) && cand.ingressRules.length) {
    const seen = new Set();
    const merged = [];
    for (const r of cand.ingressRules) {
      const h = normalizeHost(r.hostname);
      if (!h || seen.has(h)) continue;
      seen.add(h);
      merged.push({ hostname: h, service: r.service || `http://127.0.0.1:${DEFAULT_PROXY_PORT}`, ...(r.note ? { note: r.note } : {}) });
    }
    for (const r of updated.ingressRules) {
      const h = normalizeHost(r.hostname);
      if (h && !seen.has(h)) {
        seen.add(h);
        merged.push({ ...r, hostname: h });
      }
    }
    updated.ingressRules = merged.slice(0, 50);
    applied.push("ingressRules");
  } else skipped.push("ingressRules");

  if (want("tunnel") && (cand.tunnel?.name || cand.tunnel?.id || cand.bindings?.tunnelId)) {
    applied.push("tunnel");
  } else skipped.push("tunnel");

  // 绑定元数据：来自账号发现的非空值（仅本地保存，便于后续同步）
  const cb = cand.bindings || {};
  const ub = updated.syncConfig.bindings;
  for (const k of [
    "cloudflareAccountId", "zoneId", "zoneName", "primaryHost", "tunnelId", "tunnelName",
    "fallbackOrigin", "dnsAccountId", "dnsProvider", "dnsZone", "preferredHost",
  ]) {
    if (cb[k]) ub[k] = cb[k];
  }
  if (normalizeHost(updated.permanentDomain)) ub.primaryHost = normalizeHost(updated.permanentDomain);
  if (normalizeHost(updated.preferredIps.host)) ub.preferredHost = normalizeHost(updated.preferredIps.host);
  if (!ub.fallbackOrigin && ub.primaryHost) ub.fallbackOrigin = ub.primaryHost;

  return { config: updated, applied, skipped, diff };
}

// ---------- 账号资源只读发现（可注入 API，便于测试） ----------

function isAuthError(res) {
  const s = Number(res?.status) || 0;
  return s === 401 || s === 403;
}

export async function discoverFromApis(input = {}) {
  const {
    cfApi = null,
    dnsApi = null,
    cfAccount = null,
    dnsAccount = null,
    config = {},
    maxZones = 10,
    maxDnsZones = 8,
    nsLookup = null,
  } = input;

  if (!cfApi) return { ok: false, error: "尚未登录 Cloudflare 账号", authExpired: false };
  if (!dnsApi && !(dnsAccount && dnsAccount.provider === "cloudflare")) {
    return { ok: false, error: "尚未登录 DNS 账号", authExpired: false };
  }

  const errors = [];
  const zonesRes = await cfApi.listZones();
  if (!zonesRes?.ok) {
    return {
      ok: false,
      error: zonesRes?.error || "读取 Cloudflare zone 失败",
      authExpired: isAuthError(zonesRes),
      errors: [{ source: "cloudflare", stage: "listZones", message: zonesRes?.error || "失败" }],
    };
  }
  const zones = Array.isArray(zonesRes.result) ? zonesRes.result : [];

  // 隧道（需要 accountId；无权限 / 无账号时降级为空列表）
  const tunnels = [];
  const accountIds = [];
  if (cfAccount?.accountId) accountIds.push(cfAccount.accountId);
  if (typeof cfApi.listAccounts === "function") {
    try {
      const accRes = await cfApi.listAccounts();
      if (accRes?.ok && Array.isArray(accRes.result)) {
        for (const a of accRes.result) {
          if (a?.id && !accountIds.includes(a.id)) accountIds.push(a.id);
        }
      } else if (!accRes?.ok) {
        errors.push({ source: "cloudflare", stage: "listAccounts", message: accRes?.error || "读取账号列表失败" });
      }
    } catch (e) {
      errors.push({ source: "cloudflare", stage: "listAccounts", message: String(e?.message || e) });
    }
  }
  if (typeof cfApi.listTunnels === "function") {
    for (const accId of accountIds.slice(0, 5)) {
      try {
        const tRes = await cfApi.listTunnels(accId);
        if (tRes?.ok && Array.isArray(tRes.result)) {
          for (const t of tRes.result) {
            if (!t || t.deleted) continue;
            if (!tunnels.some((x) => x.id === t.id)) tunnels.push({ ...t, accountId: t.accountId || accId });
          }
        } else if (!tRes?.ok && tRes?.error) {
          errors.push({ source: "cloudflare", stage: "listTunnels", message: tRes.error });
        }
      } catch (e) {
        errors.push({ source: "cloudflare", stage: "listTunnels", message: String(e?.message || e) });
      }
    }
  }

  // Cloudflare DNS 记录
  const cfRecords = [];
  for (const z of zones.slice(0, maxZones)) {
    try {
      const r = await cfApi.listDnsRecords(z.id);
      if (r?.ok && Array.isArray(r.result)) {
        for (const rec of r.result) cfRecords.push({ ...rec, zoneId: z.id, zoneName: z.name });
      } else if (!r?.ok && r?.error) {
        errors.push({ source: "cloudflare", stage: "listDnsRecords", zone: z.name, message: r.error });
      }
    } catch (e) {
      errors.push({ source: "cloudflare", stage: "listDnsRecords", zone: z.name, message: String(e?.message || e) });
    }
  }

  // Cloudflare for SaaS 状态（失败仅降级提示）
  let saas = null;
  const existingPrefHost = normalizeHost(config?.preferredIps?.host || "");
  const saasZone = findZoneForHost(existingPrefHost, zones) || zones[0] || null;
  if (saasZone && typeof cfApi.getFallbackOrigin === "function") {
    try {
      const fb = await cfApi.getFallbackOrigin(saasZone.id);
      if (fb?.ok) {
        const ch = typeof cfApi.listCustomHostnames === "function" ? await cfApi.listCustomHostnames(saasZone.id) : { ok: true, result: [] };
        saas = {
          available: true,
          zoneId: saasZone.id,
          fallbackOrigin: normalizeHost(fb.result?.origin || ""),
          customHostnames: ch?.ok && Array.isArray(ch.result) ? ch.result : [],
        };
      } else if (fb?.code === 1456 || fb?.code === 1404) {
        saas = { available: false, zoneId: saasZone.id, code: fb.code, error: fb.error };
      }
    } catch (e) {
      errors.push({ source: "cloudflare", stage: "saas", message: String(e?.message || e) });
    }
  }

  // DNS 侧（ClouDNS 或同账号 Cloudflare DNS）
  let dnsZones = [];
  let dnsRecords = [];
  let dnsAuthExpired = false;
  const useCfForDns = dnsAccount?.provider === "cloudflare" || !dnsApi;
  if (useCfForDns) {
    dnsZones = zones;
    dnsRecords = cfRecords.map((r) => ({ ...r, zoneName: r.zoneName }));
  } else {
    const dzRes = await dnsApi.listZones();
    if (!dzRes?.ok) {
      return {
        ok: false,
        error: dzRes?.error || "读取 DNS zone 失败",
        authExpired: isAuthError(dzRes),
        errors: [{ source: "dns", stage: "listZones", message: dzRes?.error || "失败" }],
      };
    }
    dnsZones = Array.isArray(dzRes.result) ? dzRes.result : [];
    const preferredZoneName = normalizeHost(config?.syncConfig?.bindings?.dnsZone || "");
    const ordered = [...dnsZones].sort((a, b) => {
      const an = normalizeHost(a.name || a);
      const bn = normalizeHost(b.name || b);
      if (preferredZoneName && an === preferredZoneName) return -1;
      if (preferredZoneName && bn === preferredZoneName) return 1;
      return 0;
    });
    for (const z of ordered.slice(0, maxDnsZones)) {
      const zName = normalizeHost(z.name || z);
      try {
        const r = await dnsApi.listRecords(zName);
        if (r?.ok && Array.isArray(r.result)) {
          for (const rec of r.result) dnsRecords.push({ ...rec, zoneName: zName });
        } else if (!r?.ok && r?.error) {
          if (isAuthError(r)) dnsAuthExpired = true;
          errors.push({ source: "dns", stage: "listRecords", zone: zName, message: r.error });
        }
      } catch (e) {
        errors.push({ source: "dns", stage: "listRecords", zone: zName, message: String(e?.message || e) });
      }
    }
  }

  const candidate = deriveAutoFill({
    cfAccount,
    dnsAccount: dnsAccount || (useCfForDns ? { ...(cfAccount || {}), provider: "cloudflare" } : null),
    zones,
    tunnels,
    cfRecords,
    saas,
    dnsZones,
    dnsRecords,
    existingConfig: config,
  });
  const diff = compareAutoFill(config, candidate);

  // ClouDNS NS 委派检查（只读、非阻塞）
  let nsInfo = null;
  if (!useCfForDns && dnsAccount?.provider === "clouddns" && candidate?.bindings?.dnsZone && typeof dnsApi?.getZoneNs === "function") {
    const zoneName = candidate.bindings.dnsZone;
    try {
      const nsRes = await dnsApi.getZoneNs(zoneName);
      if (nsRes?.ok && Array.isArray(nsRes.result)) {
        const norm = (arr) => Array.from(new Set((arr || [])
          .map((x) => String(x || "").trim().toLowerCase().replace(/\.$/, ""))
          .filter(Boolean))).sort();
        const zoneNs = norm(nsRes.result);
        const lookupFn = typeof nsLookup === "function" ? nsLookup : resolveNs;
        let observed = null;
        try {
          const live = await lookupFn(zoneName);
          if (Array.isArray(live) && live.length) observed = norm(live);
        } catch {}
        const delegated = observed ? (zoneNs.length > 0 && zoneNs.every((ns) => observed.includes(ns))) : null;
        const note = delegated === false
          ? `NS 未委派到 ClouDNS（当前解析 NS：${observed.join(", ")}；ClouDNS 要求：${zoneNs.join(", ") || "无"}），请到域名注册商修改 NS；委派生效前建议先不要同步该 zone 解析`
          : delegated === true
            ? `NS 已委派到 ClouDNS（${zoneNs.join(", ")}）`
            : `NS 清单：${zoneNs.join(", ") || "未读取到"}（未能在线校验委派状态，不阻塞保存）`;
        nsInfo = { zone: zoneName, nameservers: zoneNs, observed, delegated, note };
      }
    } catch {}
    if (nsInfo) {
      candidate.ns = nsInfo;
      if (Array.isArray(candidate.evidence)) {
        candidate.evidence.push({
          field: "dnsNs",
          label: "NS 委派",
          value: nsInfo.nameservers.join(", ") || (nsInfo.observed ? nsInfo.observed.join(", ") : "未读取"),
          source: "clouddns",
          detail: nsInfo.note,
        });
      }
    }
  }

  return {
    ok: true,
    candidate,
    diff,
    evidence: candidate.evidence,
    ns: nsInfo || candidate.ns || null,
    errors,
    authExpired: dnsAuthExpired,
    discoveredAt: new Date().toISOString(),
    sources: {
      cloudflare: { zones: zones.length, tunnels: tunnels.length, records: cfRecords.length },
      dns: {
        provider: dnsAccount?.provider || (useCfForDns ? "cloudflare" : "clouddns"),
        zones: dnsZones.length,
        records: dnsRecords.length,
      },
    },
  };
}

export async function discoverWithAccounts(input = {}) {
  const { cfAccount = null, dnsAccount = null, config = {}, apis = null, fetchImpl = null, nsLookup = null } = input;
  if (!cfAccount || !cfAccount.credentials) {
    return { ok: false, error: "尚未登录 Cloudflare 账号", authExpired: false };
  }
  const cfApi = apis?.cfApi || createProviderApi("cloudflare", cfAccount.credentials, { fetchImpl });
  let dnsApi = apis?.dnsApi || null;
  let effectiveDnsAccount = dnsAccount;
  if (!effectiveDnsAccount) {
    effectiveDnsAccount = { ...cfAccount, provider: "cloudflare" };
    dnsApi = cfApi;
  } else if (effectiveDnsAccount.provider === "cloudflare") {
    dnsApi = cfApi;
  } else if (!dnsApi) {
    if (!effectiveDnsAccount.credentials) return { ok: false, error: "DNS 账号缺少凭据", authExpired: false };
    dnsApi = createProviderApi(effectiveDnsAccount.provider, effectiveDnsAccount.credentials, { fetchImpl });
  }
  return discoverFromApis({
    cfApi,
    dnsApi,
    cfAccount,
    dnsAccount: effectiveDnsAccount,
    config,
    nsLookup,
  });
}
