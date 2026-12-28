// magpie-portal-hub — 本地反代层（整个插件的鉴权与观测中枢）
//
// 职责（这是相对 novel-sound 新增的核心层）：
//   监听 127.0.0.1:3486（用户批准；env 可覆盖），cloudflared 隧道指向这里。
//   每个经过的请求：
//     ① 校验 portal-hub key（Authorization: Bearer ph-xxx 或 x-api-key / ?key=）
//        无效 → 401，并记录一次拒绝
//     ② 校验模型白名单（请求体 model 字段）
//        不在白名单 → 403，并记录
//     ③ 裸转发到真正网关 127.0.0.1:3425（网关在 localhost 不要求鉴权）
//        流式响应原样 pipe 回客户端（SSE 不能缓冲）
//     ④ 记录到 requests.jsonl（key 维度 + 模型 + 状态 + 耗时 + tokens）
//
// ⚠ 必须支持流式：AI 网关全是 SSE 流式响应，绝不能 await 完整 body 再回。

import { createServer, request as httpRequest, Agent } from "node:http";
import { PROXY_PORT, log } from "./tunnel.mjs";
import { validateKeyDetailed, isHostAllowedForKey, isPathAllowedForKey } from "./keys.mjs";
import { loadConfig, isModelAllowedForKey, resolveModelAlias, filterGatewayModels } from "./models.mjs";
import { recordCall } from "./requests.mjs";
import { startRouteLedger, stopRouteLedger } from "./route-ledger.mjs";

const GATEWAY_HOST = "127.0.0.1";
// 上游网关端口；默认 3425（红线只读引用，不监听）。隔离测试可用 env 覆盖到假网关。
const GATEWAY_PORT = Number(process.env.PORTAL_HUB_GATEWAY_PORT || 3425);
// 可选 LAN 反代入口端口（仅当配置 lanProxy=true 时监听 0.0.0.0）
const LAN_PROXY_PORT = Number(process.env.PORTAL_HUB_LAN_PROXY_PORT || 3487);
// 上游空闲超时（毫秒）：流式响应只要持续有数据就不会触发；默认 5 分钟。
const UPSTREAM_TIMEOUT_MS = Math.max(1000, Number(process.env.PORTAL_HUB_UPSTREAM_TIMEOUT_MS) || 300000);
// /v1/models 上游原始响应短缓存（毫秒）；0 表示不缓存。
const MODELS_CACHE_MS = process.env.PORTAL_HUB_MODELS_CACHE_MS !== undefined
  ? Math.max(0, Number(process.env.PORTAL_HUB_MODELS_CACHE_MS) || 0)
  : 5000;
let modelsRawCache = null;

// ---------- 并发观测 ----------
// 记录当前在途请求（已通过鉴权、尚未完成响应），并保留历史峰值与时间线采样，
// 供页面快照 / 独立面板展示并发情况。
const CONCURRENCY_SAMPLE_MS = Math.max(500, Number(process.env.PORTAL_HUB_CONCURRENCY_SAMPLE_MS) || 2000);
const CONCURRENCY_IDLE_SAMPLE_MS = Math.max(CONCURRENCY_SAMPLE_MS, Number(process.env.PORTAL_HUB_CONCURRENCY_IDLE_SAMPLE_MS) || 30000);
const CONCURRENCY_HISTORY_MAX = Math.max(10, Number(process.env.PORTAL_HUB_CONCURRENCY_HISTORY_MAX) || 900);
const activeRequests = new Map();
const concurrencyState = {
  seq: 0,
  peak: 0,
  peakAt: null,
  total: 0,
  completed: 0,
  samples: [],
  timer: null,
};

function resetConcurrencyState() {
  activeRequests.clear();
  concurrencyState.peak = 0;
  concurrencyState.peakAt = null;
  concurrencyState.total = 0;
  concurrencyState.completed = 0;
  concurrencyState.samples = [];
}

export function beginActive(info = {}) {
  const id = ++concurrencyState.seq;
  const now = Number(info.startedAt) || Date.now();
  const entry = {
    id,
    keyId: info.keyId || null,
    keyName: info.keyName || "",
    model: info.model || "",
    path: info.path || "",
    ip: info.ip || "",
    startedAt: now,
  };
  activeRequests.set(id, entry);
  concurrencyState.total += 1;
  if (activeRequests.size > concurrencyState.peak) {
    concurrencyState.peak = activeRequests.size;
    concurrencyState.peakAt = now;
  }
  // 活跃数变化时立即落点，保证趋势图即时反映并发升降
  sampleConcurrency(now);
  let ended = false;
  return {
    id,
    update(patch = {}) {
      if (ended || !patch || typeof patch !== "object") return;
      for (const k of ["keyName", "model", "path", "ip"]) {
        if (patch[k] !== undefined && patch[k] !== null) entry[k] = String(patch[k]);
      }
    },
    end() {
      if (ended) return false;
      ended = true;
      if (activeRequests.delete(id)) {
        concurrencyState.completed += 1;
        sampleConcurrency(Date.now());
        return true;
      }
      return false;
    },
  };
}

