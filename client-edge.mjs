// magpie-portal-hub — 客户端入口侧优选 IP 扫描、多入口对比测速与优选漂移巡检
//
// 与 edge.mjs（cloudflared 出站 7844 边缘优选）互补：
//   本模块负责「调用端入口侧」的 443 端口测速：
//   · 对 Cloudflare 公开 IPv4 网段抽样，用目标域名做 SNI/Host 探测 TLS + TTFB
//   · 选出延迟最低的 N 个 IP，导出 /etc/hosts 片段与 DNS A 记录清单
//   · 保存优选 IP 配置并做漂移巡检（不可达或延迟明显劣化时产出告警）
//   · 多入口横向对比测速（主域名 / 自定义域名 / LAN / 本地反代），计算提速幅度

import { request as httpsRequest } from "node:https";
import { request as httpRequest } from "node:http";
import { lookup as dnsLookup } from "node:dns/promises";
import { connect as netConnect } from "node:net";
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import os from "node:os";
import { isIP } from "node:net";
import { loadConfig, saveConfig } from "./models.mjs";

const HOME = process.env.USERPROFILE || os.homedir();
const MAGPIE_CACHE = join(HOME, ".cache", "magpie");
const SCAN_STATE_FILE = process.env.PORTAL_HUB_CLIENT_EDGE_FILE || join(MAGPIE_CACHE, "portal-hub-client-edge-test.json");

// Cloudflare 公开 IPv4 网段（按 /24 抽样）
export const CF_CLIENT_CIDRS = [
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "162.158.0.0/15",
  "131.0.72.0/22",
  "108.162.192.0/18",
  "141.101.64.0/18",
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "188.114.96.0/20",
  "190.93.240.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
];

