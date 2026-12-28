// magpie-portal-hub — 请求记录 + 分类/图标模块
//
// 需求2：定期扫描经过插件访问 Magpie 的请求并记录，允许用户编辑分类请求内容
//      （重命名、更换图标等）。
//
// 设计：反代层（proxy.mjs）每转发一个请求 → 调 recordCall() 追加一行 JSONL。
// 记录存 .cache/magpie/portal-hub-requests.jsonl（按 key 维度聚合）。
// 分类/图标编辑沿用 novel-sound 验证过的做法：
//   改 .cache/magpie/agents-state.json 里对应 agent 条目的 name / icon，
//   图标文件放 .config/magpie/icons/<md5>.png 并注册 plugin-icons.json。

import { existsSync, mkdirSync, appendFileSync, writeFileSync, readFileSync, renameSync, rmSync, statSync, copyFileSync, openSync, readSync, closeSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import os from "node:os";

const HOME = process.env.USERPROFILE || os.homedir();
const MAGPIE_CACHE = join(HOME, ".cache", "magpie");
const MAGPIE_CONFIG = join(HOME, ".config", "magpie");
const REQUESTS_JSONL = join(MAGPIE_CACHE, "portal-hub-requests.jsonl");
const AGENTS_STATE = join(MAGPIE_CACHE, "agents-state.json");
const ICONS_DIR = join(MAGPIE_CONFIG, "icons");
const PLUGIN_ICONS = join(MAGPIE_CONFIG, "plugin-icons.json");

export function log(msg) {
  try { console.log(`[portal-hub] ${new Date().toISOString()} ${msg}`); } catch {}
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

function writeJsonAtomic(path, obj) {
  const tmp = path + ".tmp";
  writeFileSync(tmp, JSON.stringify(obj, null, 2));
  renameSync(tmp, path);
}

// ---------- 请求记录 ----------

const REQUESTS_MAX_BYTES = Math.max(1024, Number(process.env.PORTAL_HUB_REQUESTS_MAX_BYTES) || 5 * 1024 * 1024);

function rotateRequestsIfNeeded() {
  try {
    if (!existsSync(REQUESTS_JSONL)) return;
    const st = statSync(REQUESTS_JSONL);
    if (st.size < REQUESTS_MAX_BYTES) return;
    const b1 = REQUESTS_JSONL + ".1";
    const b2 = REQUESTS_JSONL + ".2";
    try { if (existsSync(b2)) rmSync(b2, { force: true }); } catch {}
    try { if (existsSync(b1)) renameSync(b1, b2); } catch {}
    try { renameSync(REQUESTS_JSONL, b1); } catch {}
    log(`请求日志超过 ${Math.round(REQUESTS_MAX_BYTES / 1024)} KB，已轮转`);
  } catch (e) { try { log(`请求日志轮转失败: ${e?.message}`); } catch {} }
}

// 反代每转发一个请求调一次。keyInfo = { id, name }（validateKey 返回）。
export function recordCall(entry) {
  try {
    mkdirSync(MAGPIE_CACHE, { recursive: true });
    rotateRequestsIfNeeded();
    const row = {
      t: new Date().toISOString(),
      keyId: entry.keyId || null,
      keyName: entry.keyName || null,
      model: entry.model || "",
      status: entry.status ?? 0,
      ms: entry.ms ?? 0,
      in: entry.inTokens ?? 0,
      out: entry.outTokens ?? 0,
      ua: entry.userAgent || "",
      ip: entry.ip || "",
      path: entry.path || "",
    };
    if (entry.rawPath) row.rawPath = entry.rawPath;
    if (entry.pathFixed) row.pathFixed = true;
    if (entry.requestedModel) row.requestedModel = entry.requestedModel;
    if (entry.forwarded === false) row.forwarded = false;
    if (entry.routeId != null && Number.isFinite(Number(entry.routeId))) row.routeId = Number(entry.routeId);
    if (entry.aborted) row.aborted = entry.aborted;
    if (entry.phase) row.phase = entry.phase;
    if (entry.error) row.error = String(entry.error).slice(0, 200);
    appendFileSync(REQUESTS_JSONL, JSON.stringify(row) + "\n");
  } catch (e) { log(`记录请求失败: ${e?.message}`); }
}

// 读文件末尾若干字节（JSONL 可能很大；用 statSync 取大小，避免把整个文件读进内存）
function tailBytes(path, bytes) {
  try {
    const size = existsSync(path) ? statSync(path).size : 0;
    if (size <= 0) return "";
    const fd = openSync(path, "r");
    try {
      const start = Math.max(0, size - bytes);
      const len = size - start;
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, start);
      return buf.toString("utf8");
    } finally { closeSync(fd); }
  } catch { return ""; }
}

// 最近调用（面板 / 页面用）。bytes 控制读取文件末尾多少字节。
export function recentCalls(limit = 30, bytes = 128 * 1024) {
  if (!existsSync(REQUESTS_JSONL)) return [];
  const lines = tailBytes(REQUESTS_JSONL, bytes).split("\n").filter(Boolean);
  const rows = [];
  for (const line of lines) {
    try {
      const j = JSON.parse(line);
      if (j && j.t) rows.push(j);
    } catch {}
  }
  rows.sort((a, b) => (a.t < b.t ? 1 : -1));
  return rows.slice(0, limit);
}

// 噪声请求：高频探测 / 无效路径（如 /api/hello） / 公网未鉴权扫描
// 未携带有效 ph- 密钥（401 / keyId 为空）且访问非 /v1、/api 业务路径的探测（如 /.git/config、/.svn/*、/.hg/store/requires、/.env、/wp-*、随机路径）
// 统一归为扫描噪声，不进入页面「最近请求」与日志展示，避免公网扫库刷屏。
export function isScannerProbe(row) {
  if (!row) return false;
  const st = Number(row.status) || 0;
  if (st !== 401) return false;
  const invalidKey = !row.keyId || row.keyName === "(无效key)";
  if (!invalidKey) return false;
  const p = String(row.path || "").trim();
  if (!p) return false;
  if (p === "/v1" || p === "/v1/models" || p.startsWith("/v1/")) return false;
  if (p.startsWith("/api/")) return false; // /api/* 401 由 isNoiseCall 既有规则处理（/api/hello 等）
  if (p === "/portal-hub/health") return false;
  return true;
}

export function isNoiseCall(row) {
  if (!row) return false;
  if (isScannerProbe(row)) return true;
  const p = String(row.path || "");
  if (p === "/api/hello") return true;
  if ((Number(row.status) || 0) === 401 && p.startsWith("/api/") && p !== "/v1/models") return true;
  return false;
}

// 按密钥 / 模型 / 状态段 / 路径筛选请求日志
export function filterCalls(rows, filters = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const key = String(filters.key || "").trim().toLowerCase();
  const model = String(filters.model || "").trim().toLowerCase();
  const path = String(filters.path || "").trim().toLowerCase();
  const status = String(filters.status || "").trim().toLowerCase();
  const hideNoise = filters.hideNoise === true || filters.hideNoise === "1" || filters.hideNoise === "true";
  return list.filter((r) => {
    if (!r) return false;
    if (hideNoise && isNoiseCall(r)) return false;
    if (key && !String(r.keyName || "").toLowerCase().includes(key) && !String(r.keyId || "").toLowerCase().includes(key)) return false;
    if (model && !String(r.model || "").toLowerCase().includes(model)) return false;
    if (path && !String(r.path || "").toLowerCase().includes(path)) return false;
    if (status) {
      const st = Number(r.status) || 0;
      if (/^[1-5]xx$/.test(status)) {
        if (Math.floor(st / 100) !== Number(status[0])) return false;
      } else if (String(st) !== status) return false;
    }
    return true;
  });
}

// 聚合统计（默认最近 24 小时）：请求数、错误率、P50/P95、Token、按密钥 / 模型 Top
// 纯函数，供页面快照与面板 API 共用。
export function summarizeCalls(rows, opts = {}) {
  const now = Number(opts.now) || Date.now();
  const windowMs = Math.max(60_000, Number(opts.windowMs) || 24 * 3600 * 1000);
  const list = (Array.isArray(rows) ? rows : []).filter((r) => {
    const t = Date.parse(r?.t || "");
    return Number.isFinite(t) && now - t <= windowMs;
  });
  const lat = [];
  const successLat = [];
  let errors = 0;
  let canceled = 0;
  let inTokens = 0;
  let outTokens = 0;
  const byKey = new Map();
  const byModel = new Map();
  for (const r of list) {
    const st = Number(r.status) || 0;
    const isCanceled = st === 499;
    const isErr = st >= 400 && !isCanceled;
    if (isCanceled) canceled += 1;
    if (isErr) errors += 1;
    const ms = Number(r.ms) || 0;
    if (!isCanceled) lat.push(ms);
    if (!isCanceled && !isErr && !isNoiseCall(r)) successLat.push(ms);
    const i = Number(r.in) || 0;
    const o = Number(r.out) || 0;
    inTokens += i;
    outTokens += o;
    const keyName = r.keyName || r.keyId || "(未知)";
    const k = byKey.get(keyName) || { name: keyName, count: 0, errors: 0, canceled: 0, inTokens: 0, outTokens: 0, totalMs: 0, latCount: 0 };
    k.count += 1;
    if (isCanceled) k.canceled += 1;
    else { k.totalMs += ms; k.latCount += 1; }
    if (isErr) k.errors += 1;
    k.inTokens += i; k.outTokens += o;
    byKey.set(keyName, k);
    const model = r.model || "(未指定)";
    const m = byModel.get(model) || { model, count: 0, errors: 0, canceled: 0, inTokens: 0, outTokens: 0, totalMs: 0, latCount: 0 };
    m.count += 1;
    if (isCanceled) m.canceled += 1;
    else { m.totalMs += ms; m.latCount += 1; }
    if (isErr) m.errors += 1;
    m.inTokens += i; m.outTokens += o;
    byModel.set(model, m);
  }
  const sorted = lat.slice().sort((a, b) => a - b);
  const pct = (p) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))] : 0;
  const sortedOk = successLat.slice().sort((a, b) => a - b);
  const pctOk = (p) => sortedOk.length ? sortedOk[Math.min(sortedOk.length - 1, Math.max(0, Math.ceil(p * sortedOk.length) - 1))] : 0;
  const finalize = (x, nameKey) => {
    const { totalMs, latCount, ...rest } = x;
    return { ...rest, avgMs: latCount ? Math.round(totalMs / latCount) : 0 };
  };
  const completed = list.length - canceled;
  return {
    windowHours: Math.round(windowMs / 3600_000),
    total: list.length,
    errors,
    canceled,
    errorRate: completed > 0 ? Math.round((errors / completed) * 1000) / 10 : 0,
    canceledRate: list.length ? Math.round((canceled / list.length) * 1000) / 10 : 0,
    avgMs: lat.length ? Math.round(lat.reduce((a, b) => a + b, 0) / lat.length) : 0,
    p50: pct(0.5),
    p95: pct(0.95),
    p99: pct(0.99),
    successCount: successLat.length,
    successAvgMs: successLat.length ? Math.round(successLat.reduce((a, b) => a + b, 0) / successLat.length) : 0,
    successP50: pctOk(0.5),
    successP95: pctOk(0.95),
    successP99: pctOk(0.99),
    inTokens,
    outTokens,
    byKey: Array.from(byKey.values()).map((x) => finalize(x)).sort((a, b) => b.count - a.count).slice(0, 10),
    byModel: Array.from(byModel.values()).map((x) => finalize(x)).sort((a, b) => b.count - a.count).slice(0, 10),
  };
}