export function sampleConcurrency(now = Date.now()) {
  const active = activeRequests.size;
  const last = concurrencyState.samples[concurrencyState.samples.length - 1];
  // 空闲时降低采样频率：只在状态变化或超过空闲间隔时落点，避免无谓的快照刷新
  if (active === 0 && last && last.active === 0 && now - last.t < CONCURRENCY_IDLE_SAMPLE_MS) {
    return null;
  }
  const sample = { t: now, active };
  concurrencyState.samples.push(sample);
  if (concurrencyState.samples.length > CONCURRENCY_HISTORY_MAX) {
    concurrencyState.samples.splice(0, concurrencyState.samples.length - CONCURRENCY_HISTORY_MAX);
  }
  return sample;
}

function startConcurrencySampler() {
  if (concurrencyState.timer) return;
  sampleConcurrency();
  concurrencyState.timer = setInterval(() => sampleConcurrency(), CONCURRENCY_SAMPLE_MS);
  try { if (concurrencyState.timer.unref) concurrencyState.timer.unref(); } catch {}
}

function stopConcurrencySampler() {
  if (!concurrencyState.timer) return;
  try { clearInterval(concurrencyState.timer); } catch {}
  concurrencyState.timer = null;
}

export function getConcurrencyStatus() {
  const list = [...activeRequests.values()].map((r) => ({
    id: r.id,
    keyId: r.keyId,
    keyName: r.keyName,
    model: r.model,
    path: r.path,
    ip: r.ip,
    startedAt: r.startedAt,
  }));
  const byKeyMap = new Map();
  const byModelMap = new Map();
  for (const r of list) {
    const kn = r.keyName || "(未命名密钥)";
    byKeyMap.set(kn, (byKeyMap.get(kn) || 0) + 1);
    const mn = r.model || "(未指定模型)";
    byModelMap.set(mn, (byModelMap.get(mn) || 0) + 1);
  }
  const sortCounts = (map, field) => [...map.entries()]
    .map(([name, count]) => ({ [field]: name, count }))
    .sort((a, b) => b.count - a.count || String(a[field]).localeCompare(String(b[field])));
  const samples = concurrencyState.samples.map((s) => ({ t: s.t, active: s.active }));
  const windowPeak = samples.reduce((m, s) => Math.max(m, Number(s.active) || 0), 0);
  return {
    active: list.length,
    peak: concurrencyState.peak,
    peakAt: concurrencyState.peakAt,
    windowPeak,
    total: concurrencyState.total,
    completed: concurrencyState.completed,
    intervalMs: CONCURRENCY_SAMPLE_MS,
    samples,
    list,
    byKey: sortCounts(byKeyMap, "keyName"),
    byModel: sortCounts(byModelMap, "model"),
  };
}

let proxyServer = null;
let lanProxyServer = null;
let lanProxyError = null;
let gatewayAgent = null;

function getGatewayAgent() {
  if (!gatewayAgent) {
    gatewayAgent = new Agent({ keepAlive: true, maxSockets: 64, keepAliveMsecs: 30000 });
  }
  return gatewayAgent;
}
let proxyError = null;
let retryTimer = null;
let proxyAttempt = 0;
let proxyGeneration = 0;

// 测试/高级用法可用 PORTAL_HUB_PROXY_RETRY_MS 缩短首次重试间隔；默认 1.5s。
const RETRY_BASE_MS = Math.max(50, Number(process.env.PORTAL_HUB_PROXY_RETRY_MS) || 1500);

function retryDelayMs(attempt) {
  if (attempt < 10) return RETRY_BASE_MS;
  if (attempt < 20) return Math.max(5000, RETRY_BASE_MS * 3);
  return Math.max(15000, RETRY_BASE_MS * 5);
}

export function getProxyStatus() {
  return {
    running: !!proxyServer && !!proxyServer.listening,
    port: PROXY_PORT,
    error: proxyError,
    retrying: !!retryTimer,
    attempt: proxyAttempt,
  };
}

export function getLanProxyStatus() {
  return {
    running: !!lanProxyServer && !!lanProxyServer.listening,
    port: LAN_PROXY_PORT,
    error: lanProxyError,
  };
}

