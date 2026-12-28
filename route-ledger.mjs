// magpie-portal-hub — 网关路由台账旁路补全（Route Ledger）
//
// 职责（完全旁路，绝不进入 3486 反代转发与流式主链路）：
//   1. 低频只读拉取 Magpie 网关 127.0.0.1:3425 的：
//        GET /v1/magpie/usage/requests?limit=300  （持久化用量台账，含 req/model/provider/route_id/ep/时间）
//        GET /v1/magpie/trace                      （内存 trace，含 group/tries/affinity，窗口约最近 60 条）
//   2. 与 Portal Hub 自己的 portal-hub-requests.jsonl 记录做 1:1 独占匹配：
//        - 显式 routeId（若未来响应头带 x-magpie-route）直接匹配；
//        - 其余按「入口模型 === ledger.req（或 model）」+「结束时间差 <= 1.5s」贪心匹配；
//        - Hub 本地拦截（forwarded === false，未发往网关）绝不参与匹配。
//   3. 严格脱敏：绝不输出 who / providerAccount / account / order / session 等字段。
//   4. 结果写内存 overlay 队列，并原子持久化到 ~/.cache/magpie/portal-hub-routes.json（最多 500 条，无凭据），
//      供 buildPageSnapshot() 通过 overlayRoutes(rows) 幂等合并。

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, statSync } from "node:fs";
import { get as httpGet } from "node:http";
import { join, dirname } from "node:path";
import os from "node:os";

const HOME = process.env.USERPROFILE || os.homedir();
const MAGPIE_CACHE = join(HOME, ".cache", "magpie");
const PROVIDERS_CONFIG = join(HOME, ".config", "magpie", "providers.json");
const GATEWAY_HOST = "127.0.0.1";
const GATEWAY_PORT = Number(process.env.PORTAL_HUB_GATEWAY_PORT || 3425);

const ROUTES_FILE = process.env.PORTAL_HUB_ROUTES_FILE || join(MAGPIE_CACHE, "portal-hub-routes.json");
const SYNC_INTERVAL_MS = Math.max(1000, Number(process.env.PORTAL_HUB_ROUTE_SYNC_MS) || 4000);
const IDLE_INTERVAL_MS = 20_000;
const REQ_TIMEOUT_MS = Math.max(200, Number(process.env.PORTAL_HUB_ROUTE_TIMEOUT_MS) || 3000);
const MATCH_WINDOW_MS = Math.max(200, Number(process.env.PORTAL_HUB_ROUTE_MATCH_MS) || 1500);
const PENDING_TTL_MS = 20_000;
const MAX_STORED = 500;
const MAX_CONSUMED = 2000;

let timer = null;
let lastRunAt = 0;
let running = false;
let lastNewActivityAt = 0;
let consecutiveErrors = 0;
let lastOkAt = null;
let lastError = null;
let lastLedgerAt = null;
let lastSyncedMtime = 0;

// key(reqKey) -> Array<route>（按时间升序，供 overlayRoutes 幂等一对一消费）
let routeQueues = new Map();
// routeId(number) -> timestamp(ms)（防止跨轮次把同一网关 route_id 配给多条 Hub 记录）
const consumedRouteIds = new Map();
// 已持久化匹配条目（按 t 升序，重启后恢复）
let persistedMatches = [];

let provConfigCache = { at: 0, groupsByRef: new Map() };
let ledgerLoaded = false;

function loadProvidersGroupMeta() {
  const now = Date.now();
  if (now - provConfigCache.at < 30_000) return provConfigCache.groupsByRef;
  const map = new Map();
  try {
    const pj = JSON.parse(readFileSync(PROVIDERS_CONFIG, "utf8"));
    const groups = Array.isArray(pj?.groups) ? pj.groups : [];
    for (const g of groups) {
      if (!g || typeof g !== "object" || !g.id) continue;
      const rawId = String(g.id);
      if (/^(auto|group)-/.test(rawId)) {
        const ref = rawId.replace(/^group-/, "group/").replace(/^auto-/, "auto/");
        map.set(ref, g);
      }
    }
  } catch {}
  provConfigCache = { at: now, groupsByRef: map };
  return map;
}

export function routeRowKey(r) {
  if (!r) return "";
  return [r.t, r.model || "", r.keyName || "", r.path || "", r.status || 0].join("|");
}

function isGroupRef(s) {
  return /^(auto|group)\//i.test(String(s || ""));
}