// 导出 CSV（不含 BOM；调用方可自行加 BOM 以兼容 Excel）
export function toCsv(rows) {
  const cols = ["t", "keyId", "keyName", "model", "requestedModel", "status", "ms", "in", "out", "ip", "path", "aborted", "phase", "error", "ua", "provider", "targetModel", "served"];
  const esc = (v) => {
    const s = v == null ? "" : String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [cols.join(",")];
  for (const r of Array.isArray(rows) ? rows : []) {
    lines.push(cols.map((c) => {
      if (c === "provider") return esc(r?.route?.provider || "");
      if (c === "targetModel") return esc(r?.route?.targetModel || "");
      if (c === "served") return esc(r?.route?.served || "");
      return esc(r?.[c]);
    }).join(","));
  }
  return lines.join("\n") + "\n";
}

// 清空面板日志（只清插件自己的请求记录，不动 Magpie usage.jsonl）
export function clearRequests() {
  try {
    if (existsSync(REQUESTS_JSONL)) writeFileSync(REQUESTS_JSONL, "");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e?.message };
  }
}

// ---------- 分类 / 图标编辑 ----------

// 安装图标到 magpie 缓存，返回 hash。iconData = PNG Buffer 或 dataURL。
export function installIcon(iconData) {
  try {
    let bytes;
    if (typeof iconData === "string" && iconData.startsWith("data:")) {
      const b64 = iconData.split(",")[1] || "";
      bytes = Buffer.from(b64, "base64");
    } else if (Buffer.isBuffer(iconData)) {
      bytes = iconData;
    } else {
      return { ok: false, error: "图标数据格式不认识" };
    }
    mkdirSync(ICONS_DIR, { recursive: true });
    const hash = createHash("md5").update(bytes).digest("hex");
    const dst = join(ICONS_DIR, `${hash}.png`);
    if (!existsSync(dst)) writeFileSync(dst, bytes);
    // 注册映射（plugin-icons.json：hash -> "file:<hash>.png"）
    const map = readJson(PLUGIN_ICONS) || {};
    if (map[hash] !== `file:${hash}.png`) {
      map[hash] = `file:${hash}.png`;
      writeJsonAtomic(PLUGIN_ICONS, map);
    }
    return { ok: true, hash, ref: `file:${hash}.png` };
  } catch (e) {
    return { ok: false, error: e?.message };
  }
}

