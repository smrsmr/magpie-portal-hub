// magpie-portal-hub — Magpie 组件页面控制器（快照 + 请求桥接）
//
// Magpie 的插件页面在无网络沙箱里运行：
//   · 页面读取插件生成的 page/data.js（globalThis.PORTAL_HUB = {...}）快照
//   · 页面操作通过 magpie.options.set({ request: { id, action, at, ... } })
//     提交；Magpie 重载插件宿主，PortalHubPlugin 第二参数拿到 options.request
//   · 这里负责校验请求、去重/过期保护、执行动作、写回执和刷新快照
//
// 敏感信息边界：
//   · 快照不含 ph- 明文密钥 / hash / LAN 网关密钥明文 / 登录凭据
//   · 一次性明文（新密钥、LAN 密钥）只存在进程内存 Map，合并进快照最多 60 秒，
//     不写入 portal-hub-page-state.json

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

import { loadConfig, saveConfig, scanModels, findStaleModels, pruneAllowedModels } from "./models.mjs";
import { tunnelState, saveTunnelState, log, PROXY_PORT } from "./tunnel.mjs";
import { getProxyStatus, startLanProxy, stopLanProxy, getConcurrencyStatus } from "./proxy.mjs";
import { gradioStatus } from "./gradio.mjs";
import { listKeys, createKey, regenerateKey, renameKey, deleteKey, revealKey, setKeyPolicy } from "./keys.mjs";
import { recentCalls, clearRequests, isNoiseCall, summarizeCalls } from "./requests.mjs";
import { overlayRoutes, getRouteSyncStatus, resetRouteLedgerCache } from "./route-ledger.mjs";
import { getLanStatus, setLanEnabled, setLanKey, getLanKeySecret } from "./lan.mjs";
import { serviceStatus, controlService, repairService, checkAutostart, getAutostartStatus, getNamedTunnelGuide } from "./cfservice.mjs";
import { probeTunnelNow, applyPermanentDomain, enableGradioMode, enableAutoMode, runSelfCheck, checkDomainConfig, applyEdgeConfig, applyIngressRules, runNetworkDiagnoseNow, runClientEdgeScanNow, savePreferredIpsNow, checkPreferredIpsNow, benchmarkEntriesNow, getAccountsOverviewNow, reconnectAccountNow, disconnectAccountNow, discoverAutoFillNow, applyAutoFillNowControl, getSyncStateNow, previewSyncPlanNow, applySyncPlanNow, runSyncNow, saveSyncConfigNow, syncResourceNow, rollbackSyncRunNow, markSyncNotificationsReadNow, getSyncTopologyNow } from "./control.mjs";
import { runEdgeSpeedTest, getEdgeOverview } from "./edge.mjs";
import { getIngressOverview } from "./ingress.mjs";
import { getClientEdgeState, getPreferredIpsConfig, getLastBenchmark } from "./client-edge.mjs";
import { getPinggyStatus, startPinggyTunnel, stopPinggyTunnel } from "./pinggy.mjs";
import { getAwakeStatus, setKeepAwake } from "./awake.mjs";
import { openPanelNow, panelState, getCfUpdateState, checkCfUpdate } from "./panel.mjs";

const ROOT = dirname(fileURLToPath(import.meta.url));
const HOME = process.env.USERPROFILE || os.homedir();
const MAGPIE_CACHE = join(HOME, ".cache", "magpie");

const PAGE_DIR = join(ROOT, "page");
const PAGE_DATA = process.env.PORTAL_HUB_PAGE_DATA || join(PAGE_DIR, "data.js");
const PAGE_STATE = process.env.PORTAL_HUB_PAGE_STATE
  || join(MAGPIE_CACHE, "portal-hub-page-state.json");
const NET_STATE = process.env.PORTAL_HUB_NET_STATE || join(MAGPIE_CACHE, "portal-hub-net.json");
const NET_PROBE_MS = Math.max(1000, Number(process.env.PORTAL_HUB_NET_PROBE_MS) || 5000);
const NET_HISTORY_MAX = Math.max(10, Number(process.env.PORTAL_HUB_NET_MAX) || 180);
const NET_PROBE_TIMEOUT = 5000;
const REQ_LATENCY_WINDOW_MS = 15 * 60_000;
const REQ_LATENCY_BUFFER_MS = 60_000;
const REQ_LATENCY_MAX_SAMPLES = 800;
const AI_REVIEW_STATE = process.env.PORTAL_HUB_AI_REVIEW_STATE
  || join(MAGPIE_CACHE, "portal-hub-ai-review.json");
const AI_REVIEW_WINDOWS = [60, 300, 900];
const AI_REVIEW_DEFAULT_WINDOW = 900;
const AI_REVIEW_TIMEOUT_MS = Math.max(1000, Number(process.env.PORTAL_HUB_AI_REVIEW_TIMEOUT_MS) || 45_000);
const AI_REVIEW_MODELS_TIMEOUT_MS = Math.max(500, Number(process.env.PORTAL_HUB_AI_REVIEW_MODELS_TIMEOUT_MS) || 5_000);
const AI_REVIEW_STALE_MS = 120_000;
const AI_REVIEW_MAX_ROWS = 4000;

export const PAGE_REQUEST_MAX_AGE = 10 * 60_000;
const SECRET_TTL = Number(process.env.PORTAL_HUB_PAGE_SECRET_TTL || 60_000);
const WRITE_INTERVAL = 5_000;
const HEARTBEAT = 60_000;
const RECEIPT_KEEP = 60 * 60_000;
const MAX_RECEIPTS = 100;

const ACTION_LIST = [
  "probe",
  "permanent-domain",
  "gradio-enable",
  "tunnel-auto",
  "service-start",
  "service-stop",
  "service-restart",
  "service-repair",
  "service-auto",
  "whitelist",
  "whitelist-prune",
  "model-alias",
  "models-refresh",
  "key-create",
  "key-regenerate",
  "key-reveal",
  "key-rename",
  "key-delete",
  "key-policy",
  "self-check",
  "domain-check",
  "edge-speedtest",
  "edge-config",
  "ingress-apply",
  "diagnose",
  "client-edge-scan",
  "client-edge-preferred",
  "client-edge-check",
  "benchmark",
  "pinggy-start",
  "pinggy-stop",
  "autostart-check",
  "keep-awake",
  "lan-proxy",
  "logs-clear",
  "lan-enable",
  "lan-key-reset",
  "lan-key-reveal",
  "open-panel",
  "ai-review",
  "sync-connect",
  "sync-discover",
  "sync-autofill",
  "sync-preview",
  "sync-apply",
  "sync-run",
  "sync-config",
  "sync-resource",
  "sync-account",
  "sync-rollback",
  "sync-notify-read",
  "sync-topology",
];
const PAGE_ACTIONS = new Set(ACTION_LIST);

let cachedVersion = null;
let lastTopologyDoc = null;
function getVersion() {
  if (cachedVersion) return cachedVersion;
  try {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    cachedVersion = String(pkg.version || "0.0.0");
  } catch { cachedVersion = "0.0.0"; }
  return cachedVersion;
}

// ---------- 页面状态（回执 / pending，不含 secret） ----------

function loadPageState() {
  try {
    const j = JSON.parse(readFileSync(PAGE_STATE, "utf8"));
    const now = Date.now();
    const receipts = (Array.isArray(j?.receipts) ? j.receipts : [])
      .filter((r) => r && typeof r === "object" && r.id)
      .filter((r) => {
        const t = Number(r.receivedAt || 0);
        return !t || now - t <= RECEIPT_KEEP;
      })
      .slice(0, MAX_RECEIPTS);
    const pending = j?.pending && typeof j.pending === "object" && j.pending.id ? j.pending : null;
    return { receipts, pending };
  } catch {
    return { receipts: [], pending: null };
  }
}

function savePageState(state) {
  try {
    mkdirSync(dirname(PAGE_STATE), { recursive: true });
    const tmp = PAGE_STATE + ".tmp";
    writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
    renameSync(tmp, PAGE_STATE);
  } catch (e) {
    try { log(`[page] 写状态失败: ${e?.message}`); } catch {}
  }
}

function rememberReceipt(state, receipt) {
  if (!receipt || !receipt.id) return;
  state.receipts = [receipt, ...state.receipts.filter((r) => r.id !== receipt.id)].slice(0, MAX_RECEIPTS);
}

// ---------- 一次性明文（仅内存） ----------

const ephemeralSecrets = new Map(); // receipt id -> { secret, until }

function stashSecret(id, secret) {
  if (!id || !secret) return;
  ephemeralSecrets.set(String(id), { secret: String(secret), until: Date.now() + SECRET_TTL });
}

function pruneSecrets(now = Date.now()) {
  for (const [id, e] of ephemeralSecrets) {
    if (!e || !e.secret || e.until <= now) ephemeralSecrets.delete(id);
  }
}

// ---------- 隧道网络采样（延迟 / 成功率） ----------

let netSamples = [];
let netTimer = null;
let netProbing = false;
let netSource = null;

function loadNetSamples() {
  try {
    const j = JSON.parse(readFileSync(NET_STATE, "utf8"));
    const arr = Array.isArray(j?.samples) ? j.samples : (Array.isArray(j) ? j : []);
    netSamples = arr
      .filter((s) => s && Number.isFinite(Number(s.t)) && Number.isFinite(Number(s.ms)))
      .map((s) => ({
        t: Number(s.t),
        ms: Math.max(0, Math.round(Number(s.ms))),
        ok: s.ok !== false,
        status: Number(s.status) || 0,
      }))
      .slice(-NET_HISTORY_MAX);
  } catch {
    netSamples = [];
  }
}

function saveNetSamples() {
  try {
    mkdirSync(dirname(NET_STATE), { recursive: true });
    const tmp = NET_STATE + ".tmp";
    writeFileSync(tmp, JSON.stringify({ intervalMs: NET_PROBE_MS, samples: netSamples }), "utf8");
    renameSync(tmp, NET_STATE);
  } catch (e) {
    try { log(`[page] 写网络采样失败: ${e?.message}`); } catch {}
  }
}

export function summarizeNet(samples) {
  const list = Array.isArray(samples) ? samples : [];
  const okList = list.filter((s) => s && s.ok);
  const latencies = okList.map((s) => Number(s.ms) || 0);
  const current = list.length ? Math.round(Number(list[list.length - 1].ms) || 0) : null;
  const avg = latencies.length
    ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
    : null;
  const peak = latencies.length ? Math.max(...latencies) : null;
  let jitter = 0;
  if (latencies.length > 1) {
    let sum = 0;
    for (let i = 1; i < latencies.length; i++) sum += Math.abs(latencies[i] - latencies[i - 1]);
    jitter = Math.round(sum / (latencies.length - 1));
  }
  const success = list.length ? Math.round((okList.length / list.length) * 1000) / 10 : 100;
  return { current, avg, peak, jitter, success, samples: list.length, ok: okList.length };
}

// 真实请求耗时统计（基于非噪声请求日志）：
//   · 端到端均值 / P50 / P95 只统计成功（2xx/3xx）且已转发的请求，排除 499 取消与本地拦截；
//   · 成功率 = 成功数 / 已完成数（排除 499 取消，保留本地拦截与上游错误作为失败）；
//   · TTFT 只统计已匹配网关路由台账且 ttftMs > 0 的成功请求。
export function summarizeRequestLatency(samples) {
  const list = Array.isArray(samples)
    ? samples.filter((s) => s && Number.isFinite(Number(s.t)) && Number.isFinite(Number(s.ms)))
    : [];
  const total = list.length;
  const okList = list.filter((s) => s.ok === true);
  const canceled = list.filter((s) => Number(s.status) === 499).length;
  const completed = Math.max(0, total - canceled);
  const errors = Math.max(0, completed - okList.length);
  const latencies = [];
  const ttfts = [];
  for (const s of okList) {
    if (s.forwarded === false) continue;
    latencies.push(Math.max(0, Math.round(Number(s.ms) || 0)));
    const ttft = Number(s.ttftMs);
    if (s.ttftMs != null && Number.isFinite(ttft) && ttft > 0) ttfts.push(Math.round(ttft));
  }
  const sorted = latencies.slice().sort((a, b) => a - b);
  const pct = (arr, p) => arr.length ? arr[Math.min(arr.length - 1, Math.max(0, Math.ceil(p * arr.length) - 1))] : null;
  const sortedTtft = ttfts.slice().sort((a, b) => a - b);
  const lastAt = list.reduce((max, s) => Math.max(max, Number(s.t) || 0), 0) || null;
  return {
    total,
    ok: okList.length,
    completed,
    errors,
    canceled,
    successRate: completed > 0 ? Math.round((okList.length / completed) * 1000) / 10 : null,
    avgMs: latencies.length ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : null,
    p50: pct(sorted, 0.5),
    p95: pct(sorted, 0.95),
    ttftAvgMs: ttfts.length ? Math.round(ttfts.reduce((a, b) => a + b, 0) / ttfts.length) : null,
    ttftP50: pct(sortedTtft, 0.5),
    ttftP95: pct(sortedTtft, 0.95),
    ttftCount: ttfts.length,
    lastAt,
  };
}

