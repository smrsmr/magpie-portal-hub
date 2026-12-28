// magpie-portal-hub — Cloudflare Tunnel 多入口 Ingress 管理模块
//
// 负责：
//   · 解析 ~/.cloudflared/config.yml 的完整 ingress 规则列表（多 hostname / 多端口分流 / 通配符 / 兜底 404）
//   · 归一化与校验 ingress 规则（域名格式、service URL、冲突检测、安全防呆）
//   · 生成并 patch config.yml 的 ingress 段（保留顶部 tunnel / credentials-file / protocol 等键）
//   · 检测多入口安全风险（如误指向 127.0.0.1:3425 绕过 Portal Hub 鉴权）

import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import os from "node:os";

const HOME = process.env.USERPROFILE || os.homedir();
const USER_CF_CONFIG = process.env.PORTAL_HUB_CF_CONFIG || join(HOME, ".cloudflared", "config.yml");

const HOSTNAME_RE = /^(\*\.)?[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;

function stripQuotes(s) {
  return String(s || "").trim().replace(/^["']|["']$/g, "");
}

// 规范化主机名（去掉协议与路径、小写）
export function normalizeHostname(raw) {
  let s = stripQuotes(raw).toLowerCase();
  if (!s) return "";
  s = s.replace(/^https?:\/\//, "");
  const slash = s.indexOf("/");
  if (slash >= 0) s = s.slice(0, slash);
  const colon = s.indexOf(":");
  if (colon >= 0 && !s.includes("]")) s = s.slice(0, colon);
  return s;
}

export function isValidHostname(hostname) {
  const h = normalizeHostname(hostname);
  if (!h || h.length > 253) return false;
  return HOSTNAME_RE.test(h);
}

// 校验 ingress service 字符串：支持 http/https/ssh/tcp/rdp 与 http_status:xxx
export function normalizeService(raw) {
  const s = stripQuotes(raw);
  if (!s) return "";
  if (/^http_status:\d{3}$/i.test(s)) return s.toLowerCase();
  if (/^(https?|ssh|tcp|rdp):\/\/\S+$/i.test(s)) return s;
  return "";
}

// 从 service URL 提取本地端口（用于安全校验与体检）
export function parseServiceEndpoint(service) {
  const s = String(service || "").trim();
  if (!s) return { kind: "empty", host: null, port: null, protocol: null };
  const st = s.match(/^http_status:(\d{3})$/i);
  if (st) return { kind: "status", status: Number(st[1]), host: null, port: null, protocol: "http_status" };
  try {
    const u = new URL(s);
    const protocol = u.protocol.replace(/:$/, "").toLowerCase();
    const host = u.hostname.toLowerCase();
    const port = Number(u.port) || (protocol === "https" ? 443 : protocol === "http" ? 80 : null);
    const isLocal = host === "127.0.0.1" || host === "localhost" || host === "::1";
    return { kind: "url", host, port, protocol, isLocal };
  } catch {
    return { kind: "invalid", host: null, port: null, protocol: null };
  }
}

// 解析 config.yml 中的完整 ingress 列表（以及基础顶层字段）
export function parseTunnelConfigFull(text) {
  const src = String(text || "");
  const lines = src.split(/\r?\n/);
  const top = {
    tunnel: null,
    credentialsFile: null,
    protocol: null,
    edgeIpVersion: null,
  };
  const ingress = [];
  let inIngress = false;
  let current = null;

  const pushCurrent = () => {
    if (!current) return;
    if (current.hostname || current.service) {
      ingress.push({
        hostname: current.hostname ? normalizeHostname(current.hostname) : null,
        path: current.path || null,
        service: current.service || null,
        note: current.note || null,
      });
    }
    current = null;
  };

  for (const rawLine of lines) {
    const line = rawLine.replace(/\t/g, "  ");
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    if (/^ingress\s*:/i.test(line)) {
      inIngress = true;
      continue;
    }

    if (!inIngress) {
      const tm = line.match(/^\s*tunnel:\s*(.+?)\s*$/);
      const cm = line.match(/^\s*credentials-file:\s*(.+?)\s*$/);
      const pm = line.match(/^protocol:\s*(.+?)\s*$/);
      const vm = line.match(/^edge-ip-version:\s*(.+?)\s*$/);
      if (tm && top.tunnel === null) top.tunnel = stripQuotes(tm[1]);
      if (cm && top.credentialsFile === null) top.credentialsFile = stripQuotes(cm[1]);
      if (pm && top.protocol === null) top.protocol = stripQuotes(pm[1]);
      if (vm && top.edgeIpVersion === null) top.edgeIpVersion = stripQuotes(vm[1]);
      continue;
    }

    // 退出 ingress 块：遇到顶格且非 ingress 的键
    if (!/^\s/.test(line) && /^[A-Za-z0-9_-]+\s*:/.test(line)) {
      pushCurrent();
      inIngress = false;
      continue;
    }

    // 列表项起始 "- ..."
    const listStart = line.match(/^\s*-\s*(.*)$/);
    if (listStart) {
      pushCurrent();
      current = {};
      const rest = listStart[1].trim();
      const kv = rest.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
      if (kv) {
        const k = kv[1].toLowerCase();
        const v = stripQuotes(kv[2]);
        if (k === "hostname") current.hostname = v;
        else if (k === "service") current.service = v;
        else if (k === "path") current.path = v;
      }
      continue;
    }

    // 列表项内部属性
    if (current) {
      const kv = line.match(/^\s+([A-Za-z0-9_-]+):\s*(.*)$/);
      if (kv) {
        const k = kv[1].toLowerCase();
        const v = stripQuotes(kv[2]);
        if (k === "hostname") current.hostname = v;
        else if (k === "service") current.service = v;
        else if (k === "path") current.path = v;
      }
    }
  }
  pushCurrent();

  const firstHostRule = ingress.find((r) => r.hostname) || ingress[0] || null;
  return {
    ...top,
    ingress,
    hostname: firstHostRule?.hostname || null,
    service: firstHostRule?.service || null,
    hostnames: ingress.map((r) => r.hostname).filter(Boolean),
  };
}

export function readIngressConfig(path = USER_CF_CONFIG) {
  if (!existsSync(path)) {
    return { exists: false, path, tunnel: null, credentialsFile: null, protocol: null, edgeIpVersion: null, ingress: [], hostname: null, service: null, hostnames: [] };
  }
  try {
    const text = readFileSync(path, "utf8");
    return { exists: true, path, ...parseTunnelConfigFull(text) };
  } catch (e) {
    return { exists: false, path, error: String(e?.message || e).slice(0, 200), tunnel: null, credentialsFile: null, protocol: null, edgeIpVersion: null, ingress: [], hostname: null, service: null, hostnames: [] };
  }
}

// 归一化 ingress 规则数组（过滤无效项、去重、补齐 hostname 小写）
export function normalizeIngressRules(rawList, defaultProxyPort = 3486) {
  const list = Array.isArray(rawList) ? rawList : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const host = normalizeHostname(item.hostname || "");
    const svc = normalizeService(item.service || "");
    if (!host && !svc) continue;
    if (host && !isValidHostname(host)) continue;
    if (svc && !normalizeService(svc)) continue;
    const key = `${host || "*"}|${item.path || ""}|${svc || "http_status:404"}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const rule = { hostname: host || null, service: svc || null };
    if (item.path && typeof item.path === "string") rule.path = item.path.trim();
    if (item.note && typeof item.note === "string") rule.note = item.note.trim().slice(0, 80);
    out.push(rule);
  }
  return out;
}

// 构建标准 ingress 规则列表：
//   · 主域名（若提供）始终映射到 Portal Hub 反代端口 http://127.0.0.1:<proxyPort>
//   · 合并额外规则（多域名 / 自定义主机名 / 本地 Web 分流 / 通配符）
//   · 末尾始终包含 - service: http_status:404 兜底
export function buildEffectiveIngressRules({ permanentDomain = "", extraRules = [], proxyPort = 3486 } = {}) {
  const rules = [];
  const seenHosts = new Set();

  const primaryHost = normalizeHostname(permanentDomain);
  if (primaryHost && isValidHostname(primaryHost)) {
    rules.push({ hostname: primaryHost, service: `http://127.0.0.1:${proxyPort}` });
    seenHosts.add(primaryHost);
  }

  const normalizedExtra = normalizeIngressRules(extraRules, proxyPort);
  for (const r of normalizedExtra) {
    if (!r.hostname) {
      // 纯兜底规则（http_status 或 catch-all 服务）：只保留第一个兜底
      if (!rules.some((x) => !x.hostname)) rules.push(r);
      continue;
    }
    // 重复 hostname：主域名不可被覆盖；额外规则同 hostname 后者覆盖前者
    const existingIdx = rules.findIndex((x) => x.hostname === r.hostname && (x.path || "") === (r.path || ""));
    if (existingIdx >= 0) {
      if (r.hostname === primaryHost && !r.path) continue;
      rules[existingIdx] = { ...rules[existingIdx], ...r };
      continue;
    }
    rules.push(r);
    seenHosts.add(r.hostname);
  }

  // 去掉非末尾的 catch-all 规则，确保最终以 http_status:404 兜底
  const hostRules = rules.filter((r) => r.hostname);
  const nonHostFallback = rules.find((r) => !r.hostname && r.service && r.service !== "http_status:404");
  const finalRules = [...hostRules];
  if (nonHostFallback) finalRules.push(nonHostFallback);
  if (!finalRules.some((r) => !r.hostname && r.service === "http_status:404")) {
    finalRules.push({ service: "http_status:404" });
  }
  return finalRules;
}

// 将 ingress 规则写回 config.yml 文本，保留 ingress 之前的顶层配置（tunnel/credentials-file/protocol 等）
export function patchTunnelIngressText(text, rules) {
  const src = String(text || "");
  const eol = src.includes("\r\n") ? "\r\n" : "\n";
  const hadTrailingEol = /(?:\r?\n)$/.test(src);
  const lines = src.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === "") lines.pop();

  const ingressIdx = lines.findIndex((l) => /^ingress\s*:/i.test(l));
  const headLines = ingressIdx >= 0 ? lines.slice(0, ingressIdx) : lines.slice();
  // 去掉头部尾部多余空行
  while (headLines.length && headLines[headLines.length - 1].trim() === "") headLines.pop();

  const ingressLines = ["ingress:"];
  const clean = normalizeIngressRules(rules);
  for (const r of clean) {
    if (r.hostname) {
      ingressLines.push(`  - hostname: ${r.hostname}`);
      if (r.path) ingressLines.push(`    path: ${r.path}`);
      ingressLines.push(`    service: ${r.service || "http_status:404"}`);
    } else {
      ingressLines.push(`  - service: ${r.service || "http_status:404"}`);
    }
  }
  // 确保末尾存在兜底 404
  const hasFallback = clean.some((r) => !r.hostname && r.service === "http_status:404");
  if (!hasFallback) ingressLines.push("  - service: http_status:404");

  const outLines = [...headLines, ...ingressLines];
  let out = outLines.join(eol);
  if (hadTrailingEol || !out.endsWith(eol)) out += eol;
  return out;
}

export function applyIngressToConfigFile(rules, configPath = USER_CF_CONFIG) {
  try {
    if (!existsSync(configPath)) {
      return { ok: false, path: configPath, error: `未找到配置文件 ${configPath}` };
    }
    const before = readFileSync(configPath, "utf8");
    const after = patchTunnelIngressText(before, rules);
    const changed = after !== before;
    if (changed) {
      const tmp = configPath + ".tmp";
      writeFileSync(tmp, after, "utf8");
      renameSync(tmp, configPath);
    }
    return { ok: true, path: configPath, changed };
  } catch (e) {
    return { ok: false, path: configPath, error: String(e?.message || e).slice(0, 200) };
  }
}

// 多入口安全防呆检查：
//   · 是否把 ingress 直接指向网关端口 3425（绕过 Portal Hub 鉴权/白名单/日志）
//   · 永久域名模式下是否存在启用的 ph- 密钥
//   · 是否配置了兜底 404
export function checkIngressSecurity({ ingress = [], proxyPort = 3486, gatewayPort = 3425, permanentDomain = "", keys = [] } = {}) {
  const warnings = [];
  const gatewayExposed = [];
  const nonLocal = [];

  for (const r of ingress) {
    const ep = parseServiceEndpoint(r.service);
    if (ep.kind === "url") {
      if (ep.isLocal && ep.port === gatewayPort) {
        gatewayExposed.push(r.hostname || "(catch-all)");
      }
      if (!ep.isLocal && ep.host) {
        nonLocal.push({ hostname: r.hostname || "(catch-all)", service: r.service, host: ep.host, port: ep.port });
      }
    }
  }

  if (gatewayExposed.length) {
    warnings.push({
      level: "danger",
      code: "ingress_points_to_gateway",
      message: `ingress 有入口直接指向本机网关端口 ${gatewayPort}（${gatewayExposed.join("、")}），会绕过 Portal Gateway 鉴权/白名单/日志，请改为反代端口 ${proxyPort}。`,
    });
  }
  if (nonLocal.length) {
    warnings.push({
      level: "warn",
      code: "ingress_non_local_service",
      message: `ingress 存在非本机转发目标：${nonLocal.map((x) => `${x.hostname} → ${x.service}`).join("；")}，请确认不会暴露内网未授权服务。`,
    });
  }

  const hasFallback = ingress.some((r) => !r.hostname && String(r.service || "").toLowerCase().startsWith("http_status:"));
  if (ingress.length > 0 && !hasFallback) {
    warnings.push({
      level: "warn",
      code: "ingress_missing_fallback",
      message: "ingress 缺少末尾兜底规则（- service: http_status:404），未知域名可能匹配到非预期服务。",
    });
  }

  const domain = normalizeHostname(permanentDomain);
  const activeKeys = Array.isArray(keys) ? keys.filter((k) => k && k.enabled !== false) : [];
  if (domain && activeKeys.length === 0) {
    warnings.push({
      level: "warn",
      code: "permanent_domain_without_key",
      message: "已配置永久域名，但当前没有启用中的 Portal Gateway 固定密钥（ph-），所有外部请求将被 401 拒绝。",
    });
  }

  return {
    ok: warnings.filter((w) => w.level === "danger").length === 0,
    warnings,
    gatewayExposed,
    nonLocal,
  };
}

export function getIngressOverview(opts = {}) {
  const cfgPath = opts.configPath || USER_CF_CONFIG;
  const parsed = readIngressConfig(cfgPath);
  const proxyPort = Number(opts.proxyPort) || 3486;
  const gatewayPort = Number(opts.gatewayPort) || 3425;
  const security = checkIngressSecurity({
    ingress: parsed.ingress || [],
    proxyPort,
    gatewayPort,
    permanentDomain: opts.permanentDomain || "",
    keys: opts.keys || [],
  });
  return {
    configPath: cfgPath,
    exists: parsed.exists,
    tunnel: parsed.tunnel,
    credentialsFile: parsed.credentialsFile,
    protocol: parsed.protocol,
    edgeIpVersion: parsed.edgeIpVersion,
    ingress: parsed.ingress || [],
    hostnames: parsed.hostnames || [],
    proxyPort,
    gatewayPort,
    security,
  };
}