// 真实客户端 IP：优先 Cloudflare / 反代头，最后回退 socket 地址
export function getClientIp(req) {
  const h = req?.headers || {};
  const cf = h["cf-connecting-ip"];
  if (cf) return String(cf).split(",")[0].trim();
  const xff = h["x-forwarded-for"];
  if (xff) return String(xff).split(",")[0].trim();
  return req?.socket?.remoteAddress || "";
}

function normalizeIp(raw) {
  let s = String(raw || "").trim();
  if (s.startsWith("[") && s.includes("]")) s = s.slice(1, s.indexOf("]"));
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  s = s.toLowerCase();
  if (s.startsWith("::ffff:")) {
    const rest = s.slice(7);
    if (/^\d+\.\d+\.\d+\.\d+$/.test(rest)) s = rest;
  }
  return s;
}

function isLoopbackIp(ip) {
  const s = normalizeIp(ip);
  return s === "127.0.0.1" || s === "::1" || /^127\./.test(s);
}

function ipToBigInt(ipRaw) {
  const ip = normalizeIp(ipRaw);
  if (!ip) return null;
  if (ip.includes(".") && !ip.includes(":")) {
    const parts = ip.split(".");
    if (parts.length !== 4) return null;
    let n = 0n;
    for (const p of parts) {
      if (!/^\d+$/.test(p)) return null;
      const v = Number(p);
      if (v < 0 || v > 255) return null;
      n = (n << 8n) + BigInt(v);
    }
    return n;
  }
  if (!ip.includes(":")) return null;
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (missing < 0) return null;
  const groups = [...left, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...right];
  if (groups.length !== 8) return null;
  let n = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    n = (n << 16n) + BigInt(parseInt(g, 16));
  }
  return n;
}

// 判断客户端 IP 是否在 CIDR 白名单内；空白名单表示不限制；回环地址始终放行（供 cloudflared / 本地探测使用）
export function isIpAllowed(ipRaw, allowlist) {
  const list = Array.isArray(allowlist) ? allowlist.map((x) => String(x || "").trim()).filter(Boolean) : [];
  if (!list.length) return true;
  const ip = normalizeIp(ipRaw);
  if (!ip) return false;
  if (isLoopbackIp(ip)) return true;
  const n = ipToBigInt(ip);
  if (n === null) return false;
  const bits = ip.includes(":") ? 128 : 32;
  for (const entry of list) {
    const slash = entry.indexOf("/");
    const addr = normalizeIp(slash >= 0 ? entry.slice(0, slash) : entry);
    const prefixRaw = slash >= 0 ? entry.slice(slash + 1) : "";
    const an = ipToBigInt(addr);
    if (an === null) continue;
    const abits = addr.includes(":") ? 128 : 32;
    if (abits !== bits) continue;
    const prefix = prefixRaw === "" ? abits : Number(prefixRaw);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > abits) continue;
    const shift = BigInt(abits - prefix);
    if ((n >> shift) === (an >> shift)) return true;
  }
  return false;
}

// 兼容客户端误把 Base URL 配成 https://host/v1，再拼 /v1/messages 得到 /v1/v1/... 的情况。
// 只折叠重复的 /v1 前缀，不改动其他路径。
export function normalizeProxyPath(pathname) {
  let p = String(pathname || "/");
  while (p.startsWith("/v1/v1")) {
    if (p === "/v1/v1") return "/v1";
    if (p.startsWith("/v1/v1/")) { p = p.slice(3); continue; }
    break;
  }
  return p;
}

// 从请求里抽取 portal-hub key（兼容多种客户端习惯）
function extractKey(req, url) {
  const h = req.headers || {};
  if (h.authorization) return String(h.authorization);
  if (h["x-api-key"]) return String(h["x-api-key"]);
  if (h["x-goog-api-key"]) return String(h["x-goog-api-key"]);
  if (url.searchParams.get("key")) return url.searchParams.get("key");
  return null;
}

// 从请求体里读 model 字段（需缓冲 body；对 chat/completions 等小体积 JSON 安全）
// 返回 { body, aborted, tooLarge }：客户端上传中途断开时 aborted=true，不再把不完整 body 转发给上游
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    req.on("data", (c) => {
      if (settled) return;
      size += c.length;
      if (size > 5 * 1024 * 1024) {
        finish({ body: Buffer.alloc(0), aborted: false, tooLarge: true });
        try { req.resume(); } catch {}
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => finish({ body: Buffer.concat(chunks), aborted: false, tooLarge: false }));
    req.on("aborted", () => finish({ body: Buffer.concat(chunks), aborted: true, tooLarge: false }));
    req.on("error", () => finish({ body: Buffer.concat(chunks), aborted: true, tooLarge: false }));
    req.on("close", () => {
      if (!settled) {
        finish({ body: Buffer.concat(chunks), aborted: req.complete === false || !req.complete, tooLarge: false });
      }
    });
  });
}