// ---------- AI 延迟测评（自动使用网关默认路由模型） ----------
//
// 设计约束：
//   · 只把脱敏统计摘要发给本机 Magpie 网关（127.0.0.1:3425），绝不发送密钥 / IP / UA /
//     请求内容 / 账号信息；
//   · 自动选择网关默认模型（/v1/models 中首个 auto/ 路由组，由 Magpie 在组内自动选择实际模型），
//     页面不提供模型选择器；
//   · 报告中的数值全部来自本地统计，模型只负责定性结论、归因标签与优化建议；
//   · 无请求 / 网关不可用 / 超时 / 输出异常时诚实降级，不影响代理转发与页面快照；
//   · 结果缓存到 ~/.cache/magpie/portal-hub-ai-review.json（不含凭据）。

function normalizeAiReviewWindow(v) {
  const n = Number(v);
  return AI_REVIEW_WINDOWS.includes(n) ? n : AI_REVIEW_DEFAULT_WINDOW;
}

function aiWindowLabel(sec) {
  return sec === 60 ? "60 秒" : sec === 300 ? "5 分钟" : "15 分钟";
}

function fmtMsText(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return "—";
  if (n >= 1000) return (n / 1000).toFixed(n >= 10000 ? 0 : 2) + "s";
  return Math.round(n) + "ms";
}

function fmtHm(t) {
  try {
    const d = new Date(t);
    if (Number.isNaN(d.getTime())) return "—";
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  } catch {
    return "—";
  }
}

function pctDelta(cur, prev) {
  if (cur == null || prev == null) return null;
  const c = Number(cur);
  const p = Number(prev);
  if (!Number.isFinite(c) || !Number.isFinite(p) || p <= 0) return null;
  return Math.round(((c - p) / p) * 1000) / 10;
}

function emptyAiReviewState() {
  return { last: null, error: null, running: null };
}

function loadAiReviewState() {
  try {
    const j = JSON.parse(readFileSync(AI_REVIEW_STATE, "utf8"));
    return {
      last: j && j.last && typeof j.last === "object" ? j.last : null,
      error: j && j.error && typeof j.error === "object" ? j.error : null,
      running: j && j.running && typeof j.running === "object" ? j.running : null,
    };
  } catch {
    return emptyAiReviewState();
  }
}

function saveAiReviewState(state) {
  try {
    mkdirSync(dirname(AI_REVIEW_STATE), { recursive: true });
    const tmp = AI_REVIEW_STATE + ".tmp";
    writeFileSync(tmp, JSON.stringify({
      last: state && state.last ? state.last : null,
      error: state && state.error ? state.error : null,
      running: state && state.running ? state.running : null,
    }, null, 2), "utf8");
    renameSync(tmp, AI_REVIEW_STATE);
  } catch (e) {
    try { log(`[page] 写 AI 测评状态失败: ${e?.message}`); } catch {}
  }
}

export function latencySampleFromRow(r) {
  const t = Date.parse(r?.t || "");
  if (!Number.isFinite(t)) return null;
  const status = Number(r.status) || 0;
  const forwarded = !(r.forwarded === false || r.fwd === 0);
  const route = r.route && r.route.enrichStatus === "ok" ? r.route : null;
  const ttftRaw = route ? Number(route.ttftMs) : NaN;
  return {
    t,
    ms: Math.max(0, Math.round(Number(r.ms) || 0)),
    status,
    ok: status >= 200 && status < 400,
    forwarded,
    ttftMs: Number.isFinite(ttftRaw) && ttftRaw > 0 ? Math.round(ttftRaw) : null,
  };
}

function aggregateAiRoutes(listRows, keyFn, limit) {
  const map = new Map();
  for (const r of listRows) {
    const sample = latencySampleFromRow(r);
    if (!sample || !sample.forwarded || sample.status === 499) continue;
    const route = r.route && r.route.enrichStatus === "ok" ? r.route : null;
    const key = String(keyFn(r, route) || "").trim();
    if (!key) continue;
    let item = map.get(key);
    if (!item) {
      item = { key, count: 0, errors: 0, lat: [], ttft: [], retries: 0, free: false, provider: "", kind: "" };
      map.set(key, item);
    }
    item.count += 1;
    if (!sample.ok) item.errors += 1;
    else item.lat.push(sample.ms);
    if (sample.ok && sample.ttftMs != null) item.ttft.push(sample.ttftMs);
    if (route) {
      if (!item.provider) item.provider = String(route.providerName || route.provider || "").slice(0, 60);
      if (!item.kind) item.kind = String(route.kind || "");
      item.retries += Math.max(0, Number(route.retries) || 0);
      if (route.group && route.group.routing === "free") item.free = true;
    }
  }
  const pct = (arr, p) => (arr.length ? arr[Math.min(arr.length - 1, Math.max(0, Math.ceil(p * arr.length) - 1))] : null);
  return Array.from(map.values()).map((x) => {
    const lat = x.lat.slice().sort((a, b) => a - b);
    const ttft = x.ttft.slice().sort((a, b) => a - b);
    return {
      key: x.key,
      provider: x.provider,
      kind: x.kind,
      free: x.free,
      count: x.count,
      errors: x.errors,
      avgMs: lat.length ? Math.round(lat.reduce((a, b) => a + b, 0) / lat.length) : null,
      p50: pct(lat, 0.5),
      p95: pct(lat, 0.95),
      ttftAvgMs: ttft.length ? Math.round(ttft.reduce((a, b) => a + b, 0) / ttft.length) : null,
      retries: x.retries,
    };
  }).sort((a, b) => (b.count - a.count) || ((b.avgMs || 0) - (a.avgMs || 0))).slice(0, limit);
}

// 构建发给模型的脱敏统计摘要（纯函数，导出便于测试）。
// rows：已 overlayRoutes 的非噪声请求行；只读取统计字段，不携带密钥 / IP / UA / 请求内容。
export function buildAiReviewSummary({ rows, now = Date.now(), windowSec = AI_REVIEW_DEFAULT_WINDOW, tunnelStats = null } = {}) {
  const nowMs = Number(now) || Date.now();
  const sec = normalizeAiReviewWindow(windowSec);
  const windowMs = sec * 1000;
  const curStart = nowMs - windowMs;
  const prevStart = nowMs - windowMs * 2;
  const list = (Array.isArray(rows) ? rows : [])
    .filter((r) => r && typeof r === "object")
    .map((r) => ({ r, t: Date.parse(r.t || "") }))
    .filter((x) => Number.isFinite(x.t))
    .sort((a, b) => a.t - b.t)
    .map((x) => x.r);
  const curRows = list.filter((r) => {
    const t = Date.parse(r.t || "");
    return t >= curStart && t <= nowMs + 5000;
  });
  const prevRows = list.filter((r) => {
    const t = Date.parse(r.t || "");
    return t >= prevStart && t < curStart;
  });
  const curSamples = curRows.map(latencySampleFromRow).filter(Boolean);
  const prevSamples = prevRows.map(latencySampleFromRow).filter(Boolean);
  const stats = summarizeRequestLatency(curSamples);
  const prev = summarizeRequestLatency(prevSamples);
  const routed = curRows.filter((r) => r.route && r.route.enrichStatus === "ok").length;

  const statusCounts = {};
  for (const s of curSamples) {
    const k = String(s.status || 0);
    statusCounts[k] = (statusCounts[k] || 0) + 1;
  }

  let requestsWithRetry = 0;
  let totalRetries = 0;
  let swapped = 0;
  let inSum = 0;
  let outSum = 0;
  let outMax = 0;
  const outs = [];
  for (const r of curRows) {
    const route = r.route && r.route.enrichStatus === "ok" ? r.route : null;
    if (route) {
      const retries = Math.max(0, Number(route.retries) || 0);
      if (retries > 0) {
        requestsWithRetry += 1;
        totalRetries += retries;
      }
      if (route.swapped) swapped += 1;
    }
    const inT = Math.max(0, Number(r.in) || 0);
    const outT = Math.max(0, Number(r.out) || 0);
    inSum += inT;
    outSum += outT;
    if (outT > outMax) outMax = outT;
    outs.push(outT);
  }
  outs.sort((a, b) => a - b);
  const p95Out = outs.length ? outs[Math.min(outs.length - 1, Math.max(0, Math.ceil(0.95 * outs.length) - 1))] : null;
  const rowCount = curRows.length || 0;

  const split = (() => {
    if (stats.ttftAvgMs == null || stats.avgMs == null || stats.avgMs <= 0) return null;
    const ttftPct = Math.max(0, Math.min(100, Math.round((stats.ttftAvgMs / stats.avgMs) * 100)));
    return {
      ttftMs: stats.ttftAvgMs,
      genMs: Math.max(0, stats.avgMs - stats.ttftAvgMs),
      ttftPct,
      genPct: 100 - ttftPct,
    };
  })();

  const slow = curRows
    .filter((r) => {
      const sample = latencySampleFromRow(r);
      return sample && sample.ok && sample.forwarded && sample.ms > 0;
    })
    .sort((a, b) => (Number(b.ms) || 0) - (Number(a.ms) || 0))
    .slice(0, 3)
    .map((r) => {
      const route = r.route && r.route.enrichStatus === "ok" ? r.route : null;
      const group = route && route.group ? route.group : null;
      const retries = Math.max(0, Number(route && route.retries) || 0);
      const ttftRaw = route ? Number(route.ttftMs) : NaN;
      return {
        time: fmtHm(Date.parse(r.t || "")),
        route: String((group && group.ref) || (route && route.asked) || r.model || "").trim().slice(0, 100),
        provider: String((route && (route.providerName || route.provider)) || "").trim().slice(0, 60),
        targetModel: String((route && (route.targetModel || route.served)) || "").trim().slice(0, 100),
        ms: Math.max(0, Math.round(Number(r.ms) || 0)),
        ttftMs: Number.isFinite(ttftRaw) && ttftRaw > 0 ? Math.round(ttftRaw) : null,
        outTokens: Math.max(0, Math.round(Number(r.out) || 0)),
        retries,
        free: !!(group && group.routing === "free"),
        status: Number(r.status) || 0,
      };
    });

  const routes = aggregateAiRoutes(
    curRows,
    (r, route) => (route && route.group && route.group.ref) || (route && route.asked) || r.model,
    6
  ).map((x) => ({
    route: x.key,
    provider: x.provider,
    kind: x.kind,
    free: x.free,
    count: x.count,
    errors: x.errors,
    avgMs: x.avgMs,
    p50: x.p50,
    p95: x.p95,
    ttftAvgMs: x.ttftAvgMs,
    retries: x.retries,
  }));
  const providers = aggregateAiRoutes(
    curRows,
    (_r, route) => (route && (route.providerName || route.provider)) || "",
    5
  ).map((x) => ({
    provider: x.key,
    count: x.count,
    errors: x.errors,
    avgMs: x.avgMs,
    p95: x.p95,
    ttftAvgMs: x.ttftAvgMs,
    retries: x.retries,
  }));

  const tunnel = tunnelStats && typeof tunnelStats === "object"
    ? {
        avgMs: tunnelStats.avg != null ? Math.round(Number(tunnelStats.avg)) : null,
        peakMs: tunnelStats.peak != null ? Math.round(Number(tunnelStats.peak)) : null,
        success: tunnelStats.success != null ? Number(tunnelStats.success) : null,
      }
    : null;

  return {
    windowSec: sec,
    windowLabel: aiWindowLabel(sec),
    generatedAt: new Date(nowMs).toISOString(),
    stats,
    routed,
    prevStats: {
      total: prev.total,
      ok: prev.ok,
      completed: prev.completed,
      errors: prev.errors,
      canceled: prev.canceled,
      successRate: prev.successRate,
      avgMs: prev.avgMs,
      p50: prev.p50,
      p95: prev.p95,
      ttftAvgMs: prev.ttftAvgMs,
      ttftP50: prev.ttftP50,
      ttftP95: prev.ttftP95,
      ttftCount: prev.ttftCount,
    },
    deltas: {
      avgPct: pctDelta(stats.avgMs, prev.avgMs),
      p50Pct: pctDelta(stats.p50, prev.p50),
      p95Pct: pctDelta(stats.p95, prev.p95),
      ttftPct: pctDelta(stats.ttftAvgMs, prev.ttftAvgMs),
    },
    split,
    statusCounts,
    retry: { requestsWithRetry, totalRetries, swapped },
    routes,
    providers,
    slow,
    tokens: {
      avgIn: rowCount ? Math.round(inSum / rowCount) : 0,
      avgOut: rowCount ? Math.round(outSum / rowCount) : 0,
      maxOut: outMax,
      p95Out,
    },
    tunnel,
  };
}