function normalizeHttpModel(provider, model) {
  const m = String(model || "").trim();
  if (!m) return "";
  if (m.includes("/")) return m;
  const p = String(provider || "").trim();
  return p ? `${p}/${m}` : m;
}

function toFiniteNum(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

// 由 ledger 行 +（可选）trace 行构造脱敏后的 route 对象。绝不带出账号邮箱 / who / session。
export function buildRouteSummary(ledgerRow, traceRow = null, routeId = null) {
  const l = ledgerRow || {};
  const t = traceRow && typeof traceRow === "object" ? traceRow : null;
  const reqModel = String(l.req || l.model || t?.model || "").trim();
  const tg = t?.group && typeof t.group === "object" ? t.group : null;
  const provMeta = loadProvidersGroupMeta();

  const isGroup = !!tg || isGroupRef(reqModel) || isGroupRef(l.group) || !!l.group;
  const kind = isGroup ? "group" : "model";

  let group = null;
  if (kind === "group") {
    const ref = String(tg?.ref || l.group_ref || (isGroupRef(reqModel) ? reqModel : `group/${l.group || l.group_name || ""}`)).trim();
    const localG = provMeta.get(ref) || null;
    group = {
      id: String(tg?.id || l.group || (ref.split("/")[1] || ref)).replace(/^group-/, ""),
      ref,
      name: String(tg?.name || l.group_name || localG?.name || ref).slice(0, 80),
      routing: String(tg?.routing ?? localG?.routing ?? "").slice(0, 24),
    };
    if (Array.isArray(tg?.members)) {
      // 只取成员数量，不展开完整内部结构（成员本身是 provider/model，也可以安全保留前 16 个）
      group.membersCount = tg.members.length;
    }
  }

  const provider = String(l.provider || t?.provider || "").trim();
  const targetModel = normalizeHttpModel(provider, l.model || t?.model || "");
  const served = String(l.served || t?.served || "").trim();

  const rawTries = Array.isArray(t?.tries) && t.tries.length ? t.tries : [];
  const tries = rawTries.slice(0, 6).map((tr) => {
    const mRaw = String(tr?.model || "").trim();
    const p = String(tr?.provider || (mRaw.includes("/") ? mRaw.split("/")[0] : provider) || "").trim();
    const bare = mRaw.includes("/") ? mRaw.split("/").slice(1).join("/") : mRaw;
    return {
      provider: p,
      model: bare,
      status: toFiniteNum(tr?.status, 0),
      ms: toFiniteNum(tr?.ms, 0),
    };
  });
  const explicitRetries = Number.isFinite(Number(l.retries)) ? Number(l.retries) : null;
  const retries = explicitRetries != null
    ? Math.max(0, explicitRetries)
    : (tries.length ? Math.max(0, tries.length - 1) : Math.max(0, toFiniteNum(l.retried, 0)));

  const epRaw = String(l.ep || "").trim();
  const aff = t?.affinity && typeof t.affinity === "object" ? t.affinity : (l.affinity && typeof l.affinity === "object" ? l.affinity : null);

  const route = {
    enrichStatus: "ok",
    source: t ? "ledger+trace" : "ledger",
    routeId: routeId != null ? Number(routeId) : (l.route_id != null ? Number(l.route_id) : null),
    kind,
    asked: reqModel,
    provider,
    providerName: String(l.providerName || provider).slice(0, 60),
    targetModel,
    served: served.slice(0, 100),
    swapped: !!(l.swapped || t?.swapped),
    ep: epRaw.slice(0, 80),
    ttftMs: Math.max(0, Math.round(toFiniteNum(l.ttft_ms ?? t?.ttft, 0))),
    retries,
    tries,
    affinity: aff ? { kept: !!aff.kept, why: String(aff.why || "").slice(0, 24) } : null,
  };
  if (group) {
    route.group = group;
    if (typeof route.group.membersCount !== "number" && localMembersCount(group.ref) != null) {
      route.group.membersCount = localMembersCount(group.ref);
    }
  }
  return route;
}

function localMembersCount(ref) {
  const g = loadProvidersGroupMeta().get(ref);
  return g && Array.isArray(g.members) ? g.members.length : null;
}

// 纯函数：把一批 Hub 请求行与网关 ledger / trace 行做 1:1 独占配对。
// opts: { now?: number, windowMs?: number, excludeRouteIds?: Set<number> }
// 返回 [{ hubIndex, route, routeId, key }]；每条 hubIndex 和每个网关 route_id 最多出现一次。
export function matchHubToGateway(hubRows, ledgerRows, traceRows, opts = {}) {
  const now = Number(opts.now) || Date.now();
  const windowMs = Math.max(100, Number(opts.windowMs) || MATCH_WINDOW_MS);
  const exclude = opts.excludeRouteIds instanceof Set ? opts.excludeRouteIds : new Set();

  const traceById = new Map();
  for (const t of Array.isArray(traceRows) ? traceRows : []) {
    if (t && t.id != null) traceById.set(Number(t.id), t);
  }

  const ledgerById = new Map();
  const usable = [];
  for (const g of Array.isArray(ledgerRows) ? ledgerRows : []) {
    if (!g || g.route_id == null) continue;
    const rid = Number(g.route_id);
    if (!Number.isFinite(rid) || exclude.has(rid) || consumedRouteIds.has(rid)) continue;
    const tStart = Date.parse(g.t || "");
    if (!Number.isFinite(tStart)) continue;
    const endMs = tStart + Math.max(0, toFiniteNum(g.ms, 0));
    const item = { g, rid, tStart, endMs };
    usable.push(item);
    ledgerById.set(rid, item);
  }

  const candidates = [];
  const hList = Array.isArray(hubRows) ? hubRows : [];
  hList.forEach((h, hubIndex) => {
    if (!h) return;
    const alreadyForwarded = !(h.forwarded === false || h.fwd === 0);
    if (!alreadyForwarded) return; // 本地拒绝，未进网关，绝不匹配

    const hEnd = Date.parse(h.t || "");
    if (!Number.isFinite(hEnd)) return;
    const model = String(h.model || "").trim();

    // 1. 显式 routeId 快路径
    if (h.routeId != null && ledgerById.has(Number(h.routeId))) {
      const it = ledgerById.get(Number(h.routeId));
      if (!it.used) candidates.push({ hubIndex, item: it, exact: 2, delta: Math.abs(it.endMs - hEnd) });
      return;
    }

    // 2. 时间 + 模型窗口
    for (const it of usable) {
      if (it.used) continue;
      const req = String(it.g.req || "").trim();
      const gModel = String(it.g.model || "").trim();
      let exact = 0;
      if (model && req && req === model) exact = 2;
      else if (model && gModel && gModel === model) exact = 1;
      else if (model && !model.includes("/") && req === model) exact = 1;
      else continue;
      const delta = Math.abs(it.endMs - hEnd);
      if (delta <= windowMs) {
        candidates.push({ hubIndex, item: it, exact, delta });
      }
    }
  });

  // 优先级：exact 越大越优先，其次 delta 越小越优先
  candidates.sort((a, b) => (b.exact - a.exact) || (a.delta - b.delta));
  const usedHub = new Set();
  const results = [];
  for (const c of candidates) {
    if (usedHub.has(c.hubIndex) || c.item.used || exclude.has(c.item.rid) || consumedRouteIds.has(c.item.rid)) continue;
    c.item.used = true;
    usedHub.add(c.hubIndex);
    const h = hList[c.hubIndex];
    const tr = traceById.get(c.item.rid) || null;
    const route = buildRouteSummary(c.item.g, tr, c.item.rid);
    results.push({ hubIndex: c.hubIndex, route, routeId: c.item.rid, key: routeRowKey(h), tMs: Date.parse(h.t) || now });
  }
  results.sort((a, b) => a.tMs - b.tMs);
  return results;
}

// ---------- 持久化（原子写，无敏感字段） ----------

function loadPersisted() {
  ledgerLoaded = true;
  routeQueues = new Map();
  persistedMatches = [];
  consumedRouteIds.clear();
  try {
    if (!existsSync(ROUTES_FILE)) return;
    const j = JSON.parse(readFileSync(ROUTES_FILE, "utf8"));
    const arr = Array.isArray(j?.matches) ? j.matches : [];
    const clean = arr.filter((m) => m && typeof m.key === "string" && m.route && typeof m.route === "object").slice(-MAX_STORED);
    persistedMatches = clean.map((m) => ({ key: m.key, route: m.route, tMs: Number(m.tMs) || 0 }));
    for (const m of persistedMatches) {
      if (m.route.routeId != null) rememberConsumed(Number(m.route.routeId), m.tMs || Date.now());
      let q = routeQueues.get(m.key);
      if (!q) { q = []; routeQueues.set(m.key, q); }
      q.push(m.route);
    }
  } catch {}
}

function rememberConsumed(rid, at = Date.now()) {
  if (!Number.isFinite(rid)) return;
  consumedRouteIds.set(rid, at);
  while (consumedRouteIds.size > MAX_CONSUMED) {
    const oldest = consumedRouteIds.keys().next().value;
    consumedRouteIds.delete(oldest);
  }
}

function savePersisted() {
  try {
    mkdirSync(dirname(ROUTES_FILE), { recursive: true });
    const payload = JSON.stringify({ savedAt: Date.now(), matches: persistedMatches.slice(-MAX_STORED) });
    const tmp = ROUTES_FILE + ".tmp";
    writeFileSync(tmp, payload, "utf8");
    renameSync(tmp, ROUTES_FILE);
  } catch {}
}

export function resetRouteLedgerCache(opts = {}) {
  ledgerLoaded = true;
  routeQueues = new Map();
  persistedMatches = [];
  consumedRouteIds.clear();
  consecutiveErrors = 0;
  lastError = null;
  if (opts.clearFile !== false) {
    try { writeFileSync(ROUTES_FILE, JSON.stringify({ savedAt: Date.now(), matches: [] }), "utf8"); } catch {}
  }
}

export function getRouteSyncStatus() {
  return {
    ok: consecutiveErrors < 3,
    consecutiveErrors,
    lastOkAt,
    lastError,
    cachedRoutes: persistedMatches.length,
  };
}

// ---------- 默认降级 route（未匹配 / 本地拒绝 / 同步不可用） ----------

function defaultRouteFor(row, now, syncOk) {
  const forwarded = !(row?.forwarded === false || row?.fwd === 0);
  if (!forwarded) return { enrichStatus: "not_forwarded", reason: row?.error ? String(row.error).slice(0, 60) : "" };
  const tMs = Date.parse(row?.t || "");
  const age = Number.isFinite(tMs) ? now - tMs : Infinity;
  if (age >= 0 && age < PENDING_TTL_MS) return { enrichStatus: "pending" };
  if (!syncOk) return { enrichStatus: "unavailable" };
  return { enrichStatus: "unmatched" };
}

// 幂等合并：每次按当前 routeQueues 从头一对一分配，不破坏队列本身，多次调用快照结果一致。
export function overlayRoutes(rows, now = Date.now()) {
  if (!ledgerLoaded) loadPersisted();
  const list = Array.isArray(rows) ? rows : [];
  const syncOk = consecutiveErrors < 3;
  // 构建 key -> 已消费个数 索引，因为同一 key 的多次记录按顺序依次对应队列里的元素
  const consumedPerKey = new Map();
  return list.map((row) => {
    if (!row || typeof row !== "object") return row;
    const forwarded = !(row.forwarded === false || row.fwd === 0);
    const base = forwarded ? row : Object.assign({}, row, { forwarded: false });
    const key = routeRowKey(row);
    let route = null;
    const q = routeQueues.get(key);
    if (q && q.length) {
      const usedCount = consumedPerKey.get(key) || 0;
      if (usedCount < q.length) {
        route = q[usedCount];
        consumedPerKey.set(key, usedCount + 1);
      }
    }
    return Object.assign({}, base, { route: route || defaultRouteFor(row, now, syncOk) });
  });
}

// ---------- 网关只读拉取与后台调度 ----------

function fetchGatewayJson(path, timeoutMs = REQ_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, data) => {
      if (settled) return;
      settled = true;
      if (err) reject(err); else resolve(data);
    };
    const req = httpGet({
      host: GATEWAY_HOST,
      port: GATEWAY_PORT,
      path,
      method: "GET",
      timeout: timeoutMs,
      headers: { accept: "application/json", "accept-encoding": "identity", host: `${GATEWAY_HOST}:${GATEWAY_PORT}` },
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on("data", (c) => {
        size += c.length;
        if (size > 8 * 1024 * 1024) { try { req.destroy(new Error("response too large")); } catch {} return; }
        chunks.push(c);
      });
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        try { finish(null, JSON.parse(text)); } catch (e) { finish(new Error(`非 JSON 响应（HTTP ${res.statusCode}）`)); }
      });
      res.on("error", (e) => finish(e));
    });
    req.on("timeout", () => req.destroy(new Error("路由台账读取超时")));
    req.on("error", (e) => finish(e));
  });
}