// 设置某 agent 的图标（agentId 如 curl / phone / dart）
export function setAgentIcon(agentId, iconRef) {
  const agentsState = readJson(AGENTS_STATE);
  if (!agentsState || !Array.isArray(agentsState?.state?.agents)) {
    return { ok: false, error: "agents-state.json 结构不认识，未改动" };
  }
  let changed = false;
  let found = false;
  for (const a of agentsState.state.agents) {
    if (a && a.id === agentId) {
      found = true;
      if (a.icon !== iconRef) {
        if (!changed) backupAgentsState();
        a.icon = iconRef;
        changed = true;
      }
    }
  }
  if (!found) {
    if (!changed) backupAgentsState();
    agentsState.state.agents.push({ id: agentId, name: agentId, icon: iconRef });
    changed = true;
  }
  if (changed) {
    writeJsonAtomic(AGENTS_STATE, agentsState);
    log(`agent 图标已更新: ${agentId}`);
  }
  return { ok: true, changed };
}

// 重命名某 agent
export function renameAgent(agentId, newName) {
  const agentsState = readJson(AGENTS_STATE);
  if (!agentsState || !Array.isArray(agentsState?.state?.agents)) {
    return { ok: false, error: "agents-state.json 结构不认识，未改动" };
  }
  let changed = false;
  for (const a of agentsState.state.agents) {
    if (a && a.id === agentId && a.name !== newName) {
      backupAgentsState();
      a.name = newName;
      changed = true;
    }
  }
  if (changed) writeJsonAtomic(AGENTS_STATE, agentsState);
  return { ok: true, changed };
}

function backupAgentsState() {
  try {
    const day = new Date().toISOString().slice(0, 10);
    copyFileSync(AGENTS_STATE, join(MAGPIE_CACHE, `agents-state.json.bak-portal-${day}`));
  } catch {}
}