export function buildAiReviewPrompt(summary) {
  const system = [
    "你是 Magpie 本地 AI 网关的延迟分析助手。",
    "输入是已脱敏的请求统计摘要（JSON），只包含模型 / 路由组 / 供应商、耗时分布、状态码、重试与 token 统计，不含请求内容、密钥、IP 或 UA。",
    "请基于数据给出客观、简洁的中文延迟评估。",
    "严格只输出一个 JSON 对象，不要 Markdown 代码块，不要额外文字。字段：",
    '{"rating":"优秀|良好|一般|需关注","verdict":"1-2句总体结论，不超过120字，引用真实数字","factorNotes":{"p50":"不超过50字","ttft":"不超过50字","retry":"不超过50字"},"slowTags":["与 slow 数组一一对应，每条不超过12字"],"suggestions":["2-3条具体可执行建议，每条不超过80字"]}',
    "要求：所有数字必须来自输入，不得编造；slowTags 数量与 slow 数组一致（没有慢请求时为空数组）；不要输出推理过程。",
  ].join("\n");
  const user = `窗口：${summary.windowLabel}\n脱敏统计摘要：\n${JSON.stringify(summary)}`;
  return { system, user };
}

export function parseAiReviewJson(text) {
  let s = String(text || "").trim();
  if (!s) return null;
  s = s.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  let obj = null;
  try { obj = JSON.parse(s); } catch {}
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    const a = s.indexOf("{");
    const b = s.lastIndexOf("}");
    if (a >= 0 && b > a) {
      try { obj = JSON.parse(s.slice(a, b + 1)); } catch { obj = null; }
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const ratings = ["优秀", "良好", "一般", "需关注"];
  const rawRating = String(obj.rating || "").trim();
  const rating = ratings.includes(rawRating) ? rawRating : null;
  const verdict = typeof obj.verdict === "string" ? obj.verdict.trim().slice(0, 600) : "";
  const fn = obj.factorNotes && typeof obj.factorNotes === "object" ? obj.factorNotes : {};
  const factorNotes = {};
  for (const k of ["p50", "ttft", "retry"]) {
    if (typeof fn[k] === "string" && fn[k].trim()) factorNotes[k] = fn[k].trim().slice(0, 160);
  }
  const slowTags = Array.isArray(obj.slowTags)
    ? obj.slowTags.filter((x) => typeof x === "string").map((x) => x.trim().slice(0, 30)).filter(Boolean).slice(0, 5)
    : [];
  const suggestions = Array.isArray(obj.suggestions)
    ? obj.suggestions.filter((x) => typeof x === "string").map((x) => x.trim().slice(0, 260)).filter(Boolean).slice(0, 4)
    : [];
  return { rating, verdict, factorNotes, slowTags, suggestions };
}

function fallbackAiRating(stats) {
  const s = stats || {};
  const sr = s.successRate;
  const p95 = s.p95;
  const p50 = s.p50;
  const ttft = s.ttftAvgMs;
  if (sr != null && sr < 95) return "需关注";
  if (sr != null && sr < 99) return "一般";
  if (p95 != null && p95 > 30_000) return "一般";
  if (p50 != null && p50 <= 2500 && (ttft == null || ttft <= 1500)) return "优秀";
  return "良好";
}

function fallbackAiVerdict(summary) {
  const s = (summary && summary.stats) || {};
  if (!s.total) return "当前窗口内无请求。";
  const parts = [`窗口内共 ${s.total} 条请求，成功率 ${s.successRate != null ? s.successRate + "%" : "—"}`];
  if (s.avgMs != null) parts.push(`平均端到端 ${fmtMsText(s.avgMs)}`);
  if (s.p50 != null) parts.push(`P50 ${fmtMsText(s.p50)}`);
  if (s.ttftAvgMs != null) {
    parts.push(`TTFT 均值 ${fmtMsText(s.ttftAvgMs)}${summary && summary.split ? `（占 ${summary.split.ttftPct}%）` : ""}`);
  }
  parts.push(`P95 ${s.p95 != null ? fmtMsText(s.p95) : "—"}`);
  return parts.join("，") + "。";
}

function slowTagFor(item, aiTag) {
  if (!item) return { text: "—", tone: "" };
  if (item.retries > 0) return { text: "重试 ×" + item.retries, tone: "retry" };
  if (item.outTokens >= 1500) return { text: "长输出", tone: item.free ? "free" : "" };
  const clean = typeof aiTag === "string" ? aiTag.trim().slice(0, 12) : "";
  if (clean) return { text: clean, tone: item.free ? "free" : "" };
  if (item.free) return { text: "免费组排队", tone: "free" };
  return { text: "正常", tone: "" };
}

function fallbackAiSuggestions(summary) {
  const s = summary || {};
  const out = [];
  if (s.split && s.split.ttftPct >= 50) {
    out.push("首字延迟占端到端延迟的 " + s.split.ttftPct + "%，是主要耗时来源；可关注上游路由组排队与上下文长度，必要时调整路由组权重。");
  }
  if (s.retry && s.retry.requestsWithRetry > 0) {
    out.push("窗口内有 " + s.retry.requestsWithRetry + " 条请求发生重试/切换（共 " + s.retry.totalRetries + " 次），建议开启供应商粘性以减少切换耗时。");
  }
  if (s.tokens && s.tokens.maxOut >= 1500) {
    out.push("慢请求中存在较长输出（最高 " + s.tokens.maxOut + " tokens），建议对长输出任务使用流式输出或异步处理。");
  }
  if (!out.length) out.push("当前延迟整体平稳，可继续观察 P95 与慢请求变化。");
  if (out.length < 2) out.push("可继续关注高延迟分位与失败请求状态码分布，必要时调整路由组权重。");
  return out.slice(0, 3);
}

export function buildAiReviewReport({ summary, ai = null, model = "", usage = null, requestId = null, now = Date.now() } = {}) {
  const s = summary || {};
  const stats = s.stats || {};
  const prev = s.prevStats || {};
  const parsed = ai && ai.parsed ? ai.parsed : null;
  const degraded = !parsed;
  const rating = (parsed && parsed.rating) || fallbackAiRating(stats);
  const verdict = (parsed && parsed.verdict) || fallbackAiVerdict(summary);
  const notes = parsed && parsed.factorNotes ? parsed.factorNotes : {};
  const aiTags = parsed && Array.isArray(parsed.slowTags) ? parsed.slowTags : [];
  const slowRequests = (Array.isArray(s.slow) ? s.slow : []).map((item, i) => ({
    ...item,
    tag: slowTagFor(item, aiTags[i]),
  }));
  const factors = [
    {
      key: "p50",
      label: "P50 端到端",
      valueMs: stats.p50 != null ? stats.p50 : null,
      deltaPct: s.deltas ? s.deltas.p50Pct : null,
      prevMs: prev.p50 != null ? prev.p50 : null,
      sub: notes.p50 || (prev.p50 != null ? "上一窗口 " + fmtMsText(prev.p50) : "暂无上一窗口对比"),
    },
    {
      key: "ttft",
      label: "TTFT 均值",
      valueMs: stats.ttftAvgMs != null ? stats.ttftAvgMs : null,
      deltaPct: s.deltas ? s.deltas.ttftPct : null,
      prevMs: prev.ttftAvgMs != null ? prev.ttftAvgMs : null,
      sub: notes.ttft || (stats.ttftCount ? "TTFT 样本 " + stats.ttftCount + " 条" : "暂无已匹配路由台账的 TTFT 样本"),
    },
    {
      key: "retry",
      label: "重试 / 切换",
      valueText: ((s.retry && s.retry.totalRetries) || 0) + " 次",
      sub: notes.retry || (s.retry && s.retry.requestsWithRetry ? "共 " + s.retry.requestsWithRetry + " 条请求触发重试" : "窗口内无重试"),
    },
  ];
  const suggestions = parsed && Array.isArray(parsed.suggestions) && parsed.suggestions.length
    ? parsed.suggestions.slice(0, 3)
    : fallbackAiSuggestions(summary);
  const usageObj = usage && typeof usage === "object" ? usage : {};
  const sec = normalizeAiReviewWindow(s.windowSec);
  const label = s.windowLabel || aiWindowLabel(sec);
  return {
    requestId: requestId || null,
    at: Number(now) || Date.now(),
    windowSec: sec,
    windowLabel: label,
    model: String(model || ""),
    responseModel: String((ai && ai.responseModel) || ""),
    rating,
    verdict,
    degraded,
    split: s.split || null,
    factors,
    slowRequests,
    suggestions,
    privacy: {
      model: String(model || ""),
      responseModel: String((ai && ai.responseModel) || ""),
      promptTokens: Math.max(0, Number(usageObj.promptTokens) || 0),
      completionTokens: Math.max(0, Number(usageObj.completionTokens) || 0),
      totalTokens: Math.max(0, Number(usageObj.totalTokens) || 0),
      degraded,
    },
    window: {
      sec,
      label,
      stats,
      prevStats: prev,
      deltas: s.deltas || {},
      split: s.split || null,
    },
  };
}

function gatewayBaseUrl() {
  const port = Number(process.env.PORTAL_HUB_GATEWAY_PORT || 3425) || 3425;
  return `http://127.0.0.1:${port}`;
}

function httpJsonRequest({ method = "GET", url, body = null, timeoutMs = 10_000 } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(value);
    };
    let u;
    try { u = new URL(String(url)); } catch (e) { finish(e); return; }
    const mod = u.protocol === "https:" ? httpsRequest : httpRequest;
    const payload = body == null ? null : Buffer.from(JSON.stringify(body), "utf8");
    const headers = { accept: "application/json", "accept-encoding": "identity" };
    if (payload) {
      headers["content-type"] = "application/json";
      headers["content-length"] = String(payload.length);
    }
    let req;
    try {
      req = mod(u, { method, headers, timeout: timeoutMs }, (res) => {
        const chunks = [];
        let size = 0;
        res.on("data", (c) => {
          size += c.length;
          if (size > 4 * 1024 * 1024) {
            try { req.destroy(new Error("响应过大")); } catch {}
            return;
          }
          chunks.push(c);
        });
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try { json = text ? JSON.parse(text) : null; } catch {}
          finish(null, { status: Number(res.statusCode) || 0, text, json });
        });
        res.on("error", (e) => finish(e));
      });
    } catch (e) {
      finish(e);
      return;
    }
    req.on("timeout", () => req.destroy(new Error(`请求超时（${Math.max(1, Math.round(timeoutMs / 1000))}s）`)));
    req.on("error", (e) => finish(e));
    if (payload) req.write(payload);
    req.end();
  });
}