// 外部可注入的 fetcher（仅测试使用）
let customFetchers = null;
export function __setRouteFetchersForTest(fns) { customFetchers = fns || null; }

export async function syncRouteLedgerOnce(opts = {}) {
  const now = Number(opts.now) || Date.now();
  if (running) return { skipped: true };
  running = true;
  try {
    const getJson = customFetchers?.fetchJson || fetchGatewayJson;
    const [ledgerRes, traceRes] = await Promise.allSettled([
      getJson(`/v1/magpie/usage/requests?limit=200`, REQ_TIMEOUT_MS),
      getJson(`/v1/magpie/trace`, REQ_TIMEOUT_MS),
    ]);
    // ledger 是主事实来源；ledger 失败视为同步失败（trace 单独可用时不足以拿到 ep/providerName 等完整字段）
    if (ledgerRes.status !== "fulfilled") {
      throw ledgerRes.reason instanceof Error ? ledgerRes.reason : new Error(String(ledgerRes.reason || "ledger fetch failed"));
    }
    const lj = ledgerRes.value;
    const ledgerRows = Array.isArray(lj?.rows) ? lj.rows : (Array.isArray(lj) ? lj : []);
    const traceRows = traceRes.status === "fulfilled" && Array.isArray(traceRes.value?.routes) ? traceRes.value.routes : [];

    // 取最近 4 分钟的未匹配 Hub 请求窗口做配对（限制读取 2MB 末尾）
    const { recentCalls } = await import("./requests.mjs");
    const allRecent = recentCalls(1500, 2 * 1024 * 1024).filter((r) => {
      const t = Date.parse(r?.t || "");
      return Number.isFinite(t) && now - t <= 6 * 60_000 && !(r.forwarded === false || r.fwd === 0);
    });
    allRecent.sort((a, b) => Date.parse(a.t) - Date.parse(b.t));

    const matched = matchHubToGateway(allRecent, ledgerRows, traceRows, { now });
    if (matched.length) {
      const newOnes = [];
      for (const m of matched) {
        rememberConsumed(m.routeId, now);
        newOnes.push({ key: m.key, route: m.route, tMs: m.tMs });
      }
      persistedMatches = [...persistedMatches, ...newOnes]
        .sort((a, b) => a.tMs - b.tMs)
        .slice(-MAX_STORED);
      routeQueues = new Map();
      for (const m of persistedMatches) {
        let q = routeQueues.get(m.key);
        if (!q) { q = []; routeQueues.set(m.key, q); }
        q.push(m.route);
      }
      savePersisted();
    }
    lastOkAt = now;
    lastLedgerAt = now;
    consecutiveErrors = 0;
    lastError = null;
    return { ok: true, matched: matched.length };
  } catch (e) {
    consecutiveErrors += 1;
    lastError = String(e?.message || e).slice(0, 160);
    return { ok: false, error: lastError };
  } finally {
    running = false;
    lastRunAt = Date.now();
  }
}

