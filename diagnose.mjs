// magpie-portal-hub — 网络环境诊断、代理/Clash 规则生成与分层错误归因
//
// 解决实际部署中最容易踩的坑：
//   · 本机设置了 HTTP_PROXY / HTTPS_PROXY 但 NO_PROXY 漏了局域网/VPN/域名 → 请求静默超时
//   · Clash / mihomo 开启 TUN 模式后劫持 cloudflared 出站 7844 端口
//   · 401 无法区分来自 Portal Hub（ph- 密钥）还是 Magpie Gateway（网关密钥/CF 头未剥离）
//   · Cloudflare 530 / 1033 / 522 / 1000 / 1014 归因不明确

import { readFileSync } from "node:fs";
import { join } from "node:path";
import os from "node:os";

const HOME = process.env.USERPROFILE || os.homedir();
const SETTINGS_FILE = join(HOME, ".config", "magpie", "settings.json");

function splitNoProxy(raw) {
  return String(raw || "")
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function normalizeNoProxyEntry(entry) {
  let s = String(entry || "").trim().toLowerCase();
  s = s.replace(/^https?:\/\//, "").split("/")[0].split(":")[0];
  if (s.startsWith("*.")) s = s.slice(2);
  if (s.startsWith(".")) s = s.slice(1);
  return s;
}

// 判断 host（域名或 IP）是否被 no_proxy 列表覆盖
export function isHostCoveredByNoProxy(hostRaw, noProxyList) {
  const host = normalizeNoProxyEntry(hostRaw);
  if (!host) return false;
  const list = Array.isArray(noProxyList) ? noProxyList : splitNoProxy(noProxyList);
  for (const item of list) {
    const entry = normalizeNoProxyEntry(item);
    if (!entry) continue;
    if (entry === "*") return true;
    if (host === entry) return true;
    if (host.endsWith("." + entry)) return true;
    // IP 前缀段如 192.168.* / 172.16.* / 10.*
    if (entry.endsWith("*")) {
      const prefix = entry.slice(0, -1);
      if (host.startsWith(prefix)) return true;
    }
  }
  return false;
}

// 生成本机代理环境诊断报告
export function diagnoseProxyEnv(env = process.env, extraTargets = []) {
  const httpProxy = env.HTTP_PROXY || env.http_proxy || "";
  const httpsProxy = env.HTTPS_PROXY || env.https_proxy || "";
  const allProxy = env.ALL_PROXY || env.all_proxy || "";
  const noProxyRaw = env.NO_PROXY || env.no_proxy || "";
  const noProxyList = splitNoProxy(noProxyRaw);
  const activeProxy = httpsProxy || httpProxy || allProxy || "";
  const enabled = !!activeProxy;

  // 默认关注：回环、云隧道边缘、以及用户传入的目标（域名/IP/网段）
  const defaultTargets = [
    { host: "127.0.0.1", label: "本机回环" },
    { host: "localhost", label: "localhost" },
    { host: "198.41.192.1", label: "cloudflared 边缘 region1 (198.41.192.0/24)" },
    { host: "198.41.200.1", label: "cloudflared 边缘 region2 (198.41.200.0/24)" },
    { host: "argotunnel.com", label: "Cloudflare 隧道域名" },
  ];
  const targetList = [...defaultTargets];
  for (const t of Array.isArray(extraTargets) ? extraTargets : []) {
    if (!t) continue;
    const host = typeof t === "string" ? t : t.host;
    const label = typeof t === "string" ? t : (t.label || t.host);
    if (host) targetList.push({ host, label });
  }

  const uncovered = [];
  if (enabled) {
    for (const t of targetList) {
      if (!isHostCoveredByNoProxy(t.host, noProxyList)) {
        uncovered.push(t);
      }
    }
  }

  const warnings = [];
  if (enabled && uncovered.length) {
    warnings.push({
      level: "warn",
      code: "no_proxy_missing_targets",
      message: `检测到系统代理（${activeProxy}），但 NO_PROXY 未覆盖：${uncovered.map((x) => x.host).join("、")}，这些目标可能被代理劫持导致超时。`,
    });
  }

  // 推荐的 NO_PROXY 补全项
  const recommend = ["localhost", "127.0.0.1", "::1", "10.*", "172.16.*", "192.168.*", "198.41.192.*", "198.41.200.*", ".argotunnel.com", ".trycloudflare.com"];
  for (const t of extraTargets || []) {
    const host = typeof t === "string" ? t : t?.host;
    if (host && !recommend.some((r) => normalizeNoProxyEntry(r) === normalizeNoProxyEntry(host))) {
      recommend.push(host);
    }
  }
  const suggestedNoProxy = [...new Set([...noProxyList, ...recommend])].join(",");

  return {
    enabled,
    activeProxy,
    env: {
      httpProxy,
      httpsProxy,
      allProxy,
      noProxy: noProxyRaw,
      noProxyCount: noProxyList.length,
    },
    uncovered,
    warnings,
    suggestedNoProxy,
    clashRules: buildClashDirectRules(extraTargets),
  };
}

// 生成 Clash / mihomo TUN 直连规则片段
export function buildClashDirectRules(extraTargets = []) {
  const rules = [
    "PROCESS-NAME,cloudflared.exe,DIRECT",
    "DOMAIN-SUFFIX,argotunnel.com,DIRECT",
    "IP-CIDR,198.41.192.0/24,DIRECT,no-resolve",
    "IP-CIDR,198.41.200.0/24,DIRECT,no-resolve",
    "IP-CIDR6,2606:4700:a0::/48,DIRECT,no-resolve",
    "IP-CIDR6,2606:4700:a8::/48,DIRECT,no-resolve",
    "DOMAIN-SUFFIX,trycloudflare.com,DIRECT",
  ];
  for (const t of Array.isArray(extraTargets) ? extraTargets : []) {
    const host = typeof t === "string" ? t : t?.host;
    if (host && !/^(\d+\.){3}\d+$/.test(host) && !host.includes("*")) {
      rules.push(`DOMAIN-SUFFIX,${host},DIRECT`);
    }
  }
  return ["rules:", ...rules.map((r) => `  - ${r}`)].join("\n");
}

// 分层错误归因：区分 Portal Hub / Magpie Gateway / Cloudflare / 代理网络问题
export function classifyError(input = {}) {
  const status = Number(input.status) || 0;
  const body = String(input.body || input.message || input.error || "");
  const lower = body.toLowerCase();
  let parsedType = "";
  let parsedMsg = "";
  try {
    const j = JSON.parse(body);
    parsedType = String(j?.error?.type || j?.type || "");
    parsedMsg = String(j?.error?.message || j?.message || "");
  } catch {}
  const hay = `${lower} ${parsedType.toLowerCase()} ${parsedMsg.toLowerCase()}`;

  if (parsedType === "invalid_api_key" && (hay.includes("portal hub") || hay.includes("ph-") || hay.includes("固定密钥"))) {
    return {
      source: "portal-hub",
      layer: "auth",
      code: "portal_hub_invalid_key",
      summary: "Portal Hub 鉴权失败（401）",
      advice: "请使用 Portal Hub 面板签发的 ph- 固定密钥，而不是 Magpie Gateway key。",
    };
  }
  if (hay.includes("no api key was sent") || hay.includes("send a magpie gateway key") || (status === 401 && hay.includes("gateway key"))) {
    return {
      source: "magpie-gateway",
      layer: "gateway-auth",
      code: "gateway_missing_key",
      summary: "Magpie 网关鉴权失败（401）",
      advice: "请求被网关判为外部请求：检查 Portal Hub 反代是否剥离了 cf-ray / cdn-loop / x-forwarded-host / via 等请求头，或直连网关时带上 Gateway key。",
    };
  }
  if (hay.includes("invalid_api_key") || status === 401) {
    return {
      source: "unknown",
      layer: "auth",
      code: "unauthorized",
      summary: "未授权（401）",
      advice: "检查 API Key 是否正确、是否已过期或停用。",
    };
  }
  if (parsedType === "model_not_allowed" || hay.includes("model_not_allowed")) {
    return { source: "portal-hub", layer: "policy", code: "model_not_allowed", summary: "模型未在白名单中（403）", advice: "在 Portal Hub 面板勾选该模型，或调整单密钥模型策略。" };
  }
  if (parsedType === "ip_not_allowed" || hay.includes("ip_not_allowed") || hay.includes("来源 ip 不在")) {
    return { source: "portal-hub", layer: "policy", code: "ip_not_allowed", summary: "来源 IP 被访问控制拒绝（403）", advice: "将客户端出口 IP/CIDR 加入 Portal Hub 访问控制白名单。" };
  }
  if (parsedType === "host_not_allowed" || hay.includes("host_not_allowed")) {
    return { source: "portal-hub", layer: "policy", code: "host_not_allowed", summary: "入口域名不在密钥允许列表中（403）", advice: "在密钥策略中补充允许的 Host 域名，或更换对应入口的密钥。" };
  }
  if (parsedType === "path_not_allowed" || hay.includes("path_not_allowed")) {
    return { source: "portal-hub", layer: "policy", code: "path_not_allowed", summary: "请求路径不在密钥允许列表中（403）", advice: "检查密钥策略的允许路径配置（如仅 /v1/*）。" };
  }
  if (parsedType === "key_disabled" || parsedType === "key_expired" || parsedType === "rate_limit_exceeded") {
    return { source: "portal-hub", layer: "policy", code: parsedType, summary: `Portal Hub 密钥受限（${status}：${parsedType}）`, advice: "在密钥策略中重新启用、延期或提高限流上限。" };
  }
  if (status === 530 || hay.includes("1033") || hay.includes("tunnel not connected")) {
    return {
      source: "cloudflare",
      layer: "tunnel",
      code: "cf_tunnel_disconnected",
      summary: "Cloudflare 530 / 1033：隧道未连接",
      advice: "本机 cloudflared 服务或命名隧道未运行，请在服务页启动/修复 cloudflared 服务。",
    };
  }
  if (status === 522) {
    return {
      source: "cloudflare",
      layer: "origin",
      code: "cf_origin_timeout",
      summary: "Cloudflare 522：回源超时",
      advice: "Cloudflare for SaaS Fallback Origin 不能指向 Worker 占位 AAAA（100::）；请改为指向隧道入口域名（如 gw.example.com）。",
    };
  }
  if (status === 1000 || status === 1014 || hay.includes("error 1000") || hay.includes("error 1014")) {
    return {
      source: "cloudflare",
      layer: "dns",
      code: "cf_dns_or_cname_error",
      summary: `Cloudflare DNS 配置错误（${status || "1000/1014"}）`,
      advice: "域名未托管在 Cloudflare 或 CNAME 目标非法；国内优选场景请使用 Cloudflare for SaaS 自定义主机名。",
    };
  }
  if (status === 502 || parsedType === "bad_gateway") {
    return {
      source: "portal-hub",
      layer: "upstream",
      code: "bad_gateway",
      summary: "502 Bad Gateway：上游 Magpie 网关不可达",
      advice: "确认 Magpie 正在运行且 127.0.0.1:3425 网关正常监听。",
    };
  }
  if (status === 499) {
    return { source: "client", layer: "client", code: "client_aborted", summary: "客户端提前断开（499）", advice: "检查客户端超时设置或网络稳定性。" };
  }
  if (hay.includes("etimedout") || hay.includes("timeout") || hay.includes("deadline exceeded") || hay.includes("operation timed out")) {
    return {
      source: "network",
      layer: "network",
      code: "timeout",
      summary: "网络请求超时",
      advice: "检查本机代理环境变量（NO_PROXY）、Clash TUN 规则、VPN 单向回程路由或目标服务器出网策略。",
    };
  }
  if (hay.includes("econnrefused") || hay.includes("connection refused")) {
    return { source: "local", layer: "local", code: "connection_refused", summary: "连接被拒绝", advice: "本地服务/反代未启动或端口不匹配。" };
  }
  return {
    source: "unknown",
    layer: "unknown",
    code: "unknown",
    summary: status ? `HTTP ${status}` : (parsedMsg || body.slice(0, 120) || "未知错误"),
    advice: "请结合 Portal Hub 日志与端到端自检进一步定位。",
  };
}

// 综合网络与安全诊断（供面板、页面与 API 调用）
export function runNetworkDiagnose({
  env = process.env,
  permanentDomain = "",
  ingress = [],
  proxyPort = 3486,
  gatewayPort = 3425,
  keys = [],
  proxyStatus = null,
  service = null,
  recentRequests = [],
} = {}) {
  const targets = [];
  if (permanentDomain) {
    const h = String(permanentDomain).replace(/^https?:\/\//, "").split("/")[0];
    if (h) targets.push({ host: h, label: "永久域名" });
  }
  for (const r of ingress) {
    if (r?.hostname && !r.hostname.includes("*")) targets.push({ host: r.hostname, label: `ingress ${r.hostname}` });
  }
  const proxyEnv = diagnoseProxyEnv(env, targets);
  const warnings = [...proxyEnv.warnings];

  // 本地反代重试状态
  if (proxyStatus && proxyStatus.retrying) {
    warnings.push({
      level: "warn",
      code: "proxy_port_retrying",
      message: `本地反代端口 ${proxyStatus.port || proxyPort} 暂被占用，已重试 ${proxyStatus.attempt || 0} 次（${proxyStatus.error || "等待释放"}）。`,
    });
  }

  // 网关端口暴露检查
  const gatewayExposed = [];
  const nonLocal = [];
  for (const r of ingress) {
    const svc = String(r?.service || "");
    const m = svc.match(/^https?:\/\/(127\.0\.0\.1|localhost|\[?::1\]?):(\d+)/i);
    if (m && Number(m[2]) === Number(gatewayPort)) gatewayExposed.push(r.hostname || "(catch-all)");
    const non = svc.match(/^https?:\/\/([^/:]+)/i);
    if (non && !["127.0.0.1", "localhost", "::1"].includes(non[1].toLowerCase())) nonLocal.push(r.hostname || "(catch-all)");
  }
  if (gatewayExposed.length) {
    warnings.push({
      level: "danger",
      code: "ingress_points_to_gateway",
      message: `ingress 有入口直接指向网关端口 ${gatewayPort}（${gatewayExposed.join("、")}），会绕过 Portal Hub 鉴权。`,
    });
  }
  if (nonLocal.length) {
    warnings.push({
      level: "warn",
      code: "ingress_non_local_service",
      message: `ingress 含非本机转发目标：${nonLocal.join("、")}，请确认安全边界。`,
    });
  }
  if (permanentDomain && Array.isArray(keys) && keys.filter((k) => k && k.enabled !== false).length === 0) {
    warnings.push({
      level: "warn",
      code: "permanent_domain_without_key",
      message: "已配置永久域名，但当前没有启用中的 ph- 密钥，外部请求将全部 401。",
    });
  }
  if (service && service.supported && service.installed && service.state === "running" && service.connections === 0) {
    warnings.push({
      level: "warn",
      code: "tunnel_zero_connections",
      message: "cloudflared 服务在运行但当前无活跃隧道连接，请尝试重启服务或检查边缘 IP 优选配置。",
    });
  }

  // 最近失败请求的错误归因汇总
  const errorSamples = [];
  for (const r of Array.isArray(recentRequests) ? recentRequests : []) {
    if (!r || (Number(r.status) || 0) < 400) continue;
    const c = classifyError({ status: r.status, body: r.error || "", message: r.error || "" });
    errorSamples.push({ status: r.status, path: r.path, at: r.at, ...c });
  }
  const errorBuckets = new Map();
  for (const e of errorSamples) {
    const prev = errorBuckets.get(e.code) || { ...e, count: 0 };
    prev.count += 1;
    errorBuckets.set(e.code, prev);
  }

  return {
    ok: warnings.filter((w) => w.level === "danger").length === 0,
    proxyEnv,
    warnings,
    errorAttribution: [...errorBuckets.values()].slice(0, 10),
    summary: warnings.length
      ? `发现 ${warnings.length} 项诊断提示：${warnings.map((w) => w.message).join("；")}`
      : "网络与安全诊断通过",
  };
}

// 检查 Magpie 是否启用了开机/登录自启（Windows 读注册表 Run，跨平台给出提示）
export function readMagpieSettings() {
  try {
    return JSON.parse(readFileSync(SETTINGS_FILE, "utf8"));
  } catch {
    return null;
  }
}