export async function resolveGatewayDefaultModel(fetcher = httpJsonRequest, base = gatewayBaseUrl()) {
  const forced = String(process.env.PORTAL_HUB_AI_MODEL || "").trim();
  if (forced) return forced;
  const r = await fetcher({
    method: "GET",
    url: `${String(base).replace(/\/+$/, "")}/v1/models`,
    timeoutMs: AI_REVIEW_MODELS_TIMEOUT_MS,
  });
  if (!r || r.status < 200 || r.status >= 300) {
    throw new Error(`读取网关模型列表失败（HTTP ${r?.status || 0}）`);
  }
  const list = Array.isArray(r.json?.data) ? r.json.data : (Array.isArray(r.json) ? r.json : []);
  const ids = list.map((x) => String(x?.id || "").trim()).filter(Boolean);
  if (!ids.length) throw new Error("网关默认路由无可用模型");
  // 优先 auto/ 路由组（Magpie 默认自动路由，组内由网关自动选择实际模型与供应商）
  return ids.find((id) => /^auto\//i.test(id)) || ids[0];
}

export async function callGatewayAiReview({ summary, fetcher = httpJsonRequest, base = gatewayBaseUrl(), timeoutMs = AI_REVIEW_TIMEOUT_MS } = {}) {
  const model = await resolveGatewayDefaultModel(fetcher, base);
  const prompt = buildAiReviewPrompt(summary);
  const maxTokens = Math.max(512, Math.min(4096, Number(process.env.PORTAL_HUB_AI_REVIEW_MAX_TOKENS || 2400) || 2400));
  const r = await fetcher({
    method: "POST",
    url: `${String(base).replace(/\/+$/, "")}/v1/chat/completions`,
    timeoutMs,
    body: {
      model,
      messages: [
        { role: "system", content: prompt.system },
        { role: "user", content: prompt.user },
      ],
      temperature: 0.1,
      max_tokens: maxTokens,
      stream: false,
    },
  });
  if (!r || r.status < 200 || r.status >= 300) {
    const detail = String(r?.json?.error?.message || r?.text || "").replace(/\s+/g, " ").slice(0, 140);
    throw new Error(`本地网关调用失败（HTTP ${r?.status || 0}${detail ? "：" + detail : ""}）`);
  }
  const msg = (r.json && r.json.choices && r.json.choices[0] && r.json.choices[0].message) || {};
  const text = String(msg.content || msg.reasoning_content || "").trim();
  if (!text) throw new Error("模型返回为空");
  const parsed = parseAiReviewJson(text);
  const usage = {
    promptTokens: Math.max(0, Number(r.json?.usage?.prompt_tokens) || 0),
    completionTokens: Math.max(0, Number(r.json?.usage?.completion_tokens) || 0),
    totalTokens: Math.max(0, Number(r.json?.usage?.total_tokens) || 0),
  };
  return {
    model,
    text,
    parsed,
    usage,
    responseModel: String(r.json?.model || ""),
  };
}

let activeAiJob = null; // { requestId, promise }
let aiRecoveryTimer = null;

function writeAiReviewRunning(running) {
  const cur = loadAiReviewState();
  saveAiReviewState({ last: cur.last, error: null, running });
  try { scheduleSnapshot(true).catch(() => {}); } catch {}
  return running;
}

function writeAiReviewError(err) {
  const cur = loadAiReviewState();
  saveAiReviewState({ last: cur.last, error: err, running: null });
  try { scheduleSnapshot(true).catch(() => {}); } catch {}
  return err;
}

function writeAiReviewSuccess(report) {
  saveAiReviewState({ last: report, error: null, running: null });
  try { scheduleSnapshot(true).catch(() => {}); } catch {}
  return report;
}

function prepareAiReview({ now = Date.now(), windowSec = AI_REVIEW_DEFAULT_WINDOW } = {}) {
  const nowMs = Number(now) || Date.now();
  const sec = normalizeAiReviewWindow(windowSec);
  const windowMs = sec * 1000;
  const rawRows = recentCalls(AI_REVIEW_MAX_ROWS, 4 * 1024 * 1024);
  const cutoff = nowMs - (windowMs * 2 + 60_000);
  const filtered = rawRows
    .filter((r) => {
      const t = Date.parse(r?.t || "");
      return Number.isFinite(t) && t >= cutoff && t <= nowMs + 5000 && !isNoiseCall(r);
    })
    .sort((a, b) => Date.parse(a.t || "") - Date.parse(b.t || ""));
  const routedRows = overlayRoutes(filtered, nowMs);
  const curRows = routedRows.filter((r) => {
    const t = Date.parse(r?.t || "");
    return t >= nowMs - windowMs && t <= nowMs + 5000;
  });
  if (!curRows.length) {
    return { ok: false, windowSec: sec, error: `当前 ${aiWindowLabel(sec)}窗口内无请求（空闲），无法测评` };
  }
  let tunnelStats = null;
  try { tunnelStats = summarizeNet(netSamples); } catch {}
  const summary = buildAiReviewSummary({ rows: routedRows, now: nowMs, windowSec: sec, tunnelStats });
  return { ok: true, windowSec: sec, summary };
}

async function completeAiReviewJob({ summary, windowSec, requestId, fetcher, base, timeoutMs, startedAt, attempts, guard = null }) {
  const sec = normalizeAiReviewWindow(windowSec);
  const progress = {
    total: summary.stats.total,
    ok: summary.stats.ok,
    errors: summary.stats.errors,
    routed: summary.routed,
    ttftCount: summary.stats.ttftCount,
  };
  const alive = () => !guard || activeAiJob === guard;
  let ai;
  try {
    ai = await callGatewayAiReview({ summary, fetcher, base, timeoutMs });
  } catch (e) {
    if (!alive()) return { ok: false, message: "已被新的测评任务替换" };
    const detail = String(e?.message || e).replace(/\s+/g, " ").slice(0, 180);
    const err = {
      at: Date.now(),
      requestId,
      windowSec: sec,
      error: `本地网关（${String(base).replace(/^https?:\/\//, "")}）暂不可用或网关默认路由无可用模型：${detail}`.slice(0, 260),
    };
    writeAiReviewError(err);
    return { ok: false, message: err.error };
  }
  if (!alive()) return { ok: false, message: "已被新的测评任务替换" };
  writeAiReviewRunning({
    at: Date.now(),
    startedAt,
    windowSec: sec,
    requestId,
    stage: "report",
    attempts: Math.max(0, Number(attempts) || 0),
    progress: { ...progress, model: ai.model },
  });
  try {
    const report = buildAiReviewReport({ summary, ai, model: ai.model, usage: ai.usage, requestId, now: Date.now() });
    writeAiReviewSuccess(report);
    return { ok: true, message: `AI 测评完成：评级 ${report.rating}` };
  } catch (e) {
    const err = { at: Date.now(), requestId, windowSec: sec, error: String(e?.message || e).slice(0, 260) };
    writeAiReviewError(err);
    return { ok: false, message: err.error };
  }
}

// 立即返回、后台调用模型的入口：避免长耗时占用页面请求 pending（插件重载时不会误报「上次请求中断」）
export function startAiReviewJob(opts = {}) {
  const now = Number(opts.now) || Date.now();
  const windowSec = normalizeAiReviewWindow(opts.windowSec);
  const requestId = opts.requestId ? String(opts.requestId) : null;
  const fetcher = typeof opts.fetcher === "function" ? opts.fetcher : httpJsonRequest;
  const base = opts.base || gatewayBaseUrl();
  const timeoutMs = Number(opts.timeoutMs) || AI_REVIEW_TIMEOUT_MS;
  const attempts = Math.max(0, Number(opts.attempts) || 0);
  const startedAt = Number(opts.startedAt) || Date.now();
  if (activeAiJob && activeAiJob.promise && (!requestId || activeAiJob.requestId === requestId)) {
    return { ok: true, message: "AI 测评正在分析中…", started: false, promise: activeAiJob.promise };
  }
  writeAiReviewRunning({
    at: Date.now(), startedAt, windowSec, requestId, stage: "collect", attempts, progress: {},
  });
  let prepared;
  try {
    prepared = prepareAiReview({ now, windowSec });
  } catch (e) {
    const err = { at: Date.now(), requestId, windowSec, error: String(e?.message || e).slice(0, 200) };
    writeAiReviewError(err);
    return { ok: false, message: err.error, started: false };
  }
  if (!prepared.ok) {
    const err = { at: Date.now(), requestId, windowSec, error: prepared.error };
    writeAiReviewError(err);
    return { ok: false, message: err.error, started: false };
  }
  const progress = {
    total: prepared.summary.stats.total,
    ok: prepared.summary.stats.ok,
    errors: prepared.summary.stats.errors,
    routed: prepared.summary.routed,
    ttftCount: prepared.summary.stats.ttftCount,
  };
  writeAiReviewRunning({
    at: Date.now(), startedAt, windowSec, requestId, stage: "analyze", attempts, progress,
  });
  const job = { requestId, promise: null };
  activeAiJob = job;
  job.promise = completeAiReviewJob({
    summary: prepared.summary,
    windowSec,
    requestId,
    fetcher,
    base,
    timeoutMs,
    startedAt,
    attempts,
    guard: job,
  }).catch((e) => {
    if (activeAiJob !== job) return { ok: false, message: "已被新的测评任务替换" };
    const err = { at: Date.now(), requestId, windowSec, error: String(e?.message || e).slice(0, 200) };
    writeAiReviewError(err);
    return { ok: false, message: err.error };
  }).finally(() => {
    if (activeAiJob === job) activeAiJob = null;
  });
  return { ok: true, message: "AI 测评已开始，正在分析…", started: true, promise: job.promise };
}

// 插件重载后恢复被中断的后台分析（同一请求 id / 窗口，最多恢复 2 次）
export function recoverAiReviewJob(opts = {}) {
  if (activeAiJob && activeAiJob.promise) return { ok: true, skipped: true, reason: "running" };
  const state = loadAiReviewState();
  const running = state.running && typeof state.running === "object" ? state.running : null;
  if (!running) return { ok: true, skipped: true, reason: "idle" };
  const startedAt = Number(running.startedAt || running.at) || 0;
  const now = Date.now();
  const windowSec = normalizeAiReviewWindow(running.windowSec);
  if (!startedAt || now - startedAt > AI_REVIEW_STALE_MS) {
    const err = { at: now, requestId: running.requestId || null, windowSec, error: "上次 AI 测评已超时中断，请重试" };
    writeAiReviewError(err);
    return { ok: false, message: err.error, recovered: false };
  }
  const attempts = Math.max(0, Number(running.attempts) || 0);
  if (attempts >= 2) {
    const err = { at: now, requestId: running.requestId || null, windowSec, error: "AI 测评多次被中断，请重试" };
    writeAiReviewError(err);
    return { ok: false, message: err.error, recovered: false };
  }
  const res = startAiReviewJob({
    windowSec,
    requestId: running.requestId || null,
    startedAt,
    attempts: attempts + 1,
    now: opts.now || now,
    fetcher: opts.fetcher,
    base: opts.base,
    timeoutMs: opts.timeoutMs,
  });
  return { ...res, recovered: true };
}

export async function runAiReviewNow(opts = {}) {
  const now = Number(opts.now) || Date.now();
  const windowSec = normalizeAiReviewWindow(opts.windowSec);
  const requestId = opts.requestId ? String(opts.requestId) : null;
  const fetcher = typeof opts.fetcher === "function" ? opts.fetcher : httpJsonRequest;
  const base = opts.base || gatewayBaseUrl();
  const timeoutMs = Number(opts.timeoutMs) || AI_REVIEW_TIMEOUT_MS;
  const startedAt = Date.now();
  writeAiReviewRunning({
    at: Date.now(), startedAt, windowSec, requestId, stage: "collect", attempts: 0, progress: {},
  });
  try {
    const prepared = prepareAiReview({ now, windowSec });
    if (!prepared.ok) {
      const err = { at: Date.now(), requestId, windowSec, error: prepared.error };
      writeAiReviewError(err);
      return { ok: false, message: err.error };
    }
    writeAiReviewRunning({
      at: Date.now(),
      startedAt,
      windowSec,
      requestId,
      stage: "analyze",
      attempts: 0,
      progress: {
        total: prepared.summary.stats.total,
        ok: prepared.summary.stats.ok,
        errors: prepared.summary.stats.errors,
        routed: prepared.summary.routed,
        ttftCount: prepared.summary.stats.ttftCount,
      },
    });
    return await completeAiReviewJob({
      summary: prepared.summary,
      windowSec,
      requestId,
      fetcher,
      base,
      timeoutMs,
      startedAt,
      attempts: 0,
    });
  } catch (e) {
    const err = { at: Date.now(), requestId, windowSec, error: String(e?.message || e).slice(0, 200) };
    writeAiReviewError(err);
    return { ok: false, message: err.error };
  }
}

function probeHealth(baseUrl) {
  return new Promise((resolve) => {
    const started = Date.now();
    let settled = false;
    const done = (ok, status = 0, error = null) => {
      if (settled) return;
      settled = true;
      resolve({
        t: started,
        ms: Math.max(0, Date.now() - started),
        ok: !!ok,
        status: Number(status) || 0,
        error: error ? String(error).slice(0, 120) : null,
      });
    };
    try {
      const u = new URL(String(baseUrl).replace(/\/+$/, "") + "/portal-hub/health");
      const mod = u.protocol === "https:" ? httpsRequest : httpRequest;
      const req = mod(u, { method: "GET", timeout: NET_PROBE_TIMEOUT }, (res) => {
        res.resume();
        res.on("end", () => done(res.statusCode === 200, res.statusCode));
      });
      req.on("timeout", () => req.destroy(new Error("探测超时")));
      req.on("error", (e) => done(false, 0, e?.message || e));
      req.end();
    } catch (e) {
      done(false, 0, e?.message || e);
    }
  });
}

// 优选入口地址（ClouDNS 优选域名）：网络波动采样优先探测该地址，未配置时回退主隧道域名
export function preferredNetBaseFromConfig(cfg = {}) {
  const raw = String(cfg?.preferredIps?.host || cfg?.syncConfig?.bindings?.preferredHost || "").trim();
  if (!raw) return "";
  try {
    const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw);
    const u = new URL(hasScheme ? raw : `https://${raw.replace(/^\/+/, "")}`);
    if (u.protocol !== "https:" && u.protocol !== "http:") return "";
    const host = String(u.hostname || "").toLowerCase();
    if (!host || !/^[a-z0-9.-]+$/i.test(host) || !host.includes(".")) return "";
    return `${u.protocol}//${u.host}`;
  } catch {
    return "";
  }
}

export function currentNetBaseUrl(cfg = null) {
  try {
    const c = cfg || loadConfig();
    if (c.tunnelMode === "gradio") return gradioStatus().url || null;
    const preferred = preferredNetBaseFromConfig(c);
    if (preferred) return preferred;
    return tunnelState.permanent || c.permanentDomain || tunnelState.url || null;
  } catch {
    return null;
  }
}