async function tickRouteLedger() {
  const now = Date.now();
  // 仅当请求日志有新写入时按 4s 快同步；否则空闲 20s（连续失败退避 15s）
  let mtime = 0;
  try { mtime = statSync(join(MAGPIE_CACHE, "portal-hub-requests.jsonl")).mtimeMs; } catch {}
  const hasNew = mtime > lastSyncedMtime;
  let minGap = hasNew ? SYNC_INTERVAL_MS : IDLE_INTERVAL_MS;
  if (consecutiveErrors >= 3) minGap = Math.max(minGap, 15_000);
  if (now - lastRunAt < minGap) return;
  if (!hasNew && lastOkAt && now - lastOkAt < IDLE_INTERVAL_MS) return;
  const snapshotMtime = mtime;
  const res = await syncRouteLedgerOnce().catch(() => null);
  if (res && res.ok) lastSyncedMtime = Math.max(lastSyncedMtime, snapshotMtime);
}

export function startRouteLedger() {
  if (timer) return;
  if (!ledgerLoaded) loadPersisted();
  lastRunAt = Date.now();
  timer = setInterval(() => { tickRouteLedger().catch(() => {}); }, SYNC_INTERVAL_MS);
  try { if (timer.unref) timer.unref(); } catch {}
}

export function stopRouteLedger() {
  if (timer) { try { clearInterval(timer); } catch {} timer = null; }
}