// 尝试从 body 解析 JSON（用于读取 model 与别名改写）
function parseJsonBody(bodyBuf) {
  try { return JSON.parse(bodyBuf.toString("utf8")); }
  catch { return null; }
}

// 尝试从响应内容中提取 Token 用量（支持 OpenAI / Anthropic / Responses 的 JSON 与 SSE）
// 不阻塞主响应流：调用方仅旁路收集有限头部/尾部文本。
function pickUsage(u, acc) {
  if (!u || typeof u !== "object") return;
  const inTok = Number(u.input_tokens ?? u.prompt_tokens);
  const outTok = Number(u.output_tokens ?? u.completion_tokens);
  if (Number.isFinite(inTok) && inTok > acc.inTokens) acc.inTokens = inTok;
  if (Number.isFinite(outTok) && outTok > acc.outTokens) acc.outTokens = outTok;
}

export function extractUsageFromResponse(contentType, bodyText) {
  const acc = { inTokens: 0, outTokens: 0 };
  const text = String(bodyText || "");
  if (!text) return acc;
  const ct = String(contentType || "").toLowerCase();
  if (ct.includes("text/event-stream")) {
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try {
        const j = JSON.parse(data);
        pickUsage(j?.usage, acc);
        pickUsage(j?.response?.usage, acc);
        pickUsage(j?.message?.usage, acc);
      } catch {}
    }
    return acc;
  }
  try {
    const j = JSON.parse(text);
    pickUsage(j?.usage, acc);
    pickUsage(j?.response?.usage, acc);
  } catch {}
  return acc;
}

function fetchGatewayModelsRaw() {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: GATEWAY_HOST, port: GATEWAY_PORT, method: "GET", path: "/v1/models",
      headers: { host: `${GATEWAY_HOST}:${GATEWAY_PORT}`, accept: "application/json", "accept-encoding": "identity" },
      agent: getGatewayAgent(), timeout: UPSTREAM_TIMEOUT_MS,
    }, (up) => {
      const chunks = [];
      up.on("data", (c) => chunks.push(c));
      up.on("end", () => resolve({ status: up.statusCode || 502, headers: up.headers || {}, body: Buffer.concat(chunks) }));
      up.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("上游网关响应超时")));
    req.on("error", reject);
    req.end();
  });
}

// GET /v1/models：按当前白名单 / 原生开关 / 别名过滤后返回，带短缓存
async function handleModelsList(req, res, ctx) {
  const { keyInfo, ua, ip, startedAt, rawPath, pathFixed } = ctx;
  let recorded = false;
  const finish = (status, extra = {}) => {
    if (recorded) return;
    recorded = true;
    try {
      recordCall({
        keyId: keyInfo.id, keyName: keyInfo.name, model: "",
        status, ms: Date.now() - startedAt, userAgent: ua, ip, path: "/v1/models",
        ...(pathFixed ? { rawPath, pathFixed: true } : {}),
        ...extra,
      });
    } catch {}
  };
  try {
    const now = Date.now();
    let raw = MODELS_CACHE_MS > 0 && modelsRawCache && now - modelsRawCache.at < MODELS_CACHE_MS
      ? modelsRawCache : null;
    if (!raw) {
      const r = await fetchGatewayModelsRaw();
      raw = { at: Date.now(), status: r.status, headers: r.headers, body: r.body };
      if (r.status === 200) modelsRawCache = raw;
    }
    if (raw.status !== 200) {
      finish(raw.status, { error: "models upstream status" });
      if (!res.headersSent) {
        res.writeHead(raw.status, {
          "content-type": raw.headers["content-type"] || "application/json",
          "content-length": raw.body.length,
        });
      }
      res.end(raw.body);
      return;
    }
    const payload = parseJsonBody(raw.body);
    if (!payload || typeof payload !== "object" || !Array.isArray(payload.data)) {
      finish(200);
      res.writeHead(200, { "content-type": "application/json", "content-length": raw.body.length });
      res.end(raw.body);
      return;
    }
    const body = Buffer.from(JSON.stringify(filterGatewayModels(payload, undefined, keyInfo)), "utf8");
    finish(200);
    res.writeHead(200, { "content-type": "application/json", "content-length": body.length });
    res.end(body);
  } catch (e) {
    log(`获取模型列表失败: ${e?.message}`);
    finish(502, { error: e?.message });
    sendJson(res, 502, { error: { message: `转发到 Magpie 网关失败: ${e?.message}`, type: "bad_gateway" } });
  }
}