function ipToInt(ip) {
  const parts = String(ip || "").split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function intToIp(n) {
  return [((n >>> 24) & 255), ((n >>> 16) & 255), ((n >>> 8) & 255), (n & 255)].join(".");
}

// 把 IPv4 CIDR 展开为全部 /24 前缀（用于抽样扫描，避免单次扫描数万 IP）
export function expandCidrPrefixes(cidr, maxPrefixes = 64) {
  const m = String(cidr || "").trim().match(/^(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\/(\d{1,2})$/);
  if (!m) return [];
  const base = ipToInt(m[1]);
  const prefix = Number(m[2]);
  if (base === null || prefix < 8 || prefix > 24) return [];
  const count = Math.min(maxPrefixes, 2 ** (24 - prefix));
  const start = (base & (prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0)) >>> 0;
  const out = [];
  for (let i = 0; i < count; i++) {
    const net = (start + i * 256) >>> 0;
    out.push(`${(net >>> 24) & 255}.${(net >>> 16) & 255}.${(net >>> 8) & 255}.0/24`);
  }
  return out;
}

// 从 CIDR 列表抽样生成候选 IP 列表（每个 /24 取若干 IP，如 64、128 等常见边缘地址）
export function sampleCandidateIps(cidrs = CF_CLIENT_CIDRS, opts = {}) {
  const per24 = Math.min(16, Math.max(1, Number(opts.samplePer24) || 1));
  const offsets = per24 === 1 ? [1] : (per24 === 2 ? [1, 128] : Array.from({ length: per24 }, (_, i) => 1 + Math.floor((i * 253) / per24)));
  const maxTotal = Math.min(2000, Math.max(16, Number(opts.maxTotal) || 1024));
  const out = [];
  const seen = new Set();
  for (const cidr of Array.isArray(cidrs) && cidrs.length ? cidrs : CF_CLIENT_CIDRS) {
    const prefixes = expandCidrPrefixes(cidr, 64);
    for (const p of prefixes) {
      const base = ipToInt(p.replace(/\.0\/24$/, ".0"));
      if (base === null) continue;
      for (const off of offsets) {
        const ip = intToIp((base + off) >>> 0);
        if (seen.has(ip)) continue;
        seen.add(ip);
        out.push(ip);
        if (out.length >= maxTotal) return out;
      }
    }
  }
  return out;
}

function normalizeHostInput(raw) {
  let s = String(raw || "").trim().toLowerCase();
  s = s.replace(/^https?:\/\//, "").split("/")[0];
  const colon = s.indexOf(":");
  if (colon >= 0) s = s.slice(0, colon);
  return s;
}

// 对单个 Cloudflare 边缘 IP 做 TLS + TTFB 探测（直连，不走代理）
export function probeClientEdgeIp(host, ip, opts = {}) {
  const port = Number(opts.port) || 443;
  const timeoutMs = Math.min(10000, Math.max(300, Number(opts.timeoutMs) || 2500));
  const path = opts.path || "/portal-hub/health";
  const rejectUnauthorized = opts.rejectUnauthorized !== false;
  const started = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    let tcpMs = null;
    let tlsMs = null;
    let ttfbMs = null;
    const done = (res) => {
      if (settled) return;
      settled = true;
      try { req.destroy(); } catch {}
      resolve({ ip, host, ...res });
    };
    let req;
    try {
      req = httpsRequest(
        {
          host: ip,
          port,
          servername: host,
          path,
          method: "GET",
          agent: false,
          rejectUnauthorized,
          headers: { host, "user-agent": "portal-hub-client-edge-scan" },
          timeout: timeoutMs,
        },
        (res) => {
          ttfbMs = Date.now() - started;
          const status = res.statusCode || 0;
          res.resume();
          res.on("end", () => {
            const totalMs = Date.now() - started;
            // 2xx/401/403/404 均说明该 IP 可路由到目标站点（401 为 Portal Hub 正常鉴权）
            const ok = (status >= 200 && status < 500);
            done({
              ok,
              status,
              ms: totalMs,
              totalMs,
              tcpMs,
              tlsMs,
              ttfbMs,
              error: ok ? null : `HTTP ${status}`,
            });
          });
          res.on("error", (e) => done({ ok: false, status, ms: Date.now() - started, totalMs: Date.now() - started, tcpMs, tlsMs, ttfbMs, error: String(e?.message || e) }));
        }
      );
    } catch (e) {
      return done({ ok: false, status: 0, ms: null, totalMs: null, tcpMs: null, tlsMs: null, ttfbMs: null, error: String(e?.message || e) });
    }

    req.on("socket", (sock) => {
      sock.once("connect", () => { tcpMs = Date.now() - started; });
      sock.once("secureConnect", () => { tlsMs = Date.now() - started; });
    });
    req.on("timeout", () => {
      try { req.destroy(); } catch {}
      done({ ok: false, status: 0, ms: null, totalMs: null, tcpMs, tlsMs, ttfbMs, error: "timeout" });
    });
    req.on("error", (e) => {
      done({ ok: false, status: 0, ms: null, totalMs: null, tcpMs, tlsMs, ttfbMs, error: String(e?.message || e) });
    });
    req.end();
  });
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export function buildClientHostsSnippet(host, ips = []) {
  const h = normalizeHostInput(host);
  if (!h || !ips.length) return "";
  return [
    `# >>> portal-hub client-edge ${h} >>>`,
    ...ips.map((ip) => `${ip} ${h}`),
    `# <<< portal-hub client-edge ${h} <<<`,
  ].join("\n");
}

export function buildDnsARecords(host, ips = [], ttl = 300) {
  const h = normalizeHostInput(host);
  return ips.map((ip) => ({ type: "A", name: h, value: ip, ttl }));
}

const emptyScanState = () => ({
  running: false,
  host: "",
  startedAt: null,
  finishedAt: null,
  tested: 0,
  total: 0,
  availableCount: 0,
  results: [],
  p50: null,
  p95: null,
  elapsedMs: null,
  error: null,
});

let scanState = emptyScanState();
let activeScan = null;

function loadScanState() {
  try {
    const j = JSON.parse(readFileSync(SCAN_STATE_FILE, "utf8"));
    if (j && typeof j === "object" && Array.isArray(j.results)) {
      scanState = {
        ...emptyScanState(),
        ...j,
        running: false,
        results: j.results.filter((r) => r && typeof r.ip === "string" && Number.isFinite(Number(r.ms))).slice(0, 100),
      };
    }
  } catch {}
}

function saveScanState() {
  try {
    mkdirSync(MAGPIE_CACHE, { recursive: true });
    const tmp = SCAN_STATE_FILE + ".tmp";
    const { running, ...rest } = scanState;
    writeFileSync(tmp, JSON.stringify(rest, null, 2), "utf8");
    renameSync(tmp, SCAN_STATE_FILE);
  } catch {}
}

loadScanState();

export function getClientEdgeState() {
  return {
    ...scanState,
    results: Array.isArray(scanState.results) ? scanState.results.map((r) => ({ ...r })) : [],
    hostsSnippet: buildClientHostsSnippet(scanState.host, (scanState.results || []).slice(0, 3).map((r) => r.ip)),
    dnsARecords: buildDnsARecords(scanState.host, (scanState.results || []).slice(0, 3).map((r) => r.ip)),
  };
}

// 扫描客户端入口侧 Cloudflare 优选 IP
export async function runClientEdgeScan(opts = {}) {
  const host = normalizeHostInput(opts.host);
  if (!host || !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(host)) {
    return { ok: false, error: "请提供有效的目标域名（例如 api.cf.example.com）" };
  }
  if (activeScan) {
    return { ok: false, error: "客户端优选测速进行中，请稍候", running: true, ...getClientEdgeState() };
  }
  const cidrs = Array.isArray(opts.cidrs) && opts.cidrs.length ? opts.cidrs : CF_CLIENT_CIDRS;
  const samplePer24 = opts.deep === true ? 4 : (Number(opts.samplePer24) || 1);
  const maxTotal = Number(opts.maxTotal) || (opts.deep === true ? 1200 : 512);
  const ips = Array.isArray(opts.ips) && opts.ips.length
    ? opts.ips.filter((x) => isIP(String(x || "")) === 4)
    : sampleCandidateIps(cidrs, { samplePer24, maxTotal });
  const timeoutMs = Math.min(10000, Math.max(300, Number(opts.timeoutMs) || 1500));
  const concurrency = Math.min(128, Math.max(1, Number(opts.concurrency) || 64));
  const limit = Math.min(100, Math.max(1, Number(opts.limit) || 20));
  const probe = typeof opts.probe === "function"
    ? opts.probe
    : (ip, o) => probeClientEdgeIp(host, ip, o);

  const started = Date.now();
  scanState = {
    ...emptyScanState(),
    running: true,
    host,
    startedAt: started,
    total: ips.length,
  };

  activeScan = (async () => {
    const okResults = [];
    let cursor = 0;
    const worker = async () => {
      while (cursor < ips.length) {
        const ip = ips[cursor++];
        let r;
        try { r = await probe(ip, { timeoutMs }); }
        catch { r = { ip, ok: false, ms: null }; }
        scanState.tested += 1;
        if (r && r.ok && Number.isFinite(Number(r.ms))) {
          okResults.push({
            ip,
            ms: Math.round(Number(r.ms)),
            status: Number(r.status) || 0,
            tcpMs: Number.isFinite(r.tcpMs) ? r.tcpMs : null,
            tlsMs: Number.isFinite(r.tlsMs) ? r.tlsMs : null,
            ttfbMs: Number.isFinite(r.ttfbMs) ? r.ttfbMs : null,
          });
        }
      }
    };
    const workers = Array.from({ length: Math.min(concurrency, Math.max(1, ips.length)) }, () => worker());
    await Promise.all(workers);
    okResults.sort((a, b) => a.ms - b.ms || a.ip.localeCompare(b.ip));
    const sortedMs = okResults.map((r) => r.ms);
    scanState.results = okResults.slice(0, limit);
    scanState.availableCount = okResults.length;
    scanState.p50 = percentile(sortedMs, 50);
    scanState.p95 = percentile(sortedMs, 95);
    scanState.finishedAt = Date.now();
    scanState.elapsedMs = scanState.finishedAt - started;
    scanState.running = false;
    saveScanState();
    const topIps = scanState.results.slice(0, 3).map((r) => r.ip);
    return {
      ok: true,
      host,
      results: scanState.results.map((r) => ({ ...r })),
      tested: scanState.tested,
      total: scanState.total,
      availableCount: scanState.availableCount,
      p50: scanState.p50,
      p95: scanState.p95,
      elapsedMs: scanState.elapsedMs,
      at: scanState.finishedAt,
      hostsSnippet: buildClientHostsSnippet(host, topIps),
      dnsARecords: buildDnsARecords(host, topIps),
    };
  })();

  try {
    return await activeScan;
  } catch (e) {
    scanState.running = false;
    scanState.error = String(e?.message || e).slice(0, 200);
    scanState.finishedAt = Date.now();
    saveScanState();
    return { ok: false, error: scanState.error };
  } finally {
    activeScan = null;
  }
}

// ---------- 优选 IP 配置与漂移巡检 ----------

export function getPreferredIpsConfig() {
  return loadConfig().preferredIps || { host: "", ips: [], baselineMs: 0, updatedAt: null, lastCheckAt: null, lastCheckOk: null, alerts: [] };
}

export function savePreferredIpsConfig({ host, ips, baselineMs } = {}) {
  const cfg = loadConfig();
  const cleanHost = normalizeHostInput(host || cfg.preferredIps?.host || "");
  const cleanIps = (Array.isArray(ips) ? ips : [])
    .map((x) => String(x || "").trim())
    .filter((x) => isIP(x) === 4)
    .filter((x, i, arr) => arr.indexOf(x) === i)
    .slice(0, 10);
  const prev = cfg.preferredIps || {};
  const prevIps = Array.isArray(prev.ips) ? prev.ips.map((x) => String(x || "").trim()) : [];
  const sameTarget = prev.host === cleanHost
    && prevIps.length === cleanIps.length
    && prevIps.every((ip, i) => ip === cleanIps[i]);
  const now = new Date().toISOString();
  cfg.preferredIps = {
    host: cleanHost,
    ips: cleanIps,
    baselineMs: Number.isFinite(Number(baselineMs)) && Number(baselineMs) > 0
      ? Math.round(Number(baselineMs))
      : (sameTarget && Number(prev.baselineMs) > 0 ? Number(prev.baselineMs) : 0),
    updatedAt: now,
    lastCheckAt: sameTarget ? (prev.lastCheckAt || null) : null,
    lastCheckOk: sameTarget ? (prev.lastCheckOk ?? null) : null,
    alerts: sameTarget && Array.isArray(prev.alerts)
      ? prev.alerts.filter((a) => a && (!a.ip || cleanIps.includes(a.ip)))
      : [],
  };
  saveConfig(cfg);
  return cfg.preferredIps;
}

// 巡检当前优选 IP 是否可用及延迟是否劣化（thresholdMs 默认 2000ms；劣化比例默认 2.2 倍基线）
// 失败或明显偏慢自动重试（默认 2 次，间隔 250ms）并取最快成功结果，避免瞬时抖动误报；4xx / 2xx 视为边缘可达
export async function checkPreferredIps(opts = {}) {
  const cfg = loadConfig();
  const pref = cfg.preferredIps || {};
  const host = normalizeHostInput(opts.host || pref.host || "");
  const ips = Array.isArray(opts.ips) && opts.ips.length ? opts.ips : (pref.ips || []);
  if (!host || !ips.length) {
    return { ok: false, error: "尚未配置优选 IP（请先执行扫描并保存）", host, ips, alerts: [] };
  }
  const timeoutMs = Math.min(10000, Math.max(300, Number(opts.timeoutMs) || 4000));
  const attempts = Math.min(3, Math.max(1, Number(opts.attempts) || 2));
  const retryDelayMs = Math.max(0, Math.min(2000, opts.retryDelayMs === undefined ? 250 : Number(opts.retryDelayMs) || 0));
  const thresholdMs = Math.max(200, Number(opts.thresholdMs) || 2000);
  const baseline = Number(pref.baselineMs) || 0;
  const driftRatio = Math.max(1.2, Number(opts.driftRatio) || 2.2);
  const probe = typeof opts.probe === "function"
    ? opts.probe
    : (ip, o) => probeClientEdgeIp(host, ip, o);
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const goodEnough = (r) => !!r?.ok && Number.isFinite(Number(r?.ms))
    && Number(r.ms) <= thresholdMs
    && (baseline <= 0 || Number(r.ms) <= baseline * driftRatio);

  const probeWithRetry = async (ip) => {
    let bestOk = null;
    let last = null;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      let r;
      try { r = await probe(ip, { timeoutMs }); }
      catch (e) { r = { ip, ok: false, error: String(e?.message || e) }; }
      last = r && typeof r === "object" ? r : { ip, ok: false, error: "empty" };
      if (last.ok && Number.isFinite(Number(last.ms))) {
        if (!bestOk || Number(last.ms) < Number(bestOk.ms)) bestOk = last;
      }
      if (goodEnough(last)) break;
      if (attempt < attempts && retryDelayMs > 0) await sleep(retryDelayMs);
    }
    return bestOk || last;
  };

  // 各 IP 并发探测（保留输入顺序），每个失败 / 偏慢项单独重试，避免单次瞬时抖动误报
  const probed = await Promise.all(ips.map((ip) => probeWithRetry(ip)));
  const results = [];
  const alerts = [];
  probed.forEach((r, idx) => {
    const ip = ips[idx];
    const status = Number(r?.status) || 0;
    const entry = { ip, ok: !!r?.ok, ms: Number.isFinite(Number(r?.ms)) ? Math.round(Number(r.ms)) : null, status, error: r?.error || null };
    results.push(entry);
    if (!entry.ok) {
      if (status >= 500) {
        alerts.push({
          level: "warn",
          code: "preferred_ip_origin_error",
          ip,
          status,
          message: `优选 IP ${ip} 返回 HTTP ${status}（边缘可连通，疑似隧道 / 源站异常）`,
        });
      } else {
        alerts.push({ level: "warn", code: "preferred_ip_down", ip, message: `优选 IP ${ip} 不可达（${entry.error || "失败"}）` });
      }
    } else if (entry.ms > thresholdMs || (baseline > 0 && entry.ms > baseline * driftRatio)) {
      alerts.push({
        level: "warn",
        code: "preferred_ip_slow",
        ip,
        ms: entry.ms,
        message: `优选 IP ${ip} 延迟劣化：${entry.ms}ms（基线 ${baseline || "—"}ms / 阈值 ${thresholdMs}ms）`,
      });
    }
  });
  const okCount = results.filter((r) => r.ok).length;
  const ok = okCount > 0 && alerts.length === 0;
  const now = new Date().toISOString();
  cfg.preferredIps = {
    ...pref,
    host,
    ips,
    baselineMs: baseline || (okCount ? Math.min(...results.filter((r) => r.ok).map((r) => r.ms)) : 0),
    lastCheckAt: now,
    lastCheckOk: ok,
    alerts,
  };
  saveConfig(cfg);
  return { ok, host, ips, results, okCount, alerts, checkedAt: now };
}

// ---------- 多入口横向对比测速 ----------

function probeSingleEntry(urlRaw, opts = {}) {
  const raw = String(urlRaw || "").trim().replace(/\/+$/, "");
  if (!raw) return Promise.resolve({ ok: false, totalMs: null, error: "无效地址" });
  const healthUrl = raw + "/portal-hub/health";
  const timeoutMs = Math.min(15000, Math.max(500, Number(opts.timeoutMs) || 6000));
  const started = Date.now();
  let tcpMs = null;
  let tlsMs = null;
  let ttfbMs = null;
  let dnsMs = null;
  return new Promise((resolve) => {
    let settled = false;
    let req = null;
    const done = (res) => {
      if (settled) return;
      settled = true;
      try { req?.destroy(); } catch {}
      resolve({ url: raw, ...res });
    };
    try {
      const u = new URL(healthUrl);
      const isHttps = u.protocol === "https:";
      const host = opts.pinIp && isIP(opts.pinIp) ? opts.pinIp : u.hostname;
      const port = Number(u.port) || (isHttps ? 443 : 80);
      const headers = { host: u.host, "user-agent": "portal-hub-benchmark" };
      const mod = isHttps ? httpsRequest : httpRequest;
      req = mod(
        {
          host,
          port,
          path: u.pathname + u.search,
          method: "GET",
          agent: false,
          rejectUnauthorized: opts.rejectUnauthorized !== false,
          headers,
          timeout: timeoutMs,
          ...(isHttps ? { servername: u.hostname } : {}),
        },
        (res) => {
          ttfbMs = Date.now() - started;
          res.resume();
          res.on("end", () => {
            const totalMs = Date.now() - started;
            const status = res.statusCode || 0;
            done({ ok: status >= 200 && status < 400, status, totalMs, tcpMs, tlsMs, ttfbMs, dnsMs, error: null });
          });
          res.on("error", (e) => done({ ok: false, status: res.statusCode || 0, totalMs: Date.now() - started, tcpMs, tlsMs, ttfbMs, dnsMs, error: String(e?.message || e) }));
        }
      );
      req.on("socket", (sock) => {
        sock.once("connect", () => { tcpMs = Date.now() - started; });
        sock.once("secureConnect", () => { tlsMs = Date.now() - started; });
      });
      req.on("timeout", () => {
        try { req.destroy(); } catch {}
        done({ ok: false, status: 0, totalMs: null, tcpMs, tlsMs, ttfbMs, dnsMs, error: "timeout" });
      });
      req.on("error", (e) => {
        done({ ok: false, status: 0, totalMs: null, tcpMs, tlsMs, ttfbMs, dnsMs, error: String(e?.message || e) });
      });
      req.end();
    } catch (e) {
      done({ ok: false, status: 0, totalMs: null, tcpMs, tlsMs, ttfbMs, dnsMs, error: String(e?.message || e) });
    }
  });
}

let lastBenchmark = null;
export function getLastBenchmark() {
  return lastBenchmark ? JSON.parse(JSON.stringify(lastBenchmark)) : null;
}

function median(arr) {
  if (!arr.length) return null;
  const s = arr.slice().sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
}

// 多入口横向对比测速：对每个入口跑 rounds 次 /portal-hub/health，输出平均/中位数/最快及相对基线提速
export async function benchmarkEntries(entries = [], opts = {}) {
  const list = Array.isArray(entries) ? entries.filter((e) => e && e.url) : [];
  if (!list.length) return { ok: false, error: "没有可测速的入口地址", entries: [] };
  const rounds = Math.min(10, Math.max(1, Number(opts.rounds) || 3));
  const timeoutMs = Math.min(15000, Math.max(500, Number(opts.timeoutMs) || 6000));
  const probe = typeof opts.probe === "function" ? opts.probe : probeSingleEntry;

  const out = [];
  for (const item of list) {
    const runs = [];
    for (let i = 0; i < rounds; i++) {
      let r;
      try { r = await probe(item.url, { timeoutMs, pinIp: item.pinIp }); }
      catch (e) { r = { ok: false, totalMs: null, error: String(e?.message || e) }; }
      runs.push(r);
    }
    const okRuns = runs.filter((r) => r.ok && Number.isFinite(Number(r.totalMs)));
    const times = okRuns.map((r) => Number(r.totalMs));
    const avgMs = times.length ? Math.round(times.reduce((a, b) => a + b, 0) / times.length) : null;
    const minMs = times.length ? Math.min(...times) : null;
    const medMs = median(times);
    out.push({
      id: item.id || item.url,
      label: item.label || item.url,
      url: item.url,
      pinIp: item.pinIp || null,
      ok: okRuns.length > 0,
      successRate: Math.round((okRuns.length / rounds) * 100),
      avgMs,
      medMs,
      minMs,
      error: okRuns.length ? null : (runs[0]?.error || "失败"),
    });
  }

  // 以第一个可用入口为基线计算提速百分比（正数=比基线快，负数=比基线慢）
  const baseline = out.find((e) => e.ok && e.avgMs != null) || null;
  if (baseline) {
    for (const e of out) {
      if (e === baseline) e.vsBaselinePct = 0;
      else if (e.ok && e.avgMs != null && baseline.avgMs > 0) {
        e.vsBaselinePct = Math.round(((baseline.avgMs - e.avgMs) / baseline.avgMs) * 1000) / 10;
      } else {
        e.vsBaselinePct = null;
      }
    }
  }
  const fastest = out.filter((e) => e.ok && e.avgMs != null).sort((a, b) => a.avgMs - b.avgMs)[0] || null;
  const result = {
    ok: out.some((e) => e.ok),
    at: new Date().toISOString(),
    rounds,
    baselineId: baseline?.id || null,
    fastestId: fastest?.id || null,
    entries: out,
  };
  lastBenchmark = result;
  return result;
}

// ---------- 后台优选 IP 漂移巡检 ----------

let watchTimer = null;
let watchStartTimer = null;

export function startPreferredIpWatch(onAlert = null, opts = {}) {
  stopPreferredIpWatch();
  if (process.env.PORTAL_HUB_NO_EDGE_WATCH === "1") return;
  const intervalMs = Math.max(60_000, Number(opts.intervalMs) || Number(process.env.PORTAL_HUB_PREFERRED_CHECK_MS) || 30 * 60_000);
  const startDelayMs = opts.initialDelayMs !== undefined
    ? Math.max(0, Math.min(intervalMs, Number(opts.initialDelayMs) || 0))
    : Math.max(0, Math.min(intervalMs, Number(process.env.PORTAL_HUB_PREFERRED_START_MS ?? 15000) || 0));
  const staleMs = Math.max(0, Number(opts.recheckAfterMs ?? 5 * 60_000) || 0);
  const runCheck = async () => {
    try {
      const pref = getPreferredIpsConfig();
      if (!pref.host || !Array.isArray(pref.ips) || !pref.ips.length) return;
      const r = await checkPreferredIps(opts.checkOpts || {});
      if (r && r.alerts && r.alerts.length && typeof onAlert === "function") {
        try { onAlert(r); } catch {}
      }
    } catch {}
  };
  // 启动后延迟补查一次（仅在超过 recheckAfterMs 未巡检时），及时清除陈旧告警
  if (startDelayMs > 0) {
    watchStartTimer = setTimeout(() => {
      watchStartTimer = null;
      try {
        const pref = getPreferredIpsConfig();
        if (!pref.host || !Array.isArray(pref.ips) || !pref.ips.length) return;
        const lastAt = Date.parse(pref.lastCheckAt || "") || 0;
        if (!lastAt || Date.now() - lastAt >= staleMs) runCheck();
      } catch {}
    }, startDelayMs);
    try { if (watchStartTimer.unref) watchStartTimer.unref(); } catch {}
  } else {
    runCheck();
  }
  watchTimer = setInterval(() => {
    try {
      const pref = getPreferredIpsConfig();
      if (!pref.host || !Array.isArray(pref.ips) || !pref.ips.length) return;
      runCheck();
    } catch {}
  }, intervalMs);
  try { if (watchTimer.unref) watchTimer.unref(); } catch {}
}

export function stopPreferredIpWatch() {
  if (watchStartTimer) {
    try { clearTimeout(watchStartTimer); } catch {}
    watchStartTimer = null;
  }
  if (watchTimer) {
    try { clearInterval(watchTimer); } catch {}
    watchTimer = null;
  }
}