async function sampleNetOnce() {
  if (netProbing) return;
  let cfg = {};
  try { cfg = loadConfig(); } catch {}
  if (cfg.serviceDesired === "stopped") return;
  const base = currentNetBaseUrl(cfg);
  if (!base) return;
  netSource = base;
  netProbing = true;
  try {
    const r = await probeHealth(base);
    netSamples.push({ t: r.t, ms: r.ms, ok: r.ok, status: r.status });
    if (netSamples.length > NET_HISTORY_MAX) netSamples = netSamples.slice(-NET_HISTORY_MAX);
    saveNetSamples();
    // 页面网络采样与隧道健康状态联动：探测成功时立即纠正启动阶段/60s 探测周期的离线误报
    if (r.ok && (tunnelState.alive !== true || tunnelState.lastProbeOk !== true)) {
      tunnelState.alive = true;
      tunnelState.lastProbe = Date.now();
      tunnelState.lastProbeOk = true;
      try { saveTunnelState(); } catch {}
    }
  } catch (e) {
    try { log(`[page] 网络采样异常: ${e?.message}`); } catch {}
  } finally {
    netProbing = false;
  }
}

export function startNetProbe() {
  loadNetSamples();
  stopNetProbe();
  sampleNetOnce().catch(() => {});
  netTimer = setInterval(() => { sampleNetOnce().catch(() => {}); }, NET_PROBE_MS);
  try { if (netTimer.unref) netTimer.unref(); } catch {}
}

export function stopNetProbe() {
  if (netTimer) {
    try { clearInterval(netTimer); } catch {}
    netTimer = null;
  }
}

// ---------- 模型缓存 ----------

let modelsCache = { list: [], at: 0, scanning: false };
let modelScanPromise = null;

export async function refreshModelsCache(force = false) {
  const now = Date.now();
  if (!force && now - modelsCache.at < 60_000) return modelsCache;
  if (modelScanPromise) return modelScanPromise;
  modelsCache = { ...modelsCache, scanning: true };
  modelScanPromise = scanModels()
    .then((list) => {
      modelsCache = { list: Array.isArray(list) ? list : [], at: Date.now(), scanning: false };
      return modelsCache;
    })
    .catch(() => {
      modelsCache = { ...modelsCache, scanning: false };
      return modelsCache;
    })
    .finally(() => { modelScanPromise = null; });
  return modelScanPromise;
}

// ---------- 请求校验 ----------

function str(v, max = 200) {
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (s.length > max) return null;
  return s;
}

// 页面请求会经 Magpie 持久化/回放：凭据字段一律拒绝进入该通道
function hasCredentialField(obj, depth = 0) {
  if (!obj || typeof obj !== "object" || depth > 4) return false;
  const secretKey = /^(token|password|pass|passwd|secret|api[-_]?key|auth[-_]?id|auth[-_]?password|sub[-_]?auth[-_]?id|sub[-_]?auth[-_]?password|access[-_]?token|refresh[-_]?token|client[-_]?secret|credentials?)$/i;
  if (Array.isArray(obj)) return obj.some((item) => hasCredentialField(item, depth + 1));
  for (const [k, v] of Object.entries(obj)) {
    if (secretKey.test(k)) return true;
    if (v && typeof v === "object" && hasCredentialField(v, depth + 1)) return true;
  }
  return false;
}

function cleanConfirmations(v) {
  if (!Array.isArray(v)) return { error: "确认项格式无效" };
  if (v.length > 100) return { error: "确认项数量超过上限" };
  const list = [];
  for (const item of v) {
    const key = str(item, 300);
    if (!key || !/^[A-Za-z0-9_.:-]{4,300}$/.test(key)) return { error: "确认项包含无效资源 key" };
    if (!list.includes(key)) list.push(key);
  }
  return { list };
}

function cleanPayload(action, request) {
  if (action.startsWith("sync-")) {
    if (hasCredentialField(request)) {
      return { error: "凭据不能通过页面请求提交，请在本机独立面板中填写 API Token" };
    }
  }
  switch (action) {
    case "permanent-domain": {
      const domain = str(request.domain, 200);
      if (domain === null) return { error: "域名格式无效" };
      return { payload: { domain } };
    }
    case "service-auto":
    case "keep-awake":
    case "lan-enable": {
      if (typeof request.on !== "boolean") return { error: "参数 on 必须为布尔值" };
      return { payload: { on: request.on } };
    }
    case "lan-proxy": {
      if (typeof request.on !== "boolean") return { error: "参数 on 必须为布尔值" };
      return { payload: { on: request.on } };
    }
    case "whitelist": {
      if (!Array.isArray(request.allowed)) return { error: "白名单格式无效" };
      if (request.allowed.length > 300) return { error: "白名单数量超过上限" };
      const allowed = [];
      for (const item of request.allowed) {
        const id = str(item, 200);
        if (!id) return { error: "白名单包含无效模型 ID" };
        if (!allowed.includes(id)) allowed.push(id);
      }
      if (request.enforceWhitelist !== undefined && typeof request.enforceWhitelist !== "boolean") {
        return { error: "enforceWhitelist 必须为布尔值" };
      }
      return { payload: { allowed, enforceWhitelist: request.enforceWhitelist !== false } };
    }
    case "model-alias": {
      if (!request.aliases || typeof request.aliases !== "object" || Array.isArray(request.aliases)) {
        return { error: "模型别名格式无效" };
      }
      const entries = Object.entries(request.aliases);
      if (entries.length > 100) return { error: "模型别名数量超过上限" };
      const aliases = {};
      for (const [k, v] of entries) {
        const key = str(k, 200);
        const val = str(v, 200);
        if (!key || !val) return { error: "模型别名包含无效条目" };
        aliases[key] = val;
      }
      return { payload: { aliases } };
    }
    case "key-create": {
      if (request.name !== undefined && typeof request.name !== "string") return { error: "名称格式无效" };
      return { payload: { name: request.name ? str(request.name, 60) || "" : "" } };
    }
    case "key-regenerate":
    case "key-reveal":
    case "key-delete": {
      const keyId = str(request.keyId, 100);
      if (!keyId) return { error: "密钥 ID 无效" };
      return { payload: { keyId } };
    }
    case "key-rename": {
      const keyId = str(request.keyId, 100);
      const name = str(request.name, 60);
      if (!keyId) return { error: "密钥 ID 无效" };
      if (!name) return { error: "名称不能为空" };
      return { payload: { keyId, name } };
    }
    case "key-policy": {
      const keyId = str(request.keyId, 100);
      if (!keyId) return { error: "密钥 ID 无效" };
      const payload = { keyId };
      if (request.enabled !== undefined) {
        if (typeof request.enabled !== "boolean") return { error: "enabled 必须为布尔值" };
        payload.enabled = request.enabled;
      }
      if (request.expiresAt !== undefined) {
        if (request.expiresAt === null || request.expiresAt === "") payload.expiresAt = null;
        else {
          const exp = str(request.expiresAt, 80);
          if (!exp || !Number.isFinite(Date.parse(exp))) return { error: "过期时间格式无效" };
          payload.expiresAt = exp;
        }
      }
      if (request.allowedModels !== undefined) {
        if (!Array.isArray(request.allowedModels) || request.allowedModels.length > 300) {
          return { error: "模型列表格式无效" };
        }
        const list = [];
        for (const item of request.allowedModels) {
          const id = str(item, 200);
          if (!id) return { error: "模型列表包含无效模型 ID" };
          if (!list.includes(id)) list.push(id);
        }
        payload.allowedModels = list;
      }
      for (const field of ["allowedPaths", "allowedHosts", "allowedIps"]) {
        if (request[field] !== undefined) {
          if (!Array.isArray(request[field]) || request[field].length > 50) {
            return { error: `${field} 格式无效` };
          }
          const arr = [];
          for (const item of request[field]) {
            const v = str(item, 200);
            if (!v) return { error: `${field} 包含无效条目` };
            const norm = field === "allowedHosts" ? v.toLowerCase() : v;
            if (!arr.includes(norm)) arr.push(norm);
          }
          payload[field] = arr;
        }
      }
      for (const field of ["rpmLimit", "dailyLimit"]) {
        if (request[field] !== undefined) {
          const n = Number(request[field]);
          if (!Number.isFinite(n) || n < 0 || n > 1e7) return { error: "限流参数无效" };
          payload[field] = Math.floor(n);
        }
      }
      return { payload };
    }
    case "self-check": {
      const payload = {};
      if (request.keyId !== undefined) {
        const keyId = str(request.keyId, 100);
        if (!keyId) return { error: "密钥 ID 无效" };
        payload.keyId = keyId;
      }
      if (request.model !== undefined) {
        const model = str(request.model, 200);
        if (!model) return { error: "模型 ID 无效" };
        payload.model = model;
      }
      return { payload };
    }
    case "edge-speedtest": {
      const payload = {};
      if (request.timeoutMs !== undefined) {
        const n = Number(request.timeoutMs);
        if (!Number.isFinite(n) || n < 200 || n > 5000) return { error: "测速超时参数无效" };
        payload.timeoutMs = Math.floor(n);
      }
      if (request.limit !== undefined) {
        const n = Number(request.limit);
        if (!Number.isFinite(n) || n < 1 || n > 100) return { error: "测速数量参数无效" };
        payload.limit = Math.floor(n);
      }
      return { payload };
    }
    case "edge-config": {
      const protocol = String(request.protocol === undefined ? "auto" : request.protocol).trim().toLowerCase();
      if (!["auto", "http2", "quic"].includes(protocol)) return { error: "协议参数无效（auto / http2 / quic）" };
      const ipVersion = String(request.ipVersion === undefined ? "auto" : request.ipVersion).trim();
      if (!["auto", "4", "6"].includes(ipVersion)) return { error: "IP 版本参数无效（auto / 4 / 6）" };
      const r1 = str(request.region1Ip, 64) || "";
      const r2 = str(request.region2Ip, 64) || "";
      return { payload: { protocol, ipVersion, region1Ip: r1, region2Ip: r2 } };
    }
    case "ingress-apply": {
      if (!Array.isArray(request.rules)) return { error: "ingress 规则格式无效" };
      if (request.rules.length > 50) return { error: "ingress 规则数量超过上限" };
      const rules = [];
      for (const item of request.rules) {
        if (!item || typeof item !== "object") return { error: "ingress 规则条目无效" };
        const hostname = str(item.hostname, 253);
        const service = str(item.service, 300);
        if (!hostname || !service) return { error: "每条 ingress 规则必须包含 hostname 与 service" };
        const rule = { hostname, service };
        if (item.path !== undefined) rule.path = str(item.path, 200) || "";
        if (item.note !== undefined) rule.note = str(item.note, 80) || "";
        rules.push(rule);
      }
      return { payload: { rules } };
    }
    case "client-edge-scan": {
      const host = str(request.host, 253);
      if (!host) return { error: "目标域名无效" };
      const payload = { host, deep: request.deep === true };
      if (request.timeoutMs !== undefined) {
        const n = Number(request.timeoutMs);
        if (!Number.isFinite(n) || n < 300 || n > 10000) return { error: "超时参数无效" };
        payload.timeoutMs = Math.floor(n);
      }
      if (request.limit !== undefined) {
        const n = Number(request.limit);
        if (!Number.isFinite(n) || n < 1 || n > 100) return { error: "数量参数无效" };
        payload.limit = Math.floor(n);
      }
      return { payload };
    }
    case "client-edge-preferred": {
      const host = str(request.host, 253);
      if (!host) return { error: "目标域名无效" };
      if (!Array.isArray(request.ips)) return { error: "IP 列表格式无效" };
      if (request.ips.length > 10) return { error: "优选 IP 数量超过上限" };
      const ips = request.ips.map((x) => str(x, 64)).filter(Boolean);
      return { payload: { host, ips } };
    }
    case "client-edge-check": {
      const payload = {};
      if (request.host !== undefined) {
        const host = str(request.host, 253);
        if (!host) return { error: "目标域名无效" };
        payload.host = host;
      }
      return { payload };
    }
    case "benchmark": {
      const payload = {};
      if (request.rounds !== undefined) {
        const n = Number(request.rounds);
        if (!Number.isFinite(n) || n < 1 || n > 10) return { error: "轮数参数无效" };
        payload.rounds = Math.floor(n);
      }
      return { payload };
    }
    case "ai-review": {
      const raw = request.windowSec !== undefined ? Number(request.windowSec) : AI_REVIEW_DEFAULT_WINDOW;
      if (!Number.isFinite(raw) || !AI_REVIEW_WINDOWS.includes(raw)) {
        return { error: "时间窗口无效（支持 60 / 300 / 900 秒）" };
      }
      return { payload: { windowSec: raw } };
    }
    case "sync-connect": {
      const provider = str(request.provider, 20);
      if (!["cloudflare", "clouddns", "dnspod", "aliyun", "digitalocean"].includes(provider)) return { error: "不支持的账号服务商" };
      const modeRaw = request.mode === undefined ? "token" : str(request.mode, 20);
      if (!["token", "credentials"].includes(modeRaw)) return { error: "不支持的登录方式" };
      return { payload: { provider, mode: modeRaw } };
    }
    case "sync-discover":
    case "sync-preview":
      return { payload: {} };
    case "sync-autofill": {
      const payload = {};
      if (request.selection !== undefined) {
        if (!request.selection || typeof request.selection !== "object" || Array.isArray(request.selection)) {
          return { error: "自动填充选择格式无效" };
        }
        const allowed = ["permanentDomain", "preferredHost", "preferredIps", "ingressRules", "tunnel"];
        const selection = {};
        for (const [k, v] of Object.entries(request.selection)) {
          if (!allowed.includes(k)) continue;
          if (v === "local" || v === "discovered" || v === "adopt") selection[k] = v;
          else if (typeof v === "boolean") selection[k] = v;
          else return { error: "自动填充选择值无效" };
        }
        payload.selection = selection;
      }
      if (request.fresh !== undefined) {
        if (typeof request.fresh !== "boolean") return { error: "参数 fresh 必须为布尔值" };
        payload.fresh = request.fresh;
      }
      if (request.confirmations !== undefined) {
        const c = cleanConfirmations(request.confirmations);
        if (c.error) return { error: c.error };
        payload.confirmations = c.list;
      }
      return { payload };
    }
    case "sync-apply": {
      const planId = str(request.planId, 80);
      if (!planId || !/^plan_[A-Za-z0-9_-]{3,70}$/.test(planId)) return { error: "同步计划 ID 无效" };
      const payload = { planId };
      if (request.confirmations !== undefined) {
        const c = cleanConfirmations(request.confirmations);
        if (c.error) return { error: c.error };
        payload.confirmations = c.list;
      }
      return { payload };
    }
    case "sync-run": {
      const payload = {};
      if (request.confirmations !== undefined) {
        const c = cleanConfirmations(request.confirmations);
        if (c.error) return { error: c.error };
        payload.confirmations = c.list;
      }
      return { payload };
    }
    case "sync-config": {
      const payload = {};
      if (request.enabled !== undefined) {
        if (typeof request.enabled !== "boolean") return { error: "enabled 必须为布尔值" };
        payload.enabled = request.enabled;
      }
      if (request.mode !== undefined) {
        if (!["auto", "notify"].includes(request.mode)) return { error: "同步模式无效（auto / notify）" };
        payload.mode = request.mode;
      }
      if (request.intervalSec !== undefined) {
        const n = Number(request.intervalSec);
        if (!Number.isFinite(n) || n < 60 || n > 3600) return { error: "巡检间隔需在 60–3600 秒之间" };
        payload.intervalSec = Math.round(n);
      }
      if (request.autoRefreshPreferred !== undefined) {
        if (typeof request.autoRefreshPreferred !== "boolean") return { error: "autoRefreshPreferred 必须为布尔值" };
        payload.autoRefreshPreferred = request.autoRefreshPreferred;
      }
      if (request.window !== undefined) {
        if (!request.window || typeof request.window !== "object" || Array.isArray(request.window)) {
          return { error: "同步窗口格式无效" };
        }
        const w = {};
        if (request.window.enabled !== undefined) {
          if (typeof request.window.enabled !== "boolean") return { error: "window.enabled 必须为布尔值" };
          w.enabled = request.window.enabled;
        }
        for (const k of ["start", "end"]) {
          if (request.window[k] !== undefined) {
            const s = str(request.window[k], 5);
            if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(s)) return { error: "同步窗口时间格式无效（HH:MM）" };
            w[k] = s;
          }
        }
        payload.window = w;
      }
      if (request.writeGapMs !== undefined) {
        const n = Number(request.writeGapMs);
        if (!Number.isFinite(n) || n < 0 || n > 5000) return { error: "写入限速间隔需在 0–5000 ms 之间" };
        payload.writeGapMs = Math.round(n);
      }
      if (request.scopes !== undefined) {
        if (!request.scopes || typeof request.scopes !== "object" || Array.isArray(request.scopes)) {
          return { error: "同步范围格式无效" };
        }
        const allowed = ["primaryDns", "ingressDns", "saasPreferred", "syncPreferredIps"];
        const scopes = {};
        for (const [k, v] of Object.entries(request.scopes)) {
          if (!allowed.includes(k)) continue;
          if (typeof v !== "boolean") return { error: "同步范围值必须为布尔值" };
          scopes[k] = v;
        }
        payload.scopes = scopes;
      }
      if (request.autofill !== undefined) {
        if (!request.autofill || typeof request.autofill !== "object" || Array.isArray(request.autofill)) {
          return { error: "自动填充规则格式无效" };
        }
        const allowed = ["autoFillOnLogin", "adoptMatching"];
        const af = {};
        for (const [k, v] of Object.entries(request.autofill)) {
          if (!allowed.includes(k)) continue;
          if (typeof v !== "boolean") return { error: "自动填充规则值必须为布尔值" };
          af[k] = v;
        }
        payload.autofill = af;
      }
      return { payload };
    }
    case "sync-resource": {
      const key = str(request.key, 300);
      if (!key || !/^[A-Za-z0-9_.:-]{4,300}$/.test(key)) return { error: "资源 key 无效" };
      const op = str(request.op, 20);
      if (!["sync", "release", "policy"].includes(op)) return { error: "不支持的操作" };
      const payload = { key, op };
      if (op === "policy") {
        const policy = str(request.policy, 20);
        if (!["auto", "notify", "manual"].includes(policy)) return { error: "不支持的资源同步策略" };
        payload.policy = policy;
      }
      return { payload };
    }
    case "sync-account": {
      const accountId = str(request.accountId, 80);
      if (!accountId || !/^[A-Za-z0-9_-]{2,80}$/.test(accountId)) return { error: "账号 ID 无效" };
      const op = str(request.op, 20);
      if (!["reconnect", "disconnect"].includes(op)) return { error: "不支持的操作" };
      const payload = { accountId, op };
      if (request.cleanup !== undefined) {
        if (typeof request.cleanup !== "boolean") return { error: "cleanup 必须为布尔值" };
        payload.cleanup = request.cleanup;
      }
      return { payload };
    }
    case "sync-rollback": {
      const runId = str(request.runId, 80);
      if (!runId || !/^run_[A-Za-z0-9_-]{4,80}$/.test(runId)) return { error: "运行记录 ID 无效" };
      return { payload: { runId } };
    }
    case "sync-notify-read": {
      const payload = {};
      if (request.all === true) payload.all = true;
      if (request.notifyId !== undefined) {
        const notifyId = str(request.notifyId, 80);
        if (!notifyId || !/^ntf_[A-Za-z0-9_-]{4,80}$/.test(notifyId)) return { error: "通知 ID 无效" };
        payload.id = notifyId;
      }
      if (!payload.all && !payload.id) return { error: "缺少通知标记参数" };
      return { payload };
    }
    default:
      return { payload: {} };
  }
}