function sendJson(res, status, obj) {
  if (res.headersSent) return;
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function createProxyServer() {
  return createServer(async (req, res) => {
    // 红线 4：HTTP 请求回调，任何未捕获异常会杀死整个宿主 → 整体 try/catch
    try {
      await handleRequest(req, res);
    } catch (e) {
      try { log(`[portal-hub][proxy-request] ${String(e?.stack || e).slice(0, 300)}`); } catch {}
      try { sendJson(res, 500, { error: { message: "反代内部错误（已记录日志）", type: "internal_error" } }); } catch {}
    }
  });
}

export function startProxy(attempt = 0) {
  if (proxyServer) return;
  if (attempt === 0) {
    resetConcurrencyState();
    startConcurrencySampler();
    try { startRouteLedger(); } catch {}
  }
  if (retryTimer) {
    try { clearTimeout(retryTimer); } catch {}
    retryTimer = null;
  }
  const gen = proxyGeneration;
  const server = createProxyServer();
  proxyServer = server;
  server.on("error", (e) => {
    try {
      // 已卸载/已被更新的实例接管：这个服务器的错误不再重试
      if (gen !== proxyGeneration) return;
      proxyError = e?.message || String(e);
      try { server.close(); } catch {}
      if (proxyServer === server) proxyServer = null;

      const busy = e?.code === "EADDRINUSE";
      const delay = retryDelayMs(attempt);
      proxyAttempt = attempt + 1;
      // 首次失败和每 10 次重试记录一次，避免持续占用时刷屏
      if (attempt === 0 || attempt % 10 === 0) {
        const sec = Math.round((delay / 1000) * 10) / 10;
        log(`反代启动失败: ${e?.message}${busy
          ? `（端口 ${PROXY_PORT} 被占用，${sec}s 后继续重试；不抢占、不 kill 其他进程）`
          : `（${sec}s 后重试）`}`);
      }
      if (retryTimer) { try { clearTimeout(retryTimer); } catch {} }
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (gen !== proxyGeneration) return;
        startProxy(attempt + 1);
      }, delay);
      try { if (retryTimer.unref) retryTimer.unref(); } catch {}
    } catch {}
  });

  server.listen(PROXY_PORT, "127.0.0.1", () => {
    if (gen !== proxyGeneration) {
      try { server.close(); } catch {}
      return;
    }
    proxyError = null;
    proxyAttempt = 0;
    log(`反代已启动: http://127.0.0.1:${PROXY_PORT} → 网关 ${GATEWAY_PORT}`);
    try { if (loadConfig().lanProxy) startLanProxy(); } catch {}
  });
}

// 可选 LAN 反代入口：监听 0.0.0.0:3487，复用同一套密钥 / 白名单 / 日志
export function startLanProxy() {
  if (lanProxyServer && lanProxyServer.listening) return { ok: true, port: LAN_PROXY_PORT };
  try {
    if (lanProxyServer) { try { lanProxyServer.close(); } catch {} lanProxyServer = null; }
    const s = createProxyServer();
    lanProxyServer = s;
    lanProxyError = null;
    s.on("error", (e) => {
      try {
        lanProxyError = e?.message || String(e);
        log(`LAN 反代启动失败: ${lanProxyError}（端口 ${LAN_PROXY_PORT}）`);
        try { s.close(); } catch {}
        if (lanProxyServer === s) lanProxyServer = null;
      } catch {}
    });
    s.listen(LAN_PROXY_PORT, "0.0.0.0", () => {
      log(`LAN 反代已启动: http://0.0.0.0:${LAN_PROXY_PORT}（局域网设备需使用 ph- 密钥）`);
    });
    return { ok: true, port: LAN_PROXY_PORT };
  } catch (e) {
    lanProxyError = String(e?.message || e).slice(0, 200);
    return { ok: false, error: lanProxyError };
  }
}

export function stopLanProxy() {
  if (lanProxyServer) {
    try { lanProxyServer.close(); } catch {}
    lanProxyServer = null;
    log("LAN 反代已停止");
  }
  lanProxyError = null;
}

async function handleRequest(req, res) {
  {
    const startedAt = Date.now();
    const url = new URL(req.url, `http://127.0.0.1:${PROXY_PORT}`);
    const rawPath = url.pathname;
    const normalizedPath = normalizeProxyPath(rawPath);
    const pathFixed = normalizedPath !== rawPath;
    if (pathFixed) url.pathname = normalizedPath;
    const ua = req.headers["user-agent"] || "";
    const ip = getClientIp(req);
    const cfg = loadConfig();
    if (cfg.corsEnabled) {
      res.setHeader("access-control-allow-origin", "*");
      res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
      res.setHeader("access-control-allow-headers", "authorization, content-type, x-api-key, x-goog-api-key, anthropic-version, anthropic-beta");
      res.setHeader("access-control-max-age", "600");
    }
    if (req.method === "OPTIONS" && cfg.corsEnabled) {
      res.writeHead(204, { "content-length": "0" });
      res.end();
      return;
    }

    // 健康检查端点（反代自身存活，无需鉴权）
    if (url.pathname === "/portal-hub/health") {
      sendJson(res, 200, { ok: true, ts: new Date().toISOString() });
      return;
    }

    // 来源 IP / CIDR 白名单（空 = 不限制；回环地址始终放行）
    if (!isIpAllowed(ip, cfg.ipAllowlist)) {
      recordCall({ keyId: null, keyName: "(IP拒绝)", model: "", status: 403, ms: Date.now() - startedAt, userAgent: ua, ip, path: url.pathname, forwarded: false, error: "ip_not_allowed" });
      sendJson(res, 403, { error: { message: "来源 IP 不在 Portal Gateway 允许列表中", type: "ip_not_allowed" } });
      return;
    }

    // ① 校验 portal-hub key
    const provided = extractKey(req, url);
    const auth = validateKeyDetailed(provided);
    if (!auth.ok) {
      const denied = auth.key || null;
      recordCall({
        keyId: denied?.id || null,
        keyName: denied?.name || "(无效key)",
        model: "", status: auth.status || 401,
        ms: Date.now() - startedAt, userAgent: ua, ip, path: url.pathname, forwarded: false,
        error: auth.code || "invalid_api_key",
      });
      const type = auth.code === "invalid" ? "invalid_api_key"
        : auth.code === "rate_limited" ? "rate_limit_exceeded"
        : auth.code === "disabled" ? "key_disabled"
        : auth.code === "expired" ? "key_expired" : "key_rejected";
      sendJson(res, auth.status || 401, { error: { message: auth.message || "密钥不可用", type } });
      return;
    }
    const keyInfo = auth.key;
    // ①b 单密钥入口维度策略：Host / 路径 / 来源 IP（留空不限制）
    const reqHost = req.headers.host || req.headers["x-forwarded-host"] || req.headers["cf-forwarded-host"] || "";
    if (Array.isArray(keyInfo.allowedHosts) && keyInfo.allowedHosts.length && !isHostAllowedForKey(reqHost, keyInfo)) {
      recordCall({ keyId: keyInfo.id, keyName: keyInfo.name, model: "", status: 403, ms: Date.now() - startedAt, userAgent: ua, ip, path: url.pathname, forwarded: false, error: "host_not_allowed" });
      sendJson(res, 403, { error: { message: `密钥「${keyInfo.name}」不允许从当前入口域名访问（${reqHost || "未知"}）`, type: "host_not_allowed" } });
      return;
    }
    if (Array.isArray(keyInfo.allowedPaths) && keyInfo.allowedPaths.length && !isPathAllowedForKey(url.pathname, keyInfo)) {
      recordCall({ keyId: keyInfo.id, keyName: keyInfo.name, model: "", status: 403, ms: Date.now() - startedAt, userAgent: ua, ip, path: url.pathname, forwarded: false, error: "path_not_allowed" });
      sendJson(res, 403, { error: { message: `密钥「${keyInfo.name}」不允许访问路径 ${url.pathname}`, type: "path_not_allowed" } });
      return;
    }
    if (Array.isArray(keyInfo.allowedIps) && keyInfo.allowedIps.length && !isIpAllowed(ip, keyInfo.allowedIps)) {
      recordCall({ keyId: keyInfo.id, keyName: keyInfo.name, model: "", status: 403, ms: Date.now() - startedAt, userAgent: ua, ip, path: url.pathname, forwarded: false, error: "ip_not_allowed" });
      sendJson(res, 403, { error: { message: `密钥「${keyInfo.name}」不允许从当前来源 IP（${ip || "未知"}）访问`, type: "ip_not_allowed" } });
      return;
    }
    const activeSlot = beginActive({
      keyId: keyInfo.id,
      keyName: keyInfo.name,
      model: "",
      path: url.pathname,
      ip,
      startedAt,
    });
    let activeReleased = false;
    const releaseActive = () => {
      if (activeReleased) return;
      activeReleased = true;
      activeSlot.end();
    };

    // GET /v1/models：返回按当前权限过滤后的模型列表
    if (req.method === "GET" && url.pathname === "/v1/models") {
      try {
        await handleModelsList(req, res, { keyInfo, ua, ip, startedAt, rawPath, pathFixed });
      } finally {
        releaseActive();
      }
      return;
    }

    // 缓冲请求体（为了读 model 做白名单校验；转发时再发出去）
    let bodyRead;
    try {
      bodyRead = await readBody(req);
    } catch (e) {
      releaseActive();
      throw e;
    }
    if (bodyRead.aborted) {
      // 客户端在上传阶段就断开：记为 499，不把不完整 body 转发给网关
      recordCall({
        keyId: keyInfo.id, keyName: keyInfo.name, model: "", status: 499,
        ms: Date.now() - startedAt, userAgent: ua, ip, path: url.pathname,
        forwarded: false,
        ...(pathFixed ? { rawPath, pathFixed: true } : {}),
        aborted: "client", phase: "upload",
      });
      releaseActive();
      return;
    }
    if (bodyRead.tooLarge) {
      recordCall({
        keyId: keyInfo.id, keyName: keyInfo.name, model: "", status: 413,
        ms: Date.now() - startedAt, userAgent: ua, ip, path: url.pathname,
        forwarded: false,
        ...(pathFixed ? { rawPath, pathFixed: true } : {}),
        error: "request body too large",
      });
      sendJson(res, 413, { error: { message: "请求体超过 5 MB 上限", type: "request_too_large" } });
      try { req.destroy(); } catch {}
      releaseActive();
      return;
    }
    let bodyBuf = bodyRead.body;
    const parsedBody = parseJsonBody(bodyBuf);
    const requestedModel = parsedBody && typeof parsedBody === "object" && !Array.isArray(parsedBody)
      && typeof parsedBody.model === "string" ? parsedBody.model : "";
    let model = requestedModel;
    if (model) {
      const resolved = resolveModelAlias(model);
      if (resolved && resolved !== model) {
        model = resolved;
        if (parsedBody && typeof parsedBody === "object" && !Array.isArray(parsedBody)) {
          parsedBody.model = resolved;
          bodyBuf = Buffer.from(JSON.stringify(parsedBody), "utf8");
        }
      }
    }
    const aliasApplied = !!requestedModel && model !== requestedModel;
    const aliasMeta = aliasApplied ? { requestedModel } : {};

    // ② 校验模型白名单（只对"选模型"的推理端点生效）
    //    /v1/models 等元端点无 model 字段 → 放行；
    //    仅当请求体里真的带了 model 时才校验白名单。
    const MODEL_ENFORCING_PATH = /\/(chat\/completions|completions|messages|responses|embeddings)$/;
    const needsModelCheck = MODEL_ENFORCING_PATH.test(url.pathname);
    if (needsModelCheck && model && !isModelAllowedForKey(model, keyInfo)) {
      recordCall({ keyId: keyInfo.id, keyName: keyInfo.name, model, ...aliasMeta, status: 403, ms: Date.now() - startedAt, userAgent: ua, ip, path: url.pathname, forwarded: false, error: "model_not_allowed" });
      sendJson(res, 403, { error: { message: `模型 ${model}${aliasApplied ? `（别名 ${requestedModel}）` : ""} 未在 Portal Gateway 白名单中。请在插件面板勾选允许的模型。`, type: "model_not_allowed" } });
      releaseActive();
      return;
    }
    activeSlot.update({ model });

    // ③ 裸转发到网关 3425
    //    去掉 portal-hub key 头，换成网关期望的形式（localhost 不强制，但保持干净）
    const fwdHeaders = { ...req.headers };
    delete fwdHeaders["host"];
    delete fwdHeaders["content-length"];
    delete fwdHeaders["transfer-encoding"]; // 我们会重新设 content-length，两者不可并存（否则上游 400）
    delete fwdHeaders["x-api-key"];
    delete fwdHeaders["x-goog-api-key"];
    delete fwdHeaders["authorization"];
    // Cloudflare/反代会注入真实客户端 IP 与代理链路头；Magpie 看到这些头会把
    // 请求当成外部请求并额外要求网关 Key。Portal Gateway 已完成鉴权，这里统一剥掉，
    // 让上游按本机回环处理（Portal Gateway 自己的请求日志仍保留真实 ip）。
    // 注意：除 IP 类头外，Cloudflare 还会注入 cf-ray / cdn-loop / x-forwarded-host / via，
    // 任意其一都会触发 Magpie 的外部请求判定（实测均返回 401），必须一并剥离。
    for (const h of ["x-forwarded-for", "x-real-ip", "cf-connecting-ip",
                     "cf-ray", "cdn-loop", "x-forwarded-host", "via",
                     "true-client-ip", "x-client-ip", "forwarded",
                     "cf-pseudo-ipv4"]) {
      delete fwdHeaders[h];
    }
    fwdHeaders["host"] = `${GATEWAY_HOST}:${GATEWAY_PORT}`;
    if (bodyBuf.length) fwdHeaders["content-length"] = String(bodyBuf.length);

    let done = false;
    let clientGone = false;
    let fwdReq = null;
    const finish = (entry, upstreamRes) => {
      if (done) return;
      done = true;
      releaseActive();
      try {
        const hdr = upstreamRes && upstreamRes.headers ? upstreamRes.headers["x-magpie-route"] : null;
        const routeIdNum = hdr ? Number(String(hdr).trim()) : NaN;
        recordCall({
          keyId: keyInfo.id, keyName: keyInfo.name, model, ...aliasMeta,
          ms: Date.now() - startedAt, userAgent: ua, ip, path: url.pathname,
          ...(pathFixed ? { rawPath, pathFixed: true } : {}),
          ...(Number.isFinite(routeIdNum) && routeIdNum > 0 ? { routeId: routeIdNum } : {}),
          ...entry,
        });
      } catch {}
    };
    const onClientClose = () => {
      if (done || res.writableEnded) return;
      clientGone = true;
      try { fwdReq?.destroy(); } catch {}
      finish({ status: 499, aborted: "client", phase: "response" });
    };
    res.on("close", onClientClose);

    try {
      fwdReq = httpRequest(
      { host: GATEWAY_HOST, port: GATEWAY_PORT, method: req.method, path: url.pathname + url.search, headers: fwdHeaders, agent: getGatewayAgent(), timeout: UPSTREAM_TIMEOUT_MS },
      (fwdRes) => {
        if (done) { try { fwdRes.resume(); } catch {} return; }
        // ④ 流式 pipe 回客户端（SSE 不能缓冲）
        res.writeHead(fwdRes.statusCode || 502, fwdRes.headers);

        // 旁路采集有限头部 / 尾部文本用于提取 Token 用量，不影响主响应流
        const contentType = String(fwdRes.headers["content-type"] || "");
        const isSse = contentType.toLowerCase().includes("text/event-stream");
        const HEAD_CAP = isSse ? 16 * 1024 : 0;
        const TAIL_CAP = isSse ? 128 * 1024 : 1024 * 1024;
        let capturedHead = "";
        let capturedTail = "";
        fwdRes.on("data", (chunk) => {
          try {
            const s = typeof chunk === "string" ? chunk : chunk.toString("utf8");
            if (HEAD_CAP && capturedHead.length < HEAD_CAP) {
              capturedHead += s.slice(0, HEAD_CAP - capturedHead.length);
            }
            capturedTail += s;
            if (capturedTail.length > TAIL_CAP) capturedTail = capturedTail.slice(-TAIL_CAP);
          } catch {}
        });

        fwdRes.pipe(res);

        fwdRes.on("aborted", () => {
          if (done) return;
          try { if (!res.writableEnded) res.destroy(); } catch {}
          finish({ status: fwdRes.statusCode || 502, aborted: "upstream" });
        });
        fwdRes.on("error", (e) => {
          if (done) return;
          try { if (!res.writableEnded) res.destroy(); } catch {}
          finish({ status: fwdRes.statusCode || 502, aborted: "upstream", error: e?.message });
        });

        fwdRes.on("end", () => {
          const usage = extractUsageFromResponse(contentType, isSse ? `${capturedHead}\n${capturedTail}` : capturedTail);
          finish({ status: fwdRes.statusCode || 0, inTokens: usage.inTokens, outTokens: usage.outTokens }, fwdRes);
        });
      }
    );
    } catch (e) {
      finish({ status: 502, error: e?.message });
      if (!clientGone) sendJson(res, 502, { error: { message: `转发到 Magpie 网关失败: ${e?.message}`, type: "bad_gateway" } });
      return;
    }

    fwdReq.on("timeout", () => {
      try { log(`转发网关超时（${UPSTREAM_TIMEOUT_MS}ms 无数据）`); } catch {}
      fwdReq.destroy(Object.assign(new Error("上游网关响应超时"), { code: "ETIMEDOUT" }));
    });

    fwdReq.on("error", (e) => {
      if (done) return;
      log(`转发网关失败: ${e?.message}`);
      finish({ status: 502, error: e?.message });
      if (!clientGone) sendJson(res, 502, { error: { message: `转发到 Magpie 网关失败: ${e?.message}`, type: "bad_gateway" } });
    });

    if (bodyBuf.length) fwdReq.write(bodyBuf);
    fwdReq.end();
  }
}

export function stopProxy() {
  proxyGeneration += 1;
  try { stopRouteLedger(); } catch {}
  if (retryTimer) {
    try { clearTimeout(retryTimer); } catch {}
    retryTimer = null;
  }
  const had = !!proxyServer || proxyAttempt > 0;
  if (proxyServer) {
    try { proxyServer.close(); } catch {}
    proxyServer = null;
  }
  if (gatewayAgent) {
    try { gatewayAgent.destroy(); } catch {}
    gatewayAgent = null;
  }
  stopLanProxy();
  stopConcurrencySampler();
  activeRequests.clear();
  modelsRawCache = null;
  proxyAttempt = 0;
  proxyError = null;
  if (had) log("反代已停止");
}