export function validatePageRequest(request, now = Date.now()) {
  if (!request || typeof request !== "object") return { ok: false, error: "缺少请求内容" };
  const id = typeof request.id === "string" ? request.id : "";
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(id)) return { ok: false, error: "请求 ID 无效" };
  const action = typeof request.action === "string" ? request.action : "";
  if (!PAGE_ACTIONS.has(action)) return { ok: false, error: "未知操作" };
  const at = Number(request.at);
  if (!Number.isFinite(at)) return { ok: false, error: "请求时间无效" };
  const age = now - at;
  if (age < 0) return { ok: false, error: "请求时间异常" };
  if (age > PAGE_REQUEST_MAX_AGE) return { ok: false, error: "页面请求已过期" };
  const cleaned = cleanPayload(action, request);
  if (cleaned.error) return { ok: false, error: cleaned.error };
  return { ok: true, id, action, at, payload: cleaned.payload };
}

// ---------- 请求执行 ----------

function makeReceipt(request, ok, message, beforeDispatch = false, now = Date.now()) {
  const id = typeof request?.id === "string" && /^[A-Za-z0-9_-]{8,80}$/.test(request.id)
    ? request.id : null;
  const receipt = {
    id,
    action: String(request?.action || ""),
    requestAt: Number(request?.at) || 0,
    receivedAt: now,
    ok: !!ok,
    message: String(message || "").slice(0, 400),
  };
  if (beforeDispatch) receipt.beforeDispatch = true;
  return receipt;
}

function setServiceDesired(desired) {
  const cfg = loadConfig();
  cfg.serviceDesired = desired === "stopped" ? "stopped" : "running";
  saveConfig(cfg);
}

async function dispatchPageAction({ action, payload, id }) {
  try {
    switch (action) {
      case "probe": {
        const r = await probeTunnelNow();
        return { ok: true, message: r.alive ? `探测通过（${r.url || "当前地址"}）` : `探测失败：${r.reason || "未知原因"}` };
      }
      case "permanent-domain": {
        const r = await applyPermanentDomain(payload.domain);
        return { ok: true, message: r.note || "已更新永久域名" };
      }
      case "gradio-enable": {
        await enableGradioMode();
        return { ok: true, message: "已启用 Gradio 实验隧道" };
      }
      case "tunnel-auto": {
        await enableAutoMode();
        return { ok: true, message: "已切回自动隧道" };
      }
      case "service-start": {
        setServiceDesired("running");
        const r = await controlService("start", { elevate: true });
        return { ok: !!r.ok, message: r.ok ? (r.message || "服务已启动") : (r.error || "启动服务失败"), needsElevation: r.needsElevation, canceled: r.canceled };
      }
      case "service-stop": {
        setServiceDesired("stopped");
        const r = await controlService("stop", { elevate: true });
        return { ok: !!r.ok, message: r.ok ? (r.message || "服务已停止") : (r.error || "停止服务失败"), needsElevation: r.needsElevation, canceled: r.canceled };
      }
      case "service-restart": {
        setServiceDesired("running");
        const r = await controlService("restart", { elevate: true });
        return { ok: !!r.ok, message: r.ok ? (r.message || "服务已重启") : (r.error || "重启服务失败"), needsElevation: r.needsElevation, canceled: r.canceled };
      }
      case "service-repair": {
        setServiceDesired("running");
        const r = await repairService();
        return { ok: !!r.ok, message: r.ok ? (r.message || "服务已修复") : (r.error || "修复服务失败"), canceled: r.canceled };
      }
      case "service-auto": {
        const cfg = loadConfig();
        cfg.serviceAutoMaintain = payload.on;
        saveConfig(cfg);
        return { ok: true, message: payload.on ? "已开启自动维护" : "已关闭自动维护" };
      }
      case "keep-awake": {
        const st = setKeepAwake(payload.on);
        if (payload.on && !st.active) {
          return { ok: false, message: `防休眠开启失败：${st.error || "保活进程未启动"}` };
        }
        return { ok: true, message: payload.on ? "已开启防休眠（保持系统唤醒，屏幕保持常亮）" : "已关闭防休眠" };
      }
      case "whitelist": {
        const cfg = loadConfig();
        cfg.allowedModels = payload.allowed;
        cfg.enforceWhitelist = payload.enforceWhitelist;
        saveConfig(cfg);
        return { ok: true, message: `白名单已保存（${payload.allowed.length} 个模型）` };
      }
      case "whitelist-prune": {
        const cache = await refreshModelsCache(true);
        const r = pruneAllowedModels(cache.list);
        return {
          ok: true,
          message: r.removed.length ? `已清理 ${r.removed.length} 个失效模型` : "没有失效模型需要清理",
          removed: r.removed,
        };
      }
      case "model-alias": {
        const cfg = loadConfig();
        cfg.modelAliases = payload.aliases;
        saveConfig(cfg);
        return { ok: true, message: `模型别名已保存（${Object.keys(payload.aliases).length} 条）` };
      }
      case "models-refresh": {
        const cache = await refreshModelsCache(true);
        return { ok: true, message: `模型列表已刷新（${cache.list.length} 个）` };
      }
      case "key-create": {
        const r = createKey(payload.name);
        return { ok: true, message: `已签发密钥「${r.name}」，可在弹窗中查看明文`, secret: r.secret };
      }
      case "key-regenerate": {
        const r = regenerateKey(payload.keyId);
        if (!r.ok) return { ok: false, message: r.error || "重新生成失败" };
        return { ok: true, message: "密钥已重新生成，可在弹窗中查看明文", secret: r.secret };
      }
      case "key-reveal": {
        const r = revealKey(payload.keyId);
        if (!r.ok) return { ok: false, message: r.error || "读取密钥失败" };
        return { ok: true, message: `已读取密钥「${r.name}」，明文临时显示 60 秒`, secret: r.secret };
      }
      case "key-rename": {
        const r = renameKey(payload.keyId, payload.name);
        return r.ok ? { ok: true, message: "密钥已重命名" } : { ok: false, message: r.error || "重命名失败" };
      }
      case "key-delete": {
        deleteKey(payload.keyId);
        return { ok: true, message: "密钥已删除" };
      }
      case "key-policy": {
        const { keyId, ...patch } = payload;
        const r = setKeyPolicy(keyId, patch);
        if (!r.ok) return { ok: false, message: r.error || "更新密钥策略失败" };
        return { ok: true, message: `密钥「${r.key?.name || keyId}」策略已更新` };
      }
      case "self-check": {
        const r = await runSelfCheck({ keyId: payload.keyId || "", model: payload.model || "" });
        return { ok: r.ok, message: r.summary };
      }
      case "domain-check": {
        const r = await checkDomainConfig();
        return { ok: r.ok, message: r.summary };
      }
      case "edge-speedtest": {
        const r = await runEdgeSpeedTest({ timeoutMs: payload.timeoutMs, limit: payload.limit });
        if (!r.ok) return { ok: false, message: r.error || "测速失败" };
        const best = r.results[0];
        return {
          ok: true,
          message: best
            ? `测速完成：最快 ${best.ip} ${best.ms}ms（共测 ${r.total} 个，耗时 ${r.elapsedMs}ms）`
            : `测速完成：没有可用结果（共测 ${r.total} 个）`,
        };
      }
      case "edge-config": {
        const r = await applyEdgeConfig(payload);
        return { ok: r.ok !== false && !r.canceled, message: r.note || (r.canceled ? "已取消管理员授权" : "边缘优选已更新") };
      }
      case "ingress-apply": {
        const r = await applyIngressRules(payload.rules);
        return { ok: r.ok !== false && !r.canceled, message: r.note || (r.canceled ? "已取消管理员授权" : "多入口 ingress 已更新") };
      }
      case "diagnose": {
        const r = runNetworkDiagnoseNow();
        return { ok: true, message: r.summary };
      }
      case "client-edge-scan": {
        const r = await runClientEdgeScanNow(payload);
        if (!r.ok) return { ok: false, message: r.error || "扫描失败" };
        const best = r.results[0];
        return {
          ok: true,
          message: best
            ? `客户端优选扫描完成：最快 ${best.ip} ${best.ms}ms（可用 ${r.availableCount}/${r.total}）`
            : `扫描完成：没有可用 IP（共测 ${r.total} 个）`,
        };
      }
      case "client-edge-preferred": {
        const r = savePreferredIpsNow(payload);
        return { ok: true, message: r.note || "已保存优选 IP" };
      }
      case "client-edge-check": {
        const r = await checkPreferredIpsNow(payload);
        if (!r.ok && r.error) return { ok: false, message: r.error };
        return { ok: true, message: r.note || (r.ok ? "巡检通过" : "巡检发现异常") };
      }
      case "benchmark": {
        const r = await benchmarkEntriesNow(payload);
        if (!r.ok) return { ok: false, message: r.error || "对比测速失败" };
        const fastest = (r.entries || []).find((e) => e.id === r.fastestId);
        return { ok: true, message: fastest ? `对比完成：最快 ${fastest.label}（${fastest.avgMs}ms）` : "对比测速完成" };
      }
      case "pinggy-start": {
        const r = await startPinggyTunnel({ targetHost: payload.targetHost, targetPort: payload.targetPort });
        return r.ok ? { ok: true, message: `Pinggy 临时隧道已启动：${r.url || "等待分配"}` } : { ok: false, message: r.error || "启动失败" };
      }
      case "pinggy-stop": {
        const r = stopPinggyTunnel();
        return { ok: true, message: r.stopped ? "Pinggy 临时隧道已停止" : "Pinggy 未运行" };
      }
      case "autostart-check": {
        const r = await checkAutostart({ proxyStatus: getProxyStatus() });
        return { ok: true, message: r.note };
      }
      case "lan-proxy": {
        const cfg = loadConfig();
        cfg.lanProxy = payload.on;
        saveConfig(cfg);
        if (payload.on) startLanProxy(); else stopLanProxy();
        return { ok: true, message: payload.on ? "已开启 LAN 反代入口（端口 3487）" : "已关闭 LAN 反代入口" };
      }
      case "logs-clear": {
        const r = clearRequests();
        try { resetRouteLedgerCache({ clearFile: true }); } catch {}
        return r.ok ? { ok: true, message: "调用日志已清空" } : { ok: false, message: r.error || "清空日志失败" };
      }
      case "lan-enable": {
        const r = setLanEnabled(payload.on);
        return r.ok ? { ok: true, message: r.note || (payload.on ? "已开启局域网共享" : "已关闭局域网共享") } : { ok: false, message: r.error || "操作失败" };
      }
      case "lan-key-reset": {
        const r = setLanKey("");
        if (!r.ok) return { ok: false, message: r.error || "重置密钥失败" };
        return { ok: true, message: "LAN 网关密钥已重置，新密钥已临时显示", secret: r.secret };
      }
      case "lan-key-reveal": {
        const secret = getLanKeySecret();
        if (!secret) return { ok: false, message: "尚未设置 LAN 网关密钥" };
        return { ok: true, message: "已读取当前 LAN 网关密钥，明文临时显示 60 秒", secret };
      }
      case "open-panel": {
        const r = openPanelNow();
        if (r.ok) return { ok: true, message: `已打开独立面板：${r.url}` };
        return { ok: false, message: r.reason === "disabled" ? "自动打开浏览器已被禁用" : (r.reason || "打开独立面板失败") };
      }
      case "ai-review": {
        const r = startAiReviewJob({ windowSec: payload.windowSec, requestId: id });
        return { ok: !!r.ok, message: r.message || (r.ok ? "AI 测评已开始" : "AI 测评失败") };
      }
      case "sync-connect": {
        const { provider } = payload;
        const port = panelState.port || Number(process.env.PORTAL_HUB_PANEL_PORT || 3455);
        const p = openPanelNow();
        const credName = provider === "cloudflare" ? "Cloudflare API Token"
          : provider === "clouddns" ? "ClouDNS API 凭据"
            : provider === "dnspod" ? "DNSPod API Token（ID,Token）"
              : provider === "aliyun" ? "阿里云 DNS AccessKey"
                : "DigitalOcean Personal Access Token";
        if (p.ok) {
          return { ok: true, message: `已打开独立面板，请在面板「账号与同步」中填写 ${credName} 完成连接（凭据仅保存在本机）` };
        }
        return {
          ok: false,
          message: `无法自动打开面板（${p.reason || "未知原因"}）；请手动打开 http://127.0.0.1:${port} 并填写 ${credName}`,
        };
      }
      case "sync-discover": {
        const r = await discoverAutoFillNow();
        if (!r.ok) return { ok: false, message: r.error || "发现账号资源失败" };
        const count = Number(r.diff && r.diff.suggestedCount) || 0;
        return {
          ok: true,
          message: count > 0
            ? `只读发现完成：发现 ${count} 项可自动填充配置（请在同步页预览确认）`
            : "只读发现完成：账号资源与本机配置一致",
        };
      }
      case "sync-autofill": {
        const r = await applyAutoFillNowControl({
          selection: payload.selection,
          fresh: payload.fresh === true,
          confirmations: payload.confirmations || [],
        });
        if (!r.ok) return { ok: false, message: r.error || "应用自动填充失败" };
        const appliedCount = Array.isArray(r.applied) ? r.applied.length : 0;
        const syncMsg = r.sync && r.sync.message ? String(r.sync.message) : "";
        const parts = [];
        if (appliedCount) parts.push(`已填充 ${appliedCount} 项本机配置`);
        if (syncMsg) parts.push(syncMsg);
        return {
          ok: r.sync ? r.sync.ok !== false : true,
          message: parts.join("；") || "自动填充已应用",
        };
      }
      case "sync-preview": {
        const r = await previewSyncPlanNow();
        return { ok: !!r.ok, message: r.message || r.error || "已生成同步计划" };
      }
      case "sync-apply": {
        const r = await applySyncPlanNow(payload.planId, payload.confirmations || []);
        return { ok: !!r.ok, message: r.message || r.error || "同步计划已应用" };
      }
      case "sync-run": {
        const r = await runSyncNow({ confirmations: payload.confirmations || [], force: true });
        return { ok: r?.ok !== false, message: r?.message || r?.error || "同步完成" };
      }
      case "sync-config": {
        saveSyncConfigNow(payload);
        return { ok: true, message: "同步与自动填充规则已保存" };
      }
      case "sync-resource": {
        const r = await syncResourceNow(payload);
        return { ok: r?.ok !== false, message: r?.message || r?.error || "资源操作完成" };
      }
      case "sync-account": {
        if (payload.op === "reconnect") {
          const r = await reconnectAccountNow(payload.accountId);
          return r.ok
            ? { ok: true, message: `账号校验通过：${r.account?.label || payload.accountId}` }
            : { ok: false, message: r.error || "账号校验失败" };
        }
        const r = await disconnectAccountNow(payload.accountId, {
          cleanup: payload.cleanup === true,
          cleanupConfirm: false,
        });
        if (!r.ok) return { ok: false, message: r.error || "断开账号失败" };
        return {
          ok: true,
          message: r.cleanup?.needsConfirm ? (r.cleanup.note || r.note || "清理计划已生成") : (r.note || "已断开账号并删除本机凭据"),
        };
      }
      case "sync-rollback": {
        const r = await rollbackSyncRunNow(payload.runId);
        return { ok: !!r.ok, message: r.message || r.error || "回滚完成" };
      }
      case "sync-notify-read": {
        const r = markSyncNotificationsReadNow(payload);
        return { ok: true, message: payload.all ? "已全部标为已读" : "已标为已读", unread: r.unread };
      }
      case "sync-topology": {
        const doc = getSyncTopologyNow();
        lastTopologyDoc = { markdown: doc.markdown, filename: doc.filename, generatedAt: doc.generatedAt };
        let savedPath = "";
        try {
          const dir = join(process.env.USERPROFILE || process.env.HOME || os.homedir(), ".cache", "magpie");
          mkdirSync(dir, { recursive: true });
          savedPath = join(dir, "portal-hub-topology.md");
          writeFileSync(savedPath, doc.markdown, "utf8");
        } catch {}
        return {
          ok: true,
          message: `已生成拓扑与排障文档${savedPath ? "：" + savedPath : ""}`,
          filename: doc.filename,
          generatedAt: doc.generatedAt,
        };
      }
      default:
        return { ok: false, message: "未知操作" };
    }
  } catch (e) {
    return { ok: false, message: String(e?.message || e).slice(0, 300) };
  }
}

let activeRequest = null;
let requestQueue = Promise.resolve();

export function handlePageRequest(request) {
  const run = requestQueue.then(() => handlePageRequestNow(request));
  requestQueue = run.catch(() => {});
  return run;
}

async function handlePageRequestNow(request) {
  try {
    if (!request || typeof request !== "object" || typeof request.id !== "string") return null;
    activeRequest = request;
    const id = request.id;
    const state = loadPageState();
    const existing = state.receipts.find((r) => r.id === id);
    if (existing) {
      scheduleSnapshot(true);
      return existing;
    }

    const check = validatePageRequest(request);
    if (!check.ok) {
      const receipt = makeReceipt(request, false, check.error, true);
      if (receipt.id) {
        rememberReceipt(state, receipt);
        savePageState(state);
      }
      scheduleSnapshot(true);
      return receipt;
    }

    const now = Date.now();
    if (state.pending && state.pending.id === id && Number(state.pending.requestAt) === check.at) {
      // AI 测评是后台任务：插件在分析期间被重载时，不把同 id 请求判为「中断失败」，
      // 而是复用已有 running / 结果，必要时自动续跑。
      if (check.action === "ai-review") {
        const ai = loadAiReviewState();
        let ok = true;
        let message = "";
        const running = ai.running && ai.running.requestId === id
          && Number(ai.running.at) > 0
          && now - Number(ai.running.startedAt || ai.running.at) <= AI_REVIEW_STALE_MS;
        if (ai.last && ai.last.requestId === id) {
          ok = true;
          message = `AI 测评完成：评级 ${ai.last.rating || "—"}`;
        } else if (ai.error && ai.error.requestId === id) {
          ok = false;
          message = ai.error.error || "AI 测评失败";
        } else if (running) {
          ok = true;
          message = "AI 测评已开始，正在分析…";
          try { recoverAiReviewJob(); } catch {}
        } else {
          const res = startAiReviewJob({ windowSec: check.payload && check.payload.windowSec, requestId: id });
          ok = !!res.ok;
          message = res.message || (ok ? "AI 测评已开始，正在分析…" : "AI 测评失败");
        }
        const receipt = makeReceipt(request, ok, message, false, now);
        rememberReceipt(state, receipt);
        state.pending = null;
        savePageState(state);
        scheduleSnapshot(true);
        return receipt;
      }
      const receipt = makeReceipt(request, false, "上次请求中断，结果未确认，请检查当前状态后再操作", false, now);
      rememberReceipt(state, receipt);
      state.pending = null;
      savePageState(state);
      scheduleSnapshot(true);
      return receipt;
    }

    state.pending = { id, action: check.action, requestAt: check.at, startedAt: now };
    savePageState(state);
    scheduleSnapshot(true);

    const result = await dispatchPageAction(check);
    const yes = result && result.ok !== false && !result.error;
    const message = result?.message || result?.error || (yes ? "操作完成" : "操作失败");
    const receipt = makeReceipt(request, yes, message, false, Date.now());
    if (Array.isArray(result?.removed)) receipt.removed = result.removed.map(String);
    if (result?.secret) stashSecret(id, result.secret);

    const next = loadPageState();
    if (next.pending && next.pending.id === id) next.pending = null;
    rememberReceipt(next, receipt);
    savePageState(next);
    scheduleSnapshot(true);
    return receipt;
  } catch (e) {
    try { log(`[page] handlePageRequest 异常: ${e?.message}`); } catch {}
    return null;
  } finally {
    activeRequest = null;
  }
}

// ---------- 快照 ----------

export function buildPageSnapshot() {
  const now = Date.now();
  const cfg = loadConfig();
  const keys = listKeys();
  const aggRows = recentCalls(2000, 2 * 1024 * 1024);
  const noiseCount = aggRows.filter(isNoiseCall).length;
  const nonNoiseRows = aggRows.filter((r) => !isNoiseCall(r));
  const requests = overlayRoutes(nonNoiseRows.slice(0, 100), now);
  const rejected = requests.filter((r) => { const st = r.status || 0; return st >= 400 && st !== 499; }).length;
  const canceled = requests.filter((r) => (r.status || 0) === 499).length;
  const totalMs = requests.reduce((a, r) => a + (r.ms || 0), 0);
  const aggregate = summarizeCalls(aggRows, { now });
  // 真实请求耗时序列：仅保留非噪声请求的脱敏计时样本（不含密钥 / IP / UA / 模型名），
  // 最多取最近 800 条，按完成时间升序供 60s / 5m / 15m 视图与图表使用。
  const latencyCutoff = now - (REQ_LATENCY_WINDOW_MS + REQ_LATENCY_BUFFER_MS);
  const latencyRows = [];
  for (const r of nonNoiseRows) {
    const tMs = Date.parse(r?.t || "");
    if (!Number.isFinite(tMs) || tMs < latencyCutoff || tMs > now + 5000) continue;
    latencyRows.push(r);
    if (latencyRows.length >= REQ_LATENCY_MAX_SAMPLES) break;
  }
  const latencySamples = overlayRoutes(latencyRows, now)
    .map(latencySampleFromRow)
    .filter(Boolean)
    .sort((a, b) => a.t - b.t);
  const requestLatency = {
    windowMs: REQ_LATENCY_WINDOW_MS,
    maxSamples: REQ_LATENCY_MAX_SAMPLES,
    samples: latencySamples,
    windows: {
      "60": summarizeRequestLatency(latencySamples.filter((s) => s.t >= now - 60_000)),
      "300": summarizeRequestLatency(latencySamples.filter((s) => s.t >= now - 300_000)),
      "900": summarizeRequestLatency(latencySamples.filter((s) => s.t >= now - 900_000)),
    },
  };
  const aiState = loadAiReviewState();
  const aiRunningRaw = aiState.running && Number(aiState.running.at) > 0
    && (now - Number(aiState.running.at) <= AI_REVIEW_STALE_MS) ? aiState.running : null;
  const aiReview = {
    running: aiRunningRaw ? {
      at: Number(aiRunningRaw.at),
      startedAt: Number(aiRunningRaw.startedAt || aiRunningRaw.at),
      windowSec: normalizeAiReviewWindow(aiRunningRaw.windowSec),
      requestId: aiRunningRaw.requestId ? String(aiRunningRaw.requestId) : null,
      stage: String(aiRunningRaw.stage || "collect"),
      progress: aiRunningRaw.progress && typeof aiRunningRaw.progress === "object" ? aiRunningRaw.progress : {},
    } : null,
    last: aiState.last || null,
    error: aiState.error || null,
  };
  const state = loadPageState();
  pruneSecrets(now);

  const receipts = state.receipts.slice(0, 20).map((r) => {
    const e = ephemeralSecrets.get(r.id);
    const out = { ...r };
    if (e && e.until > now) {
      out.secret = e.secret;
      out.secretUntil = e.until;
    }
    return out;
  });
  const latest = receipts[0] || null;

  let pendingRequest = null;
  if (activeRequest && typeof activeRequest.id === "string"
      && !state.receipts.some((r) => r.id === activeRequest.id)) {
    const age = now - Number(activeRequest.at || 0);
    if (Number.isFinite(age) && age >= 0 && age <= PAGE_REQUEST_MAX_AGE) {
      pendingRequest = {
        id: activeRequest.id,
        action: String(activeRequest.action || ""),
        at: Number(activeRequest.at),
      };
    }
  }

  return {
    generated: now,
    version: getVersion(),
    config: {
      permanentDomain: cfg.permanentDomain || "",
      tunnelMode: cfg.tunnelMode,
      enforceWhitelist: cfg.enforceWhitelist !== false,
      allowedModels: Array.isArray(cfg.allowedModels) ? cfg.allowedModels : [],
      modelAliases: cfg.modelAliases || {},
      lanProxy: cfg.lanProxy === true,
      ipAllowlist: cfg.ipAllowlist || [],
      corsEnabled: cfg.corsEnabled === true,
      serviceAutoMaintain: cfg.serviceAutoMaintain !== false,
      keepAwake: cfg.keepAwake === true,
      serviceDesired: cfg.serviceDesired === "stopped" ? "stopped" : "running",
      ingressRules: cfg.ingressRules || [],
    },
    tunnel: {
      url: tunnelState.url || null,
      alive: !!tunnelState.alive,
      permanent: tunnelState.permanent || cfg.permanentDomain || null,
      restarts: tunnelState.restarts || 0,
      lastProbe: tunnelState.lastProbe || null,
      lastProbeOk: tunnelState.lastProbeOk,
      lastChange: tunnelState.lastChange || null,
      mode: cfg.tunnelMode,
    },
    service: serviceStatus(),
    awake: getAwakeStatus(),
    edge: getEdgeOverview(),
    ingress: getIngressOverview({ permanentDomain: cfg.permanentDomain || tunnelState.permanent || "", proxyPort: PROXY_PORT, keys }),
    diagnose: runNetworkDiagnoseNow(),
    clientEdge: getClientEdgeState(),
    preferredIps: getPreferredIpsConfig(),
    benchmark: getLastBenchmark(),
    autostart: getAutostartStatus(),
    tunnelCli: getNamedTunnelGuide(),
    pinggy: getPinggyStatus(),
    proxy: getProxyStatus(),
    gradio: gradioStatus(),
    cfUpdate: getCfUpdateState(),
    lan: getLanStatus(),
    accounts: getAccountsOverviewNow(),
    sync: { ...getSyncStateNow(), topologyDoc: lastTopologyDoc },
    keys,
    models: {
      list: modelsCache.list,
      at: modelsCache.at || null,
      scanning: !!modelsCache.scanning,
      stale: findStaleModels(cfg.allowedModels, modelsCache.list),
    },
    requests,
    stats: {
      recent: requests.length,
      rejected,
      canceled,
      avgMs: requests.length ? Math.round(totalMs / requests.length) : 0,
      noise: noiseCount,
      aggregate,
      routeSync: getRouteSyncStatus(),
    },
    net: {
      samples: netSamples.slice(),
      intervalMs: NET_PROBE_MS,
      source: netSource || currentNetBaseUrl(cfg) || tunnelState.url || cfg.permanentDomain || null,
      paused: cfg.serviceDesired === "stopped",
      stats: summarizeNet(netSamples),
    },
    requestLatency,
    aiReview,
    concurrency: getConcurrencyStatus(),
    pendingRequest,
    receipt: latest,
    receipts,
  };
}

function stableKey(snapshot) {
  const copy = { ...snapshot, generated: 0 };
  if (copy.service && typeof copy.service === "object") {
    copy.service = { ...copy.service, lastCheck: 0 };
  }
  return JSON.stringify(copy);
}

function writePageFile(snapshot) {
  const tmp = `${PAGE_DATA}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(PAGE_DATA), { recursive: true });
    const json = JSON.stringify(snapshot).replace(/</g, "\\u003c");
    const content = `/* Portal Hub · 鹊枢 页面快照（自动生成，不含明文密钥） */\nglobalThis.PORTAL_HUB = ${json};\n`;
    writeFileSync(tmp, content, "utf8");
    renameSync(tmp, PAGE_DATA);
    return true;
  } catch (e) {
    try { log(`[page] 写页面快照失败: ${e?.message}`); } catch {}
    try { rmSync(tmp, { force: true }); } catch {}
    return false;
  }
}

let writeTimer = null;
let snapshotPromise = null;
let snapshotRunning = false;
let snapshotDirty = false;
let lastStableKey = null;
let lastWriteAt = 0;
let lastCfCheckKick = 0;

async function runSnapshotLoop() {
  try {
    do {
      snapshotDirty = false;
      let snap;
      try { snap = buildPageSnapshot(); }
      catch (e) { try { log(`[page] 构建快照失败: ${e?.message}`); } catch {} return false; }
      const key = stableKey(snap);
      const now = Date.now();
      const changed = key !== lastStableKey;
      const heartbeat = now - lastWriteAt >= HEARTBEAT;
      if (changed || heartbeat || lastStableKey === null) {
        if (writePageFile(snap)) {
          lastStableKey = key;
          lastWriteAt = Date.now();
        }
      }
      // 模型列表过期时后台刷新，完成后自动再写一次快照
      if (Date.now() - (modelsCache.at || 0) >= 60_000 && !modelsCache.scanning) {
        refreshModelsCache(false).then(() => { scheduleSnapshot(); }).catch(() => {});
      }
      // 低频检查 cloudflared 新版本（失败静默降级）
      if (Date.now() - lastCfCheckKick >= 60_000) {
        lastCfCheckKick = Date.now();
        checkCfUpdate(false).then(() => { scheduleSnapshot(); }).catch(() => {});
      }
    } while (snapshotDirty);
    return true;
  } catch (e) {
    try { log(`[page] 快照任务异常: ${e?.message}`); } catch {}
    return false;
  }
}

export function scheduleSnapshot(force = false) {
  if (force) snapshotDirty = true;
  if (snapshotRunning && snapshotPromise) return snapshotPromise;
  snapshotRunning = true;
  snapshotPromise = runSnapshotLoop().finally(() => {
    snapshotRunning = false;
    snapshotPromise = null;
    if (snapshotDirty) scheduleSnapshot();
  });
  return snapshotPromise;
}

// ---------- 启动 / 卸载 ----------

export function startPageBridge(opts = {}) {
  disposePageBridge();
  const request = opts && opts.request && typeof opts.request === "object" ? opts.request : null;
  activeRequest = request;
  startNetProbe();
  scheduleSnapshot(true).catch(() => {});
  writeTimer = setInterval(() => {
    scheduleSnapshot().catch(() => {});
  }, WRITE_INTERVAL);
  try { if (writeTimer.unref) writeTimer.unref(); } catch {}

  // 插件重载后自动续跑被中断的 AI 测评后台任务（延迟给 options.request 处理让路）
  if (aiRecoveryTimer) {
    try { clearTimeout(aiRecoveryTimer); } catch {}
    aiRecoveryTimer = null;
  }
  aiRecoveryTimer = setTimeout(() => {
    aiRecoveryTimer = null;
    try { recoverAiReviewJob(); } catch {}
  }, 800);
  try { if (aiRecoveryTimer.unref) aiRecoveryTimer.unref(); } catch {}

  if (request) {
    const t = setTimeout(() => {
      handlePageRequest(request).catch(() => {});
    }, 200);
    try { if (t.unref) t.unref(); } catch {}
  }
}

export function disposePageBridge() {
  stopNetProbe();
  if (writeTimer) {
    try { clearInterval(writeTimer); } catch {}
    writeTimer = null;
  }
  if (aiRecoveryTimer) {
    try { clearTimeout(aiRecoveryTimer); } catch {}
    aiRecoveryTimer = null;
  }
  activeRequest = null;
  ephemeralSecrets.clear();
  // 不清空 page/data.js：页面可显示最后一次状态和时间
}
