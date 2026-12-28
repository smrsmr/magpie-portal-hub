// magpie-portal-hub — 本地 web 面板
//
// 整合所有控件（对应五个需求）：
//   ① 隧道区：永久域名/临时域名双模、地址+二维码、复制、永久域名配置
//   ② 请求区：最近调用表、按 key 分类（重命名/换图标）
//   ③ 模型区：扫描模型带徽标（免费/倍率/上下文）、勾选白名单
//   ④ 密钥区：固定 key 列表、签发/重新生成/复制
//   ⑤ LAN 区：内嵌 LAN 共享控件（开关/密钥/加入链接/CIDR 展示）
//
// 面板本身只在 127.0.0.1 监听（不暴露到隧道），无需鉴权。
// 运行态全在 .cache/magpie，面板不往插件目录写任何东西。

import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { createWriteStream, existsSync, readFileSync, mkdirSync, renameSync, rmSync, chmodSync } from "node:fs";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";

import { tunnelState, PROXY_PORT, cfStatus, cfBin, CF_INSTALL_PATH, CF_PROXY, startTunnel, stopTempTunnelForUpgrade } from "./tunnel.mjs";
import { gradioStatus } from "./gradio.mjs";
import { getProxyStatus, startLanProxy, stopLanProxy, getConcurrencyStatus } from "./proxy.mjs";
import { loadConfig, saveConfig, scanModels, ctxLabel, findStaleModels, pruneAllowedModels } from "./models.mjs";
import { listKeys, createKey, regenerateKey, renameKey, deleteKey, setKeyIcon, revealKey, setKeyPolicy } from "./keys.mjs";
import { recentCalls, clearRequests, installIcon, setAgentIcon, renameAgent, filterCalls, summarizeCalls, toCsv } from "./requests.mjs";
import { getLanStatus, setLanEnabled, setLanKey, getLanKeySecret, detectLanIp } from "./lan.mjs";
import { serviceStatus, refreshServiceStatus, controlService, repairService, replaceCfBinaryWithService, checkAutostart, getAutostartStatus, getNamedTunnelGuide } from "./cfservice.mjs";
import { probeTunnelNow, applyPermanentDomain, enableGradioMode, enableAutoMode, runSelfCheck, checkDomainConfig, applyEdgeConfig, applyIngressRules, runNetworkDiagnoseNow, runClientEdgeScanNow, savePreferredIpsNow, checkPreferredIpsNow, benchmarkEntriesNow } from "./control.mjs";
import {
  getAccountsOverviewNow,
  connectAccountCredentialsNow,
  reconnectAccountNow,
  disconnectAccountNow,
  discoverAutoFillNow,
  applyAutoFillNowControl,
  getSyncStateNow,
  previewSyncPlanNow,
  applySyncPlanNow,
  runSyncNow,
  saveSyncConfigNow,
  syncResourceNow,
  rollbackSyncRunNow,
  getSyncNotificationsNow,
  markSyncNotificationsReadNow,
  getSyncTopologyNow,
  getSyncHistoryNow,
} from "./control.mjs";
import { runEdgeSpeedTest, getEdgeOverview } from "./edge.mjs";
import { getIngressOverview } from "./ingress.mjs";
import { getClientEdgeState, getPreferredIpsConfig, getLastBenchmark } from "./client-edge.mjs";
import { getPinggyStatus, startPinggyTunnel, stopPinggyTunnel } from "./pinggy.mjs";
import { getAwakeStatus, setKeepAwake, ensureKeepAwake } from "./awake.mjs";

const ROOT = dirname(fileURLToPath(import.meta.url));
const ICON_SRC = join(ROOT, "assets", "portal-hub.png");

const HOME = process.env.USERPROFILE || os.homedir();
const MAGPIE_CACHE = join(HOME, ".cache", "magpie");

// 面板端口：默认 3455/3456（红线 6 允许）；隔离测试可用 PORTAL_HUB_PANEL_PORT 覆盖
const PANEL_PORTS = process.env.PORTAL_HUB_PANEL_PORT
  ? [Number(process.env.PORTAL_HUB_PANEL_PORT)]
  : [3455, 3456];

export const panelState = { port: null, error: null, opened: false };

export function log(msg) {
  try { console.log(`[portal-hub] ${new Date().toISOString()} ${msg}`); } catch {}
}

// ---------- 打开控制面板（仅显式入口） ----------
// 只有一条路径：Magpie 卡片按钮「打开控制面板」→ openPanelNow()。
// 不做任何「启动/定时自动拉起」：Magpie 会频繁重载插件宿主，自动打开会反复弹窗。
// PORTAL_HUB_NO_OPEN=1 仅供隔离测试使用（不真的开浏览器）。
function openBrowser(url) {
  if (process.env.PORTAL_HUB_NO_OPEN === "1") return { ok: false, reason: "disabled" };
  try {
    const target = String(url || "").trim();
    if (!target) return { ok: false, reason: "无效地址" };
    // Windows 直接调用 shell 协议处理器，避免 cmd /c start 截断查询串中的 & / % 字符
    const onWin = process.platform === "win32";
    const file = onWin ? "rundll32.exe" : (process.platform === "darwin" ? "open" : "xdg-open");
    const args = onWin ? ["url.dll,FileProtocolHandler", target] : [target];
    // 红线 4：execFile 带回调，回调内 try/catch
    execFile(file, args, { windowsHide: true, timeout: 10000 }, (err) => {
      try { if (err) log(`打开浏览器失败: ${err.message}`); } catch {}
    });
    let host = "";
    try { host = new URL(target).host; } catch {}
    log(`已打开浏览器${host ? ": " + host : ""}`);
    return { ok: true, url: target };
  } catch (e) {
    try { log(`打开浏览器异常: ${e?.message}`); } catch {}
    return { ok: false, reason: String(e?.message || e) };
  }
}

// 供 Magpie 卡片动作调用：显式打开
export function openPanelNow() {
  if (!panelState.port) return { ok: false, reason: "面板尚未启动" };
  return openBrowser(`http://127.0.0.1:${panelState.port}`);
}

// ⚠ 已按用户要求**彻底移除所有「启动/定时自动拉起面板」逻辑**（2026-12-02）：
//   自动弹窗在频繁热重载的 Magpie 宿主里会反复扰民，且曾因「删函数漏删调用点」
//   引发宿主崩溃循环（事故三）。现在打开面板只有一条显式入口：
//   Magpie 卡片按钮「打开控制面板」→ openPanelNow()。此处不再保留任何自动打开代码。

export function panelUrl() {
  return panelState.port ? `http://127.0.0.1:${panelState.port}` : null;
}

export function getPanelHtml() {
  return pageHtml();
}

// ---------- cloudflared 一键安装 ----------
// 只下载 cloudflare/cloudflared 官方 release 资产，并用 GitHub API 返回的
// sha256 digest 校验后才落盘到 ~/.cache/magpie。国内默认经 gh-proxy 加速，
// 直连成功时优先直连；两种都失败才报错。
const CF_RELEASE_API = process.env.PORTAL_HUB_CF_API ||
  "https://api.github.com/repos/cloudflare/cloudflared/releases/latest";
const CF_PROXY_PREFIX = CF_PROXY && !CF_PROXY.endsWith("/") ? CF_PROXY + "/" : CF_PROXY;

const cfInstall = {
  state: "idle", // idle | running | done | error
  phase: "",
  received: 0,
  total: 0,
  version: "",
  error: "",
  at: 0,
  isUpdate: false,
};

function cfSnapshot() {
  let percent = 0;
  if (cfInstall.total > 0) {
    percent = Math.min(100, Math.round((cfInstall.received / cfInstall.total) * 100));
  } else if (cfInstall.state === "done") {
    percent = 100;
  }
  return {
    state: cfInstall.state,
    phase: cfInstall.phase,
    received: cfInstall.received,
    total: cfInstall.total,
    percent: percent,
    version: cfInstall.version,
    error: cfInstall.error,
    at: cfInstall.at,
    isUpdate: !!cfInstall.isUpdate,
  };
}

function cfAssetName() {
  const p = process.platform;
  const a = process.arch;
  if (p === "win32" && a === "x64") return "cloudflared-windows-amd64.exe";
  if (p === "linux" && a === "x64") return "cloudflared-linux-amd64";
  if (p === "linux" && a === "arm64") return "cloudflared-linux-arm64";
  return null;
}

async function fetchJson(url, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(function () { ctrl.abort(); }, ms || 20000);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { "user-agent": "magpie-portal-hub", accept: "application/vnd.github+json" },
    });
    if (!res.ok) throw new Error("HTTP " + res.status);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchRelease() {
  try {
    return await fetchJson(CF_RELEASE_API, 15000);
  } catch (e) {
    if (!CF_PROXY_PREFIX) throw e;
    return await fetchJson(CF_PROXY_PREFIX + CF_RELEASE_API, 25000);
  }
}

// ---------- cloudflared 版本检测 ----------
const cfVersionState = { current: "", latest: "", hasUpdate: false, checkedAt: 0, error: "" };
let cfVersionBusy = false;

function parseCfVersion(s) {
  const str = String(s || "");
  const m = str.match(/version\s+v?(\d+\.\d+\.\d+)/i) || str.match(/v?(\d+\.\d+\.\d+)/);
  return m ? m[1] : "";
}

function compareSemver(a, b) {
  const pa = String(a || "").split(".").map((n) => Number(n) || 0);
  const pb = String(b || "").split(".").map((n) => Number(n) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x - y;
  }
  return 0;
}

function getCurrentCfVersion() {
  return new Promise((resolve) => {
    const bin = cfBin();
    if (!bin) return resolve("");
    try {
      execFile(bin, ["--version"], { timeout: 5000, windowsHide: true }, (err, stdout) => {
        if (err) return resolve("");
        resolve(parseCfVersion(stdout));
      });
    } catch { resolve(""); }
  });
}

// 低频检查 cloudflared 是否有新版本；失败静默降级，不影响其余功能。
export function getCfUpdateState() {
  return { ...cfVersionState };
}

export async function checkCfUpdate(force = false) {
  if (!force && cfVersionState.checkedAt && Date.now() - cfVersionState.checkedAt < 6 * 3600 * 1000) {
    return getCfUpdateState();
  }
  if (cfVersionBusy) return getCfUpdateState();
  cfVersionBusy = true;
  try {
    const current = await getCurrentCfVersion();
    if (!current) {
      cfVersionState.checkedAt = Date.now();
      cfVersionState.error = "未检测到 cloudflared";
      return getCfUpdateState();
    }
    let latest = "";
    let error = "";
    try {
      const release = await fetchRelease();
      latest = parseCfVersion(release?.tag_name || release?.name || "");
    } catch (e) {
      error = String(e?.message || e).slice(0, 200);
    }
    cfVersionState.current = current || cfVersionState.current;
    cfVersionState.latest = latest || cfVersionState.latest;
    cfVersionState.hasUpdate = !!(cfVersionState.current && cfVersionState.latest && compareSemver(cfVersionState.latest, cfVersionState.current) > 0);
    cfVersionState.checkedAt = Date.now();
    cfVersionState.error = error;
  } catch (e) {
    cfVersionState.checkedAt = Date.now();
    cfVersionState.error = String(e?.message || e).slice(0, 200);
  } finally {
    cfVersionBusy = false;
  }
  return getCfUpdateState();
}

async function downloadAsset(url, tmp) {
  const ctrl = new AbortController();
  let timer = setTimeout(function () { ctrl.abort(); }, 20000);
  let ws = null;
  try {
    const res = await fetch(url, { signal: ctrl.signal, redirect: "follow" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    if (!res.body) throw new Error("下载流为空");
    cfInstall.total = Number(res.headers.get("content-length") || 0) || cfInstall.total || 0;
    cfInstall.received = 0;
    clearTimeout(timer);
    timer = setTimeout(function () { ctrl.abort(); }, 10 * 60 * 1000);

    const hash = createHash("sha256");
    ws = createWriteStream(tmp);
    for await (const chunk of res.body) {
      const buf = Buffer.from(chunk);
      hash.update(buf);
      cfInstall.received += buf.length;
      if (!ws.write(buf)) await once(ws, "drain");
    }
    await new Promise(function (resolve, reject) {
      ws.end(function (err) { if (err) reject(err); else resolve(); });
    });
    ws = null;
    return hash.digest("hex");
  } finally {
    clearTimeout(timer);
    if (ws) { try { ws.destroy(); } catch (e) {} }
  }
}

function markCfVersionInstalled(tag) {
  const v = parseCfVersion(tag || "");
  if (v) {
    cfVersionState.current = v;
    cfVersionState.latest = v;
  }
  cfVersionState.hasUpdate = false;
  cfVersionState.checkedAt = Date.now();
  cfVersionState.error = "";
}

function isWinFileLockError(err) {
  if (process.platform !== "win32") return false;
  const code = err && err.code;
  return code === "EPERM" || code === "EBUSY" || code === "EACCES";
}

function sleepMs(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

async function renameWithRetry(from, to, attempts = 12, delayMs = 300) {
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    try {
      renameSync(from, to);
      return { ok: true };
    } catch (e) {
      lastErr = e;
      if (!isWinFileLockError(e)) break;
      await sleepMs(delayMs);
    }
  }
  return { ok: false, error: lastErr };
}

// 部署下载好的 cloudflared：
// 1. 直接原子替换（不预先删除旧文件，替换失败时仍保留原二进制）；
// 2. Windows 上运行中的 exe 会锁住目标文件（rename 报 EPERM），先停本插件临时隧道重试；
// 3. 仍被占用则交给 cfservice 检查并暂停 cloudflared 服务后替换并重启（必要时一次 UAC）。
async function deployCfDownload(tmp) {
  const direct = await renameWithRetry(tmp, CF_INSTALL_PATH, 1, 0);
  if (direct.ok) return { stoppedTemp: false };

  if (!isWinFileLockError(direct.error)) throw direct.error;

  cfInstall.phase = "停止正在运行的 cloudflared";
  let stoppedTemp = false;
  try {
    stoppedTemp = await stopTempTunnelForUpgrade();
  } catch (e) {
    try { log(`[portal-hub][cf-install] 停止临时隧道失败: ${e?.message || e}`); } catch {}
  }
  try {
    if (stoppedTemp) {
      const retry = await renameWithRetry(tmp, CF_INSTALL_PATH, 12, 300);
      if (retry.ok) return { stoppedTemp: true };
    }
    cfInstall.phase = "检查 cloudflared 服务";
    const r = await replaceCfBinaryWithService(tmp, CF_INSTALL_PATH, function (phase) {
      if (phase) cfInstall.phase = phase;
    });
    if (r.ok) return { stoppedTemp };
    const err = new Error(r.error || "cloudflared 正在运行，无法覆盖");
    if (r.replaced) err.replaced = true;
    throw err;
  } finally {
    if (stoppedTemp && !tunnelState.permanent) {
      try { startTunnel(null); } catch (e) {
        try { log(`[portal-hub][cf-install] 重启临时隧道失败: ${e?.message || e}`); } catch {}
      }
    }
  }
}

async function runCfInstall() {
  const assetName = cfAssetName();
  if (!assetName) throw new Error("当前平台暂不支持一键安装，请手动安装 cloudflared");

  cfInstall.state = "running";
  cfInstall.phase = "获取版本信息";
  cfInstall.received = 0;
  cfInstall.total = 0;
  cfInstall.version = "";
  cfInstall.error = "";

  const release = await fetchRelease();
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const asset = assets.find(function (a) { return a && a.name === assetName; });
  if (!asset || !asset.browser_download_url) throw new Error("官方发布中未找到 " + assetName);

  const want = String(asset.digest || "").replace(/^sha256:/i, "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(want)) throw new Error("官方发布未提供 SHA256 校验值，已停止安装");

  cfInstall.version = release.tag_name || "";
  cfInstall.total = Number(asset.size) || 0;
  mkdirSync(MAGPIE_CACHE, { recursive: true });
  const tmp = CF_INSTALL_PATH + ".download";
  try { rmSync(tmp, { force: true }); } catch (e) {}

  cfInstall.phase = "下载 cloudflared";
  let got;
  try {
    got = await downloadAsset(asset.browser_download_url, tmp);
  } catch (e) {
    if (!CF_PROXY_PREFIX) throw e;
    cfInstall.phase = "直连失败，改用加速站";
    cfInstall.received = 0;
    cfInstall.total = 0;
    try { rmSync(tmp, { force: true }); } catch (e2) {}
    got = await downloadAsset(CF_PROXY_PREFIX + asset.browser_download_url, tmp);
  }

  cfInstall.phase = "校验文件";
  if (got !== want) {
    try { rmSync(tmp, { force: true }); } catch (e) {}
    throw new Error("SHA256 校验失败，已删除下载文件");
  }

  cfInstall.phase = "部署";
  try {
    await deployCfDownload(tmp);
    markCfVersionInstalled(cfInstall.version);
  } catch (e) {
    if (e && e.replaced) markCfVersionInstalled(cfInstall.version);
    throw e;
  }
  try { if (process.platform !== "win32") chmodSync(CF_INSTALL_PATH, 0o755); } catch (e) {}

  cfInstall.state = "done";
  cfInstall.phase = "安装完成";
  cfInstall.at = Date.now();
}

function startCfInstall(isUpdate = false) {
  if (cfInstall.state === "running") return { ok: false, error: "正在安装" };
  cfInstall.state = "running";
  cfInstall.phase = "准备中";
  cfInstall.received = 0;
  cfInstall.total = 0;
  cfInstall.version = "";
  cfInstall.error = "";
  cfInstall.at = Date.now();
  cfInstall.isUpdate = !!isUpdate;

  runCfInstall().catch(function (e) {
    cfInstall.state = "error";
    cfInstall.phase = "安装失败";
    cfInstall.error = String((e && e.message) || e).slice(0, 300);
    cfInstall.at = Date.now();
    try { log("[portal-hub][cf-install] " + cfInstall.error); } catch (e2) {}
    try { rmSync(CF_INSTALL_PATH + ".download", { force: true }); } catch (e3) {}
  });

  return { ok: true };
}

// ---------- API 路由 ----------

async function handleApi(req, res, url) {
  const method = req.method;
  const p = url.pathname;

  // 状态总览
  if (method === "GET" && p === "/api/state") {
    const cfg = loadConfig();
    await refreshServiceStatus({ throttleMs: 1500 }).catch(() => {});
    checkCfUpdate(false).catch(() => {});
    return json(res, {
      tunnel: {
        url: tunnelState.url, alive: tunnelState.alive, permanent: tunnelState.permanent || cfg.permanentDomain,
        restarts: tunnelState.restarts, lastProbeOk: tunnelState.lastProbeOk, lastChange: tunnelState.lastChange,
        mode: cfg.tunnelMode,
      },
      service: serviceStatus(),
      awake: getAwakeStatus(),
      proxy: getProxyStatus(),
      cf: cfStatus(),
      cfUpdate: getCfUpdateState(),
      install: cfSnapshot(),
      gradio: gradioStatus(),
      lan: getLanStatus(),
      config: { permanentDomain: cfg.permanentDomain, enforceWhitelist: cfg.enforceWhitelist, tunnelMode: cfg.tunnelMode, modelAliases: cfg.modelAliases || {}, lanProxy: cfg.lanProxy === true, ipAllowlist: cfg.ipAllowlist || [], corsEnabled: cfg.corsEnabled === true, keepAwake: cfg.keepAwake === true, edgeConfig: cfg.edgeConfig, ingressRules: cfg.ingressRules || [], syncConfig: cfg.syncConfig || {} },
      keys: listKeys(),
      concurrency: getConcurrencyStatus(),
      edge: getEdgeOverview(),
      ingress: getIngressOverview({ permanentDomain: cfg.permanentDomain || tunnelState.permanent || "", proxyPort: PROXY_PORT, keys: listKeys() }),
      diagnose: runNetworkDiagnoseNow(),
      clientEdge: { scan: getClientEdgeState(), preferred: getPreferredIpsConfig(), benchmark: getLastBenchmark() },
      autostart: getAutostartStatus(),
      tunnelCli: getNamedTunnelGuide(),
      pinggy: getPinggyStatus(),
      accounts: getAccountsOverviewNow(),
      sync: getSyncStateNow(),
    });
  }

  // cloudflared 一键安装
  if (method === "GET" && p === "/api/cloudflared") {
    return json(res, Object.assign({}, cfStatus(), { install: cfSnapshot() }));
  }
  if (method === "POST" && p === "/api/cloudflared/install") {
    const body = await readJsonBody(req);
    return json(res, startCfInstall(body && body.isUpdate === true));
  }
  if (method === "GET" && p === "/api/cloudflared/install/status") {
    return json(res, cfSnapshot());
  }

  // 模型扫描
  if (method === "GET" && p === "/api/models") {
    const cfg = loadConfig();
    const models = await scanModels();
    return json(res, { models, allowed: cfg.allowedModels, enforceWhitelist: cfg.enforceWhitelist, stale: findStaleModels(cfg.allowedModels, models), aliases: cfg.modelAliases || {} });
  }

  // 保存白名单
  if (method === "POST" && p === "/api/whitelist") {
    const body = await readJsonBody(req);
    const cfg = loadConfig();
    cfg.allowedModels = Array.isArray(body.allowed) ? body.allowed : [];
    if (typeof body.enforceWhitelist === "boolean") cfg.enforceWhitelist = body.enforceWhitelist;
    saveConfig(cfg);
    return json(res, { ok: true, allowed: cfg.allowedModels, enforceWhitelist: cfg.enforceWhitelist });
  }

  // 清理白名单中的失效模型
  if (method === "POST" && p === "/api/whitelist/prune") {
    const models = await scanModels();
    const r = pruneAllowedModels(models);
    return json(res, { ok: true, removed: r.removed, allowed: r.allowed });
  }

  // 模型别名映射
  if (method === "POST" && p === "/api/model-aliases") {
    const body = await readJsonBody(req);
    if (!body || typeof body.aliases !== "object" || Array.isArray(body.aliases)) {
      return json(res, { ok: false, error: "模型别名格式无效" });
    }
    const cfg = loadConfig();
    cfg.modelAliases = body.aliases;
    saveConfig(cfg);
    return json(res, { ok: true, aliases: cfg.modelAliases });
  }

  // 永久域名配置
  if (method === "POST" && p === "/api/permanent-domain") {
    const body = await readJsonBody(req);
    const r = await applyPermanentDomain(body.domain);
    return json(res, { ok: true, ...r });
  }

  // 实验性 Gradio 临时隧道（可选）
  if (method === "POST" && p === "/api/tunnel/gradio") {
    const r = await enableGradioMode();
    return json(res, { ok: true, ...r });
  }
  if (method === "POST" && p === "/api/tunnel/auto") {
    const r = await enableAutoMode();
    return json(res, { ok: true, ...r });
  }

  // 最近请求
  if (method === "GET" && p === "/api/requests") {
    const rows = recentCalls(2000, 2 * 1024 * 1024);
    const filters = {
      key: url.searchParams.get("key") || "",
      model: url.searchParams.get("model") || "",
      status: url.searchParams.get("status") || "",
      path: url.searchParams.get("path") || "",
      hideNoise: url.searchParams.get("hideNoise") || "",
    };
    const filtered = filterCalls(rows, filters);
    const enriched = overlayRoutes(filtered.slice(0, 100));
    return json(res, {
      recent: enriched,
      matched: filtered.length,
      aggregate: summarizeCalls(rows),
    });
  }
  if (method === "GET" && p === "/api/requests/export") {
    const rows = recentCalls(5000, 5 * 1024 * 1024);
    const filters = {
      key: url.searchParams.get("key") || "",
      model: url.searchParams.get("model") || "",
      status: url.searchParams.get("status") || "",
      path: url.searchParams.get("path") || "",
      hideNoise: url.searchParams.get("hideNoise") || "",
    };
    const filtered = filterCalls(rows, filters);
    const format = (url.searchParams.get("format") || "csv").toLowerCase();
    if (format === "jsonl") {
      const body = filtered.map((r) => JSON.stringify(r)).join("\n") + (filtered.length ? "\n" : "");
      res.writeHead(200, {
        "content-type": "application/x-ndjson; charset=utf-8",
        "content-disposition": "attachment; filename=\"portal-hub-requests.jsonl\"",
      });
      res.end(body);
      return;
    }
    const body = "\uFEFF" + toCsv(filtered);
    res.writeHead(200, {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": "attachment; filename=\"portal-hub-requests.csv\"",
    });
    res.end(body);
    return;
  }
  if (method === "POST" && p === "/api/requests/clear") {
    return json(res, clearRequests());
  }

  // Key 管理
  if (method === "POST" && p === "/api/keys/create") {
    const body = await readJsonBody(req);
    return json(res, createKey(body.name));
  }
  if (method === "POST" && p === "/api/keys/regenerate") {
    const body = await readJsonBody(req);
    return json(res, regenerateKey(body.id));
  }
  if (method === "POST" && p === "/api/keys/reveal") {
    const body = await readJsonBody(req);
    return json(res, revealKey(body.id));
  }
  if (method === "POST" && p === "/api/keys/rename") {
    const body = await readJsonBody(req);
    return json(res, renameKey(body.id, body.name));
  }
  if (method === "POST" && p === "/api/keys/icon") {
    const body = await readJsonBody(req);
    return json(res, setKeyIcon(body.id, body.iconData));
  }
  if (method === "POST" && p === "/api/keys/delete") {
    const body = await readJsonBody(req);
    return json(res, deleteKey(body.id));
  }
  if (method === "POST" && p === "/api/keys/policy") {
    const body = await readJsonBody(req);
    const patch = {};
    for (const k of ["enabled", "expiresAt", "allowedModels", "allowedPaths", "allowedHosts", "allowedIps", "rpmLimit", "dailyLimit"]) {
      if (body[k] !== undefined) patch[k] = body[k];
    }
    return json(res, setKeyPolicy(body.id, patch));
  }

  // 端到端自检
  if (method === "POST" && p === "/api/self-check") {
    const body = await readJsonBody(req);
    const r = await runSelfCheck({ keyId: body.keyId || "", model: body.model || "" });
    return json(res, r);
  }

  // 分类/图标
  if (method === "POST" && p === "/api/agent/icon") {
    const body = await readJsonBody(req);
    const r = installIcon(body.iconData);
    if (!r.ok) return json(res, r);
    const s = setAgentIcon(body.agentId, r.ref);
    return json(res, { ok: s.ok, changed: s.changed, hash: r.hash, error: s.error });
  }
  if (method === "POST" && p === "/api/agent/rename") {
    const body = await readJsonBody(req);
    return json(res, renameAgent(body.agentId, body.name));
  }

  // LAN
  // 永久域名配置体检
  if (method === "GET" && p === "/api/domain-check") {
    const r = await checkDomainConfig();
    return json(res, r);
  }

  // LAN 经反代共享
  if (method === "POST" && p === "/api/lan/proxy") {
    const body = await readJsonBody(req);
    const cfg = loadConfig();
    cfg.lanProxy = body.on === true;
    saveConfig(cfg);
    if (cfg.lanProxy) startLanProxy(); else stopLanProxy();
    return json(res, { ok: true, lanProxy: cfg.lanProxy, lan: getLanStatus() });
  }

  // 访问控制：来源 IP/CIDR 白名单与 CORS
  if (method === "POST" && p === "/api/access") {
    const body = await readJsonBody(req);
    const cfg = loadConfig();
    if (body.ipAllowlist !== undefined) {
      if (!Array.isArray(body.ipAllowlist)) return json(res, { ok: false, error: "ipAllowlist 必须为数组" });
      cfg.ipAllowlist = body.ipAllowlist.map((x) => String(x || "").trim()).filter(Boolean).slice(0, 100);
    }
    if (body.corsEnabled !== undefined) cfg.corsEnabled = body.corsEnabled === true;
    saveConfig(cfg);
    return json(res, { ok: true, ipAllowlist: cfg.ipAllowlist, corsEnabled: cfg.corsEnabled });
  }

  // 配置导出（脱敏，不含明文密钥 / hash）与导入
  if (method === "GET" && p === "/api/config/export") {
    const cfg = loadConfig();
    const data = {
      format: "portal-hub-config",
      version: 1,
      exportedAt: new Date().toISOString(),
      config: {
        allowedModels: cfg.allowedModels,
        enforceWhitelist: cfg.enforceWhitelist,
        permanentDomain: cfg.permanentDomain,
        tunnelMode: cfg.tunnelMode,
        serviceAutoMaintain: cfg.serviceAutoMaintain,
        keepAwake: cfg.keepAwake === true,
        modelAliases: cfg.modelAliases || {},
        lanProxy: cfg.lanProxy === true,
        ipAllowlist: cfg.ipAllowlist || [],
        corsEnabled: cfg.corsEnabled === true,
        ingressRules: cfg.ingressRules || [],
        preferredIps: cfg.preferredIps || {},
        syncConfig: {
          enabled: cfg.syncConfig?.enabled !== false,
          mode: cfg.syncConfig?.mode === "notify" ? "notify" : "auto",
          intervalSec: cfg.syncConfig?.intervalSec || 300,
          autoRefreshPreferred: cfg.syncConfig?.autoRefreshPreferred === true,
          autofill: cfg.syncConfig?.autofill || { autoFillOnLogin: true, adoptMatching: true },
          scopes: cfg.syncConfig?.scopes || {},
        },
      },
      keys: listKeys().map((k) => ({
        name: k.name, enabled: k.enabled, expiresAt: k.expiresAt,
        allowedModels: k.allowedModels, allowedPaths: k.allowedPaths, allowedHosts: k.allowedHosts, allowedIps: k.allowedIps,
        rpmLimit: k.rpmLimit, dailyLimit: k.dailyLimit,
      })),
    };
    const body = JSON.stringify(data, null, 2);
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": "attachment; filename=\"portal-hub-config.json\"",
    });
    res.end(body);
    return;
  }
  if (method === "POST" && p === "/api/config/import") {
    const body = await readJsonBody(req);
    const src = body && body.config && typeof body.config === "object" ? body.config : body;
    if (!src || typeof src !== "object" || Array.isArray(src)) return json(res, { ok: false, error: "配置格式无效" });
    const cfg = loadConfig();
    if (Array.isArray(src.allowedModels)) cfg.allowedModels = src.allowedModels.map((x) => String(x || "").trim()).filter(Boolean).slice(0, 300);
    if (typeof src.enforceWhitelist === "boolean") cfg.enforceWhitelist = src.enforceWhitelist;
    if (typeof src.permanentDomain === "string") cfg.permanentDomain = src.permanentDomain.trim();
    if (src.tunnelMode === "auto" || src.tunnelMode === "gradio") cfg.tunnelMode = src.tunnelMode;
    if (typeof src.serviceAutoMaintain === "boolean") cfg.serviceAutoMaintain = src.serviceAutoMaintain;
    if (typeof src.keepAwake === "boolean") cfg.keepAwake = src.keepAwake;
    if (src.modelAliases && typeof src.modelAliases === "object" && !Array.isArray(src.modelAliases)) cfg.modelAliases = src.modelAliases;
    if (typeof src.lanProxy === "boolean") cfg.lanProxy = src.lanProxy;
    if (Array.isArray(src.ipAllowlist)) cfg.ipAllowlist = src.ipAllowlist.map((x) => String(x || "").trim()).filter(Boolean).slice(0, 100);
    if (typeof src.corsEnabled === "boolean") cfg.corsEnabled = src.corsEnabled;
    if (Array.isArray(src.ingressRules)) cfg.ingressRules = src.ingressRules;
    if (src.preferredIps && typeof src.preferredIps === "object") cfg.preferredIps = { ...cfg.preferredIps, ...src.preferredIps };
    if (src.syncConfig && typeof src.syncConfig === "object" && !Array.isArray(src.syncConfig)) {
      const cur = cfg.syncConfig || {};
      const sc = src.syncConfig;
      cfg.syncConfig = {
        ...cur,
        ...(typeof sc.enabled === "boolean" ? { enabled: sc.enabled } : {}),
        ...(sc.mode === "auto" || sc.mode === "notify" ? { mode: sc.mode } : {}),
        ...(Number.isFinite(Number(sc.intervalSec)) ? { intervalSec: Number(sc.intervalSec) } : {}),
        ...(typeof sc.autoRefreshPreferred === "boolean" ? { autoRefreshPreferred: sc.autoRefreshPreferred } : {}),
        ...(sc.autofill && typeof sc.autofill === "object" ? { autofill: { ...(cur.autofill || {}), ...sc.autofill } } : {}),
        ...(sc.scopes && typeof sc.scopes === "object" ? { scopes: { ...(cur.scopes || {}), ...sc.scopes } } : {}),
      };
    }
    saveConfig(cfg);
    try { ensureKeepAwake(); } catch {}
    return json(res, { ok: true, config: cfg });
  }

  if (method === "POST" && p === "/api/lan/enable") {
    const body = await readJsonBody(req);
    return json(res, setLanEnabled(!!body.on));
  }
  if (method === "POST" && p === "/api/lan/key") {
    const body = await readJsonBody(req);
    return json(res, setLanKey(body.key));
  }
  if (method === "GET" && p === "/api/lan/key-secret") {
    return json(res, { secret: getLanKeySecret() });
  }

  // 防休眠保活
  if (method === "GET" && p === "/api/awake") {
    return json(res, { ok: true, awake: getAwakeStatus() });
  }
  if (method === "POST" && p === "/api/awake") {
    const body = await readJsonBody(req);
    const st = setKeepAwake(body.on === true);
    return json(res, { ok: true, keepAwake: st.enabled, awake: st });
  }

  // 本地 cloudflared 服务管理
  if (method === "GET" && p === "/api/service") {
    const deep = url.searchParams.get("deep") === "1";
    const s = await refreshServiceStatus({ force: true, deep }).catch(() => serviceStatus());
    return json(res, s);
  }
  if (method === "POST" && p === "/api/service/start") {
    const cfg = loadConfig();
    cfg.serviceDesired = "running";
    saveConfig(cfg);
    return json(res, await controlService("start", { elevate: true }));
  }
  if (method === "POST" && p === "/api/service/stop") {
    const cfg = loadConfig();
    cfg.serviceDesired = "stopped";
    saveConfig(cfg);
    return json(res, await controlService("stop", { elevate: true }));
  }
  if (method === "POST" && p === "/api/service/restart") {
    const cfg = loadConfig();
    cfg.serviceDesired = "running";
    saveConfig(cfg);
    return json(res, await controlService("restart", { elevate: true }));
  }
  if (method === "POST" && p === "/api/service/repair") {
    const cfg = loadConfig();
    cfg.serviceDesired = "running";
    saveConfig(cfg);
    return json(res, await repairService());
  }
  if (method === "POST" && p === "/api/service/auto") {
    const body = await readJsonBody(req);
    const cfg = loadConfig();
    cfg.serviceAutoMaintain = body.on !== false;
    saveConfig(cfg);
    await refreshServiceStatus({ force: true }).catch(() => {});
    return json(res, { ok: true, serviceAutoMaintain: cfg.serviceAutoMaintain, service: serviceStatus() });
  }

  // 立即探测隧道
  if (method === "POST" && p === "/api/probe") {
    return json(res, await probeTunnelNow());
  }

  // 边缘 IP 优选（cloudflared → Cloudflare 7844）
  if (method === "GET" && p === "/api/edge") {
    return json(res, { ok: true, ...getEdgeOverview() });
  }
  if (method === "POST" && p === "/api/edge/speedtest") {
    const body = await readJsonBody(req);
    const r = await runEdgeSpeedTest({
      timeoutMs: Number(body && body.timeoutMs) || 900,
      concurrency: Number(body && body.concurrency) || 48,
      limit: Number(body && body.limit) || 20,
    });
    return json(res, r);
  }
  if (method === "POST" && p === "/api/edge/config") {
    const body = await readJsonBody(req);
    const r = await applyEdgeConfig({
      protocol: body && body.protocol,
      ipVersion: body && body.ipVersion,
      region1Ip: body && body.region1Ip,
      region2Ip: body && body.region2Ip,
    });
    return json(res, r);
  }

  // 多入口 ingress 管理（v2.2.0）
  if (method === "GET" && p === "/api/ingress") {
    const cfg = loadConfig();
    return json(res, {
      ok: true,
      ...getIngressOverview({ permanentDomain: cfg.permanentDomain || tunnelState.permanent || "", proxyPort: PROXY_PORT, keys: listKeys() }),
      extraRules: cfg.ingressRules || [],
    });
  }
  if (method === "POST" && p === "/api/ingress/apply") {
    const body = await readJsonBody(req);
    const rules = Array.isArray(body.rules) ? body.rules : (Array.isArray(body.extraRules) ? body.extraRules : []);
    const r = await applyIngressRules(rules);
    return json(res, r);
  }

  // 网络与安全诊断（v2.2.0）
  if (method === "GET" && p === "/api/diagnose") {
    return json(res, { ok: true, ...runNetworkDiagnoseNow() });
  }

  // 客户端入口优选 IP 扫描、多入口对比与优选巡检（v2.3.0）
  if (method === "GET" && p === "/api/client-edge") {
    return json(res, { ok: true, scan: getClientEdgeState(), preferred: getPreferredIpsConfig(), benchmark: getLastBenchmark() });
  }
  if (method === "POST" && p === "/api/client-edge/scan") {
    const body = await readJsonBody(req);
    const r = await runClientEdgeScanNow({
      host: body && body.host,
      deep: body && body.deep === true,
      timeoutMs: Number(body && body.timeoutMs) || 1500,
      concurrency: Number(body && body.concurrency) || 64,
      limit: Number(body && body.limit) || 20,
    });
    return json(res, r);
  }
  if (method === "POST" && p === "/api/client-edge/preferred") {
    const body = await readJsonBody(req);
    return json(res, savePreferredIpsNow({
      host: body && body.host,
      ips: Array.isArray(body && body.ips) ? body.ips : [],
      baselineMs: body && body.baselineMs,
    }));
  }
  if (method === "POST" && p === "/api/client-edge/check") {
    const body = await readJsonBody(req);
    return json(res, await checkPreferredIpsNow({ host: body && body.host }));
  }
  if (method === "POST" && p === "/api/benchmark") {
    const body = await readJsonBody(req);
    const r = await benchmarkEntriesNow({
      entries: Array.isArray(body && body.entries) ? body.entries : undefined,
      rounds: Number(body && body.rounds) || 3,
      timeoutMs: Number(body && body.timeoutMs) || 6000,
    });
    return json(res, r);
  }

  // 开机自启体检、Named Tunnel CLI 引导与 Pinggy 临时隧道（v3.0.0）
  if (method === "GET" && p === "/api/autostart") {
    const r = await checkAutostart({ proxyStatus: getProxyStatus() });
    return json(res, { ok: true, ...r });
  }
  if (method === "GET" && p === "/api/tunnel/cli-guide") {
    return json(res, { ok: true, ...getNamedTunnelGuide() });
  }
  if (method === "GET" && p === "/api/tunnel/pinggy") {
    return json(res, { ok: true, ...getPinggyStatus() });
  }
  if (method === "POST" && p === "/api/tunnel/pinggy/start") {
    const body = await readJsonBody(req);
    return json(res, await startPinggyTunnel({ targetHost: body && body.targetHost, targetPort: body && body.targetPort }));
  }
  if (method === "POST" && p === "/api/tunnel/pinggy/stop") {
    return json(res, stopPinggyTunnel());
  }

  // 账号与自动同步（v3.2.0）— 仅回环访问、同源或显式 X-Portal-Hub 头，响应不缓存
  if (p.startsWith("/api/accounts") || p.startsWith("/api/sync")) {
    const host = String(req.headers?.host || "");
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host)) {
      res.writeHead(403, { "content-type": "application/json", "cache-control": "no-store" });
      return res.end(JSON.stringify({ ok: false, error: "forbidden host" }));
    }
    if (method !== "GET" && method !== "HEAD") {
      const origin = String(req.headers?.origin || "");
      let originOk = false;
      if (origin) {
        try { originOk = new URL(origin).host.toLowerCase() === host.toLowerCase(); } catch {}
      }
      const hubHeader = String(req.headers?.["x-portal-hub"] || "");
      if (!originOk && hubHeader !== "1") {
        res.writeHead(403, { "content-type": "application/json", "cache-control": "no-store" });
        return res.end(JSON.stringify({ ok: false, error: "forbidden origin (require same-origin or X-Portal-Hub: 1)" }));
      }
    }
    if (typeof res.setHeader === "function") res.setHeader("cache-control", "no-store");
  }

  if (method === "GET" && p === "/api/accounts") {
    return json(res, { ok: true, ...getAccountsOverviewNow() });
  }
  if (method === "POST" && p === "/api/accounts/connect/credentials") {
    const body = await readJsonBody(req);
    const provider = String(body.provider || "");
    const payload = { provider, label: body.label };
    if (provider === "cloudflare") {
      if (body.token) payload.token = body.token;
    } else if (provider === "clouddns") {
      if (body.subAuthId) {
        payload.subAuthId = body.subAuthId;
        payload.subAuthPassword = body.subAuthPassword;
      } else {
        payload.authId = body.authId;
        payload.authPassword = body.authPassword;
      }
    } else if (provider === "dnspod") {
      if (body.token) payload.token = body.token;
      else if (body.authId || body.authToken) {
        payload.authId = body.authId;
        payload.authToken = body.authToken;
      }
    } else if (provider === "aliyun") {
      payload.accessKeyId = body.accessKeyId;
      payload.accessKeySecret = body.accessKeySecret;
    } else if (provider === "digitalocean") {
      payload.token = body.token;
    }
    if (body.accountId) payload.accountId = String(body.accountId);
    if (body.addNew === true) payload.addNew = true;
    const r = await connectAccountCredentialsNow(payload);
    return json(res, r);
  }
  const accReconnectMatch = p.match(/^\/api\/accounts\/([^/]+)\/reconnect$/);
  if (method === "POST" && accReconnectMatch) {
    return json(res, await reconnectAccountNow(decodeURIComponent(accReconnectMatch[1])));
  }
  const accDeleteMatch = p.match(/^\/api\/accounts\/([^/]+)$/);
  if (method === "DELETE" && accDeleteMatch) {
    const body = await readJsonBody(req);
    return json(res, await disconnectAccountNow(decodeURIComponent(accDeleteMatch[1]), {
      cleanup: body.cleanup === true,
      cleanupConfirm: body.cleanupConfirm === true,
    }));
  }
  if (method === "GET" && p === "/api/sync/state") {
    return json(res, { ok: true, ...getSyncStateNow() });
  }
  if (method === "POST" && p === "/api/sync/discover") {
    const body = await readJsonBody(req);
    return json(res, await discoverAutoFillNow(body || {}));
  }
  if (method === "POST" && p === "/api/sync/autofill") {
    const body = await readJsonBody(req);
    return json(res, await applyAutoFillNowControl({
      selection: body.selection,
      confirmations: Array.isArray(body.confirmations) ? body.confirmations : [],
      fresh: body.fresh === true,
    }));
  }
  if (method === "POST" && p === "/api/sync/preview") {
    const body = await readJsonBody(req);
    return json(res, await previewSyncPlanNow(body || {}));
  }
  if (method === "POST" && p === "/api/sync/apply") {
    const body = await readJsonBody(req);
    return json(res, await applySyncPlanNow(body.planId, Array.isArray(body.confirmations) ? body.confirmations : [], body || {}));
  }
  if (method === "POST" && p === "/api/sync/run") {
    const body = await readJsonBody(req);
    return json(res, await runSyncNow({
      confirmations: Array.isArray(body.confirmations) ? body.confirmations : [],
      force: true,
    }));
  }
  if (method === "POST" && p === "/api/sync/config") {
    const body = await readJsonBody(req);
    return json(res, saveSyncConfigNow(body || {}));
  }
  if (method === "GET" && p === "/api/sync/history") {
    return json(res, { ok: true, history: getSyncHistoryNow(50) });
  }
  if (method === "POST" && p === "/api/sync/resource") {
    const body = await readJsonBody(req);
    return json(res, await syncResourceNow(body || {}));
  }
  if (method === "POST" && p === "/api/sync/rollback") {
    const body = await readJsonBody(req);
    const runId = String(body?.runId || "").trim();
    if (!/^run_[A-Za-z0-9_-]{4,80}$/.test(runId)) return json(res, { ok: false, error: "runId 无效" });
    return json(res, await rollbackSyncRunNow(runId));
  }
  if (method === "GET" && p === "/api/sync/notifications") {
    return json(res, { ok: true, ...getSyncNotificationsNow(50) });
  }
  if (method === "POST" && p === "/api/sync/notifications/read") {
    const body = await readJsonBody(req);
    return json(res, { ok: true, ...markSyncNotificationsReadNow({ all: body?.all === true, id: body?.id }) });
  }
  if (method === "GET" && p === "/api/sync/topology") {
    const doc = getSyncTopologyNow();
    return json(res, { ok: true, markdown: doc.markdown, filename: doc.filename, generatedAt: doc.generatedAt });
  }

  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
}

function json(res, obj) {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => { try { resolve(JSON.parse(body || "{}")); } catch { resolve({}); } });
    req.on("error", () => resolve({}));
  });
}

// ---------- 页面 ----------

function pageHtml() {
  return `<!doctype html>
<html lang="zh-CN" data-theme="light"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<link rel="icon" type="image/png" href="/icon.png">
<title>鹊枢</title>
<script>
(function(){try{var s=localStorage.getItem("ph-theme");var d=s?s==="dark":window.matchMedia("(prefers-color-scheme: dark)").matches;document.documentElement.setAttribute("data-theme",d?"dark":"light");}catch(e){}})();
</script>
<style>

/* ==========================================================================
   鹊枢 · Portal Hub 本地控制面板 — 小米 HyperOS 设计语言
   Xiaomi Orange / MiSans / 连续圆角 / 4px 栅格 / 浅色与深色双主题
   ========================================================================== */
[hidden] { display: none !important; }
*, *::before, *::after { box-sizing: border-box; }

:root {
  --font: "MiSans", "MiSans VF", "Xiaomi Sans", "HarmonyOS Sans SC", "PingFang SC", "Microsoft YaHei UI", "Segoe UI", system-ui, -apple-system, sans-serif;
  --mono: "JetBrains Mono", "SFMono-Regular", "Cascadia Mono", Consolas, ui-monospace, monospace;

  --orange: #ff6900;
  --orange-text: #bf4400;
  --orange-hi: #ff8a2a;
  --orange-deep: #f05c00;
  --orange-soft: rgba(255, 105, 0, 0.10);
  --orange-soft-2: rgba(255, 105, 0, 0.17);
  --orange-glow: rgba(255, 105, 0, 0.24);

  --bg: #f4f4f6;
  --card: #ffffff;
  --fill: rgba(24, 24, 28, 0.045);
  --fill-2: rgba(24, 24, 28, 0.075);
  --fill-3: rgba(24, 24, 28, 0.11);
  --fg: #17171a;
  --fg-2: #53535d;
  --muted: #6f6f7a;
  --line: rgba(24, 24, 28, 0.07);
  --line-2: rgba(24, 24, 28, 0.13);

  --green: #0d7d3c;
  --green-soft: rgba(18, 161, 80, 0.10);
  --blue: #0868d6;
  --blue-soft: rgba(11, 125, 255, 0.10);
  --warn: #b45309;
  --warn-soft: rgba(217, 119, 6, 0.11);
  --red: #cf3036;
  --red-soft: rgba(229, 72, 77, 0.10);
  --purple: #5c46e0;
  --purple-soft: rgba(111, 87, 255, 0.10);

  --r-xl: 28px;
  --r-lg: 20px;
  --r-md: 16px;
  --r-sm: 12px;
  --r-pill: 999px;

  --shadow-card: 0 12px 32px rgba(27, 22, 16, 0.055), 0 1px 2px rgba(27, 22, 16, 0.04);
  --shadow-soft: 0 6px 18px rgba(27, 22, 16, 0.055);
  --shadow-float: 0 22px 60px rgba(24, 20, 16, 0.16);
  --ease: cubic-bezier(0.22, 0.8, 0.28, 1);
  color-scheme: light;
}

html[data-theme="dark"] {
  --orange: #ff7a1a;
  --orange-text: #ff7a1a;
  --orange-hi: #ff9340;
  --orange-deep: #ff6900;
  --orange-soft: rgba(255, 122, 26, 0.14);
  --orange-soft-2: rgba(255, 122, 26, 0.22);
  --orange-glow: rgba(255, 105, 0, 0.26);

  --bg: #0f0f11;
  --card: #1b1b1f;
  --fill: rgba(255, 255, 255, 0.055);
  --fill-2: rgba(255, 255, 255, 0.085);
  --fill-3: rgba(255, 255, 255, 0.13);
  --fg: #f5f5f7;
  --fg-2: #c4c4cc;
  --muted: #8f8f99;
  --line: rgba(255, 255, 255, 0.075);
  --line-2: rgba(255, 255, 255, 0.14);

  --green: #3ddc84;
  --green-soft: rgba(61, 220, 132, 0.13);
  --blue: #4da3ff;
  --blue-soft: rgba(77, 163, 255, 0.14);
  --warn: #ffb020;
  --warn-soft: rgba(255, 176, 32, 0.14);
  --red: #ff6b6b;
  --red-soft: rgba(255, 107, 107, 0.14);
  --purple: #a391ff;
  --purple-soft: rgba(163, 145, 255, 0.14);

  --shadow-card: 0 16px 40px rgba(0, 0, 0, 0.36), inset 0 1px 0 rgba(255, 255, 255, 0.04);
  --shadow-soft: 0 8px 22px rgba(0, 0, 0, 0.28);
  --shadow-float: 0 26px 70px rgba(0, 0, 0, 0.55);
  color-scheme: dark;
}

html, body { min-height: 100%; }

body {
  margin: 0;
  background: var(--bg);
  color: var(--fg);
  font-family: var(--font);
  font-size: 14px;
  line-height: 1.55;
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
  overflow-x: hidden;
  transition: background 260ms var(--ease), color 260ms var(--ease);
}

body::before, body::after {
  content: "";
  position: fixed;
  z-index: -1;
  border-radius: 50%;
  filter: blur(110px);
  pointer-events: none;
  opacity: 0.85;
}
body::before {
  width: 560px; height: 560px; top: -240px; left: -160px;
  background: radial-gradient(circle, rgba(255, 138, 42, 0.20), transparent 68%);
}
body::after {
  width: 600px; height: 600px; top: 40px; right: -220px;
  background: radial-gradient(circle, rgba(11, 125, 255, 0.10), transparent 68%);
}
html[data-theme="dark"] body::before { background: radial-gradient(circle, rgba(255, 122, 26, 0.17), transparent 68%); }
html[data-theme="dark"] body::after { background: radial-gradient(circle, rgba(77, 163, 255, 0.10), transparent 68%); }

h1, h2, h3, h4, p { margin: 0; }
a { color: var(--orange-text); text-decoration: none; }
button { font-family: inherit; }
::selection { background: var(--orange-soft-2); }
:focus-visible { outline: 2px solid var(--orange); outline-offset: 2px; border-radius: 10px; }

.icon { width: 16px; height: 16px; flex: none; stroke: currentColor; fill: none; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
.icon.sm { width: 14px; height: 14px; }
.icon.lg { width: 19px; height: 19px; }
.mono { font-family: var(--mono); font-variant-numeric: tabular-nums; }
.muted { color: var(--muted); }
.hint { font-size: 12px; line-height: 1.6; color: var(--muted); }
.grow { flex: 1; min-width: 0; }
.spacer { flex: 1; }
.theme-icon-sun { display: none; }
html[data-theme="dark"] .theme-icon-sun { display: block; }
html[data-theme="dark"] .theme-icon-moon { display: none; }

/* ---------- 布局 ---------- */
.wrap { max-width: 1120px; margin: 0 auto; padding: 0 24px 36px; }
.brand-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; padding: 22px 0 18px; }
.brand { display: flex; align-items: center; gap: 13px; min-width: 0; }
.logo { width: 48px; height: 48px; border-radius: 16px; flex: none; object-fit: contain; background: var(--card); border: 1px solid var(--line); padding: 5px; box-shadow: var(--shadow-soft); }
.brand h1 { margin: 0; font-size: 24px; line-height: 1.15; font-weight: 760; letter-spacing: -0.025em; }
.brand .sub { margin-top: 3px; font-size: 12.5px; color: var(--muted); }
.top-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }

/* ---------- 按钮 ---------- */
.btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 7px;
  height: 40px; padding: 0 16px; border-radius: 999px; border: 1px solid transparent;
  background: var(--fill); color: var(--fg);
  font: inherit; font-size: 13px; font-weight: 600; line-height: 1.2; white-space: nowrap; text-decoration: none;
  cursor: pointer;
  transition: transform 160ms var(--ease), background 160ms ease, box-shadow 160ms ease, border-color 160ms ease, color 160ms ease, opacity 160ms ease;
}
.btn:hover:not(:disabled) { background: var(--fill-2); }
.btn:active:not(:disabled) { transform: scale(0.97); }
.btn.primary {
  background: linear-gradient(180deg, var(--orange-hi), var(--orange));
  color: #fff;
  box-shadow: 0 8px 20px var(--orange-glow), inset 0 1px 0 rgba(255, 255, 255, 0.26);
}
.btn.primary:hover:not(:disabled) { background: linear-gradient(180deg, #ff963d, #ff720e); }
.btn.tonal { background: var(--orange-soft); color: var(--orange-text); }
.btn.tonal:hover:not(:disabled) { background: var(--orange-soft-2); }
.btn.outline { background: var(--card); border-color: var(--line-2); color: var(--fg); }
.btn.outline:hover:not(:disabled) { background: var(--fill); }
.btn.ghost { background: transparent; color: var(--fg-2); }
.btn.ghost:hover:not(:disabled) { background: var(--fill); color: var(--fg); }
.btn.danger { background: var(--red-soft); color: var(--red); }
.btn.danger:hover:not(:disabled) { background: color-mix(in srgb, var(--red) 18%, transparent); }
.btn.sm { height: 34px; padding: 0 13px; font-size: 12.5px; gap: 6px; }
.btn.xs { height: 30px; padding: 0 10px; font-size: 12px; gap: 5px; }
.btn.act { height: 32px; padding: 0 11px; font-size: 12.5px; gap: 5px; }
.btn.icon { width: 40px; padding: 0; border-radius: 50%; }
.btn.icon.sm { width: 34px; height: 34px; }
.btn.icon.xs { width: 30px; height: 30px; }
.btn:disabled { opacity: 0.42; cursor: not-allowed; box-shadow: none; }
.btn.copied { color: var(--green); }

/* ---------- 状态胶囊 / 标签 ---------- */
.pill, .badge {
  display: inline-flex; align-items: center; gap: 6px;
  height: 26px; padding: 0 10px; border-radius: 999px;
  background: var(--fill); color: var(--fg-2);
  font-size: 12px; font-weight: 600; white-space: nowrap;
}
.pill.sm, .badge.sm { height: 22px; padding: 0 8px; font-size: 12px; gap: 5px; }
.pill.ok, .badge.ok { background: var(--green-soft); color: var(--green); }
.pill.warn, .badge.warn { background: var(--orange-soft); color: var(--orange-text); }
.pill.danger, .badge.danger { background: var(--red-soft); color: var(--red); }
.pill.blue, .badge.blue { background: var(--blue-soft); color: var(--blue); }
.pill.purple, .badge.purple { background: var(--purple-soft); color: var(--purple); }
.pill.accent, .badge.accent { background: var(--orange-soft); color: var(--orange-text); }

.tag { display: inline-flex; align-items: center; gap: 5px; height: 24px; padding: 0 9px; border-radius: 8px; background: var(--fill); color: var(--fg-2); font-size: 12px; font-weight: 600; white-space: nowrap; }
.tag.accent { background: var(--orange-soft); color: var(--orange-text); }
.tag.ok { background: var(--green-soft); color: var(--green); }
.tag.warn { background: var(--orange-soft); color: var(--orange-text); }
.tag.danger { background: var(--red-soft); color: var(--red); }
.card-title .tag { border-radius: 999px; height: 24px; padding: 0 10px; }

.dot { width: 7px; height: 7px; border-radius: 50%; background: var(--muted); flex: none; display: inline-block; }
.dot.ok { background: var(--green); }
.dot.warn { background: var(--orange); }
.dot.bad { background: var(--red); }
.pill .dot, .badge .dot, .tag .dot { background: currentColor; }
.dot.pulse { box-shadow: 0 0 0 4px color-mix(in srgb, currentColor 16%, transparent); animation: pulse 2s infinite; }
@keyframes pulse {
  0%, 100% { box-shadow: 0 0 0 3px color-mix(in srgb, currentColor 18%, transparent); }
  50% { box-shadow: 0 0 0 6px color-mix(in srgb, currentColor 5%, transparent); }
}

/* ---------- 开关（原生 checkbox · 小米胶囊开关） ---------- */
.switch { position: relative; display: inline-flex; align-items: center; width: 48px; height: 28px; flex: none; cursor: pointer; }
.switch input { position: absolute; opacity: 0; width: 1px; height: 1px; margin: 0; pointer-events: none; }
.switch .track { position: relative; display: block; width: 48px; height: 28px; border-radius: 999px; background: var(--fill-3); transition: background 200ms var(--ease); }
.switch .thumb { position: absolute; top: 3px; left: 3px; width: 22px; height: 22px; border-radius: 50%; background: #ffffff; box-shadow: 0 2px 6px rgba(0, 0, 0, 0.24); transition: transform 200ms var(--ease); }
.switch input:checked + .track { background: var(--orange); }
.switch input:checked + .track .thumb { transform: translateX(20px); }
.switch input:focus-visible + .track { outline: 2px solid var(--orange); outline-offset: 2px; }
.switch input:disabled + .track { opacity: 0.45; cursor: not-allowed; }
.switch-inline { position: relative; display: inline-flex; align-items: center; gap: 8px; font-size: 12.5px; font-weight: 600; color: var(--fg-2); cursor: pointer; }
.switch-inline input { position: absolute; opacity: 0; width: 1px; height: 1px; margin: 0; pointer-events: none; }
.switch-inline .track { position: relative; display: block; width: 48px; height: 28px; border-radius: 999px; background: var(--fill-3); transition: background 200ms var(--ease); flex: none; }
.switch-inline .thumb { position: absolute; top: 3px; left: 3px; width: 22px; height: 22px; border-radius: 50%; background: #ffffff; box-shadow: 0 2px 6px rgba(0, 0, 0, 0.24); transition: transform 200ms var(--ease); }
.switch-inline input:checked + .track { background: var(--orange); }
.switch-inline input:checked + .track .thumb { transform: translateX(20px); }
.switch-inline input:focus-visible + .track { outline: 2px solid var(--orange); outline-offset: 2px; }

/* ---------- 输入框 ---------- */
.input {
  width: 100%; min-width: 0; height: 44px; padding: 0 14px;
  border-radius: 14px; border: 1.5px solid transparent;
  background: var(--fill); color: var(--fg);
  font: inherit; font-size: 13.5px;
  transition: border-color 160ms ease, box-shadow 160ms ease, background 160ms ease;
}
.input::placeholder { color: var(--muted); }
.input:hover { background: var(--fill-2); }
.input:focus { outline: none; border-color: var(--orange); box-shadow: 0 0 0 4px var(--orange-soft); background: var(--card); }
textarea.input { height: auto; padding: 12px 14px; line-height: 1.6; resize: vertical; }
textarea.input.mono { font-family: var(--mono); font-size: 12.5px; }
select.input {
  appearance: none; cursor: pointer; padding-right: 36px;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='%236f6f7a' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E");
  background-repeat: no-repeat; background-position: right 13px center;
}
.input[readonly] { background: var(--fill); border-color: transparent; color: var(--fg-2); cursor: default; }
.input.sm { height: 36px; border-radius: 12px; font-size: 12.5px; padding: 0 12px; }
select.input.sm { padding-right: 32px; background-position: right 11px center; }
.input-affix { position: relative; display: flex; align-items: center; min-width: 0; }
.input-affix > .icon { position: absolute; left: 14px; color: var(--muted); pointer-events: none; }
.input-affix > .input { padding-left: 40px; }
input[type="file"].input { padding: 7px 10px; height: auto; font-size: 12.5px; }
input[type="checkbox"] { accent-color: var(--orange); }
input[type="time"].input { padding-right: 10px; }

.field { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.field-label { display: flex; align-items: center; gap: 6px; font-size: 12.5px; font-weight: 600; color: var(--fg-2); }
.row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.row.tight { gap: 6px; }
.grid-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
.grid-3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }

/* ---------- 提示横幅 ---------- */
.notice {
  display: flex; align-items: center; justify-content: space-between; gap: 14px; flex-wrap: wrap;
  padding: 14px 16px 14px 18px; margin-bottom: 16px; border-radius: 22px;
  background: linear-gradient(120deg, rgba(255, 154, 48, 0.17), rgba(255, 105, 0, 0.06) 52%, var(--card) 100%);
  border: 1px solid color-mix(in srgb, var(--orange) 28%, var(--line));
  box-shadow: var(--shadow-soft);
}
.notice-main { display: flex; align-items: center; gap: 12px; min-width: 0; flex: 1; }
.notice-icon { width: 40px; height: 40px; border-radius: 14px; display: grid; place-items: center; flex: none; background: var(--orange-soft-2); color: var(--orange-text); }
.notice-text { min-width: 0; }
.notice-text strong { display: block; font-size: 14px; font-weight: 700; letter-spacing: -0.01em; }
.notice-text p { margin-top: 2px; font-size: 12.5px; line-height: 1.5; color: var(--fg-2); }
.notice-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }

/* ---------- Hero 总览卡 ---------- */
.hero {
  position: relative; overflow: hidden; margin-bottom: 16px;
  padding: 26px 28px; border-radius: 30px; border: 1px solid var(--line);
  background:
    radial-gradient(620px 300px at -6% -20%, var(--orange-soft), transparent 68%),
    radial-gradient(420px 240px at 106% 116%, var(--blue-soft), transparent 70%),
    var(--card);
  box-shadow: var(--shadow-card);
  display: grid; grid-template-columns: minmax(0, 1fr) 190px; gap: 24px; align-items: center;
}
.hero::after {
  content: ""; position: absolute; right: -92px; top: -124px; width: 290px; height: 290px;
  border-radius: 50%; border: 42px solid rgba(255, 105, 0, 0.07); pointer-events: none;
}
.hero-left { position: relative; z-index: 1; min-width: 0; }
.hero-badges { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; }
.hero h2 { margin: 0 0 8px; font-size: 28px; line-height: 1.22; font-weight: 780; letter-spacing: -0.03em; }
.hero h2 .accent-text { color: var(--orange-text); }
.hero-meta { display: flex; align-items: center; gap: 6px 14px; flex-wrap: wrap; color: var(--fg-2); font-size: 12.5px; font-variant-numeric: tabular-nums; }
.hero-urls { margin-top: 16px; display: flex; flex-direction: column; gap: 10px; }
.endpoint-block { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.endpoint-label { display: flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 600; color: var(--muted); }
.endpoint-line { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.endpoint {
  flex: 1 1 220px; min-width: 0; min-height: 44px; padding: 0 13px;
  display: flex; align-items: center; gap: 8px;
  border-radius: 14px; background: var(--fill); border: 1px solid var(--line);
}
.endpoint > .icon { color: var(--muted); flex: none; }
.endpoint-url { flex: 1; min-width: 0; font-family: var(--mono); font-size: 13px; color: var(--fg); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.endpoint-tag { flex: none; display: inline-flex; align-items: center; height: 22px; padding: 0 7px; border-radius: 7px; background: var(--green-soft); color: var(--green); font-family: var(--font); font-size: 12px; font-weight: 650; white-space: nowrap; }

.qr-card {
  position: relative; z-index: 1; display: flex; flex-direction: column; align-items: center; gap: 10px;
  padding: 14px; border-radius: 24px; border: 1px solid var(--line);
  background: color-mix(in srgb, var(--card) 72%, transparent);
  box-shadow: var(--shadow-soft);
}
.qr-box { width: 148px; height: 148px; padding: 10px; border-radius: 18px; background: #ffffff; border: 1px solid rgba(0, 0, 0, 0.05); display: grid; place-items: center; overflow: hidden; }
.qr-box svg { width: 100% !important; height: 100% !important; display: block; }
.qr-caption { font-size: 12px; color: var(--fg-2); font-weight: 600; text-align: center; line-height: 1.4; }
.qr-caption small { display: block; font-size: 12px; font-weight: 500; color: var(--muted); }

/* ---------- 悬浮胶囊页签 ---------- */
.tabs-wrap { position: sticky; top: 10px; z-index: 30; margin-bottom: 16px; display: flex; align-items: center; gap: 10px; }
.tabs {
  display: flex; align-items: center; gap: 3px; padding: 5px; max-width: 100%;
  border-radius: 999px; background: color-mix(in srgb, var(--card) 84%, transparent); border: 1px solid var(--line);
  box-shadow: var(--shadow-soft); backdrop-filter: blur(18px);
  overflow-x: auto; scrollbar-width: none;
}
.tabs::-webkit-scrollbar { display: none; }
.tab {
  flex: none; display: inline-flex; align-items: center; gap: 6px;
  height: 38px; padding: 0 14px; border: 0; border-radius: 999px;
  background: transparent; color: var(--muted);
  font: inherit; font-size: 13px; font-weight: 620; white-space: nowrap; cursor: pointer;
  transition: background 180ms ease, color 180ms ease, box-shadow 180ms ease;
}
.tab:hover { color: var(--fg); }
.tab.on { background: var(--card); color: var(--orange-text); box-shadow: 0 3px 10px rgba(20, 20, 24, 0.10), inset 0 0 0 1px var(--line); }
html[data-theme="dark"] .tab.on { background: #2b2b31; box-shadow: 0 3px 10px rgba(0, 0, 0, 0.32), inset 0 0 0 1px rgba(255, 255, 255, 0.06); }
.tab .icon { width: 15px; height: 15px; }
.tab .count { display: inline-flex; align-items: center; justify-content: center; min-width: 20px; height: 20px; padding: 0 6px; border-radius: 999px; background: var(--fill); color: var(--fg-2); font-size: 12px; font-weight: 650; font-variant-numeric: tabular-nums; }
.tab.on .count { background: var(--orange-soft); color: var(--orange-text); }

/* ---------- 卡片 ---------- */
.card {
  background: var(--card); border: 1px solid var(--line); border-radius: var(--r-xl);
  padding: 24px; box-shadow: var(--shadow-card); margin-bottom: 16px; min-width: 0;
}
.panel > .card { margin-bottom: 16px; }
.panel { animation: rise 260ms var(--ease); }
@keyframes rise { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: none; } }
.card-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 16px; }
.card-head.compact { margin-bottom: 12px; }
.card-title-wrap { display: flex; align-items: center; gap: 12px; min-width: 0; }
.card-icon { width: 38px; height: 38px; border-radius: 13px; display: grid; place-items: center; flex: none; background: var(--orange-soft); color: var(--orange-text); }
.card-icon.green { background: var(--green-soft); color: var(--green); }
.card-icon.blue { background: var(--blue-soft); color: var(--blue); }
.card-icon.purple { background: var(--purple-soft); color: var(--purple); }
.card-icon.red { background: var(--red-soft); color: var(--red); }
.card-title { margin: 0; font-size: 17px; line-height: 1.3; font-weight: 720; letter-spacing: -0.015em; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.card-sub { margin-top: 2px; font-size: 12.5px; color: var(--muted); line-height: 1.5; }
.card-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.subpanel { background: var(--fill); border: 1px solid var(--line); border-radius: var(--r-lg); padding: 16px; min-width: 0; }
.subpanel-title { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; margin-bottom: 10px; font-size: 13px; font-weight: 680; color: var(--fg); }
.subpanel-title .muted { font-weight: 500; font-size: 12px; }
.bento-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; margin-bottom: 16px; }
.bento-2 > .card, .bento-2 > section { margin-bottom: 0; }
.bento-2.wide-left { grid-template-columns: minmax(0, 1.12fr) minmax(0, 0.88fr); }

/* ---------- 快捷状态磁贴 ---------- */
.tiles { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; margin-bottom: 16px; }
.tile {
  display: flex; flex-direction: column; gap: 12px; padding: 16px; min-width: 0;
  border-radius: 22px; border: 1px solid var(--line); background: var(--card);
  box-shadow: var(--shadow-soft); color: var(--fg); text-align: left; cursor: pointer; font: inherit;
  transition: transform 160ms var(--ease), box-shadow 160ms ease, border-color 160ms ease;
}
.tile:hover { transform: translateY(-2px); box-shadow: var(--shadow-card); border-color: color-mix(in srgb, var(--orange) 25%, var(--line)); }
.tile:active { transform: scale(0.985); }
.tile-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.orb { width: 40px; height: 40px; border-radius: 14px; display: grid; place-items: center; flex: none; }
.orb.sm { width: 34px; height: 34px; border-radius: 12px; }
.orb.orange { background: var(--orange-soft); color: var(--orange-text); }
.orb.green { background: var(--green-soft); color: var(--green); }
.orb.blue { background: var(--blue-soft); color: var(--blue); }
.orb.purple { background: var(--purple-soft); color: var(--purple); }
.orb.red { background: var(--red-soft); color: var(--red); }
.tile-title { font-size: 15px; font-weight: 700; letter-spacing: -0.01em; line-height: 1.3; }
.tile-sub { margin-top: 3px; font-size: 12px; color: var(--muted); line-height: 1.5; word-break: break-word; }

/* ---------- 开关行 / 设置项 ---------- */
.sw-list { display: flex; flex-direction: column; }
.sw-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; padding: 14px 0; border-top: 1px solid var(--line); }
.sw-row:first-child { border-top: 0; padding-top: 0; }
.sw-row:last-child { padding-bottom: 0; }
.sw-row-info { min-width: 0; flex: 1; }
.sw-row-info b { display: block; font-size: 13.5px; font-weight: 650; color: var(--fg); line-height: 1.4; }
.sw-row-info .desc { display: block; margin-top: 3px; font-size: 12px; color: var(--muted); line-height: 1.55; }
.sw-row-info .inline-status { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: 6px; font-size: 12px; color: var(--muted); }

/* ---------- 服务操作磁贴 ---------- */
.action-tiles { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; margin-top: 12px; }
.action-tile {
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px;
  padding: 12px 8px; border-radius: 16px; border: 1px solid transparent; background: var(--fill);
  color: var(--fg); font: inherit; font-size: 12.5px; font-weight: 600; cursor: pointer;
  transition: background 160ms ease, transform 160ms var(--ease), border-color 160ms ease;
}
.action-tile:hover:not(:disabled) { background: var(--fill-2); transform: translateY(-1px); }
.action-tile:active:not(:disabled) { transform: scale(0.97); }
.action-tile .icon { width: 19px; height: 19px; color: var(--orange-text); }
.action-tile.danger .icon { color: var(--red); }
.action-tile.primary { background: var(--orange-soft); color: var(--orange-text); }
.action-tile.primary .icon { color: var(--orange-text); }
.action-tile:disabled { opacity: 0.4; cursor: not-allowed; }

/* ---------- 信息行 / 键值 ---------- */
.kv-list { display: flex; flex-direction: column; }
.kv-row { display: flex; align-items: baseline; justify-content: space-between; gap: 14px; padding: 9px 0; border-top: 1px solid var(--line); font-size: 12.5px; }
.kv-row:first-child { border-top: 0; padding-top: 0; }
.kv-row:last-child { padding-bottom: 0; }
.kv-row span { color: var(--muted); flex: none; }
.kv-row b { font-weight: 620; color: var(--fg); text-align: right; word-break: break-all; }

/* ---------- 快捷入口 ---------- */
.shortcut-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
.shortcut {
  display: flex; align-items: center; gap: 11px; padding: 13px 14px; min-width: 0;
  border-radius: 18px; border: 1px solid var(--line); background: var(--fill);
  color: var(--fg); text-align: left; cursor: pointer; font: inherit;
  transition: background 160ms ease, border-color 160ms ease, transform 160ms var(--ease);
}
.shortcut:hover { background: var(--card); border-color: color-mix(in srgb, var(--orange) 28%, var(--line)); transform: translateY(-1px); }
.shortcut:active { transform: scale(0.985); }
.shortcut-main { flex: 1; min-width: 0; }
.shortcut-main b { display: block; font-size: 13px; font-weight: 650; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.shortcut-main span { display: block; margin-top: 2px; font-size: 12px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.shortcut > .icon { color: var(--muted); }

/* ---------- 账号与自动同步 ---------- */
.account-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.account-grid > .hint { grid-column: 1 / -1; }
.account-card { display: flex; flex-direction: column; gap: 10px; padding: 16px; border-radius: 20px; background: var(--fill); border: 1px solid var(--line); min-width: 0; }
.account-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.account-id { display: flex; align-items: center; gap: 11px; min-width: 0; }
.account-id > div { min-width: 0; }
.account-id b { display: block; font-size: 14px; font-weight: 690; line-height: 1.35; word-break: break-word; }
.account-id span { display: block; margin-top: 2px; font-size: 12px; color: var(--muted); }
.account-line { font-size: 12.5px; color: var(--fg-2); line-height: 1.55; word-break: break-all; }
.account-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: auto; padding-top: 2px; }

.provider-seg { display: flex; flex-wrap: wrap; gap: 4px; padding: 5px; border-radius: 18px; background: var(--fill); border: 1px solid var(--line); margin-bottom: 14px; }
.provider-seg button { height: 34px; padding: 0 13px; border: 0; border-radius: 12px; background: transparent; color: var(--fg-2); font: inherit; font-size: 12.5px; font-weight: 620; cursor: pointer; transition: background 160ms ease, color 160ms ease, box-shadow 160ms ease; }
.provider-seg button:hover { color: var(--fg); }
.provider-seg button.on { background: var(--card); color: var(--orange-text); box-shadow: 0 2px 8px rgba(20, 20, 24, 0.08), inset 0 0 0 1px var(--line); }
html[data-theme="dark"] .provider-seg button.on { background: #2d2d33; }
.prov-form { display: flex; flex-direction: column; gap: 10px; }
.cap-row { display: flex; flex-wrap: wrap; gap: 6px; }
.note-strip { display: flex; align-items: flex-start; gap: 10px; padding: 12px 14px; border-radius: 16px; background: var(--fill); border: 1px solid var(--line); font-size: 12.5px; color: var(--fg-2); line-height: 1.6; }
.note-strip .icon { color: var(--orange-text); margin-top: 2px; }

/* 动态同步盒（自动填充 / 托管资源 / 通知 / 同步历史） */
.as-box > h4 { margin: 0 0 12px; display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; font-size: 16px; font-weight: 720; letter-spacing: -0.01em; }
.as-box .as-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding: 12px 14px; border-radius: 16px; background: var(--fill); border: 1px solid var(--line); font-size: 12.5px; }
.as-box .as-row + .as-row { margin-top: 8px; }
.as-box .as-row > div:first-child { flex: 1; min-width: 220px; }
.as-box .as-row > span { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.as-box .as-row b { font-size: 13px; font-weight: 650; }
.as-box .as-row .mono { display: block; margin-top: 3px; font-family: var(--mono); font-size: 12px; color: var(--muted); line-height: 1.55; word-break: break-all; }
.as-box .as-row > span.mono { display: inline-flex; margin-top: 0; }
.as-box .as-row .acts { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.as-box .as-row .btn.act { height: 30px; padding: 0 10px; font-size: 12px; background: var(--card); border-color: var(--line-2); color: var(--fg); }
.as-box .as-row .btn.act.primary { background: linear-gradient(180deg, var(--orange-hi), var(--orange)); border-color: transparent; color: #fff; }
.as-box .as-row .btn.act.ghost { background: transparent; border-color: transparent; color: var(--fg-2); }
.as-pill { display: inline-flex; align-items: center; height: 22px; padding: 0 8px; border-radius: 999px; background: var(--fill); color: var(--fg-2); font-size: 12px; font-weight: 600; white-space: nowrap; }
.as-pill.ok { background: var(--green-soft); color: var(--green); }
.as-pill.warn { background: var(--orange-soft); color: var(--orange-text); }
.as-pill.danger { background: var(--red-soft); color: var(--red); }
.as-box-title { display: inline-flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.as-box-title .icon { width: 18px; height: 18px; color: var(--orange-text); }
.as-empty { padding: 14px; border-radius: 16px; background: var(--fill); border: 1px dashed var(--line-2); color: var(--muted); font-size: 12.5px; line-height: 1.6; text-align: center; }
.as-box .as-row.unread { border-color: color-mix(in srgb, var(--orange) 32%, var(--line)); }

/* 同步规则 */
.rule-group { padding: 14px 0; border-top: 1px solid var(--line); }
.rule-group:first-child { border-top: 0; padding-top: 0; }
.rule-group:last-child { padding-bottom: 0; }
.rule-title { margin-bottom: 10px; font-size: 13px; font-weight: 680; color: var(--fg); }
.check-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.check-tile { display: flex; align-items: flex-start; gap: 9px; padding: 11px 12px; border-radius: 14px; background: var(--fill); border: 1px solid var(--line); cursor: pointer; transition: border-color 150ms ease, background 150ms ease; }
.check-tile:hover { border-color: var(--line-2); }
.check-tile input { width: 16px; height: 16px; margin: 2px 0 0; flex: none; accent-color: var(--orange); }
.check-tile b { display: block; font-size: 12.5px; font-weight: 650; }
.check-tile span { display: block; margin-top: 1px; font-size: 12px; color: var(--muted); line-height: 1.45; }
.check-line { display: inline-flex; align-items: center; gap: 8px; font-size: 12.5px; color: var(--fg-2); cursor: pointer; }
.check-line > input[type="checkbox"] { width: 16px; height: 16px; margin: 0; accent-color: var(--orange); flex: none; }

/* ---------- 折叠详情 ---------- */
.fold { margin-top: 14px; padding: 13px 15px; border-radius: 16px; background: var(--fill); border: 1px solid var(--line); }
.fold > summary { list-style: none; display: flex; align-items: center; justify-content: space-between; gap: 10px; cursor: pointer; font-size: 13px; font-weight: 650; color: var(--fg); }
.fold > summary::-webkit-details-marker { display: none; }
.fold > summary .icon { color: var(--muted); transition: transform 180ms var(--ease); }
.fold[open] > summary .icon { transform: rotate(90deg); }
.fold-body { margin-top: 12px; display: flex; flex-direction: column; gap: 10px; }

/* ---------- 固定密钥 ---------- */
.key-list { display: flex; flex-direction: column; gap: 10px; }
.key-card { display: flex; flex-direction: column; gap: 12px; padding: 16px 18px; border-radius: 22px; background: var(--fill); border: 1px solid var(--line); min-width: 0; }
.key-top { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.key-avatar { width: 44px; height: 44px; border-radius: 15px; flex: none; display: grid; place-items: center; color: #ffffff; font-size: 16px; font-weight: 760; background: linear-gradient(150deg, #ff9540, #ff6100); box-shadow: 0 6px 14px var(--orange-glow); object-fit: cover; overflow: hidden; }
.key-avatar.blue { background: linear-gradient(150deg, #5aa9ff, #0b7dff); box-shadow: 0 6px 14px rgba(11, 125, 255, 0.22); }
.key-avatar.kicon { padding: 0; border: 1px solid var(--line); background: var(--card); }
.key-main { flex: 1; min-width: 170px; }
.key-name { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; font-size: 14.5px; font-weight: 700; }
.kname { cursor: pointer; border-bottom: 1px dotted var(--line-2); }
.kname:hover { color: var(--orange-text); border-color: var(--orange); }
.key-sub { margin-top: 3px; font-size: 12px; color: var(--muted); line-height: 1.45; }
.key-count { text-align: right; flex: none; }
.key-count b { display: block; font-size: 20px; line-height: 1.2; font-weight: 760; font-variant-numeric: tabular-nums; }
.key-count span { font-size: 12px; color: var(--muted); }
.key-bottom { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.key-mask { display: inline-flex; align-items: center; gap: 8px; padding: 7px 11px; border-radius: 10px; background: var(--card); border: 1px solid var(--line); font-family: var(--mono); font-size: 12.5px; color: var(--fg-2); word-break: break-all; }
.key-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }

/* ---------- 供应商列表（模型白名单） ---------- */
.filter-bar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin: 12px 0; }
.chip-btn { height: 32px; padding: 0 12px; border-radius: 999px; border: 1px solid var(--line-2); background: var(--card); color: var(--fg-2); font: inherit; font-size: 12.5px; font-weight: 620; cursor: pointer; transition: border-color 150ms ease, color 150ms ease, background 150ms ease; }
.chip-btn:hover { border-color: var(--orange); color: var(--orange-text); }
.chip-btn.on { background: var(--orange); border-color: transparent; color: #ffffff; }
.mgrid { display: grid; grid-template-columns: repeat(auto-fill, minmax(248px, 1fr)); gap: 10px; }
.model { position: relative; display: flex; align-items: flex-start; gap: 10px; width: 100%; padding: 14px; border-radius: 18px; background: var(--fill); border: 1.5px solid transparent; color: var(--fg); text-align: left; font: inherit; cursor: pointer; transition: border-color 160ms ease, background 160ms ease, transform 160ms var(--ease); }
.model:hover { background: var(--fill-2); transform: translateY(-1px); }
.model.selected { border-color: var(--orange); background: color-mix(in srgb, var(--orange-soft) 58%, var(--card)); }
.check-circle { width: 22px; height: 22px; border-radius: 50%; flex: none; margin-top: 1px; display: grid; place-items: center; border: 2px solid var(--line-2); background: var(--card); color: transparent; transition: all 160ms ease; }
.check-circle .icon { width: 12px; height: 12px; stroke-width: 2.6; }
.model.selected .check-circle { background: var(--orange); border-color: var(--orange); color: #ffffff; }
.model-body { flex: 1; min-width: 0; display: block; }
.model-id { display: block; font-family: var(--mono); font-size: 12.5px; font-weight: 620; line-height: 1.4; word-break: break-all; }
.model-name { display: block; margin-top: 2px; font-size: 12px; color: var(--muted); }
.badges { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 8px; }
.badge { display: inline-flex; align-items: center; height: 22px; padding: 0 7px; border-radius: 7px; background: var(--fill); color: var(--fg-2); font-size: 12px; font-weight: 600; white-space: nowrap; }
.badge.free { background: var(--green-soft); color: var(--green); }
.badge.accent { background: var(--orange-soft); color: var(--orange-text); }
.badge.blue { background: var(--blue-soft); color: var(--blue); }

/* ---------- 局域网共享 ---------- */
.segmented { display: inline-flex; align-items: center; gap: 2px; padding: 4px; border-radius: 999px; background: var(--fill); border: 1px solid var(--line); }
.segmented button { height: 32px; padding: 0 14px; border: 0; border-radius: 999px; background: transparent; color: var(--fg-2); font: inherit; font-size: 12.5px; font-weight: 620; cursor: pointer; transition: background 160ms ease, color 160ms ease, box-shadow 160ms ease; }
.segmented button:hover { color: var(--fg); }
.segmented button.on { background: var(--card); color: var(--orange-text); box-shadow: 0 2px 7px rgba(20, 20, 24, 0.10), inset 0 0 0 1px var(--line); }
html[data-theme="dark"] .segmented button.on { background: #2d2d33; }
.lan-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
.lan-field-card { padding: 15px 16px; border-radius: 20px; background: var(--fill); border: 1px solid var(--line); min-width: 0; display: flex; flex-direction: column; gap: 8px; }
.lan-field-card .endpoint { flex: none; width: 100%; }
.lan-field-title { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; font-size: 12.5px; font-weight: 650; color: var(--fg-2); }

/* ---------- 并发 / 运行与日志 ---------- */
.stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(104px, 1fr)); gap: 10px; margin-bottom: 14px; }
.stats-5 { grid-template-columns: repeat(5, minmax(0, 1fr)); }
.stats-6 { grid-template-columns: repeat(6, minmax(0, 1fr)); }
.stat { padding: 12px 14px; border-radius: 16px; background: var(--fill); border: 1px solid var(--line); min-width: 0; }
.stat b { display: block; font-size: 23px; line-height: 1.15; font-weight: 760; letter-spacing: -0.02em; font-variant-numeric: tabular-nums; white-space: nowrap; }
.stat span { display: block; margin-top: 3px; font-size: 12px; color: var(--muted); }

.chart-wrap { padding: 12px 12px 6px; border-radius: 18px; background: var(--fill); border: 1px solid var(--line); margin-bottom: 12px; }
.chart, .conc-chart { display: block; width: 100%; height: 132px; }
.conc-area { fill: var(--orange); opacity: 0.16; pointer-events: none; }
.conc-line { fill: none; stroke: var(--orange); stroke-width: 2.8; stroke-linecap: round; stroke-linejoin: round; filter: drop-shadow(0 4px 8px var(--orange-glow)); pointer-events: none; }
.conc-empty { fill: var(--muted); font-size: 12px; font-family: var(--font); }

.conc-list { display: flex; flex-direction: column; gap: 8px; }
.conc-item { display: grid; grid-template-columns: minmax(96px, 1fr) minmax(140px, 1.4fr) minmax(120px, 1.1fr) minmax(100px, 1fr) 56px; gap: 10px; align-items: center; padding: 11px 13px; border-radius: 14px; background: var(--fill); border: 1px solid var(--line); font-size: 12.5px; }
.conc-item > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.conc-key, .conc-item .conc-key { font-weight: 650; }
.conc-model { font-family: var(--mono); font-size: 12px; color: var(--fg-2); }
.conc-path { font-family: var(--mono); font-size: 12px; color: var(--muted); }
.conc-ip { color: var(--muted); }
.conc-elapsed { text-align: right; font-variant-numeric: tabular-nums; color: var(--muted); }

.log-toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; }
.log-filters { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 14px; }
.filter-input { flex: 0 1 126px; min-width: 104px; }
.filter-input.wide { flex: 1 1 150px; }
.log-scroll { display: flex; flex-direction: column; gap: 8px; max-height: 420px; overflow-y: auto; padding-right: 4px; scrollbar-width: thin; scrollbar-color: var(--line-2) transparent; }
.log-scroll::-webkit-scrollbar { width: 8px; }
.log-scroll::-webkit-scrollbar-thumb { background: var(--line-2); border-radius: 4px; }
.logrow { padding: 12px 14px; border-radius: 16px; background: var(--fill); border: 1px solid transparent; transition: border-color 150ms ease, background 150ms ease; }
.logrow:hover { border-color: var(--line-2); background: var(--fill-2); }
.logline { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 13px; }
.lt { font-family: var(--mono); font-size: 12px; color: var(--muted); }
.lk { font-weight: 650; }
.lm { font-family: var(--mono); font-size: 12px; color: var(--fg-2); word-break: break-all; }
.ld { color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.st { display: inline-flex; align-items: center; justify-content: center; height: 22px; padding: 0 8px; border-radius: 7px; background: var(--fill-2); color: var(--fg-2); font-size: 12px; font-weight: 700; font-variant-numeric: tabular-nums; }
.st.s2 { background: var(--green-soft); color: var(--green); }
.st.s3 { background: var(--fill-2); color: var(--fg-2); }
.st.s4 { background: var(--orange-soft); color: var(--orange-text); }
.st.s5 { background: var(--red-soft); color: var(--red); }
.logmeta { margin-top: 4px; font-size: 12px; color: var(--muted); line-height: 1.5; word-break: break-all; }

/* ---------- 高级工具 ---------- */
.adv-intro { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin: 2px 2px 14px; }
.adv-intro p { font-size: 12.5px; color: var(--muted); line-height: 1.55; }
.adv-stack { display: flex; flex-direction: column; gap: 16px; }
.adv-stack .card { margin-bottom: 0; }
.pre-box { margin: 12px 0 0; padding: 12px 14px; border-radius: 14px; background: var(--fill); border: 1px solid var(--line); font-family: var(--mono); font-size: 12px; line-height: 1.65; color: var(--fg-2); white-space: pre-wrap; word-break: break-word; overflow-x: auto; }

/* ---------- 客户端入口优选 · 结果可视化面板 ---------- */
#ce-result { margin-top: 14px; }
#ce-result:empty { display: none; }
.ce-visual { display: flex; flex-direction: column; gap: 12px; }
.ce-empty { padding: 16px; border-radius: 16px; background: var(--fill); border: 1px dashed var(--line-2); color: var(--muted); font-size: 12.5px; text-align: center; line-height: 1.6; }
.ce-alert { display: flex; align-items: flex-start; gap: 10px; padding: 12px 14px; border-radius: 16px; background: var(--orange-soft); border: 1px solid color-mix(in srgb, var(--orange) 28%, var(--line)); color: var(--orange-text); font-size: 12.5px; line-height: 1.6; }
.ce-alert.danger { background: var(--red-soft); border-color: color-mix(in srgb, var(--red) 30%, var(--line)); color: var(--red); }
.ce-alert > .icon { margin-top: 2px; flex: none; }
.ce-alert b { display: block; font-size: 13px; font-weight: 700; color: inherit; margin-bottom: 2px; }
.ce-kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 10px; }
.ce-kpi { padding: 12px 14px; border-radius: 16px; background: var(--fill); border: 1px solid var(--line); min-width: 0; }
.ce-kpi span { display: block; font-size: 12px; color: var(--muted); }
.ce-kpi b { display: block; margin-top: 3px; font-size: 20px; line-height: 1.2; font-weight: 760; letter-spacing: -0.02em; font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ce-kpi b small { margin-left: 3px; font-size: 12px; font-weight: 600; color: var(--muted); }
.ce-kpi em { display: block; margin-top: 2px; font-style: normal; font-size: 12px; color: var(--muted); font-family: var(--mono); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ce-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 12px; align-items: start; }
.ce-panel { padding: 14px; border-radius: 20px; background: var(--fill); border: 1px solid var(--line); min-width: 0; }
.ce-panel-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; margin-bottom: 10px; }
.ce-panel-title { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; font-weight: 680; color: var(--fg); }
.ce-panel-title .icon { width: 15px; height: 15px; color: var(--orange-text); }
.ce-panel-note { font-size: 12px; color: var(--muted); }
.ce-ip-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.ce-grid.single .ce-ip-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.ce-ip-card { appearance: none; -webkit-appearance: none; display: flex; flex-direction: column; gap: 7px; min-width: 0; padding: 11px 12px; border-radius: 15px; border: 1px solid var(--line); background: var(--card); color: var(--fg); font: inherit; text-align: left; cursor: pointer; transition: transform 160ms var(--ease), border-color 160ms ease, box-shadow 160ms ease; }
.ce-ip-card:hover { transform: translateY(-1px); border-color: var(--orange); box-shadow: var(--shadow-soft); }
.ce-ip-card:active { transform: scale(0.98); }
.ce-ip-card.top1 { border-color: color-mix(in srgb, var(--orange) 38%, var(--line)); background: linear-gradient(155deg, var(--orange-soft), var(--card) 68%); }
.ce-ip-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.ce-rank { display: inline-flex; align-items: center; height: 22px; padding: 0 8px; border-radius: 999px; background: var(--fill-2); color: var(--fg-2); font-size: 12px; font-weight: 700; white-space: nowrap; }
.ce-ip-card.top1 .ce-rank { background: var(--orange); color: #ffffff; }
.ce-ip-ms { font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
.ce-ip-ms b { font-size: 16px; font-weight: 760; letter-spacing: -0.02em; color: var(--fg); }
.ce-ip-card.top1 .ce-ip-ms b { color: var(--orange-text); }
.ce-ip-addr { font-family: var(--mono); font-size: 13px; font-weight: 620; color: var(--fg); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ce-ip-bar { display: block; height: 6px; border-radius: 999px; background: var(--fill-2); overflow: hidden; }
.ce-ip-bar i { display: block; height: 100%; border-radius: 999px; background: var(--orange); opacity: 0.8; }
.ce-ip-card.top1 .ce-ip-bar i { background: linear-gradient(90deg, var(--orange-hi), var(--orange)); opacity: 1; }
.ce-bench-list { display: flex; flex-direction: column; gap: 8px; }
.ce-bench-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px 10px; align-items: center; padding: 11px 12px; border-radius: 15px; border: 1px solid var(--line); background: var(--card); min-width: 0; }
.ce-bench-row.best { border-color: color-mix(in srgb, var(--green) 36%, var(--line)); background: color-mix(in srgb, var(--green-soft) 55%, var(--card)); }
.ce-bench-top { grid-column: 1 / -1; display: flex; align-items: baseline; justify-content: space-between; gap: 8px; min-width: 0; }
.ce-bench-name { font-size: 12.5px; font-weight: 650; color: var(--fg); line-height: 1.45; word-break: break-word; min-width: 0; }
.ce-bench-val { flex: none; font-size: 12px; color: var(--muted); white-space: nowrap; font-variant-numeric: tabular-nums; }
.ce-bench-val b { margin-right: 2px; font-size: 18px; font-weight: 760; letter-spacing: -0.02em; color: var(--fg); }
.ce-bench-row.best .ce-bench-val b { color: var(--green); }
.ce-bench-bar { height: 8px; border-radius: 999px; background: var(--fill-2); overflow: hidden; }
.ce-bench-bar i { display: block; height: 100%; border-radius: 999px; background: var(--muted); opacity: 0.5; }
.ce-bench-row.fast .ce-bench-bar i { background: var(--green); opacity: 0.72; }
.ce-bench-row.best .ce-bench-bar i { background: var(--green); opacity: 0.95; }
.ce-bench-row.slow .ce-bench-bar i { background: var(--red); opacity: 0.68; }
.ce-bench-row > .pill { justify-self: end; }
.ce-hosts { padding: 14px; border-radius: 20px; background: var(--fill); border: 1px solid var(--line); min-width: 0; }
.ce-hosts-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; margin-bottom: 10px; }
.ce-hosts .pre-box { margin: 0; background: var(--card); max-height: 168px; overflow: auto; }

/* ---------- 弹窗 / Toast ---------- */
.modal-backdrop { position: fixed; inset: 0; z-index: 100; display: grid; place-items: center; padding: 20px; background: rgba(12, 12, 16, 0.42); backdrop-filter: blur(14px); animation: fadeIn 180ms ease; }
.modal { width: min(520px, 100%); max-height: calc(100vh - 40px); overflow-y: auto; padding: 26px; border-radius: 28px; background: var(--card); border: 1px solid var(--line); box-shadow: var(--shadow-float); animation: pop 220ms var(--ease); }
.modal.wide { width: min(660px, 100%); }
.modal-icon { width: 44px; height: 44px; border-radius: 15px; display: grid; place-items: center; background: var(--orange-soft); color: var(--orange-text); margin-bottom: 13px; }
.modal-icon.danger { background: var(--red-soft); color: var(--red); }
.modal h3 { margin: 0 0 8px; font-size: 19px; font-weight: 740; letter-spacing: -0.015em; line-height: 1.35; }
.modal p { margin: 0; font-size: 13px; line-height: 1.65; color: var(--fg-2); }
.secret-box { margin: 16px 0 12px; padding: 14px 16px; border-radius: 16px; background: var(--orange-soft); border: 1px dashed color-mix(in srgb, var(--orange) 42%, transparent); font-family: var(--mono); font-size: 13px; line-height: 1.6; color: var(--orange-text); word-break: break-all; user-select: all; }
.modal-actions { display: flex; justify-content: flex-end; gap: 8px; flex-wrap: wrap; margin-top: 20px; }
.limit-list { margin: 12px 0 0; padding-left: 20px; color: var(--fg-2); font-size: 12.5px; line-height: 1.8; }
.cf-progress { height: 8px; margin: 14px 0 10px; border-radius: 999px; background: var(--fill); overflow: hidden; }
.cf-progress span { display: block; width: 0; height: 100%; border-radius: 999px; background: linear-gradient(90deg, var(--orange-hi), var(--orange)); transition: width 200ms var(--ease); }
.cf-meta { color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; word-break: break-all; }
.field-block { display: flex; flex-direction: column; gap: 8px; margin-bottom: 10px; min-width: 0; }

@keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }
@keyframes pop { from { opacity: 0; transform: translateY(10px) scale(0.97); } to { opacity: 1; transform: none; } }

.toast { position: fixed; left: 50%; bottom: 26px; z-index: 120; transform: translate(-50%, 12px); max-width: calc(100vw - 32px); padding: 11px 18px; border-radius: 999px; background: rgba(24, 24, 28, 0.88); color: #ffffff; border: 1px solid rgba(255, 255, 255, 0.10); backdrop-filter: blur(16px); box-shadow: 0 14px 34px rgba(0, 0, 0, 0.24); font-size: 13px; font-weight: 600; text-align: center; word-break: break-word; opacity: 0; pointer-events: none; transition: opacity 180ms ease, transform 180ms var(--ease); }
html[data-theme="dark"] .toast { background: rgba(58, 58, 66, 0.94); border-color: rgba(255, 255, 255, 0.12); }
.toast.show { opacity: 1; transform: translate(-50%, 0); }

/* ---------- 响应式 ---------- */
@media (max-width: 980px) {
  .hero { grid-template-columns: 1fr; gap: 18px; }
  .qr-card { flex-direction: row; justify-content: flex-start; gap: 14px; padding: 12px 16px; }
  .qr-box { width: 106px; height: 106px; flex: none; padding: 8px; border-radius: 14px; }
  .qr-caption { text-align: left; }
  .tiles { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .bento-2, .bento-2.wide-left { grid-template-columns: 1fr; }
  .shortcut-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .account-grid, .lan-grid { grid-template-columns: 1fr; }
  .stats-5, .stats-6 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .conc-item { grid-template-columns: minmax(90px, 1fr) minmax(120px, 1.2fr) minmax(80px, 1fr) 48px; }
  .conc-item .conc-path { display: none; }
}
@media (max-width: 720px) {
  .wrap { padding: 0 14px 24px; }
  .brand-row { padding: 16px 0 14px; }
  .brand h1 { font-size: 21px; }
  .hero { padding: 20px 18px; border-radius: 26px; }
  .hero h2 { font-size: 23px; }
  .card { padding: 19px 16px; border-radius: 24px; }
  .subpanel { padding: 14px; border-radius: 18px; }
  .card-head { margin-bottom: 14px; }
  .tabs-wrap { top: 8px; }
  .tabs { width: 100%; }
  .tab { height: 36px; padding: 0 12px; font-size: 12.5px; }
  .endpoint-line { align-items: stretch; }
  .action-tiles { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .check-grid { grid-template-columns: 1fr; }
  .stats-5, .stats-6, .stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .stat b { font-size: 20px; }
  .filter-input, .filter-input.wide { flex: 1 1 140px; }
  .modal { padding: 22px 20px; border-radius: 24px; }
  .conc-item { grid-template-columns: 1fr auto; }
  .conc-item .conc-model, .conc-item .conc-ip, .conc-item .conc-path { display: none; }
  .grid-2, .grid-3 { grid-template-columns: 1fr; }
}
@media (max-width: 480px) {
  .tiles { gap: 10px; }
  .tile { padding: 14px; border-radius: 20px; }
  .tile-title { font-size: 14px; }
  .shortcut-grid { grid-template-columns: 1fr; }
  .key-top { align-items: flex-start; }
  .key-count { text-align: left; display: flex; align-items: baseline; gap: 5px; }
  .key-count b { font-size: 18px; }
  .mgrid { grid-template-columns: 1fr; }
  .top-actions { width: 100%; }
  .top-actions .btn:not(.icon) { flex: 1; }
}
@media (max-width: 560px) {
  .ce-kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .ce-panel, .ce-hosts { padding: 12px; }
  .ce-grid.single .ce-ip-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 420px) {
  .ce-rank-sub { display: none; }
  .ce-ip-card { padding: 10px; }
  .ce-ip-addr { font-size: 12px; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation-duration: 0.01ms !important; transition-duration: 0.01ms !important; }
}

</style>
</head>
<body>
<div class="wrap" id="panel-shell">

  <!-- 顶栏 -->
  <header class="brand-row">
    <div class="brand">
      <img class="logo" src="/icon.png" alt="Portal Hub 图标">
      <div>
        <h1>鹊枢</h1>
        <div class="sub">magpie-portal-hub · 本地服务隧道枢纽</div>
      </div>
    </div>
    <div class="top-actions">
      <span class="badge ok" id="runBadge"><i class="dot" id="runDot"></i><span id="runText">读取中…</span></span>
      <button class="btn ghost sm" id="cfgExport" type="button" title="导出脱敏配置"><svg class="icon sm"><use href="#i-download"/></svg>导出配置</button>
      <button class="btn ghost sm" id="cfgImport" type="button" title="导入配置"><svg class="icon sm"><use href="#i-upload"/></svg>导入配置</button>
      <input type="file" id="cfgFile" accept=".json,application/json" hidden>
      <button class="btn icon ghost" id="themeBtn" type="button" aria-label="切换主题" title="切换主题">
        <svg class="icon theme-icon-moon"><use href="#i-moon"/></svg>
        <svg class="icon theme-icon-sun"><use href="#i-sun"/></svg>
      </button>
    </div>
  </header>

  <!-- cloudflared 缺失提示 -->
  <div class="notice" id="cfNotice" hidden>
    <div class="notice-main">
      <span class="notice-icon"><svg class="icon lg"><use href="#i-cloud"/></svg></span>
      <div class="notice-text">
        <strong>未检测到 cloudflared</strong>
        <p>临时隧道需要 cloudflared。可以改用永久域名，或在这里一键安装（自动下载并部署，约 56 MB）。</p>
      </div>
    </div>
    <div class="notice-actions">
      <button class="btn outline sm" id="cfUseDomain" type="button">使用永久域名</button>
      <button class="btn primary sm" id="cfInstall" type="button"><svg class="icon sm"><use href="#i-download"/></svg>一键安装 cloudflared</button>
    </div>
  </div>

  <!-- cloudflared 更新提示 -->
  <div class="notice" id="cfUpdateNotice" hidden>
    <div class="notice-main">
      <span class="notice-icon"><svg class="icon lg"><use href="#i-cloud"/></svg></span>
      <div class="notice-text">
        <strong id="cfUpdateTitle">cloudflared 有新版本</strong>
        <p id="cfUpdateBody"></p>
      </div>
    </div>
    <div class="notice-actions">
      <button class="btn primary sm" id="cfUpdateBtn" type="button">更新 cloudflared</button>
      <button class="btn icon ghost sm" type="button" data-dismiss="cfUpdateNotice" aria-label="忽略本次提示" title="忽略"><svg class="icon"><use href="#i-x"/></svg></button>
    </div>
  </div>

  <!-- Hero 总览 -->
  <section class="hero" aria-labelledby="h-tunnel">
    <div class="hero-left">
      <div class="hero-badges">
        <span class="pill ok" id="hero-state-pill"><i class="dot pulse" id="t-dot"></i><span id="hero-state-text">读取中…</span></span>
        <span class="pill" id="tunnelModeTag">临时隧道</span>
        <span class="pill" id="hero-proxy-pill">反代 —</span>
      </div>
      <h2 id="h-tunnel"><span id="hero-title-a">正在读取</span><span class="accent-text" id="hero-title-b">网关状态…</span></h2>
      <div class="hero-meta" id="t-meta">…</div>
      <div class="hero-urls">
        <div class="endpoint-block">
          <div class="endpoint-label"><span id="hero-endpoint-label">调用地址（OpenAI 兼容）</span></div>
          <div class="endpoint-line line">
            <div class="endpoint" id="hero-endpoint-box">
              <svg class="icon"><use href="#i-zap"/></svg>
              <span class="endpoint-tag" id="hero-entry-tag" hidden>优选入口</span>
              <span class="endpoint-url" id="t-base">…</span>
            </div>
            <button class="btn tonal sm" type="button" data-copy data-copy-target="t-base" title="复制调用地址"><svg class="icon sm"><use href="#i-copy"/></svg>复制地址</button>
            <button class="btn primary sm" type="button" id="t-probe"><svg class="icon sm"><use href="#i-probe"/></svg>立即探测</button>
            <button class="btn ghost sm" type="button" data-refresh="probe"><svg class="icon sm"><use href="#i-reload"/></svg>刷新地址</button>
          </div>
        </div>
      </div>
    </div>
    <div class="qr-card" id="t-qr-wrap">
      <div class="qr-box" id="t-qr" aria-label="隧道地址二维码"></div>
      <div class="qr-caption">扫码填入调用地址<small>/v1 · 本机生成</small></div>
    </div>
  </section>

  <!-- 悬浮胶囊页签 -->
  <div class="tabs-wrap">
    <nav class="tabs" id="panel-tabs" role="tablist" aria-label="本地面板分区">
      <button class="tab on" type="button" role="tab" aria-selected="true" data-tab="overview"><svg class="icon"><use href="#i-grid"/></svg>概览</button>
      <button class="tab" type="button" role="tab" aria-selected="false" data-tab="sync"><svg class="icon"><use href="#i-sync"/></svg>账号与同步<span class="count" id="tab-sync-count" hidden></span></button>
      <button class="tab" type="button" role="tab" aria-selected="false" data-tab="activity"><svg class="icon"><use href="#i-bell"/></svg>通知与历史<span class="count" id="tab-activity-count" hidden></span></button>
      <button class="tab" type="button" role="tab" aria-selected="false" data-tab="keys"><svg class="icon"><use href="#i-key"/></svg>密钥<span class="count" id="tab-keys-count" hidden></span></button>
      <button class="tab" type="button" role="tab" aria-selected="false" data-tab="models"><svg class="icon"><use href="#i-chip"/></svg>模型<span class="count" id="tab-models-count" hidden></span></button>
      <button class="tab" type="button" role="tab" aria-selected="false" data-tab="lan"><svg class="icon"><use href="#i-wifi"/></svg>局域网</button>
      <button class="tab" type="button" role="tab" aria-selected="false" data-tab="monitor"><svg class="icon"><use href="#i-activity"/></svg>运行与日志</button>
      <button class="tab" type="button" role="tab" aria-selected="false" data-tab="advanced"><svg class="icon"><use href="#i-sliders"/></svg>高级工具</button>
    </nav>
  </div>

  <main>
    <!-- ============ 概览 ============ -->
    <div class="panel" data-panel="overview" role="tabpanel">
      <div class="tiles" aria-label="关键状态速览">
        <button class="tile" type="button" data-goto="overview" data-scroll="service-card">
          <div class="tile-top"><span class="orb orange"><svg class="icon lg"><use href="#i-server"/></svg></span><span class="pill sm" id="tile-proxy-pill">读取中…</span></div>
          <div><div class="tile-title">反代服务</div><div class="tile-sub" id="tile-proxy-sub">读取反代状态…</div></div>
        </button>
        <button class="tile" type="button" data-goto="overview" data-scroll="service-card">
          <div class="tile-top"><span class="orb blue"><svg class="icon lg"><use href="#i-cloud"/></svg></span><span class="pill sm" id="tile-svc-pill">检测中…</span></div>
          <div><div class="tile-title">cloudflared 服务</div><div class="tile-sub" id="tile-svc-sub">读取服务状态…</div></div>
        </button>
        <button class="tile" type="button" data-goto="overview" data-scroll="automation-card">
          <div class="tile-top"><span class="orb purple"><svg class="icon lg"><use href="#i-moon"/></svg></span><span class="pill sm" id="tile-awake-pill">检测中…</span></div>
          <div><div class="tile-title">防休眠保活</div><div class="tile-sub" id="tile-awake-sub">读取保活状态…</div></div>
        </button>
        <button class="tile" type="button" data-goto="sync">
          <div class="tile-top"><span class="orb green"><svg class="icon lg"><use href="#i-sync"/></svg></span><span class="pill sm" id="tile-sync-pill">读取中…</span></div>
          <div><div class="tile-title">账号与自动同步</div><div class="tile-sub" id="tile-sync-sub">读取同步状态…</div></div>
        </button>
      </div>

      <!-- 永久域名 -->
      <section class="card" id="domain-card">
        <div class="card-head">
          <div class="card-title-wrap">
            <span class="card-icon"><svg class="icon lg"><use href="#i-globe"/></svg></span>
            <div>
              <h2 class="card-title">永久域名与隧道模式 <span class="pill accent sm" id="domain-mode-pill">—</span></h2>
              <div class="card-sub">填写已在 Cloudflare 配置好的域名即可固定入口；留空则自动使用临时隧道。</div>
            </div>
          </div>
          <div class="card-actions">
            <button class="btn ghost sm" id="pd-check" type="button"><svg class="icon sm"><use href="#i-shield"/></svg>检查配置</button>
          </div>
        </div>
        <div class="bento-2 wide-left" style="margin-bottom:0">
          <div class="field">
            <label class="field-label" for="pd-input">永久域名（留空则用临时隧道）</label>
            <div class="input-affix">
              <svg class="icon"><use href="#i-link"/></svg>
              <input class="input mono" id="pd-input" type="text" placeholder="https://your-domain.com" aria-label="永久域名">
            </div>
            <div class="row">
              <button class="btn primary" id="pd-save" type="button"><svg class="icon"><use href="#i-check"/></svg>启用永久隧道</button>
              <button class="btn outline" id="pd-clear" type="button">改用临时隧道</button>
            </div>
            <p class="hint">域名需已在 Cloudflare Zero Trust 中指向命名隧道；修改后会自动同步 DNS 解析。</p>
          </div>
          <div class="subpanel">
            <div class="subpanel-title">当前隧道详情</div>
            <div class="kv-list">
              <div class="kv-row"><span>隧道模式</span><b id="detail-mode">—</b></div>
              <div class="kv-row"><span>隧道名称</span><b class="mono" id="detail-tunnel-name">—</b></div>
              <div class="kv-row"><span>反代地址</span><b class="mono" id="detail-proxy">—</b></div>
              <div class="kv-row"><span>配置文件</span><b class="mono" id="detail-config-path">—</b></div>
              <div class="kv-row"><span>域名 / 主机</span><b class="mono" id="detail-hostname">—</b></div>
            </div>
          </div>
        </div>
      </section>

      <!-- cloudflared 服务 + 自动化与防休眠 -->
      <div class="bento-2 wide-left" id="svc-block">
        <section class="card" id="service-card">
          <div class="card-head compact">
            <div class="card-title-wrap">
              <span class="card-icon blue"><svg class="icon lg"><use href="#i-server"/></svg></span>
              <div>
                <h3 class="card-title">本地 cloudflared 服务 <span class="pill sm" id="svc-badge">检测中…</span></h3>
                <div class="card-sub" id="svc-status">检测中…</div>
              </div>
            </div>
          </div>
          <div class="action-tiles" style="margin-top:0">
            <button class="action-tile" type="button" id="svc-start"><svg class="icon"><use href="#i-play"/></svg><span>启动</span></button>
            <button class="action-tile danger" type="button" id="svc-stop"><svg class="icon"><use href="#i-stop"/></svg><span>停止</span></button>
            <button class="action-tile primary" type="button" id="svc-restart"><svg class="icon"><use href="#i-restart"/></svg><span>重启</span></button>
            <button class="action-tile" type="button" id="svc-repair"><svg class="icon"><use href="#i-wrench"/></svg><span id="svc-repair-label">修复服务</span></button>
          </div>
          <div class="subpanel" style="margin-top:14px;padding:12px 14px"><p class="hint" id="svc-hint">…</p></div>
          <p class="hint" style="margin-top:10px">启动、停止、修复等需要管理员权限时会弹出 UAC 授权提示；不会自动提权。</p>
        </section>

        <section class="card" id="automation-card">
          <div class="card-head compact">
            <div class="card-title-wrap">
              <span class="card-icon purple"><svg class="icon lg"><use href="#i-moon"/></svg></span>
              <div>
                <h3 class="card-title">自动化与防休眠</h3>
                <div class="card-sub">异常、锁屏与待机场景下保持隧道持续在线。</div>
              </div>
            </div>
          </div>
          <div class="sw-list">
            <div class="sw-row">
              <div class="sw-row-info">
                <b>自动维护</b>
                <span class="desc">异常时尝试拉起 / 重启服务，不自动弹 UAC；手动停止后不再自动拉起。</span>
              </div>
              <label class="switch" title="自动维护"><input type="checkbox" id="svc-auto" aria-label="自动维护"><span class="track"><span class="thumb"></span></span></label>
            </div>
            <div class="sw-row">
              <div class="sw-row-info">
                <b>防休眠保活</b>
                <span class="desc">阻止熄屏 / Modern Standby；锁屏时也保持亮屏，避免隧道断开返回 530。</span>
                <div class="inline-status"><span class="pill sm" id="awake-pill">检测中…</span><span id="awake-hint">…</span></div>
              </div>
              <label class="switch" title="防休眠保活"><input type="checkbox" id="awake-on" aria-label="防休眠保活"><span class="track"><span class="thumb"></span></span></label>
            </div>
          </div>
        </section>
      </div>

      <!-- 更多隧道工具 -->
      <section class="card">
        <div class="card-head">
          <div class="card-title-wrap">
            <span class="card-icon"><svg class="icon lg"><use href="#i-sliders"/></svg></span>
            <div>
              <h2 class="card-title">更多隧道工具</h2>
              <div class="card-sub">进阶配置已收纳到「高级工具」，常用功能一屏直达。</div>
            </div>
          </div>
          <button class="btn outline sm" type="button" data-goto="advanced">查看全部<svg class="icon"><use href="#i-chevron"/></svg></button>
        </div>
        <div class="shortcut-grid">
          <button class="shortcut" type="button" data-goto="advanced" data-scroll="ingress-block">
            <span class="orb sm orange"><svg class="icon"><use href="#i-globe"/></svg></span>
            <span class="shortcut-main"><b>多入口 Ingress</b><span id="short-ingress-status">读取中…</span></span>
            <svg class="icon sm"><use href="#i-chevron"/></svg>
          </button>
          <button class="shortcut" type="button" data-goto="advanced" data-scroll="diagnose-block">
            <span class="orb sm blue"><svg class="icon"><use href="#i-shield"/></svg></span>
            <span class="shortcut-main"><b>网络与安全诊断</b><span id="short-diag-status">点击运行诊断</span></span>
            <svg class="icon sm"><use href="#i-chevron"/></svg>
          </button>
          <button class="shortcut" type="button" data-goto="advanced" data-scroll="client-edge-block">
            <span class="orb sm green"><svg class="icon"><use href="#i-activity"/></svg></span>
            <span class="shortcut-main"><b>客户端入口优选</b><span id="short-ce-status">尚未扫描客户端入口优选 IP</span></span>
            <svg class="icon sm"><use href="#i-chevron"/></svg>
          </button>
          <button class="shortcut" type="button" data-goto="advanced" data-scroll="autostart-block">
            <span class="orb sm purple"><svg class="icon"><use href="#i-clock"/></svg></span>
            <span class="shortcut-main"><b>开机自启与 CLI</b><span id="short-autostart-status">尚未体检</span></span>
            <svg class="icon sm"><use href="#i-chevron"/></svg>
          </button>
          <button class="shortcut" type="button" data-goto="advanced" data-scroll="pinggy-block">
            <span class="orb sm orange"><svg class="icon"><use href="#i-external"/></svg></span>
            <span class="shortcut-main"><b>Pinggy 临时隧道</b><span id="short-pinggy-status">未启动</span></span>
            <svg class="icon sm"><use href="#i-chevron"/></svg>
          </button>
          <button class="shortcut" type="button" data-goto="advanced" data-scroll="gradio-block">
            <span class="orb sm red"><svg class="icon"><use href="#i-wand"/></svg></span>
            <span class="shortcut-main"><b>Gradio 实验隧道</b><span id="short-gradio-status">未启用 · 仅临时备用</span></span>
            <svg class="icon sm"><use href="#i-chevron"/></svg>
          </button>
        </div>
      </section>
    </div>

    <!-- ============ 账号与同步 ============ -->
    <div class="panel" data-panel="sync" role="tabpanel" hidden>
      <div id="accounts-sync-card">
        <section class="card">
          <div class="card-head">
            <div class="card-title-wrap">
              <span class="card-icon green"><svg class="icon lg"><use href="#i-shield"/></svg></span>
              <div>
                <h2 class="card-title" id="h-accounts-sync">账号与自动同步 <span class="tag" id="as-status-tag">未连接</span></h2>
                <div class="card-sub">登录 Cloudflare 与 ClouDNS 后自动填充域名、隧道与优选 IP，并持续同步 DNS 解析；<b>登录凭据只保存在本机 ~/.config/magpie/portal-hub-accounts.json（0600），不上传云端、不保存云端配置备份。</b></div>
              </div>
            </div>
            <div class="card-actions">
              <button class="btn outline sm" type="button" id="as-topology"><svg class="icon sm"><use href="#i-file"/></svg>导出拓扑 / 排障文档</button>
            </div>
          </div>
          <div class="row" style="margin-bottom:10px">
            <button class="btn tonal sm" type="button" id="as-discover"><svg class="icon sm"><use href="#i-wand"/></svg>预览自动填充</button>
            <button class="btn primary sm" type="button" id="as-run"><svg class="icon sm"><use href="#i-sync"/></svg>立即同步</button>
          </div>
          <div class="hint" id="as-sync-meta">尚未同步</div>
        </section>

        <section class="card">
          <div class="card-head">
            <div class="card-title-wrap">
              <span class="card-icon blue"><svg class="icon lg"><use href="#i-link"/></svg></span>
              <div>
                <h3 class="card-title">已连接账号与登录</h3>
                <div class="card-sub">连接后只读发现 zone、隧道与 DNS 记录并自动填充本机配置；凭据只保存在本机。</div>
              </div>
            </div>
            <label class="check-line"><input type="checkbox" id="as-add-new">连接时追加为新账号（不覆盖同服务商已有账号，支持多账号 / 多 zone 绑定）</label>
          </div>
          <div id="as-accounts" class="account-grid" style="margin-bottom:14px"><div class="hint">尚未登录任何账号。登录后自动读取 zone、隧道与 DNS 记录并填充本机配置（凭据只保存在本机）。</div></div>

          <div class="provider-seg" role="tablist" aria-label="选择服务商">
            <button type="button" class="on" data-provider-target="cloudflare">Cloudflare</button>
            <button type="button" data-provider-target="clouddns">ClouDNS</button>
            <button type="button" data-provider-target="dnspod">DNSPod</button>
            <button type="button" data-provider-target="aliyun">阿里云 DNS</button>
            <button type="button" data-provider-target="digitalocean">DigitalOcean</button>
          </div>

          <div class="prov-form" data-provider-form="cloudflare">
            <span class="field-label">登录 Cloudflare（最小权限 API Token）</span>
            <div class="row" style="align-items:stretch">
              <input class="input mono grow" id="as-cf-token" type="password" placeholder="粘贴最小权限 API Token" aria-label="Cloudflare API Token" autocomplete="off">
              <button class="btn primary" type="button" id="as-cf-save">连接 Cloudflare</button>
            </div>
            <div class="cap-row">
              <span class="pill blue sm">Zone:Read</span>
              <span class="pill blue sm">DNS:Edit</span>
              <span class="pill blue sm">Cloudflare Tunnel:Edit</span>
              <span class="pill blue sm">SSL and Certificates:Edit</span>
            </div>
            <p class="hint">权限：Zone:Read、DNS:Edit、Cloudflare Tunnel:Edit、SSL and Certificates:Edit（启用优选时）。凭据仅提交到本机 127.0.0.1 面板，不会经过 Magpie 页面或上传云端。</p>
          </div>

          <div class="prov-form" data-provider-form="clouddns" hidden>
            <span class="field-label">登录 ClouDNS（主账号 / 子账号 API 凭据）</span>
            <div class="row" style="align-items:stretch">
              <select class="input" id="as-cd-type" aria-label="ClouDNS 凭据类型" style="width:auto"><option value="main">主账号</option><option value="sub">子账号</option></select>
              <input class="input mono grow" id="as-cd-id" type="password" placeholder="auth-id / sub-auth-id" aria-label="ClouDNS auth-id" autocomplete="off">
              <input class="input grow" id="as-cd-pass" type="password" placeholder="API 密码" aria-label="ClouDNS API 密码" autocomplete="off">
              <button class="btn primary" type="button" id="as-cd-save">连接 ClouDNS</button>
            </div>
            <p class="hint">凭据仅提交到本机 127.0.0.1 面板，不会经过 Magpie 页面或上传云端。</p>
          </div>

          <div class="prov-form" data-provider-form="dnspod" hidden>
            <span class="field-label">登录 DNSPod（API Token，格式 ID,Token）</span>
            <div class="row" style="align-items:stretch">
              <input class="input mono grow" id="as-dp-token" type="password" placeholder="API Token（ID,Token）" aria-label="DNSPod API Token" autocomplete="off">
              <button class="btn primary" type="button" id="as-dp-save">连接 DNSPod</button>
            </div>
            <p class="hint">DNSPod 免费版最低 TTL 600 秒（同步时自动钳制）；凭据仅保存在本机配置文件。</p>
          </div>

          <div class="prov-form" data-provider-form="aliyun" hidden>
            <span class="field-label">登录阿里云 DNS（RAM AccessKey）</span>
            <div class="row" style="align-items:stretch">
              <input class="input mono grow" id="as-ali-id" type="password" placeholder="AccessKey ID" aria-label="阿里云 AccessKey ID" autocomplete="off">
              <input class="input grow" id="as-ali-secret" type="password" placeholder="AccessKey Secret" aria-label="阿里云 AccessKey Secret" autocomplete="off">
              <button class="btn primary" type="button" id="as-ali-save">连接阿里云 DNS</button>
            </div>
            <p class="hint">需要云解析 DNS 读写权限（最低 TTL 600 秒）；凭据仅保存在本机配置文件。</p>
          </div>

          <div class="prov-form" data-provider-form="digitalocean" hidden>
            <span class="field-label">登录 DigitalOcean DNS（Personal Access Token）</span>
            <div class="row" style="align-items:stretch">
              <input class="input mono grow" id="as-do-token" type="password" placeholder="Personal Access Token" aria-label="DigitalOcean Token" autocomplete="off">
              <button class="btn primary" type="button" id="as-do-save">连接 DigitalOcean</button>
            </div>
            <p class="hint">需要 read/write 权限；最低 TTL 30 秒；凭据仅保存在本机配置文件。</p>
          </div>
        </section>

        <section class="card as-box" id="as-autofill-box" hidden></section>
        <section class="card as-box" id="as-resources" hidden></section>

        <section class="card">
          <div class="card-head">
            <div class="card-title-wrap">
              <span class="card-icon purple"><svg class="icon lg"><use href="#i-sliders"/></svg></span>
              <div>
                <h3 class="card-title">同步规则</h3>
                <div class="card-sub">定义巡检节奏、同步范围、自动填充、同步窗口与写入限速。</div>
              </div>
            </div>
            <div class="card-actions">
              <button class="btn primary sm" type="button" id="as-save-rules"><svg class="icon sm"><use href="#i-check"/></svg>保存同步设置</button>
            </div>
          </div>
          <div class="grid-2">
            <div class="subpanel">
              <div class="subpanel-title">基础策略</div>
              <div class="sw-list">
                <div class="sw-row">
                  <div class="sw-row-info"><b>自动同步总开关</b><span class="desc">本机配置变更后自动写入远端 DNS / SaaS。</span></div>
                  <label class="switch" title="自动同步总开关"><input type="checkbox" id="as-enabled" aria-label="自动同步总开关"><span class="track"><span class="thumb"></span></span></label>
                </div>
                <div class="sw-row">
                  <div class="sw-row-info"><b>仅提示模式（不自动写入）</b><span class="desc">发现差异只通知，不自动写入远端。</span></div>
                  <label class="switch" title="仅提示模式"><input type="checkbox" id="as-notify-mode" aria-label="仅提示模式"><span class="track"><span class="thumb"></span></span></label>
                </div>
                <div class="sw-row">
                  <div class="sw-row-info"><b>巡检发现更优 IP 自动刷新</b><span class="desc">延迟明显优于基线时自动刷新优选 IP 并同步。</span></div>
                  <label class="switch" title="自动刷新更优 IP"><input type="checkbox" id="as-auto-refresh" aria-label="自动刷新更优 IP"><span class="track"><span class="thumb"></span></span></label>
                </div>
                <div class="sw-row">
                  <div class="sw-row-info"><b>巡检间隔</b></div>
                  <select class="input sm" id="as-interval" aria-label="巡检间隔" style="width:auto">
                    <option value="60">1 分钟</option>
                    <option value="300">5 分钟</option>
                    <option value="900">15 分钟</option>
                    <option value="1800">30 分钟</option>
                    <option value="3600">60 分钟</option>
                  </select>
                </div>
              </div>
            </div>
            <div class="subpanel">
              <div class="subpanel-title">同步范围与自动填充</div>
              <div class="check-grid">
                <label class="check-tile"><input type="checkbox" id="as-scope-primary"><div><b>主域名解析</b><span>主域名指向当前 Cloudflare 隧道</span></div></label>
                <label class="check-tile"><input type="checkbox" id="as-scope-ingress"><div><b>多入口 ingress</b><span>显式 ingress 主机名 CNAME</span></div></label>
                <label class="check-tile"><input type="checkbox" id="as-scope-saas"><div><b>Cloudflare for SaaS</b><span>回退源与自定义主机名证书</span></div></label>
                <label class="check-tile"><input type="checkbox" id="as-scope-ip"><div><b>优选 IP → DNS</b><span>A 集合严格替换（TTL 60，先加后删）</span></div></label>
                <label class="check-tile"><input type="checkbox" id="as-af-login"><div><b>登录后自动发现并填充</b><span>连接账号后只读发现可填充项</span></div></label>
                <label class="check-tile"><input type="checkbox" id="as-af-adopt"><div><b>匹配记录自动标记为 Hub 托管</b><span>与期望一致的记录自动托管</span></div></label>
              </div>
            </div>
          </div>
          <div class="subpanel" style="margin-top:14px">
            <div class="subpanel-title">同步窗口与写入限速</div>
            <div class="row" style="gap:12px 18px">
              <label class="check-line"><input type="checkbox" id="as-window-enabled">启用同步窗口</label>
              <label class="check-line">开始 <input class="input sm mono" id="as-window-start" type="time" value="00:00" aria-label="同步窗口开始时间" style="width:auto"></label>
              <label class="check-line">结束 <input class="input sm mono" id="as-window-end" type="time" value="23:59" aria-label="同步窗口结束时间" style="width:auto"></label>
              <label class="check-line">写入限速间隔 <input class="input sm mono" id="as-write-gap" type="number" min="0" max="5000" step="10" value="60" aria-label="写入限速间隔（毫秒）" style="width:92px;margin:0 4px"> ms</label>
            </div>
          </div>
        </section>
      </div>
    </div>

    <!-- ============ 通知与历史 ============ -->
    <div class="panel" data-panel="activity" role="tabpanel" hidden>
      <div id="sync-activity-card">
        <section class="card as-box" id="as-notifications"><div class="as-empty">加载通知中…</div></section>
        <section class="card as-box" id="as-history"><div class="as-empty">加载同步历史中…</div></section>
      </div>
    </div>

    <!-- ============ 固定密钥 ============ -->
    <div class="panel" data-panel="keys" role="tabpanel" hidden>
      <section class="card">
        <div class="card-head">
          <div class="card-title-wrap">
            <span class="card-icon"><svg class="icon lg"><use href="#i-key"/></svg></span>
            <div>
              <h2 class="card-title" id="h-keys">固定密钥</h2>
              <div class="card-sub">每个密钥 = 一个客户端身份，用于日志归属与调用计数。</div>
            </div>
          </div>
          <span class="pill">ph- 密钥默认掩码显示</span>
        </div>
        <div class="row" style="align-items:stretch">
          <input class="input grow" type="text" id="k-name" placeholder="新客户端名称（如 手机 / DSH）" aria-label="新客户端名称">
          <button class="btn primary" type="button" id="k-create"><svg class="icon"><use href="#i-key"/></svg>签发新密钥</button>
        </div>
        <p class="hint" style="margin-top:10px">密钥列表默认只显示头尾掩码，可点击「查看」临时显示明文；重新生成会使旧密钥立即失效；点击密钥名称可重命名。</p>
      </section>

      <section class="card" id="keys-table">
        <div class="card-head compact">
          <div class="card-title-wrap">
            <span class="card-icon blue"><svg class="icon lg"><use href="#i-eye"/></svg></span>
            <div>
              <h3 class="card-title">已签发密钥</h3>
              <div class="card-sub">点击「策略」可设置模型、路径、Host、来源 IP 与频率限制。</div>
            </div>
          </div>
        </div>
        <div class="key-list" id="keys"><div class="hint">加载中…</div></div>
      </section>
    </div>

    <!-- ============ 模型白名单 ============ -->
    <div class="panel" data-panel="models" role="tabpanel" hidden>
      <section class="card">
        <div class="card-head">
          <div class="card-title-wrap">
            <span class="card-icon"><svg class="icon lg"><use href="#i-chip"/></svg></span>
            <div>
              <h2 class="card-title" id="h-models">供应商列表 · 模型白名单</h2>
              <div class="card-sub">勾选允许外部调用的模型；未勾选的请求会被反代直接拒绝（403）。</div>
            </div>
          </div>
          <div class="card-actions">
            <label class="switch-inline field-label" title="强制白名单">强制白名单<input type="checkbox" id="enforce" aria-label="强制白名单"><span class="track"><span class="thumb"></span></span></label>
            <button class="btn primary" type="button" id="m-save"><svg class="icon"><use href="#i-check"/></svg>保存</button>
            <span class="muted" id="m-msg" style="font-size:12px"></span>
          </div>
        </div>
        <div class="note-strip">
          <svg class="icon"><use href="#i-info"/></svg>
          <span>勾选允许外部调用的模型，未勾选的请求会被反代直接拒绝（403）。Magpie 供应商卡片中的「只允许免费模型 / 只允许路由组」会在此基础上进一步收窄。列表显示完整 <span class="mono">provider/model</span> ID，客户端配置时直接照抄。</span>
        </div>
        <div class="filter-bar">
          <button class="chip-btn" type="button" data-mf="all">全选</button>
          <button class="chip-btn" type="button" data-mf="none">全不选</button>
          <button class="chip-btn" type="button" data-mf="free">只选免费</button>
          <button class="chip-btn" type="button" id="m-only">仅所选</button>
          <button class="chip-btn" type="button" id="m-prune" style="display:none">清理失效模型</button>
          <span class="spacer"></span>
          <span class="tag" id="m-count">已选 0/0</span>
        </div>
        <p class="hint" id="m-stale" style="display:none;margin-bottom:8px"></p>
        <div class="mgrid" id="models">加载中…</div>
        <details class="fold">
          <summary>模型别名映射（可选）<svg class="icon sm"><use href="#i-chevron"/></svg></summary>
          <div class="fold-body">
            <p class="hint">JSON 对象：客户端请求的模型名 → 实际网关模型 ID，例如 {"claude-fast":"provider/model"}。</p>
            <textarea class="input mono" id="m-aliases" rows="4" placeholder='{"alias":"provider/model"}' aria-label="模型别名 JSON"></textarea>
            <div class="row">
              <button class="btn outline sm" type="button" id="m-aliases-save">保存别名</button>
              <span class="muted" id="m-aliases-msg" style="font-size:12px"></span>
            </div>
          </div>
        </details>
      </section>
    </div>

    <!-- ============ 局域网共享 ============ -->
    <div class="panel" data-panel="lan" role="tabpanel" hidden>
      <section class="card">
        <div class="card-head">
          <div class="card-title-wrap">
            <span class="card-icon blue"><svg class="icon lg"><use href="#i-wifi"/></svg></span>
            <div>
              <h2 class="card-title" id="h-lan">局域网共享</h2>
              <div class="card-sub">同一 Wi-Fi / 局域网内的设备可直接访问 Magpie 网关，或经 Portal Hub 反代统一鉴权。</div>
            </div>
          </div>
          <div class="card-actions">
            <div class="segmented" role="group" aria-label="局域网共享开关">
              <button type="button" id="lan-off">关闭</button>
              <button type="button" id="lan-on">开启</button>
            </div>
          </div>
        </div>
        <div class="note-strip" style="margin-bottom:14px">
          <svg class="icon"><use href="#i-info"/></svg>
          <span id="lan-note">开关/密钥写入 Magpie 配置；若局域网仍连不上，请重启 Magpie 使监听地址生效。</span>
        </div>
        <div class="lan-grid">
          <div class="lan-field-card">
            <div class="lan-field-title">LAN 地址（OpenAI 兼容）</div>
            <div class="endpoint"><svg class="icon"><use href="#i-link"/></svg><span class="endpoint-url" id="lan-url">—</span></div>
            <div class="row">
              <button class="btn tonal sm" type="button" data-copy data-copy-target="lan-url"><svg class="icon sm"><use href="#i-copy"/></svg>复制地址</button>
              <button class="btn ghost sm" type="button" data-refresh="state"><svg class="icon sm"><use href="#i-reload"/></svg>刷新地址</button>
            </div>
          </div>
          <div class="lan-field-card">
            <div class="lan-field-title">加入链接</div>
            <div class="endpoint"><svg class="icon"><use href="#i-external"/></svg><span class="endpoint-url" id="lan-join">—</span></div>
            <div class="row">
              <button class="btn tonal sm" type="button" data-copy data-copy-target="lan-join"><svg class="icon sm"><use href="#i-copy"/></svg>复制地址</button>
              <button class="btn ghost sm" type="button" data-refresh="state"><svg class="icon sm"><use href="#i-reload"/></svg>刷新地址</button>
            </div>
            <span class="hint" id="lan-join-note"></span>
          </div>
          <div class="lan-field-card">
            <div class="lan-field-title">网关密钥 <span class="tag">只读</span></div>
            <div class="input-affix"><svg class="icon"><use href="#i-key"/></svg><input class="input mono" id="lan-key-input" type="text" readonly aria-label="当前网关密钥（只读）"></div>
            <div class="row">
              <button class="btn outline sm" type="button" data-copy data-copy-target="lan-key-input"><svg class="icon sm"><use href="#i-copy"/></svg>复制密钥</button>
              <button class="btn ghost sm" type="button" id="lan-key-reset"><svg class="icon sm"><use href="#i-reload"/></svg>重置密钥</button>
            </div>
          </div>
          <div class="lan-field-card">
            <div class="lan-field-title">允许地址（CIDR） <span class="tag">只读</span></div>
            <p class="hint" id="lan-allow"></p>
          </div>
        </div>
      </section>

      <section class="card">
        <div class="card-head compact">
          <div class="card-title-wrap">
            <span class="card-icon purple"><svg class="icon lg"><use href="#i-lock"/></svg></span>
            <div>
              <h3 class="card-title">代理与访问控制</h3>
              <div class="card-sub">让局域网设备统一走 Portal Hub 反代，并控制允许的来源与跨域请求。</div>
            </div>
          </div>
        </div>
        <div class="subpanel" style="margin-bottom:14px">
          <div class="sw-row">
            <div class="sw-row-info">
              <b>经反代共享（可选）</b>
              <span class="desc">让局域网设备走 Portal Hub 反代（复用 ph- 密钥 / 白名单 / 日志，端口 3487）。</span>
              <div class="inline-status"><span id="lan-proxy-url"></span></div>
            </div>
            <label class="switch" title="经反代共享"><input type="checkbox" id="lan-proxy" aria-label="经反代共享"><span class="track"><span class="thumb"></span></span></label>
          </div>
        </div>
        <div class="grid-2">
          <div class="field">
            <label class="field-label" for="access-ip">来源 IP / CIDR 白名单</label>
            <input class="input mono" id="access-ip" type="text" placeholder="来源 IP / CIDR 白名单，逗号分隔，留空不限制" aria-label="来源 IP 白名单">
            <p class="hint">支持 IPv4 / IPv6 CIDR；留空表示不限制来源。</p>
          </div>
          <div class="subpanel">
            <div class="sw-row" style="padding:0;border:0">
              <div class="sw-row-info"><b>允许跨域请求（CORS）</b><span class="desc">默认关闭。仅在浏览器端应用需要直接调用时开启。</span></div>
              <label class="switch" title="允许跨域请求"><input type="checkbox" id="access-cors" aria-label="允许跨域请求"><span class="track"><span class="thumb"></span></span></label>
            </div>
          </div>
        </div>
        <div class="row" style="margin-top:14px">
          <button class="btn primary" type="button" id="access-save"><svg class="icon"><use href="#i-check"/></svg>保存访问控制</button>
        </div>
      </section>
    </div>

    <!-- ============ 运行与日志 ============ -->
    <div class="panel" data-panel="monitor" role="tabpanel" hidden>
      <section class="card">
        <div class="card-head">
          <div class="card-title-wrap">
            <span class="card-icon green"><svg class="icon lg"><use href="#i-activity"/></svg></span>
            <div>
              <h2 class="card-title" id="h-concurrency"><i class="dot" id="conc-dot"></i>并发情况</h2>
              <div class="card-sub">实时统计经过 Portal Hub 的在途请求（已通过鉴权、尚未完成响应），保留历史峰值与最近 30 分钟采样。</div>
            </div>
          </div>
          <div class="card-actions"><span class="badge" id="conc-badge">空闲</span></div>
        </div>
        <div class="stats stats-5">
          <div class="stat"><b id="conc-active">0</b><span>当前并发</span></div>
          <div class="stat"><b id="conc-peak">0</b><span>历史峰值</span></div>
          <div class="stat"><b id="conc-window-peak">0</b><span>窗口峰值</span></div>
          <div class="stat"><b id="conc-total">0</b><span>累计请求</span></div>
          <div class="stat"><b id="conc-done">0</b><span>已完成</span></div>
        </div>
        <div class="chart-wrap">
          <svg class="conc-chart" id="conc-chart" viewBox="0 0 900 120" preserveAspectRatio="none" role="img" aria-label="最近并发趋势"></svg>
        </div>
        <div class="subpanel">
          <div class="subpanel-title">活跃请求</div>
          <div class="conc-list" id="conc-list"></div>
        </div>
      </section>

      <section class="card">
        <div class="log-toolbar">
          <div class="card-title-wrap">
            <span class="card-icon"><svg class="icon lg"><use href="#i-list"/></svg></span>
            <div>
              <h2 class="card-title" id="h-logs">请求日志</h2>
              <div class="card-sub">最近请求与详细信息（最多 100 条，窗口内可滚动）：支持按密钥 / 模型 / 状态 / 路径筛选与导出，可折叠探测噪声。</div>
            </div>
          </div>
          <span class="spacer"></span>
          <button class="btn danger sm" type="button" id="log-clear"><svg class="icon sm"><use href="#i-trash"/></svg>清空日志</button>
        </div>
        <div class="log-filters">
          <input class="input sm filter-input" id="log-key" type="text" placeholder="密钥" aria-label="按密钥筛选">
          <input class="input sm filter-input" id="log-model" type="text" placeholder="模型" aria-label="按模型筛选">
          <select class="input sm filter-input" id="log-status" aria-label="按状态码筛选">
            <option value="">全部状态</option>
            <option value="2xx">2xx</option>
            <option value="3xx">3xx</option>
            <option value="4xx">4xx</option>
            <option value="5xx">5xx</option>
          </select>
          <input class="input sm filter-input" id="log-path" type="text" placeholder="路径" aria-label="按路径筛选">
          <label class="switch-inline" title="折叠噪声">折叠噪声<input type="checkbox" id="log-hide-noise" checked aria-label="折叠噪声"><span class="track"><span class="thumb"></span></span></label>
          <button class="btn primary sm" type="button" id="log-filter-btn"><svg class="icon sm"><use href="#i-search"/></svg>筛选</button>
          <button class="btn outline sm" type="button" id="log-export-csv"><svg class="icon sm"><use href="#i-download"/></svg>导出 CSV</button>
          <button class="btn ghost sm" type="button" id="log-export-jsonl"><svg class="icon sm"><use href="#i-download"/></svg>导出 JSONL</button>
        </div>
        <div class="stats stats-6">
          <div class="stat"><b id="log-total">0</b><span>最近请求</span></div>
          <div class="stat"><b id="log-rejected">0</b><span>被拒绝</span></div>
          <div class="stat"><b id="log-canceled">0</b><span>客户端取消</span></div>
          <div class="stat"><b id="log-avg">—</b><span>平均耗时</span></div>
          <div class="stat"><b id="log-p95">—</b><span>24h P95</span></div>
          <div class="stat"><b id="log-tokens">0</b><span>24h Tokens</span></div>
        </div>
        <div class="log-scroll log" id="recent"></div>
        <details class="fold">
          <summary>Agent 分类 / 图标（高级）<svg class="icon sm"><use href="#i-chevron"/></svg></summary>
          <div class="fold-body">
            <p class="hint">写入 Magpie 的 <span class="mono">agents-state.json</span>（改动前自动备份）；用于 Magpie 客户端分类展示。</p>
            <div class="row">
              <input class="input sm" id="agent-id" type="text" placeholder="Agent ID（如 curl / phone）" aria-label="Agent ID" style="flex:1 1 150px">
              <input class="input sm" id="agent-name" type="text" placeholder="新名称（可选）" aria-label="新名称" style="flex:1 1 140px">
              <input class="input sm" id="agent-icon" type="file" accept="image/png" aria-label="选择图标" style="flex:1 1 170px">
              <button class="btn outline sm" type="button" id="agent-save">保存</button>
              <span class="hint" id="agent-msg"></span>
            </div>
          </div>
        </details>
      </section>
    </div>

    <!-- ============ 高级工具 ============ -->
    <div class="panel" data-panel="advanced" role="tabpanel" hidden>
      <div class="adv-intro">
        <div>
          <div class="card-title" style="font-size:20px;margin-bottom:4px">高级隧道工具</div>
          <p>多入口、诊断、客户端优选、开机自启与实验性通道；按需配置，不影响主隧道运行。</p>
        </div>
        <span class="pill">按需开启</span>
      </div>
      <div class="adv-stack">
        <section class="card" id="ingress-block">
          <div class="card-head">
            <div class="card-title-wrap">
              <span class="card-icon"><svg class="icon lg"><use href="#i-globe"/></svg></span>
              <div>
                <h3 class="card-title">多入口 Ingress 管理</h3>
                <div class="card-sub" id="ingress-status">读取中…</div>
              </div>
            </div>
            <div class="card-actions">
              <button class="btn primary sm" type="button" id="ing-apply"><svg class="icon sm"><use href="#i-check"/></svg>保存并同步</button>
            </div>
          </div>
          <p class="field-label" style="display:block;margin-bottom:8px">主域名之外的备用域名 / 自定义主机名 / 本地端口分流；保存时自动 patch config.yml 并同步。</p>
          <textarea class="input mono" id="ing-rules" rows="4" placeholder="每行一条：hostname=service 或 hostname|service（例如 api.cf.example.com=http://127.0.0.1:3486）" aria-label="Ingress 规则"></textarea>
          <p class="hint" id="ing-security" style="margin-top:10px"></p>
        </section>

        <section class="card" id="diagnose-block">
          <div class="card-head">
            <div class="card-title-wrap">
              <span class="card-icon blue"><svg class="icon lg"><use href="#i-shield"/></svg></span>
              <div>
                <h3 class="card-title">网络与安全诊断</h3>
                <div class="card-sub" id="diag-summary">点击运行诊断</div>
              </div>
            </div>
            <div class="card-actions">
              <button class="btn primary sm" type="button" id="diag-run"><svg class="icon sm"><use href="#i-activity"/></svg>运行诊断</button>
            </div>
          </div>
          <div class="subpanel"><p class="hint" id="diag-detail">检查系统代理 / Clash 规则 / 多入口体检 / 错误归因。</p></div>
        </section>

        <section class="card" id="client-edge-block">
          <div class="card-head">
            <div class="card-title-wrap">
              <span class="card-icon green"><svg class="icon lg"><use href="#i-activity"/></svg></span>
              <div>
                <h3 class="card-title">客户端入口优选与多入口测速</h3>
                <div class="card-sub">443 端口 TLS / TTFB 扫描 + 多入口对比，输出 Top IP、hosts 片段与 DNS A 记录。</div>
              </div>
            </div>
          </div>
          <div class="row" style="margin-bottom:12px">
            <span class="pill sm">443 TLS / TTFB</span>
            <span class="hint" id="ce-status">尚未扫描客户端入口优选 IP</span>
          </div>
          <div class="grid-2">
            <div class="field">
              <label class="field-label" for="ce-host">目标域名</label>
              <input class="input mono" id="ce-host" type="text" placeholder="目标域名（如 api.cf.example.com）" aria-label="客户端优选域名">
            </div>
            <div class="field">
              <label class="field-label" for="ce-ips">优选 IP 列表</label>
              <input class="input mono" id="ce-ips" type="text" placeholder="优选 IP（逗号分隔，留空使用扫描前3名）" aria-label="优选 IP 列表">
            </div>
          </div>
          <div class="row" style="margin-top:12px">
            <button class="btn tonal sm" type="button" id="ce-scan"><svg class="icon sm"><use href="#i-search"/></svg>扫描优选 IP</button>
            <button class="btn outline sm" type="button" id="ce-save"><svg class="icon sm"><use href="#i-check"/></svg>保存优选 IP</button>
            <button class="btn ghost sm" type="button" id="ce-check">巡检优选</button>
            <button class="btn ghost sm" type="button" id="ce-bench"><svg class="icon sm"><use href="#i-zap"/></svg>多入口对比测速</button>
          </div>
          <div id="ce-result"></div>
        </section>

        <section class="card" id="autostart-block">
          <div class="card-head">
            <div class="card-title-wrap">
              <span class="card-icon purple"><svg class="icon lg"><use href="#i-clock"/></svg></span>
              <div>
                <h3 class="card-title">开机自启体检与 Named Tunnel CLI 引导</h3>
                <div class="card-sub" id="autostart-status">尚未体检</div>
              </div>
            </div>
            <div class="card-actions">
              <button class="btn primary sm" type="button" id="autostart-run"><svg class="icon sm"><use href="#i-shield"/></svg>自启体检</button>
              <button class="btn outline sm" type="button" id="cli-guide-btn">查看 CLI 步骤</button>
            </div>
          </div>
          <pre class="pre-box" id="cli-guide-box" style="display:none"></pre>
        </section>

        <section class="card" id="pinggy-block">
          <div class="card-head">
            <div class="card-title-wrap">
              <span class="card-icon"><svg class="icon lg"><use href="#i-external"/></svg></span>
              <div>
                <h3 class="card-title">Pinggy 免安装临时验证隧道</h3>
                <div class="card-sub" id="pinggy-status">未启动</div>
              </div>
            </div>
            <div class="card-actions">
              <button class="btn tonal sm" type="button" id="pinggy-start"><svg class="icon sm"><use href="#i-play"/></svg>启动临时隧道</button>
              <button class="btn ghost sm" type="button" id="pinggy-stop"><svg class="icon sm"><use href="#i-stop"/></svg>停止</button>
            </div>
          </div>
          <p class="hint">SSH 60 分钟临时地址，指向反代 3486，适合临时验证或应急连接；不依赖本地 cloudflared。</p>
        </section>

        <section class="card" id="gradio-block">
          <div class="card-head">
            <div class="card-title-wrap">
              <span class="card-icon red"><svg class="icon lg"><use href="#i-wand"/></svg></span>
              <div>
                <h3 class="card-title">实验隧道 · Gradio <span class="pill warn sm">实验性</span></h3>
                <div class="card-sub">经 Gradio 公共中继（gradio.live），地址随机、约 1 周失效、可能被限流，仅作临时备用。</div>
              </div>
            </div>
            <div class="card-actions">
              <button class="btn outline sm" type="button" id="gradioToggle">启用 Gradio 隧道</button>
            </div>
          </div>
          <p class="hint">默认不启用；启用前请确认临时测试与第三方中继的隐私边界。</p>
        </section>
      </div>
    </div>
  </main>
</div>

<!-- 密钥明文弹窗 -->
<div class="modal-backdrop" id="secret-modal" hidden>
  <div class="modal" role="dialog" aria-modal="true" aria-labelledby="secret-title">
    <div class="modal-icon"><svg class="icon lg"><use href="#i-key"/></svg></div>
    <h3 id="secret-title">新密钥</h3>
    <p class="hint">密钥明文仅在本次弹窗中临时显示；关闭后可随时再次点击「查看」重新读取。</p>
    <div class="secret-box" id="secret-value"></div>
    <div class="modal-actions">
      <button class="btn ghost" type="button" id="secret-close">关闭</button>
      <button class="btn primary" type="button" id="secret-copy">复制密钥</button>
    </div>
    <p class="hint" id="secret-note" style="margin-top:10px"></p>
  </div>
</div>

<!-- 密钥策略弹窗 -->
<div class="modal-backdrop" id="policy-modal" hidden>
  <div class="modal wide" role="dialog" aria-modal="true" aria-labelledby="policy-title">
    <div class="modal-icon"><svg class="icon lg"><use href="#i-shield"/></svg></div>
    <h3 id="policy-title">密钥策略</h3>
    <p class="hint" style="margin-bottom:14px">单密钥限制会与全局白名单叠加生效；留空表示不限制。</p>
    <label class="check-line" style="margin-bottom:12px"><input type="checkbox" id="pol-enabled"> 启用此密钥</label>
    <div class="field-block"><span class="field-label">过期时间（可选，ISO 时间）</span><input class="input" id="pol-expires" type="text" placeholder="2026-12-31T23:59:00+08:00"></div>
    <div class="field-block"><span class="field-label">允许的模型（每行或逗号分隔，留空继承全局）</span><textarea class="input mono" id="pol-models" rows="3"></textarea></div>
    <div class="grid-2" style="gap:10px">
      <div class="field-block"><span class="field-label">允许的路径（如 /v1/*，每行一条）</span><textarea class="input mono" id="pol-paths" rows="2"></textarea></div>
      <div class="field-block"><span class="field-label">允许的入口 Host（如 *.example.com）</span><textarea class="input mono" id="pol-hosts" rows="2"></textarea></div>
    </div>
    <div class="field-block"><span class="field-label">允许的来源 IP/CIDR（每行一条，留空不限）</span><textarea class="input mono" id="pol-ips" rows="2"></textarea></div>
    <div class="grid-2" style="gap:10px">
      <div class="field-block"><span class="field-label">每分钟上限（RPM）</span><input class="input" id="pol-rpm" type="number" min="0" value="0"></div>
      <div class="field-block"><span class="field-label">每日调用上限</span><input class="input" id="pol-daily" type="number" min="0" value="0"></div>
    </div>
    <div class="modal-actions">
      <button class="btn ghost" type="button" id="policy-cancel">取消</button>
      <button class="btn primary" type="button" id="policy-save">保存策略</button>
    </div>
  </div>
</div>

<!-- cloudflared 安装进度弹窗 -->
<div class="modal-backdrop" id="cfModal" hidden>
  <div class="modal" role="dialog" aria-modal="true" aria-labelledby="cfTitle">
    <div class="modal-icon"><svg class="icon lg"><use href="#i-cloud"/></svg></div>
    <h3 id="cfTitle">安装 cloudflared</h3>
    <p class="hint" id="cfPhase">准备中…</p>
    <div class="cf-progress" aria-hidden="true"><span id="cfBar"></span></div>
    <div class="cf-meta" id="cfMeta"></div>
    <p class="hint" id="cfHint" hidden style="margin-top:10px">安装完成。</p>
    <div class="modal-actions" id="cfActions" hidden>
      <button class="btn ghost" type="button" id="cfClose">关闭</button>
      <button class="btn primary" type="button" id="cfRetry" hidden>重试</button>
    </div>
  </div>
</div>

<!-- Gradio 实验隧道确认弹窗 -->
<div class="modal-backdrop" id="gradio-modal" hidden>
  <div class="modal" role="dialog" aria-modal="true" aria-labelledby="gradio-title">
    <div class="modal-icon"><svg class="icon lg"><use href="#i-wand"/></svg></div>
    <h3 id="gradio-title">启用 Gradio 实验隧道？</h3>
    <p class="hint">该隧道仅用于临时测试，启用前请确认以下限制：</p>
    <ul class="limit-list">
      <li>地址随机，每次重连都会变化；</li>
      <li>约1周后失效；</li>
      <li>请求经 Gradio/Hugging Face 第三方中继；</li>
      <li>多次创建隧道会触发限流（HTTP 503）。</li>
    </ul>
    <div class="modal-actions">
      <button class="btn ghost" type="button" id="gradio-cancel">取消</button>
      <button class="btn primary" type="button" id="gradio-confirm">仍要启用</button>
    </div>
  </div>
</div>

<div class="toast" id="toast" role="status" aria-live="polite"></div>

<!-- 内联图标 -->
<svg width="0" height="0" style="position:absolute" aria-hidden="true">
  <symbol id="i-copy" viewBox="0 0 24 24"><rect x="8.5" y="8.5" width="11" height="11" rx="3"/><path d="M15.5 8.5V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7.5a2 2 0 0 0 2 2h2.5"/></symbol>
  <symbol id="i-probe" viewBox="0 0 24 24"><path d="M20 12a8 8 0 1 1-2.4-5.7M20 4v4h-4"/></symbol>
  <symbol id="i-reload" viewBox="0 0 24 24"><path d="M20 12a8 8 0 1 1-2.4-5.7M20 4v4h-4"/></symbol>
  <symbol id="i-restart" viewBox="0 0 24 24"><path d="M20 12a8 8 0 1 1-2.4-5.7M20 4v4h-4"/></symbol>
  <symbol id="i-key" viewBox="0 0 24 24"><circle cx="8.5" cy="15.5" r="4"/><path d="M11.5 12.5 20 4m-3 0h3v3"/></symbol>
  <symbol id="i-trash" viewBox="0 0 24 24"><path d="M4 7h16M9 7V4.5h6V7M6.5 7l.8 12h9.4l.8-12M10 11v5M14 11v5"/></symbol>
  <symbol id="i-theme" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M19.1 4.9l-1.4 1.4M6.3 17.7l-1.4 1.4"/></symbol>
  <symbol id="i-sun" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M19.1 4.9l-1.4 1.4M6.3 17.7l-1.4 1.4"/></symbol>
  <symbol id="i-moon" viewBox="0 0 24 24"><path d="M20 14.5A8.5 8.5 0 1 1 9.5 4a7 7 0 0 0 10.5 10.5Z"/></symbol>
  <symbol id="i-link" viewBox="0 0 24 24"><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1.4 1.4M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1.4-1.4"/></symbol>
  <symbol id="i-zap" viewBox="0 0 24 24"><path d="M13 2 5 13.5h6L10 22l8-11.5h-6L13 2Z"/></symbol>
  <symbol id="i-globe" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.5 2.5 3.8 5.3 3.8 8.5s-1.3 6-3.8 8.5c-2.5-2.5-3.8-5.3-3.8-8.5S9.5 6 12 3.5Z"/></symbol>
  <symbol id="i-server" viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="7" rx="2.5"/><rect x="4" y="13" width="16" height="7" rx="2.5"/><path d="M8 7.5h.01M8 16.5h.01"/></symbol>
  <symbol id="i-cloud" viewBox="0 0 24 24"><path d="M7.5 18.5h10a4 4 0 0 0 .6-7.95A5.8 5.8 0 0 0 6.9 9.4 4.6 4.6 0 0 0 7.5 18.5Z"/></symbol>
  <symbol id="i-shield" viewBox="0 0 24 24"><path d="M12 3 5 6v6c0 4.5 3 7.5 7 9 4-1.5 7-4.5 7-9V6l-7-3Z"/><path d="m9.5 12 1.8 1.8 3.4-3.6"/></symbol>
  <symbol id="i-chip" viewBox="0 0 24 24"><rect x="7" y="7" width="10" height="10" rx="2.5"/><path d="M9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3"/></symbol>
  <symbol id="i-wifi" viewBox="0 0 24 24"><path d="M3.5 9.5a13 13 0 0 1 17 0M6.5 13a8.5 8.5 0 0 1 11 0M9.5 16.5a4.5 4.5 0 0 1 5 0M12 20h.01"/></symbol>
  <symbol id="i-grid" viewBox="0 0 24 24"><rect x="4" y="4" width="6.5" height="6.5" rx="2"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="2"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="2"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="2"/></symbol>
  <symbol id="i-sync" viewBox="0 0 24 24"><path d="M20 12a8 8 0 0 0-14.3-4.9L4 9M4 4v5h5M4 12a8 8 0 0 0 14.3 4.9L20 15M20 20v-5h-5"/></symbol>
  <symbol id="i-activity" viewBox="0 0 24 24"><path d="M3 12h4l2.5-6 4 12 2.5-6H21"/></symbol>
  <symbol id="i-sliders" viewBox="0 0 24 24"><path d="M4 7h10M18 7h2M4 12h4M12 12h8M4 17h12"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="17" r="2"/></symbol>
  <symbol id="i-list" viewBox="0 0 24 24"><path d="M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01"/></symbol>
  <symbol id="i-eye" viewBox="0 0 24 24"><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="3"/></symbol>
  <symbol id="i-clock" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></symbol>
  <symbol id="i-check" viewBox="0 0 24 24"><path d="m5 12.5 4.2 4.2L19 6.8"/></symbol>
  <symbol id="i-chevron" viewBox="0 0 24 24"><path d="m9 6 6 6-6 6"/></symbol>
  <symbol id="i-play" viewBox="0 0 24 24"><path d="M8 5.5v13l10-6.5-10-6.5Z" fill="currentColor" stroke="none"/></symbol>
  <symbol id="i-stop" viewBox="0 0 24 24"><rect x="6" y="6" width="12" height="12" rx="2.5" fill="currentColor" stroke="none"/></symbol>
  <symbol id="i-wrench" viewBox="0 0 24 24"><path d="M14.5 6.5a4 4 0 0 0 5 5l-8 8a2.1 2.1 0 0 1-3-3l8-8Z"/><path d="M9.5 17.5 6 14"/></symbol>
  <symbol id="i-plus" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></symbol>
  <symbol id="i-external" viewBox="0 0 24 24"><path d="M14 4h6v6M20 4l-9 9M18 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5"/></symbol>
  <symbol id="i-lock" viewBox="0 0 24 24"><rect x="5.5" y="10.5" width="13" height="9.5" rx="2.5"/><path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5"/></symbol>
  <symbol id="i-wand" viewBox="0 0 24 24"><path d="m4.5 19.5 9-9M8.5 10.5l5 5M12.5 5.5l.8-1.8.8 1.8 1.8.8-1.8.8-.8 1.8-.8-1.8-1.8-.8 1.8-.8ZM18 11l.6-1.4.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6Z"/></symbol>
  <symbol id="i-alert" viewBox="0 0 24 24"><path d="M12 4 3.5 19h17L12 4Z"/><path d="M12 10v4M12 16.5h.01"/></symbol>
  <symbol id="i-info" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M12 11v5M12 8h.01"/></symbol>
  <symbol id="i-x" viewBox="0 0 24 24"><path d="m6 6 12 12M18 6 6 18"/></symbol>
  <symbol id="i-download" viewBox="0 0 24 24"><path d="M12 4v11m0 0 4-4m-4 4-4-4M5 20h14"/></symbol>
  <symbol id="i-upload" viewBox="0 0 24 24"><path d="M12 20V9m0 0 4 4m-4-4-4 4M5 4h14"/></symbol>
  <symbol id="i-file" viewBox="0 0 24 24"><path d="M6 3h8l4 4v14H6V3Z"/><path d="M14 3v4h4"/></symbol>
  <symbol id="i-search" viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/></symbol>
  <symbol id="i-bell" viewBox="0 0 24 24"><path d="M6.5 16.5h11l-1.4-2.4V10a4.1 4.1 0 0 0-8.2 0v4.1l-1.4 2.4Z"/><path d="M10 19a2 2 0 0 0 4 0"/></symbol>
</svg>

<script src="/assets/qrcode.js"></script>
<script>
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);

  let toastTimer = null;
  function toast(msg) {
    const el = $("toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove("show"); }, 2200);
  }

  function esc(s) {
    return String(s).replace(/[&<>"]/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c];
    });
  }

  function copyText(text) {
    if (!text) { toast("没有可复制的内容"); return; }
    navigator.clipboard.writeText(text).then(function () {
      toast("已复制到剪贴板");
    }).catch(function () {
      toast("复制失败，请手动选中复制");
    });
  }

  /* ---------- 分区页签 / 服务商表单 / 提示关闭 ---------- */
  const panelTabs = Array.prototype.slice.call(document.querySelectorAll(".tab[data-tab]"));
  const panelSections = Array.prototype.slice.call(document.querySelectorAll(".panel[data-panel]"));
  function switchPanelTab(name, scrollTarget) {
    panelTabs.forEach(function (tab) {
      const on = tab.getAttribute("data-tab") === name;
      tab.classList.toggle("on", on);
      tab.setAttribute("aria-selected", on ? "true" : "false");
    });
    panelSections.forEach(function (sec) {
      sec.hidden = sec.getAttribute("data-panel") !== name;
    });
    if (scrollTarget) {
      const el = $(scrollTarget);
      if (el) { setTimeout(function () { el.scrollIntoView({ behavior: "smooth", block: "center" }); }, 60); return; }
    }
  }
  panelTabs.forEach(function (tab) {
    tab.onclick = function () { switchPanelTab(tab.getAttribute("data-tab")); };
  });
  const panelTabList = $("panel-tabs");
  if (panelTabList) {
    panelTabList.addEventListener("keydown", function (e) {
      if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
      let idx = 0;
      for (let i = 0; i < panelTabs.length; i += 1) { if (panelTabs[i].classList.contains("on")) { idx = i; break; } }
      const next = (idx + (e.key === "ArrowRight" ? 1 : -1) + panelTabs.length) % panelTabs.length;
      panelTabs[next].focus();
      switchPanelTab(panelTabs[next].getAttribute("data-tab"));
    });
  }
  document.addEventListener("click", function (e) {
    const target = e.target && e.target.closest ? e.target : null;
    if (!target) return;
    const go = target.closest("[data-goto]");
    if (go) {
      const tabName = go.getAttribute("data-goto");
      const scrollTarget = go.getAttribute("data-scroll") || "";
      switchPanelTab(tabName, scrollTarget);
      if (!scrollTarget) window.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }
    const prov = target.closest("[data-provider-target]");
    if (prov) {
      const key = prov.getAttribute("data-provider-target");
      Array.prototype.forEach.call(document.querySelectorAll("[data-provider-target]"), function (b) {
        b.classList.toggle("on", b === prov);
      });
      Array.prototype.forEach.call(document.querySelectorAll("[data-provider-form]"), function (f) {
        f.hidden = f.getAttribute("data-provider-form") !== key;
      });
      return;
    }
    const dismiss = target.closest("[data-dismiss]");
    if (dismiss) {
      const box = $(dismiss.getAttribute("data-dismiss"));
      if (box) { box.hidden = true; box.setAttribute("data-dismissed", "1"); }
    }
  });

  /* ---------- 主题 ---------- */
  const root = document.documentElement;
  const themeBtn = $("themeBtn");
  if (themeBtn) {
    themeBtn.onclick = function () {
      const next = root.getAttribute("data-theme") === "dark" ? "light" : "dark";
      root.setAttribute("data-theme", next);
      try { localStorage.setItem("ph-theme", next); } catch (e) {}
      toast(next === "dark" ? "已切换到深色主题" : "已切换到浅色主题");
    };
  }

  /* ---------- cloudflared 一键安装 ---------- */
  const cfModal = $("cfModal");
  let cfPollTimer = null;
  let cfLastUpdate = false;

  function cfRender(s) {
    if (!cfModal) return;
    const done = s.state === "done";
    const failed = s.state === "error";
    const isUpdate = !!s.isUpdate;
    if ($("cfTitle")) $("cfTitle").textContent = isUpdate ? "更新 cloudflared" : "安装 cloudflared";
    $("cfPhase").textContent = done ? (isUpdate ? "更新完成" : "安装完成") : failed ? "安装失败" : (s.phase || "安装中…");
    $("cfBar").style.width = (done ? 100 : (s.percent || 0)) + "%";

    let meta = "";
    if (done) {
      meta = "cloudflared " + (s.version || "") + (isUpdate ? " 已更新" : " 已部署");
    } else if (failed) {
      meta = s.error || "未知错误";
    } else {
      const mb = (s.received || 0) / 1048576;
      const totalMb = (s.total || 0) / 1048576;
      meta = totalMb > 0
        ? mb.toFixed(1) + " / " + totalMb.toFixed(1) + " MB · " + (s.percent || 0) + "%"
        : mb.toFixed(1) + " MB";
    }
    $("cfMeta").textContent = meta;
    $("cfActions").hidden = !(done || failed);
    $("cfRetry").hidden = !failed;
    if ($("cfHint")) $("cfHint").textContent = isUpdate ? "更新完成，新版本已生效。" : "安装完成。";
    $("cfHint").hidden = !done;
  }

  function cfClose() { if (cfModal) cfModal.hidden = true; }

  function cfPoll() {
    clearInterval(cfPollTimer);
    cfPollTimer = setInterval(async function () {
      try {
        const s = await (await fetch("/api/cloudflared/install/status")).json();
        cfRender(s);
        if (s.state === "done" || s.state === "error") {
          clearInterval(cfPollTimer);
          cfPollTimer = null;
          if (s.state === "done") refresh().catch(function () {});
        }
      } catch (e) {}
    }, 500);
  }

  async function cfStart(isUpdate) {
    if (!cfModal) return;
    cfLastUpdate = isUpdate === true;
    cfModal.hidden = false;
    cfRender({ state: "running", phase: "准备中", percent: 0, isUpdate: cfLastUpdate });
    try {
      const r = await post("/api/cloudflared/install", { isUpdate: cfLastUpdate });
      if (!r.ok) {
        cfRender({ state: "error", error: r.error || "启动失败", isUpdate: cfLastUpdate });
        return;
      }
      cfPoll();
    } catch (e) {
      cfRender({ state: "error", error: String((e && e.message) || e), isUpdate: cfLastUpdate });
    }
  }

  const cfInstallBtn = $("cfInstall");
  if (cfInstallBtn) cfInstallBtn.onclick = function () { cfStart(false); };
  const cfUpdateBtn = $("cfUpdateBtn");
  if (cfUpdateBtn) cfUpdateBtn.onclick = function () { cfStart(true); };

  const cfUseDomain = $("cfUseDomain");
  if (cfUseDomain) {
    cfUseDomain.onclick = function () {
      const el = $("pd-input");
      if (!el) return;
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      el.focus();
      toast("填入永久域名后点「启用永久隧道」");
    };
  }

  const cfCloseBtn = $("cfClose");
  if (cfCloseBtn) cfCloseBtn.onclick = cfClose;
  const cfRetryBtn = $("cfRetry");
  if (cfRetryBtn) cfRetryBtn.onclick = function () { cfStart(cfLastUpdate); };
  if (cfModal) {
    cfModal.onclick = function (e) {
      if (e.target === cfModal && !$("cfActions").hidden) cfClose();
    };
  }
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && cfModal && !cfModal.hidden && !$("cfActions").hidden) cfClose();
  });

  /* ---------- 密钥弹窗 ---------- */
  let SECRET_TMP = null;

  function showSecret(secret, title) {
    SECRET_TMP = secret;
    $("secret-value").textContent = secret;
    $("secret-note").textContent = "";
    $("secret-copy").disabled = false;
    $("secret-copy").textContent = "复制密钥";
    $("secret-title").textContent = title || "新密钥";
    $("secret-modal").hidden = false;
  }

  $("secret-copy").onclick = async function () {
    if (!SECRET_TMP) return;
    try {
      await navigator.clipboard.writeText(SECRET_TMP);
      $("secret-copy").disabled = true;
      $("secret-copy").textContent = "已复制";
      $("secret-note").textContent = "已复制，密钥已隐藏；可再次点击「查看」重新读取。";
      $("secret-value").textContent = "已复制，密钥已隐藏";
      SECRET_TMP = null;
    } catch (e) {
      $("secret-note").textContent = "复制失败，请手动选中上面的密钥复制。";
    }
  };

  $("secret-close").onclick = function () {
    $("secret-modal").hidden = true;
    $("secret-value").textContent = "";
    SECRET_TMP = null;
  };

  $("secret-modal").onclick = function (e) {
    if (e.target === $("secret-modal")) $("secret-close").onclick();
  };

  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && !$("secret-modal").hidden) $("secret-close").onclick();
  });

  /* ---------- 工具 ---------- */
  function qr(el, text) {
    try {
      const q = qrcode(0, "M");
      q.addData(text);
      q.make();
      el.innerHTML = q.createSvgTag({ cellSize: 3, margin: 0 });
    } catch (e) {
      el.textContent = "二维码生成失败";
    }
  }

  async function post(path, body) {
    const r = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json", "x-portal-hub": "1" },
      body: JSON.stringify(body || {}),
    });
    return r.json();
  }

  /* ---------- 状态刷新 ---------- */
  let currentTunnelMode = "auto";

  function renderService(svc) {
    if (!svc) return;
    const st = $("svc-status");
    const hint = $("svc-hint");
    const startBtn = $("svc-start");
    const stopBtn = $("svc-stop");
    const restartBtn = $("svc-restart");
    const repairBtn = $("svc-repair");
    const repairLabel = $("svc-repair-label");
    const badge = $("svc-badge");
    const tilePill = $("tile-svc-pill");
    const tileSub = $("tile-svc-sub");
    const auto = $("svc-auto");
    if (auto) auto.checked = svc.autoMaintain !== false;
    if (!svc.supported) {
      if (st) st.textContent = "当前平台不支持 Windows 服务管理";
      if (hint) hint.textContent = "仅 Windows 支持管理本机 cloudflared 服务。";
      if (badge) { badge.className = "pill sm"; badge.textContent = "不支持"; }
      if (tilePill) { tilePill.className = "pill sm"; tilePill.textContent = "不支持"; }
      if (tileSub) tileSub.textContent = "当前平台不支持 Windows 服务管理";
      [startBtn, stopBtn, restartBtn, repairBtn].forEach(function (b) { if (b) b.disabled = true; });
      return;
    }
    let stateText = "检测中…";
    if (svc.lastCheck != null) {
      if (!svc.installed) stateText = "未安装";
      else if (svc.state === "running") stateText = "运行中";
      else if (svc.state === "stopped") stateText = "已停止";
      else stateText = svc.state || "未知";
    }
    let line = stateText;
    if (svc.installed) {
      if (svc.startType === "auto") line += " · 自动启动";
      if (svc.tunnelName) line += " · 隧道 " + svc.tunnelName;
      if (svc.state === "running" && svc.connections != null) line += " · 连接 " + svc.connections;
    }
    if (svc.needsElevation) line += " · 需要管理员权限";
    if (svc.needsRepair && svc.installed) line += " · 建议修复服务";
    if (st) st.textContent = line;

    const busy = !!svc.busy;
    const running = svc.installed && svc.state === "running";
    const stopped = svc.installed && svc.state === "stopped";
    const badgeCls = "pill sm" + (running ? " ok" : (svc.installed ? " warn" : ""));
    if (badge) { badge.className = badgeCls; badge.innerHTML = '<i class="dot"></i>' + esc(stateText); }
    if (tilePill) { tilePill.className = badgeCls; tilePill.textContent = stateText; }
    if (tileSub) tileSub.textContent = line;
    if (startBtn) startBtn.disabled = busy || !svc.installed || running;
    if (stopBtn) stopBtn.disabled = busy || !stopped;
    if (restartBtn) restartBtn.disabled = busy || !svc.installed;
    if (repairBtn) {
      repairBtn.disabled = busy;
      if (repairLabel) repairLabel.textContent = svc.installed ? "修复服务" : "安装服务";
      else repairBtn.textContent = svc.installed ? "修复服务" : "安装服务";
    }

    let h = "配置：" + (svc.configPath || "—");
    if (svc.tunnelName) h += " · 隧道：" + svc.tunnelName;
    if (svc.hostname) h += " · 域名：" + svc.hostname;
    if (svc.lastAction) {
      h += " · 上次操作：" + (svc.lastAction.ok ? "成功" : "失败");
      if (!svc.lastAction.ok && svc.lastAction.message) h += "（" + svc.lastAction.message + "）";
    }
    if (svc.needsRepair && !svc.installed) {
      h = "未安装服务；点击“安装服务”将配置并安装（需要管理员授权）。" + h;
    } else if (svc.needsRepair && svc.installed) {
      h = "服务启动参数或配置不完整；点击“修复服务”重新同步配置（需要管理员授权）。" + h;
    }
    if (svc.lastError) h += " · 错误：" + svc.lastError;
    if (hint) hint.textContent = h;
  }

  function renderAwake(awake) {
    if (!awake) return;
    const box = $("awake-on");
    const hint = $("awake-hint");
    const pill = $("awake-pill");
    const tilePill = $("tile-awake-pill");
    const tileSub = $("tile-awake-sub");
    if (box) box.checked = awake.enabled === true;
    function setPill(cls, text) {
      if (pill) { pill.className = cls; pill.textContent = text; }
      if (tilePill) { tilePill.className = cls; tilePill.textContent = text; }
    }
    if (!awake.supported) {
      if (hint) hint.textContent = "当前平台不支持防休眠（仅 Windows / macOS / Linux）。";
      setPill("pill sm", "不支持");
      if (tileSub) tileSub.textContent = "仅 Windows / macOS / Linux 支持";
      return;
    }
    if (!awake.enabled) {
      if (hint) hint.textContent = "未开启：系统休眠/熄屏时隧道会断开，公网请求可能返回 530。";
      setPill("pill sm", "已关闭");
      if (tileSub) tileSub.textContent = "未开启 · 休眠或熄屏时隧道可能断开";
      return;
    }
    if (awake.active) {
      if (hint) hint.textContent = "保活运行中（PID " + awake.pid + (awake.since ? "，自 " + new Date(awake.since).toLocaleTimeString() : "") + "）：阻止熄屏与 Modern Standby" + (awake.lockScreenGuarded ? "；锁屏守卫已开启（锁屏后不熄屏）" : "") + "。";
      setPill("pill ok sm", "保活运行中");
      if (tileSub) tileSub.textContent = "PID " + (awake.pid || "—") + (awake.lockScreenGuarded ? " · 锁屏守卫已开启" : " · 阻止熄屏与待机");
    } else {
      if (hint) hint.textContent = "已开启但保活未生效" + (awake.error ? "：" + awake.error : "（启动中…）");
      setPill("pill warn sm", "已开启 · 待生效");
      if (tileSub) tileSub.textContent = awake.error ? ("保活未生效：" + awake.error) : "保活进程启动中…";
    }
  }

  function renderIngress(ing, extraRules) {
    ing = ing || {};
    const st = $("ingress-status");
    const ta = $("ing-rules");
    const sec = $("ing-security");
    const rules = Array.isArray(extraRules) ? extraRules : [];
    if (ta && document.activeElement !== ta) {
      ta.value = rules.map(function (r) { return (r.hostname || "") + "=" + (r.service || "http://127.0.0.1:" + (ing.proxyPort || 3486)); }).join("\\n");
    }
    const list = Array.isArray(ing.ingress) ? ing.ingress : [];
    if (st) {
      st.textContent = ing.exists
        ? ("config.yml 共 " + list.length + " 条 ingress · 主机 " + (ing.hostnames || []).length + " 个")
        : ("未找到 config.yml：" + (ing.configPath || "—"));
    }
    if (sec) {
      const w = (ing.security && Array.isArray(ing.security.warnings)) ? ing.security.warnings : [];
      sec.textContent = w.length ? w.map(function (x) { return "⚠ " + x.message; }).join(" ") : (list.length ? "安全校验通过：无直接暴露网关或缺失兜底规则。" : "尚未配置 ingress 规则。");
    }
    const shortIng = $("short-ingress-status");
    if (shortIng) shortIng.textContent = ing.exists ? (list.length + " 条 ingress · " + (ing.hostnames || []).length + " 个主机") : "未找到 config.yml";
  }

  function renderDiagnose(diag) {
    diag = diag || {};
    const sum = $("diag-summary");
    const detail = $("diag-detail");
    if (sum) sum.textContent = diag.summary || "点击运行诊断";
    if (detail) {
      const lines = [];
      const pe = diag.proxyEnv || {};
      if (pe.enabled) lines.push("系统代理：" + pe.activeProxy + (pe.uncovered && pe.uncovered.length ? "（未排除：" + pe.uncovered.map(function (x) { return x.host; }).join(", ") + "）" : "（NO_PROXY 已覆盖）"));
      else lines.push("系统代理：未设置");
      if (pe.clashRules) lines.push("Clash TUN 直连规则：" + pe.clashRules.split("\\n").slice(1, 5).join(" / ") + " …");
      if (Array.isArray(diag.errorAttribution) && diag.errorAttribution.length) {
        lines.push("近期错误归因：" + diag.errorAttribution.map(function (e) { return e.summary + "×" + e.count; }).join("；"));
      }
      detail.textContent = lines.join(" · ");
    }
    const shortDiag = $("short-diag-status");
    if (shortDiag) shortDiag.textContent = diag.summary || "点击运行诊断";
  }

  function renderClientEdge(ce) {
    ce = ce || {};
    const scan = ce.scan || {};
    const pref = ce.preferred || {};
    const bench = ce.benchmark || null;
    const hostEl = $("ce-host");
    const ipsEl = $("ce-ips");
    if (hostEl && document.activeElement !== hostEl) hostEl.value = scan.host || pref.host || "";
    if (ipsEl && document.activeElement !== ipsEl) ipsEl.value = (pref.ips || []).join(", ");
    const st = $("ce-status");
    const res = $("ce-result");
    if (st) {
      if (scan.running) st.textContent = "扫描中… 已测 " + (scan.tested || 0) + " / " + (scan.total || 0);
      else if (pref.host && (pref.ips || []).length) {
        st.textContent = "当前优选：" + pref.host + " → " + pref.ips.join(", ") + (pref.lastCheckAt ? " · 上次巡检：" + (pref.lastCheckOk ? "通过" : "异常") : "");
      } else if (scan.host && (scan.results || []).length) {
        st.textContent = "上次扫描 " + scan.host + "：可用 " + (scan.availableCount || scan.results.length) + " / 共测 " + (scan.total || 0) + " · P50=" + (scan.p50 || "—") + "ms";
      } else st.textContent = "尚未扫描客户端入口优选 IP";
    }
    if (res) {
      const alerts = Array.isArray(pref.alerts) ? pref.alerts : [];
      const results = Array.isArray(scan.results) ? scan.results : [];
      const entries = (bench && Array.isArray(bench.entries)) ? bench.entries : [];
      const blocks = [];

      if (alerts.length) {
        const danger = alerts.some(function (a) { return a && (a.level === "error" || a.level === "danger"); });
        const alertLines = alerts.map(function (a) { return '<div>' + esc((a && a.message) || "优选 IP 巡检告警") + '</div>'; }).join("");
        blocks.push('<div class="ce-alert' + (danger ? " danger" : "") + '"><svg class="icon"><use href="#i-alert"/></svg><div><b>巡检告警</b>' + alertLines + '</div></div>');
      }

      let kpiHtml = "";
      let scanPanelHtml = "";
      let benchHtml = "";

      if (entries.length) {
        const okEntries = entries.filter(function (e) { return e && e.ok && e.avgMs != null; });
        const maxAvg = okEntries.reduce(function (m, e) { return Math.max(m, Number(e.avgMs) || 0); }, 0) || 1;
        const fastestEntry = okEntries.slice().sort(function (a, b) { return Number(a.avgMs) - Number(b.avgMs); })[0] || null;
        const fastestId = bench && bench.fastestId ? bench.fastestId : (fastestEntry && fastestEntry.id);
        const fastestMs = fastestEntry ? Number(fastestEntry.avgMs) : null;
        const rows = entries.map(function (e) {
          const ok = !!(e && e.ok && e.avgMs != null);
          const ms = ok ? Number(e.avgMs) : null;
          const isBest = ok && ((fastestId && e.id === fastestId) || (fastestMs != null && ms === fastestMs));
          const pct = e ? e.vsBaselinePct : null;
          const isBaseline = pct === 0 || !!(bench && bench.baselineId && e && e.id === bench.baselineId);
          let cls = "ce-bench-row";
          if (isBest) cls += " best";
          else if (isBaseline) cls += " baseline";
          else if (ok) cls += (pct != null && pct < 0 ? " slow" : " fast");
          const width = ok ? Math.max(6, Math.min(100, Math.round((ms / maxAvg) * 100))) : 0;
          let badge = '<span class="pill sm">—</span>';
          if (!ok) badge = '<span class="pill danger sm">失败</span>';
          else if (isBaseline && !isBest) badge = '<span class="pill sm">基线</span>';
          else if (pct != null && pct !== 0) badge = '<span class="pill ' + (pct > 0 ? "ok" : "danger") + ' sm">' + (pct > 0 ? "快 " : "慢 ") + esc(Math.abs(pct)) + '%</span>';
          else if (isBest) badge = '<span class="pill ok sm">最快</span>';
          const nameTag = isBest ? ' <span class="tag ok">最快</span>' : "";
          const valueHtml = ok ? ('<b>' + esc(Math.round(ms)) + '</b> ms') : ('<b>—</b> ' + esc((e && e.error) || "失败"));
          return '<div class="' + cls + '">' +
            '<div class="ce-bench-top"><span class="ce-bench-name">' + esc((e && (e.label || e.id)) || "入口") + nameTag + '</span>' +
            '<span class="ce-bench-val">' + valueHtml + '</span></div>' +
            '<div class="ce-bench-bar"><i style="width:' + width + '%"></i></div>' + badge + '</div>';
        }).join("");
        const note = fastestEntry ? ("最快 " + (fastestEntry.label || fastestEntry.id || "入口") + " · " + Math.round(Number(fastestEntry.avgMs)) + "ms") : "数值越小越快";
        benchHtml = '<div class="ce-panel">' +
          '<div class="ce-panel-head"><span class="ce-panel-title"><svg class="icon"><use href="#i-activity"/></svg>多入口对比测速</span><span class="ce-panel-note">' + esc(note) + '</span></div>' +
          '<div class="ce-bench-list">' + rows + '</div></div>';
      }

      if (results.length) {
        const valid = results.filter(function (r) { return r && Number.isFinite(Number(r.ms)); });
        const sorted = valid.slice().sort(function (a, b) { return Number(a.ms) - Number(b.ms); });
        const top = sorted.slice(0, 6);
        if (top.length) {
          const fastest = top[0];
          const kpis = [];
          kpis.push('<div class="ce-kpi"><span>最快延迟</span><b>' + esc(fastest.ms) + '<small>ms</small></b><em>' + esc(fastest.ip || "—") + '</em></div>');
          if (scan.total != null || scan.availableCount != null) {
            const avail = scan.availableCount != null ? scan.availableCount : results.length;
            const total = scan.total != null ? scan.total : "—";
            kpis.push('<div class="ce-kpi"><span>可用节点</span><b>' + esc(avail) + '<small>/ ' + esc(total) + '</small></b><em>已测可用 / 共测</em></div>');
          }
          if (scan.p50 != null) kpis.push('<div class="ce-kpi"><span>P50 延迟</span><b>' + esc(scan.p50) + '<small>ms</small></b><em>中位响应</em></div>');
          if (scan.p95 != null) kpis.push('<div class="ce-kpi"><span>P95 延迟</span><b>' + esc(scan.p95) + '<small>ms</small></b><em>长尾响应</em></div>');
          const cards = top.map(function (r, i) {
            const ms = Number(r.ms) || 0;
            const width = Math.max(18, Math.min(100, Math.round((Number(fastest.ms) / (ms || 1)) * 100)));
            return '<button type="button" class="ce-ip-card' + (i === 0 ? " top1" : "") + '" data-ce-copy="' + esc(r.ip || "") + '" title="点击复制 IP ' + esc(r.ip || "") + '">' +
              '<span class="ce-ip-top"><span class="ce-rank">#' + (i + 1) + (i === 0 ? '<span class="ce-rank-sub"> 首选</span>' : '') + '</span><span class="ce-ip-ms"><b>' + esc(r.ms) + '</b> ms</span></span>' +
              '<span class="ce-ip-addr">' + esc(r.ip || "—") + '</span>' +
              '<span class="ce-ip-bar"><i style="width:' + width + '%"></i></span></button>';
          }).join("");
          kpiHtml = '<div class="ce-kpis">' + kpis.join("") + '</div>';
          scanPanelHtml = '<div class="ce-panel">' +
            '<div class="ce-panel-head"><span class="ce-panel-title"><svg class="icon"><use href="#i-globe"/></svg>Top IP 候选</span><span class="ce-panel-note">按延迟排序 · 点击复制</span></div>' +
            '<div class="ce-ip-grid">' + cards + '</div></div>';
        }
      }

      if (kpiHtml) blocks.push(kpiHtml);
      if (scanPanelHtml || benchHtml) {
        const gridCls = "ce-grid" + (scanPanelHtml && benchHtml ? "" : " single");
        blocks.push('<div class="' + gridCls + '">' + scanPanelHtml + benchHtml + '</div>');
      }

      if (scan.hostsSnippet) {
        blocks.push('<div class="ce-hosts">' +
          '<div class="ce-hosts-head"><span class="ce-panel-title"><svg class="icon"><use href="#i-file"/></svg>hosts 片段 <span class="pill ok sm">已生成</span></span>' +
          '<button class="btn outline xs" type="button" data-ce-copy-snippet><svg class="icon sm"><use href="#i-copy"/></svg>复制 hosts</button></div>' +
          '<pre class="pre-box">' + esc(scan.hostsSnippet) + '</pre></div>');
      }

      if (!blocks.length) {
        res.innerHTML = '<div class="ce-empty">扫描优选 IP 或运行多入口对比测速后，这里会展示 Top IP 候选、延迟对比与 hosts 片段。</div>';
      } else {
        res.innerHTML = '<div class="ce-visual">' + blocks.join("") + '</div>';
        Array.prototype.forEach.call(res.querySelectorAll("[data-ce-copy]"), function (b) {
          b.onclick = function () { copyText(b.getAttribute("data-ce-copy")); };
        });
        Array.prototype.forEach.call(res.querySelectorAll("[data-ce-copy-snippet]"), function (b) {
          b.onclick = function () { copyText(scan.hostsSnippet || ""); };
        });
      }
    }
    const shortCe = $("short-ce-status");
    if (shortCe) {
      if (scan.running) shortCe.textContent = "扫描中… 已测 " + (scan.tested || 0) + " / " + (scan.total || 0);
      else if (pref.host && (pref.ips || []).length) shortCe.textContent = "已保存优选 · " + (pref.lastCheckAt ? (pref.lastCheckOk ? "巡检通过" : "巡检异常") : "待巡检");
      else if (scan.host && (scan.results || []).length) shortCe.textContent = "已扫描 · 可用 " + (scan.availableCount || scan.results.length);
      else shortCe.textContent = "尚未扫描客户端入口优选 IP";
    }
  }

  function renderAccountsSync(s) {
    s = s || {};
    const acc = s.accounts || {};
    const sync = s.sync || {};
    const cfg = sync.config || {};
    const tag = $("as-status-tag");
    const statusMap = {
      synced: ["已同步", "ok"],
      pending: ["待同步", "warn"],
      syncing: ["同步中", "warn"],
      discovering: ["发现中", "warn"],
      drift: ["发现漂移", "warn"],
      conflict: ["需确认接管", "warn"],
      waiting: ["等待证书", "warn"],
      propagating: ["等待解析生效", "warn"],
      auth_expired: ["登录失效", "danger"],
      error: ["同步失败", "danger"],
      paused: ["自动同步已关闭", ""],
      unlinked: ["未连接", ""],
    };
    const stMeta = statusMap[sync.status] || [sync.status || "未连接", ""];
    if (tag) {
      tag.textContent = stMeta[0];
      tag.className = "tag" + (stMeta[1] ? " " + stMeta[1] : "");
    }
    const metaEl = $("as-sync-meta");
    if (metaEl) {
      const parts = [];
      parts.push("状态：" + (sync.headline || stMeta[0]));
      if (sync.lastSyncAt) parts.push("上次同步 " + new Date(sync.lastSyncAt).toLocaleString());
      if (sync.nextCheckAt) parts.push("下次巡检 " + new Date(sync.nextCheckAt).toLocaleTimeString());
      if (sync.resources && sync.resources.length) parts.push("资源 " + sync.resources.length + " 项");
      if (sync.lastError) parts.push("错误：" + sync.lastError);
      metaEl.textContent = parts.join(" · ");
    }
    const accCount = Array.isArray(acc.accounts) ? acc.accounts.length : 0;
    const resCount = Array.isArray(sync.resources) ? sync.resources.length : 0;
    const tileSyncPill = $("tile-sync-pill");
    if (tileSyncPill) {
      tileSyncPill.className = "pill sm" + (stMeta[1] ? " " + stMeta[1] : "");
      tileSyncPill.textContent = stMeta[0];
    }
    const tileSyncSub = $("tile-sync-sub");
    if (tileSyncSub) tileSyncSub.textContent = (accCount || resCount) ? (accCount + " 个账号 · " + resCount + " 项托管资源") : "未连接账号，登录后自动同步";
    const tabSyncCount = $("tab-sync-count");
    if (tabSyncCount) {
      const cn = resCount || accCount;
      tabSyncCount.textContent = cn ? String(cn) : "";
      tabSyncCount.hidden = !cn;
    }
    const accBox = $("as-accounts");
    if (accBox) {
      const list = Array.isArray(acc.accounts) ? acc.accounts : [];
      if (!list.length) {
        accBox.innerHTML = '<div class="hint">尚未登录任何账号。登录后自动读取 zone、隧道与 DNS 记录并填充本机配置（凭据只保存在本机）。</div>';
      } else {
        accBox.innerHTML = list.map(function (a) {
          const statusText = a.status === "connected" ? "已连接" : (a.status === "expired" ? "登录已失效" : "异常");
          const cls = a.status === "connected" ? "ok" : "danger";
          const zones = (a.zones || []).map(function (z) { return z.name; }).join(" / ") || "无 zone";
          const name = a.provider === "cloudflare" ? "Cloudflare" : (a.provider === "clouddns" ? "ClouDNS" : (a.provider === "dnspod" ? "DNSPod" : (a.provider === "aliyun" ? "阿里云 DNS" : a.provider)));
          const provCls = a.provider === "cloudflare" ? "orange" : (a.provider === "clouddns" ? "blue" : (a.provider === "dnspod" ? "green" : (a.provider === "aliyun" ? "purple" : "blue")));
          const iconId = a.provider === "cloudflare" ? "i-cloud" : "i-globe";
          const safeName = a.provider === "digitalocean" ? "DigitalOcean" : (name || a.provider || "账号");
          return '<div class="account-card">' +
            '<div class="account-head"><div class="account-id"><span class="orb ' + provCls + '"><svg class="icon lg"><use href="#' + iconId + '"/></svg></span>' +
            '<div><b>' + esc(safeName) + ' · ' + esc(a.label || "") + '</b><span>' + esc(a.authType || "API") + ' · zone：' + esc(zones) + '</span></div></div>' +
            '<span class="pill ' + cls + ' sm"><i class="dot"></i>' + statusText + '</span></div>' +
            '<div class="account-line">校验：' + esc(a.lastVerifiedAt ? new Date(a.lastVerifiedAt).toLocaleString() : "—") + (a.error ? ' · ' + esc(a.error) : "") + '</div>' +
            '<div class="account-actions">' +
            '<button class="btn outline sm" type="button" data-as-acc-reconnect="' + esc(a.id) + '">重新登录</button>' +
            '<button class="btn ghost sm" type="button" data-as-acc-disconnect="' + esc(a.id) + '">断开</button>' +
            '</div></div>';
        }).join("");
      }
    }
    const afBox = $("as-autofill-box");
    if (afBox) {
      const af = sync.autofill || {};
      const items = Array.isArray(af.items) ? af.items : [];
      if (af.hasSuggestion || items.length) {
        let html = '<h4>发现可自动填充的配置（只读发现，确认后写入本机）</h4>';
        if (items.length) {
          html += items.map(function (it) {
            const local = Array.isArray(it.local) ? (it.local.join(", ") || "未配置") : (it.local || "未配置");
            const disc = Array.isArray(it.discovered) ? (it.discovered.join(", ") || "未发现") : (it.discovered || "未发现");
            const st = it.status === "same" ? "一致" : it.status === "new" ? "可填充" : it.status === "diff" ? "与本机不同" : "仅本机";
            return '<div class="as-row"><span>' + esc(it.label || it.field) + ' <span class="as-pill ' + (it.status === "same" ? "ok" : "warn") + '">' + st + '</span></span>' +
              '<span class="mono">本机：' + esc(local) + ' → 发现：' + esc(disc) + '</span></div>';
          }).join("");
        }
        html += '<div class="line" style="margin-top:8px"><button class="btn act primary" type="button" id="as-apply-autofill">填充本机配置并同步</button></div>';
        afBox.innerHTML = html;
        afBox.hidden = false;
      } else {
        afBox.hidden = true;
        afBox.innerHTML = "";
      }
    }
    const resBox = $("as-resources");
    if (resBox) {
      const list = Array.isArray(sync.resources) ? sync.resources : [];
      if (!list.length) {
        resBox.hidden = true;
        resBox.innerHTML = "";
      } else {
        let html = '<h4>托管资源与解析同步（' + list.length + ' 项）</h4>';
        html += list.map(function (r) {
          const cls = r.status === "synced" ? "ok" : (r.status === "conflict" || r.status === "drift" || r.status === "pending" || r.status === "waiting" ? "warn" : "danger");
          const btn = (r.status === "conflict" || r.status === "drift" || r.status === "pending")
            ? '<button class="btn act" type="button" data-as-sync-key="' + esc(r.key) + '">修复 / 确认</button>'
            : (r.managed ? '<button class="btn act" type="button" data-as-release-key="' + esc(r.key) + '">释放</button>' : '');
          return '<div class="as-row"><div><b>' + esc(r.name || "") + '</b> <span class="as-pill ' + cls + '">' + esc(r.statusText || r.status || "") + '</span>' +
            '<div class="mono">期望：' + esc(r.desired || "—") + ' · 实际：' + esc(r.actual || "—") + (r.message ? ' · ' + esc(r.message) : '') + '</div></div>' +
            '<div class="acts">' +
            '<select class="input sm" data-as-policy-key="' + esc(r.key) + '" aria-label="资源同步策略" style="width:auto">' +
            '<option value="auto"' + ((r.policy || "auto") === "auto" ? " selected" : "") + '>自动</option>' +
            '<option value="notify"' + (r.policy === "notify" ? " selected" : "") + '>仅提示</option>' +
            '<option value="manual"' + (r.policy === "manual" ? " selected" : "") + '>暂停自动</option>' +
            '</select>' + btn + '</div></div>';
        }).join("");
        resBox.innerHTML = html;
        resBox.hidden = false;
      }
    }
    const nf = sync.notifications || {};
    const notifItems = Array.isArray(nf.items) ? nf.items : [];
    const notifUnread = Number(nf.unread) || 0;
    const tabActivityCount = $("tab-activity-count");
    if (tabActivityCount) {
      tabActivityCount.textContent = notifUnread > 0 ? String(notifUnread) : "";
      tabActivityCount.hidden = !(notifUnread > 0);
    }
    const notifBox = $("as-notifications");
    if (notifBox) {
      let html = '<h4><span class="as-box-title"><svg class="icon"><use href="#i-bell"/></svg>通知' +
        (notifItems.length ? ' <span class="as-pill ' + (notifUnread > 0 ? "warn" : "ok") + '">' + (notifUnread > 0 ? notifUnread + " 条未读" : "全部已读") + '</span>' : '') +
        '</span>' +
        (notifUnread > 0 ? '<button class="btn act" type="button" id="as-notify-read-all">全部标为已读</button>' : '') + '</h4>';
      if (!notifItems.length) {
        html += '<div class="as-empty">暂无通知。账号连接、DNS 同步或优选巡检出现异常时会在这里提醒。</div>';
      } else {
        html += notifItems.slice(0, 8).map(function (n) {
          const lv = n.level === "error" ? "danger" : (n.level === "warn" ? "warn" : "ok");
          return '<div class="as-row' + (n.read ? "" : " unread") + '"><div><b>' + esc(n.title || "") + '</b> <span class="as-pill ' + lv + '">' + (n.read ? "已读" : "未读") + '</span>' +
            '<div class="mono">' + esc(n.message || "") + (n.at ? ' · ' + esc(new Date(n.at).toLocaleString()) : '') + '</div></div>' +
            (n.read ? '' : '<div class="acts"><button class="btn act" type="button" data-as-notify-read="' + esc(n.id) + '">标为已读</button></div>') +
            '</div>';
        }).join("");
      }
      notifBox.innerHTML = html;
      notifBox.hidden = false;
    }
    const histBox = $("as-history");
    if (histBox) {
      const list = Array.isArray(sync.history) ? sync.history : [];
      const shown = list.slice(0, 8);
      let html = '<h4><span class="as-box-title"><svg class="icon"><use href="#i-clock"/></svg>同步历史' +
        (list.length ? ' <span class="as-pill">' + (list.length > shown.length ? '最近 ' + shown.length + ' 次 / 共 ' + list.length + ' 次' : '最近 ' + shown.length + ' 次') + '</span>' : '') +
        '</span></h4>';
      if (!shown.length) {
        html += '<div class="as-empty">暂无同步历史。连接 DNS 账号并执行同步后，记录会显示在这里。</div>';
      } else {
        html += shown.map(function (h) {
          const st = h.status === "synced" ? "ok" : (h.status === "conflict" || h.status === "waiting" || h.status === "blocked" ? "warn" : "danger");
          let btn = "";
          if (h.rolledBackAt) btn = '<span class="as-pill">已回滚</span>';
          else if (h.rollbackable && /^run_/.test(h.id || "")) btn = '<button class="btn act" type="button" data-as-rollback="' + esc(h.id) + '">回滚</button>';
          else if (h.rollbackReason) btn = '<span class="as-pill" title="' + esc(h.rollbackReason) + '">不可回滚</span>';
          return '<div class="as-row"><div><b>' + esc(new Date(h.at || h.startedAt || Date.now()).toLocaleString()) + '</b> ' +
            '<span class="as-pill ' + st + '">' + esc(h.status || "") + '</span>' +
            '<div class="mono">' + esc(h.trigger || "") + (h.message ? ' · ' + esc(h.message) : '') + (h.rollbackOf ? ' · 回滚自 ' + esc(h.rollbackOf) : '') + '</div></div>' +
            '<div class="acts">' + btn + '</div></div>';
        }).join("");
      }
      histBox.innerHTML = html;
      histBox.hidden = false;
    }
    const setChk = function (id, val) {
      const el = $(id);
      if (el && document.activeElement !== el) el.checked = !!val;
    };
    setChk("as-enabled", cfg.enabled !== false);
    setChk("as-notify-mode", cfg.mode === "notify");
    setChk("as-auto-refresh", cfg.autoRefreshPreferred === true);
    const intervalEl = $("as-interval");
    if (intervalEl && document.activeElement !== intervalEl) intervalEl.value = String(cfg.intervalSec || 300);
    const scopes = cfg.scopes || {};
    setChk("as-scope-primary", scopes.primaryDns !== false);
    setChk("as-scope-ingress", scopes.ingressDns !== false);
    setChk("as-scope-saas", scopes.saasPreferred !== false);
    setChk("as-scope-ip", scopes.syncPreferredIps !== false);
    const afCfg = cfg.autofill || {};
    setChk("as-af-login", afCfg.autoFillOnLogin !== false);
    setChk("as-af-adopt", afCfg.adoptMatching !== false);
    const winCfg = cfg.window || {};
    setChk("as-window-enabled", winCfg.enabled === true);
    const wsEl = $("as-window-start");
    if (wsEl && document.activeElement !== wsEl) wsEl.value = winCfg.start || "00:00";
    const weEl = $("as-window-end");
    if (weEl && document.activeElement !== weEl) weEl.value = winCfg.end || "23:59";
    const wgEl = $("as-write-gap");
    if (wgEl && document.activeElement !== wgEl) wgEl.value = String(Number.isFinite(Number(cfg.writeGapMs)) ? Number(cfg.writeGapMs) : 60);
  }

  function renderRobustness(autostart, cli, pinggy) {
    autostart = autostart || {};
    cli = cli || {};
    pinggy = pinggy || {};
    const st = $("autostart-status");
    if (st) st.textContent = autostart.note || "尚未体检";
    const box = $("cli-guide-box");
    if (box && box.style.display !== "none") {
      box.textContent = (cli.steps || []).map(function (step) {
        return (step.done ? "[完成] " : "[待做] ") + step.title + "\\n" + step.command + (step.note ? "\\n  # " + step.note : "");
      }).join("\\n\\n");
    }
    const pst = $("pinggy-status");
    const pStart = $("pinggy-start");
    const pStop = $("pinggy-stop");
    if (pst) {
      if (pinggy.running) {
        pst.textContent = "运行中：" + (pinggy.url || "等待分配地址…") + (pinggy.remainingMinutes ? " · 剩余约 " + pinggy.remainingMinutes + " 分钟" : "");
      } else {
        pst.textContent = pinggy.error ? ("未运行（" + pinggy.error + "）") : "未启动";
      }
    }
    if (pStart) pStart.disabled = !!pinggy.running;
    if (pStop) pStop.disabled = !pinggy.running;
    const shortAuto = $("short-autostart-status");
    if (shortAuto) shortAuto.textContent = autostart.note || "尚未体检";
    const shortPinggy = $("short-pinggy-status");
    if (shortPinggy) shortPinggy.textContent = pinggy.running ? ("运行中 · " + (pinggy.url || "等待分配地址")) : "未启动 · 60 分钟临时通道";
  }

  function renderConcurrency(c) {
    c = c || {};
    const list = Array.isArray(c.list) ? c.list : [];
    const active = Number(c.active) || 0;
    const badge = $("conc-badge");
    if (badge) {
      badge.className = "badge" + (active > 0 ? " ok" : "");
      badge.textContent = active > 0 ? "实时 · " + active + " 并发" : "空闲";
    }
    const dot = $("conc-dot");
    if (dot) dot.className = "dot" + (active > 0 ? " ok" : "");
    if ($("conc-active")) $("conc-active").textContent = String(active);
    if ($("conc-peak")) $("conc-peak").textContent = String(Number(c.peak) || 0);
    if ($("conc-window-peak")) $("conc-window-peak").textContent = String(Number(c.windowPeak) || 0);
    if ($("conc-total")) $("conc-total").textContent = String(Number(c.total) || 0);
    if ($("conc-done")) $("conc-done").textContent = String(Number(c.completed) || 0);

    const svg = $("conc-chart");
    if (svg) {
      const samples = Array.isArray(c.samples) ? c.samples : [];
      const cutoff = Date.now() - 30 * 60 * 1000;
      const pts = samples.filter((x) => x && Number(x.t) >= cutoff);
      const W = 900, H = 120, P = 6;
      if (!pts.length) {
        svg.innerHTML = '<text x="450" y="66" text-anchor="middle" class="conc-empty">暂无采样数据</text>';
      } else {
        const maxV = Math.max(1, ...pts.map((x) => Number(x.active) || 0));
        const step = W / Math.max(1, pts.length - 1);
        const coords = pts.map((x, i) => ({
          x: pts.length === 1 ? W / 2 : i * step,
          y: P + (1 - (Number(x.active) || 0) / maxV) * (H - P * 2),
        }));
        let line = "M " + coords[0].x.toFixed(1) + " " + coords[0].y.toFixed(1);
        for (let i = 1; i < coords.length; i++) {
          line += " H " + coords[i].x.toFixed(1) + " V " + coords[i].y.toFixed(1);
        }
        const area = line + " L " + coords[coords.length - 1].x.toFixed(1) + " " + (H - P) +
          " L " + coords[0].x.toFixed(1) + " " + (H - P) + " Z";
        svg.innerHTML = '<path class="conc-area" d="' + area + '"/><path class="conc-line" d="' + line + '"/>';
      }
    }

    const box = $("conc-list");
    if (!box) return;
    if (!list.length) {
      box.innerHTML = '<div class="hint">当前没有活跃请求。</div>';
      return;
    }
    box.innerHTML = list.slice(0, 8).map(function (r) {
      const elapsed = Math.max(0, Math.round((Date.now() - (Number(r.startedAt) || Date.now())) / 1000));
      return '<div class="conc-item">' +
        '<span class="conc-key">' + esc(r.keyName || "未命名密钥") + '</span>' +
        '<span class="conc-model mono">' + esc(r.model || "—") + '</span>' +
        '<span class="conc-path mono">' + esc(r.path || "—") + '</span>' +
        '<span class="conc-ip">' + esc(r.ip || "—") + '</span>' +
        '<span class="conc-elapsed">' + elapsed + 's</span>' +
        '</div>';
    }).join("") + (list.length > 8 ? '<div class="hint">另有 ' + (list.length - 8) + ' 个活跃请求…</div>' : "");
  }

  async function refresh() {
    const s = await (await fetch("/api/state")).json();
    const mode = s.tunnel.mode || "auto";
    const g = s.gradio || {};
    const isGradio = mode === "gradio";
    const activeUrl = isGradio ? g.url : s.tunnel.url;
    const alive = isGradio ? !!g.alive : !!s.tunnel.alive;
    const restarts = isGradio ? (g.restarts || 0) : s.tunnel.restarts;
    const probeOk = isGradio ? g.lastProbeOk : s.tunnel.lastProbeOk;
    currentTunnelMode = mode;

    $("t-dot").className = "dot" + (alive ? " ok pulse" : "");
    const badge = $("runBadge");
    if (badge) badge.className = "badge" + (alive ? " ok" : " warn");
    const runText = $("runText");
    if (runText) runText.textContent = alive ? "运行中" : "未在线";
    const heroPill = $("hero-state-pill");
    if (heroPill) heroPill.className = "pill" + (alive ? " ok" : " warn");
    const heroStateText = $("hero-state-text");
    if (heroStateText) heroStateText.textContent = alive ? "运行中" : "未在线";
    const heroTitleA = $("hero-title-a");
    const heroTitleB = $("hero-title-b");
    if (heroTitleA) heroTitleA.textContent = alive ? "隧道在线，" : "隧道未在线，";
    if (heroTitleB) heroTitleB.textContent = alive ? "服务可访问" : "等待恢复";
    const heroProxyPill = $("hero-proxy-pill");
    if (heroProxyPill) heroProxyPill.textContent = "反代 " + s.proxy.port + (s.proxy.running ? " 运行中" : " 已停止");
    const tileProxyPill = $("tile-proxy-pill");
    if (tileProxyPill) {
      tileProxyPill.className = "pill sm" + (s.proxy.running ? " ok" : " warn");
      tileProxyPill.textContent = s.proxy.running ? "运行中" : "已停止";
    }
    const tileProxySub = $("tile-proxy-sub");
    if (tileProxySub) tileProxySub.textContent = "端口 " + s.proxy.port + " · 鉴权与模型白名单已就绪";

    const prefInfo = (s.clientEdge && s.clientEdge.preferred) || {};
    let prefEntryHost = String(prefInfo.host || "").trim().toLowerCase();
    if (prefEntryHost.indexOf("://") >= 0) prefEntryHost = prefEntryHost.split("://").pop();
    prefEntryHost = prefEntryHost.split("/")[0];
    if (isGradio) prefEntryHost = "";
    let callBase = prefEntryHost ? ("https://" + prefEntryHost) : (activeUrl || "");
    while (callBase.length > 1 && callBase.slice(-1) === "/") callBase = callBase.slice(0, -1);
    const callUrl = callBase ? callBase + "/v1" : "";
    $("t-base").textContent = callUrl || (isGradio ? "Gradio 隧道连接中…" : "尚未获得地址（等待 cloudflared 输出 / 或配置永久域名）");
    const heroEndpointBox = $("hero-endpoint-box");
    if (heroEndpointBox) heroEndpointBox.title = prefEntryHost ? ("优选入口 " + prefEntryHost + (activeUrl ? "（主隧道 " + activeUrl + " 同样可用）" : "")) : (activeUrl || "");
    const heroEndpointLabel = $("hero-endpoint-label");
    if (heroEndpointLabel) heroEndpointLabel.textContent = prefEntryHost ? "优选入口地址（OpenAI 兼容）" : "调用地址（OpenAI 兼容）";
    const heroEntryTag = $("hero-entry-tag");
    if (heroEntryTag) heroEntryTag.hidden = !prefEntryHost;

    const permanent = !!(s.tunnel.permanent || s.config.permanentDomain);
    const modeTag = $("tunnelModeTag");
    modeTag.textContent = isGradio ? "Gradio 隧道" : permanent ? "永久隧道" : "临时隧道";
    modeTag.classList.toggle("accent", permanent || isGradio);
    const domainModePill = $("domain-mode-pill");
    if (domainModePill) {
      domainModePill.textContent = modeTag.textContent;
      domainModePill.classList.toggle("accent", permanent || isGradio);
    }
    const saveBtn = $("pd-save");
    if (saveBtn) saveBtn.classList.toggle("primary", permanent && !isGradio);

    const gradioBtn = $("gradioToggle");
    if (gradioBtn) gradioBtn.textContent = isGradio ? "切回自动隧道" : "启用 Gradio 隧道";
    const shortGradio = $("short-gradio-status");
    if (shortGradio) shortGradio.textContent = isGradio ? ("运行中" + (g.url ? " · " + g.url : " · 连接中")) : "未启用 · 仅临时备用";

    const cf = s.cf || {};
    const cfNotice = $("cfNotice");
    if (cfNotice) cfNotice.hidden = !(cf.available === false && !permanent && !isGradio);
    const cfUp = s.cfUpdate || {};
    const cfUpdateNotice = $("cfUpdateNotice");
    if (cfUpdateNotice) {
      const show = !!cfUp.hasUpdate && cf.available !== false && cfUpdateNotice.getAttribute("data-dismissed") !== "1";
      cfUpdateNotice.hidden = !show;
      if (show) {
        $("cfUpdateTitle").textContent = "cloudflared 有新版本";
        $("cfUpdateBody").textContent = "当前 " + (cfUp.current || "?") + " → 最新 " + (cfUp.latest || "?") + "；更新后需重启 cloudflared 服务生效。";
      }
    }

    // 刷新页面/重开面板时安装仍在进行：把进度弹窗接回来
    const inst = s.install || {};
    if (inst.state === "running" && cfModal && cfModal.hidden) {
      cfModal.hidden = false;
      cfRender(inst);
      cfPoll();
    }

    const probeTxt = probeOk == null ? "—" : (probeOk ? "通过" : "失败");
    let meta = (alive ? "在线" : (activeUrl ? "失联 · 自动重启中" : "启动中")) +
      " · 重启 " + restarts + " 次 · 探测 " + probeTxt +
      " · 反代 " + s.proxy.port + (s.proxy.running ? " 运行中" : " 停止");
    if (isGradio) meta = "Gradio · " + meta.slice(meta.indexOf("· 重启") + 2);
    if (isGradio && g.error && !alive) meta += " · " + g.error;
    $("t-meta").textContent = meta;

    $("pd-input").value = s.config.permanentDomain || "";
    const detailMode = $("detail-mode");
    if (detailMode) detailMode.textContent = isGradio ? "Gradio 实验隧道" : (permanent ? "永久隧道" : "临时隧道");
    const detailTunnel = $("detail-tunnel-name");
    if (detailTunnel) detailTunnel.textContent = (s.service && s.service.tunnelName) || "—";
    const detailProxy = $("detail-proxy");
    if (detailProxy) detailProxy.textContent = "127.0.0.1:" + s.proxy.port;
    const detailCfg = $("detail-config-path");
    if (detailCfg) detailCfg.textContent = (s.service && s.service.configPath) || "—";
    const detailHost = $("detail-hostname");
    if (detailHost) detailHost.textContent = (s.service && s.service.hostname) || s.config.permanentDomain || (activeUrl ? String(activeUrl).split("://").pop().split("/")[0] : "—");
    renderService(s.service);
    renderAwake(s.awake);
    renderIngress(s.ingress, s.config && s.config.ingressRules);
    renderDiagnose(s.diagnose);
    renderClientEdge(s.clientEdge);
    renderAccountsSync(s);
    renderRobustness(s.autostart, s.tunnelCli, s.pinggy);
    renderConcurrency(s.concurrency);
    if (callUrl) qr($("t-qr"), callUrl);
    else $("t-qr").innerHTML = "";
    const qrWrap = $("t-qr-wrap");
    if (qrWrap) qrWrap.style.display = callUrl ? "" : "none";

    const L = s.lan;
    $("lan-url").textContent = L.lanUrl;
    $("lan-join").textContent = L.joinUrl;
    $("lan-on").className = L.lanOn ? "on" : "";
    $("lan-off").className = L.lanOn ? "" : "on";
    $("lan-note").textContent = "开关/密钥写入 Magpie 配置；若局域网仍连不上，请重启 Magpie 使监听地址生效。";
    $("lan-join-note").textContent = L.joinPasswordSet
      ? "加入密码：已设置"
      : "加入密码：未设置（建议在主设置里配置后再公开加入链接）";
    $("lan-allow").textContent = L.allowedAddressesNote;
    const lanProxyBox = $("lan-proxy");
    if (lanProxyBox) lanProxyBox.checked = L.lanProxyEnabled === true;
    const lanProxyUrl = $("lan-proxy-url");
    if (lanProxyUrl) {
      lanProxyUrl.textContent = L.lanProxyEnabled
        ? "反代地址：" + L.lanProxyUrl + (L.lanProxyRunning ? "（运行中）" : "（未监听" + (L.lanProxyError ? "：" + L.lanProxyError : "") + "）")
        : "";
    }
    const scfg = s.config || {};
    if ($("access-ip")) $("access-ip").value = (scfg.ipAllowlist || []).join(", ");
    if ($("access-cors")) $("access-cors").checked = scfg.corsEnabled === true;

    KEYS = s.keys || [];
    const tabKeysCount = $("tab-keys-count");
    if (tabKeysCount) { tabKeysCount.textContent = String(KEYS.length); tabKeysCount.hidden = !KEYS.length; }
    $("keys").innerHTML = KEYS.map(function (k, idx) {
      const initial = (k.name || "?").slice(0, 1);
      const ic = k.icon
        ? '<img class="key-avatar kicon" src="' + k.icon + '" alt="">'
        : '<span class="key-avatar' + (idx % 2 ? " blue" : "") + '">' + esc(initial) + '</span>';
      const expired = k.expiresAt && Date.parse(k.expiresAt) <= Date.now();
      const statusPill = k.enabled === false
        ? '<span class="pill sm">已停用</span>'
        : (expired ? '<span class="pill danger sm">已过期</span>' : '<span class="pill ok sm"><i class="dot"></i>启用中</span>');
      const policyBits = [];
      if (k.allowedModels && k.allowedModels.length) policyBits.push(k.allowedModels.length + " 模型");
      if (k.allowedPaths && k.allowedPaths.length) policyBits.push(k.allowedPaths.length + " 路径");
      if (k.allowedHosts && k.allowedHosts.length) policyBits.push(k.allowedHosts.length + " Host");
      if (k.allowedIps && k.allowedIps.length) policyBits.push(k.allowedIps.length + " IP");
      if (k.rpmLimit) policyBits.push(k.rpmLimit + "/分");
      if (k.dailyLimit) policyBits.push(k.dailyLimit + "/日");
      const policyTitle = policyBits.join(" · ") || "未设置限制";
      return '<article class="key-card">' +
        '<div class="key-top">' + ic +
        '<div class="key-main"><div class="key-name"><span class="kname" data-kid="' + k.id + '" title="点击重命名">' + esc(k.name) + '</span>' + statusPill + '<span class="tag">' + esc(policyTitle) + '</span></div>' +
        '<div class="key-sub">点击名称可重命名；单密钥策略与全局白名单叠加生效。</div></div>' +
        '<div class="key-count"><b>' + (k.callCount || 0) + '</b><span>次调用</span></div></div>' +
        '<div class="key-bottom"><span class="key-mask"><svg class="icon sm"><use href="#i-key"/></svg><span class="mono">' + esc(k.masked) + '</span></span>' +
        '<div class="key-actions">' +
        '<button class="btn outline xs" type="button" data-kpolicy="' + k.id + '" title="' + esc(policyTitle) + '"><svg class="icon sm"><use href="#i-shield"/></svg>策略</button>' +
        '<button class="btn tonal xs" type="button" data-kreveal="' + k.id + '"><svg class="icon sm"><use href="#i-eye"/></svg>查看</button>' +
        '<button class="btn ghost xs" type="button" data-kicon="' + k.id + '"><svg class="icon sm"><use href="#i-upload"/></svg>换图标</button>' +
        '<button class="btn ghost xs" type="button" data-kregen="' + k.id + '"><svg class="icon sm"><use href="#i-restart"/></svg>重新生成</button>' +
        '<button class="btn ghost xs" type="button" data-kdel="' + k.id + '"><svg class="icon sm"><use href="#i-trash"/></svg>删除</button>' +
        '</div></div></article>';
    }).join("") || '<div class="hint">暂无密钥，点击上方「签发新密钥」创建第一个客户端。</div>';
  }

  function logQueryString() {
    const params = new URLSearchParams();
    const key = ($("log-key") && $("log-key").value || "").trim();
    const model = ($("log-model") && $("log-model").value || "").trim();
    const status = ($("log-status") && $("log-status").value || "").trim();
    const path = ($("log-path") && $("log-path").value || "").trim();
    const hideNoise = $("log-hide-noise") && $("log-hide-noise").checked;
    if (key) params.set("key", key);
    if (model) params.set("model", model);
    if (status) params.set("status", status);
    if (path) params.set("path", path);
    if (hideNoise) params.set("hideNoise", "1");
    return params.toString();
  }

  async function refreshRequests() {
    const qs = logQueryString();
    const d = await (await fetch("/api/requests" + (qs ? "?" + qs : ""))).json();
    const rows = d.recent || [];
    const agg = d.aggregate || {};

    const rejected = rows.filter(function (r) { return (r.status || 0) >= 400 && r.status !== 499; }).length;
    const canceled = rows.filter(function (r) { return r.status === 499; }).length;
    const totalMs = rows.reduce(function (a, r) { return a + (r.ms || 0); }, 0);
    $("log-total").textContent = String(rows.length);
    $("log-rejected").textContent = String(rejected);
    if ($("log-canceled")) $("log-canceled").textContent = String(canceled);
    $("log-avg").textContent = rows.length ? (totalMs / rows.length / 1000).toFixed(1) + "s" : "—";
    if ($("log-p95")) $("log-p95").textContent = agg.total ? ((agg.p95 || 0) / 1000).toFixed(1) + "s" : "—";
    if ($("log-tokens")) $("log-tokens").textContent = String((agg.inTokens || 0) + (agg.outTokens || 0));

    $("recent").innerHTML = rows.map(function (r) {
      const cls = r.status >= 500 ? "s5" : r.status >= 400 ? "s4" : r.status >= 300 ? "s3" : r.status >= 200 ? "s2" : "";
      const t = (r.t || "").replace("T", " ").slice(5, 19);
      const detail = [
        r.ip ? "IP " + r.ip : "",
        r.path || "",
        (r.in || r.out) ? "tokens " + (r.in || 0) + "→" + (r.out || 0) : "",
        r.requestedModel ? "别名 " + r.requestedModel : "",
        r.aborted ? "aborted=" + r.aborted + (r.phase ? "(" + r.phase + ")" : "") : "",
        r.ua || "",
      ].filter(Boolean).join(" · ");
      return '<div class="logrow"><div class="logline">' +
        '<span class="lt">' + esc(t) + '</span>' +
        '<span class="lk">' + esc(r.keyName || "(无效)") + '</span>' +
        '<span class="lm">' + esc(r.model || "") + '</span>' +
        '<span class="st ' + cls + '">' + (r.status || "—") + '</span>' +
        '<span class="ld">' + ((r.ms || 0) / 1000).toFixed(1) + 's</span>' +
        '</div><div class="logmeta">' + esc(detail) + '</div></div>';
    }).join("") || '<div class="hint" style="padding:12px 0">暂无请求</div>';
  }

  /* ---------- 模型白名单 ---------- */
  let MODELS = [];
  let ALLOWED = [];
  let ENFORCE = true;
  let ONLY_SELECTED = false;
  let STALE = [];
  let KEYS = [];
  let POLICY_KEY_ID = null;

  async function refreshModels() {
    const d = await (await fetch("/api/models")).json();
    MODELS = d.models || [];
    ALLOWED = d.allowed || [];
    ENFORCE = d.enforceWhitelist;
    STALE = d.stale || [];
    $("enforce").checked = ENFORCE;
    const aliasBox = $("m-aliases");
    if (aliasBox) aliasBox.value = Object.keys(d.aliases || {}).length ? JSON.stringify(d.aliases, null, 2) : "";
    renderModels();
  }

  function renderModels() {
    const list = ONLY_SELECTED ? MODELS.filter(function (m) { return ALLOWED.indexOf(m.id) >= 0; }) : MODELS;
    $("models").innerHTML = list.map(function (m) {
      const sel = ALLOWED.indexOf(m.id) >= 0;
      const badges = (m.badges || []).map(function (b) {
        const cls = b === "免费" ? " free" : (b.indexOf("倍率") >= 0 || b.indexOf("×") >= 0 ? " accent" : "");
        return '<span class="badge' + cls + '">' + esc(b) + '</span>';
      }).join("");
      const nameHtml = m.name && m.name !== m.id ? '<span class="model-name">' + esc(m.name) + '</span>' : "";
      return '<button type="button" class="model' + (sel ? " selected" : "") + '" data-mid="' + esc(m.id) + '" aria-pressed="' + (sel ? "true" : "false") + '" title="' + esc(m.id) + ' · 右键复制">' +
        '<span class="check-circle"><svg class="icon"><use href="#i-check"/></svg></span>' +
        '<span class="model-body"><span class="model-id">' + esc(m.id) + '</span>' + nameHtml + '<span class="badges">' + badges + '</span></span></button>';
    }).join("") || '<div class="hint">' + (ONLY_SELECTED ? "尚未选择任何模型" : "未扫描到模型") + '</div>';

    const validCount = ALLOWED.filter(function (id) { return MODELS.some(function (m) { return m.id === id; }); }).length;
    $("m-count").textContent = (ONLY_SELECTED ? "仅所选 " : "已选 ") + validCount + "/" + MODELS.length + (STALE.length ? " · 失效 " + STALE.length : "");
    const tabModelsCount = $("tab-models-count");
    if (tabModelsCount) {
      tabModelsCount.textContent = validCount + "/" + MODELS.length;
      tabModelsCount.hidden = MODELS.length === 0;
    }
    const onlyBtn = $("m-only");
    if (onlyBtn) onlyBtn.classList.toggle("on", ONLY_SELECTED);
    const pruneBtn = $("m-prune");
    const staleNote = $("m-stale");
    if (staleNote) {
      if (STALE.length) {
        staleNote.style.display = "block";
        staleNote.textContent = "白名单中有 " + STALE.length + " 个失效模型（当前模型列表已不存在）：" + STALE.join("、");
      } else {
        staleNote.style.display = "none";
        staleNote.textContent = "";
      }
    }
    if (pruneBtn) pruneBtn.style.display = STALE.length ? "inline-flex" : "none";

    Array.prototype.forEach.call(document.querySelectorAll("[data-mid]"), function (el) {
      el.onclick = function (e) {
        if (e.target.tagName === "INPUT") return;
        toggleModel(el.getAttribute("data-mid"));
      };
      el.oncontextmenu = function (e) {
        e.preventDefault();
        copyText(el.getAttribute("data-mid"));
      };
    });
  }

  function toggleModel(id) {
    const i = ALLOWED.indexOf(id);
    if (i >= 0) ALLOWED.splice(i, 1);
    else ALLOWED.push(id);
    renderModels();
  }

  Array.prototype.forEach.call(document.querySelectorAll("[data-mf]"), function (b) {
    b.onclick = function () {
      const f = b.getAttribute("data-mf");
      if (f === "all") ALLOWED = MODELS.map(function (m) { return m.id; });
      if (f === "none") ALLOWED = [];
      if (f === "free") ALLOWED = MODELS.filter(function (m) { return m.free; }).map(function (m) { return m.id; });
      renderModels();
    };
  });

  const onlySelectedBtn = $("m-only");
  if (onlySelectedBtn) {
    onlySelectedBtn.onclick = function () {
      ONLY_SELECTED = !ONLY_SELECTED;
      renderModels();
    };
  }

  $("m-save").onclick = async function () {
    const r = await post("/api/whitelist", { allowed: ALLOWED, enforceWhitelist: $("enforce").checked });
    $("m-msg").textContent = r.ok ? "已保存（" + r.allowed.length + " 个）" : "保存失败";
    setTimeout(function () { $("m-msg").textContent = ""; }, 2000);
  };

  const pruneBtn = $("m-prune");
  if (pruneBtn) {
    pruneBtn.onclick = async function () {
      const r = await post("/api/whitelist/prune", {});
      $("m-msg").textContent = r.ok ? (r.removed && r.removed.length ? "已清理 " + r.removed.length + " 个失效模型" : "没有失效模型") : "清理失败";
      await refreshModels();
      setTimeout(function () { $("m-msg").textContent = ""; }, 2500);
    };
  }

  const aliasesSave = $("m-aliases-save");
  if (aliasesSave) {
    aliasesSave.onclick = async function () {
      const raw = ($("m-aliases").value || "").trim();
      let aliases = {};
      if (raw) {
        try { aliases = JSON.parse(raw); }
        catch (e) { $("m-aliases-msg").textContent = "JSON 格式无效"; return; }
      }
      if (!aliases || typeof aliases !== "object" || Array.isArray(aliases)) {
        $("m-aliases-msg").textContent = "请填写 JSON 对象";
        return;
      }
      const r = await post("/api/model-aliases", { aliases });
      $("m-aliases-msg").textContent = r.ok ? "已保存别名" : (r.error || "保存失败");
      setTimeout(function () { $("m-aliases-msg").textContent = ""; }, 2500);
    };
  }

  /* ---------- 隧道 ---------- */
  $("pd-save").onclick = async function () {
    const r = await post("/api/permanent-domain", { domain: $("pd-input").value });
    await refresh();
    toast(r.note || "已更新");
  };

  $("pd-clear").onclick = async function () {
    $("pd-input").value = "";
    await post("/api/permanent-domain", { domain: "" });
    await refresh();
    toast("已切回临时隧道");
  };

  const pdCheck = $("pd-check");
  if (pdCheck) {
    pdCheck.onclick = async function () {
      toast("正在检查永久域名配置…");
      try {
        const r = await (await fetch("/api/domain-check")).json();
        toast(r.summary || (r.ok ? "配置检查通过" : "配置检查失败"));
      } catch (e) {
        toast("检查失败：" + String((e && e.message) || e));
      }
    };
  }

  async function serviceAction(path, label) {
    try {
      toast("正在" + label + "…");
      const r = await post(path, {});
      if (r && r.canceled) toast("已取消管理员授权");
      else if (r && r.ok) toast(r.message || (label + "成功"));
      else if (r && r.needsElevation) toast("需要管理员权限，请重试并确认 UAC");
      else toast((r && r.error) || (label + "失败"));
      await refresh();
      if (r && r.ok) {
        let n = 0;
        const t = setInterval(async function () {
          n += 1;
          try { await refresh(); } catch (e) {}
          if (n >= 10) clearInterval(t);
        }, 1500);
      }
    } catch (e) {
      toast(label + "失败：" + String((e && e.message) || e));
    }
  }
  const svcStartBtn = $("svc-start");
  if (svcStartBtn) svcStartBtn.onclick = function () { serviceAction("/api/service/start", "启动服务"); };
  const svcStopBtn = $("svc-stop");
  if (svcStopBtn) svcStopBtn.onclick = function () { serviceAction("/api/service/stop", "停止服务"); };
  const svcRestartBtn = $("svc-restart");
  if (svcRestartBtn) svcRestartBtn.onclick = function () { serviceAction("/api/service/restart", "重启服务"); };
  const svcRepairBtn = $("svc-repair");
  if (svcRepairBtn) svcRepairBtn.onclick = function () {
    if (!confirm("修复/安装 cloudflared 服务需要管理员权限（将弹出 UAC），继续？")) return;
    serviceAction("/api/service/repair", "修复服务");
  };
  const svcAutoBox = $("svc-auto");
  if (svcAutoBox) svcAutoBox.onchange = async function () {
    try {
      await post("/api/service/auto", { on: !!svcAutoBox.checked });
      await refresh();
      toast(svcAutoBox.checked ? "已开启自动维护" : "已关闭自动维护");
    } catch (e) {}
  };
  const awakeBox = $("awake-on");
  if (awakeBox) awakeBox.onchange = async function () {
    try {
      const r = await post("/api/awake", { on: !!awakeBox.checked });
      await refresh();
      if (awakeBox.checked && r && r.awake && !r.awake.active) {
        toast("防休眠开启失败：" + ((r.awake && r.awake.error) || "保活进程未启动"));
      } else {
        toast(awakeBox.checked ? "已开启防休眠（屏幕保持常亮）" : "已关闭防休眠");
      }
    } catch (e) {}
  };

  $("t-probe").onclick = async function () {
    await post("/api/probe");
    await refresh();
  };

  const ingApplyBtn = $("ing-apply");
  if (ingApplyBtn) {
    ingApplyBtn.onclick = async function () {
      const raw = ($("ing-rules") && $("ing-rules").value) || "";
      const rules = raw.split(/\\r?\\n/).map(function (line) {
        line = line.trim();
        if (!line) return null;
        const idx = line.indexOf("=");
        if (idx < 0) return null;
        const hostname = line.slice(0, idx).trim();
        const service = line.slice(idx + 1).trim();
        if (!hostname || !service) return null;
        return { hostname: hostname, service: service };
      }).filter(Boolean);
      if (!confirm("保存多入口 ingress 会更新 config.yml 并同步/重启 cloudflared 服务（Windows 会弹出 UAC），继续？")) return;
      try {
        toast("正在应用多入口 ingress…");
        const r = await post("/api/ingress/apply", { rules: rules });
        if (r && r.canceled) toast("已取消管理员授权");
        else if (r && r.ok) toast(r.note || "多入口 ingress 已应用");
        else toast((r && (r.error || r.note)) || "应用失败");
        await refresh();
      } catch (e) {
        toast("应用失败：" + String((e && e.message) || e));
      }
    };
  }
  const diagRunBtn = $("diag-run");
  if (diagRunBtn) {
    diagRunBtn.onclick = async function () {
      try {
        toast("正在运行网络与安全诊断…");
        const r = await (await fetch("/api/diagnose")).json();
        renderDiagnose(r);
        toast(r.summary || "诊断完成");
      } catch (e) {
        toast("诊断失败：" + String((e && e.message) || e));
      }
    };
  }

  const ceScanBtn = $("ce-scan");
  if (ceScanBtn) {
    ceScanBtn.onclick = async function () {
      const host = (($("ce-host") && $("ce-host").value) || "").trim();
      if (!host) { toast("请先填写目标域名"); return; }
      ceScanBtn.disabled = true;
      toast("正在扫描客户端入口优选 IP…");
      try {
        const r = await post("/api/client-edge/scan", { host: host, timeoutMs: 1500, concurrency: 64, limit: 20 });
        if (r && r.ok) toast("扫描完成：可用 " + r.availableCount + " 个，最快 " + (r.results[0] ? r.results[0].ip + " " + r.results[0].ms + "ms" : "无"));
        else toast((r && r.error) || "扫描失败");
        await refresh();
      } catch (e) { toast("扫描失败：" + String((e && e.message) || e)); }
      finally { ceScanBtn.disabled = false; }
    };
  }
  const ceSaveBtn = $("ce-save");
  if (ceSaveBtn) {
    ceSaveBtn.onclick = async function () {
      const host = (($("ce-host") && $("ce-host").value) || "").trim();
      const rawIps = (($("ce-ips") && $("ce-ips").value) || "").trim();
      let ips = rawIps ? rawIps.split(/[,\\s]+/).filter(Boolean) : [];
      if (!ips.length) {
        try {
          const cur = await (await fetch("/api/client-edge")).json();
          ips = ((cur.scan && cur.scan.results) || []).slice(0, 3).map(function (x) { return x.ip; });
        } catch (e) {}
      }
      if (!host || !ips.length) { toast("请先填写域名并扫描或输入 IP"); return; }
      try {
        const r = await post("/api/client-edge/preferred", { host: host, ips: ips });
        toast(r.note || (r.ok ? "已保存优选 IP" : "保存失败"));
        await refresh();
      } catch (e) { toast("保存失败：" + String((e && e.message) || e)); }
    };
  }
  const ceCheckBtn = $("ce-check");
  if (ceCheckBtn) {
    ceCheckBtn.onclick = async function () {
      toast("正在巡检优选 IP…");
      try {
        const r = await post("/api/client-edge/check", {});
        toast(r.note || (r.ok ? "巡检通过" : (r.error || "巡检发现异常")));
        await refresh();
      } catch (e) { toast("巡检失败：" + String((e && e.message) || e)); }
    };
  }
  const ceBenchBtn = $("ce-bench");
  if (ceBenchBtn) {
    ceBenchBtn.onclick = async function () {
      ceBenchBtn.disabled = true;
      toast("正在对比测速各入口…");
      try {
        const r = await post("/api/benchmark", { rounds: 3 });
        if (r && r.ok) toast("对比完成：最快 " + (r.fastestId || "—"));
        else toast((r && r.error) || "对比测速失败");
        await refresh();
      } catch (e) { toast("对比失败：" + String((e && e.message) || e)); }
      finally { ceBenchBtn.disabled = false; }
    };
  }

  const autostartBtn = $("autostart-run");
  if (autostartBtn) {
    autostartBtn.onclick = async function () {
      try {
        toast("正在执行开机自启体检…");
        const r = await (await fetch("/api/autostart")).json();
        renderRobustness(r, null, null);
        toast(r.note || "体检完成");
        await refresh();
      } catch (e) { toast("体检失败：" + String((e && e.message) || e)); }
    };
  }
  const cliGuideBtn = $("cli-guide-btn");
  if (cliGuideBtn) {
    cliGuideBtn.onclick = function () {
      const box = $("cli-guide-box");
      if (!box) return;
      const show = box.style.display === "none";
      box.style.display = show ? "block" : "none";
      if (show) {
        fetch("/api/tunnel/cli-guide").then(function (r) { return r.json(); }).then(function (cli) {
          box.textContent = (cli.steps || []).map(function (step) {
            return (step.done ? "[完成] " : "[待做] ") + step.title + "\\n" + step.command + (step.note ? "\\n  # " + step.note : "");
          }).join("\\n\\n");
        }).catch(function () {});
      }
    };
  }
  const pinggyStartBtn = $("pinggy-start");
  if (pinggyStartBtn) {
    pinggyStartBtn.onclick = async function () {
      pinggyStartBtn.disabled = true;
      toast("正在启动 Pinggy 临时隧道…");
      try {
        const r = await post("/api/tunnel/pinggy/start", {});
        if (r && r.ok) toast("Pinggy 已启动：" + (r.url || "等待分配"));
        else toast((r && r.error) || "启动失败");
        await refresh();
      } catch (e) { toast("启动失败：" + String((e && e.message) || e)); }
      finally { pinggyStartBtn.disabled = false; }
    };
  }
  const pinggyStopBtn = $("pinggy-stop");
  if (pinggyStopBtn) {
    pinggyStopBtn.onclick = async function () {
      try {
        const r = await post("/api/tunnel/pinggy/stop", {});
        toast(r.ok ? "Pinggy 临时隧道已停止" : "停止失败");
        await refresh();
      } catch (e) { toast("停止失败：" + String((e && e.message) || e)); }
    };
  }

  Array.prototype.forEach.call(document.querySelectorAll("[data-refresh]"), function (b) {
    b.onclick = async function () {
      try {
        if (b.getAttribute("data-refresh") === "probe") await post("/api/probe");
      } catch (e) {}
      await refresh();
      toast("已刷新");
    };
  });

  /* ---------- 复制地址 / 复制密钥 ---------- */
  Array.prototype.forEach.call(document.querySelectorAll("[data-copy]"), function (b) {
    b.onclick = function () {
      const tid = b.getAttribute("data-copy-target");
      let src = tid ? $(tid) : null;
      if (!src) {
        const line = b.closest(".line");
        if (line) src = line.querySelector(".endpoint-url, .url-box, input") || line.firstElementChild;
      }
      let text = "";
      if (src) text = src.tagName === "INPUT" ? src.value : src.textContent;
      copyText(text);
    };
  });

  /* ---------- 固定密钥 ---------- */
  $("k-create").onclick = async function () {
    const name = $("k-name").value;
    const r = await post("/api/keys/create", { name: name });
    $("k-name").value = "";
    await refresh();
    if (r.secret) showSecret(r.secret, "新密钥 · " + (r.name || name || ""));
  };

  document.addEventListener("click", async function (e) {
    let t = e.target;
    if (t && t.closest) {
      const actionBtn = t.closest("button[data-kicon], button[data-kpolicy], button[data-kreveal], button[data-kregen], button[data-kdel]");
      if (actionBtn) t = actionBtn;
    }
    if (!t || !t.getAttribute) return;

    if (t.classList && t.classList.contains("kname")) {
      const id = t.getAttribute("data-kid");
      const cur = t.textContent;
      const name = prompt("重命名客户端", cur);
      if (name && name !== cur) {
        await post("/api/keys/rename", { id: id, name: name });
        await refresh();
      }
      return;
    }

    if (t.getAttribute("data-kicon")) {
      const id = t.getAttribute("data-kicon");
      const input = document.createElement("input");
      input.type = "file";
      input.accept = "image/*";
      input.onchange = function () {
        const f = input.files[0];
        if (!f) return;
        const fr = new FileReader();
        fr.onload = async function () {
          await post("/api/keys/icon", { id: id, iconData: fr.result });
          await refresh();
        };
        fr.readAsDataURL(f);
      };
      input.click();
      return;
    }

    if (t.getAttribute("data-kpolicy")) {
      const k = KEYS.find(function (x) { return x.id === t.getAttribute("data-kpolicy"); });
      if (!k) return;
      POLICY_KEY_ID = k.id;
      $("policy-title").textContent = "密钥策略 · " + (k.name || k.id);
      $("pol-enabled").checked = k.enabled !== false;
      $("pol-expires").value = k.expiresAt || "";
      $("pol-models").value = (k.allowedModels || []).join("\\n");
      if ($("pol-paths")) $("pol-paths").value = (k.allowedPaths || []).join("\\n");
      if ($("pol-hosts")) $("pol-hosts").value = (k.allowedHosts || []).join("\\n");
      if ($("pol-ips")) $("pol-ips").value = (k.allowedIps || []).join("\\n");
      $("pol-rpm").value = k.rpmLimit || 0;
      $("pol-daily").value = k.dailyLimit || 0;
      $("policy-modal").hidden = false;
      return;
    }

    if (t.getAttribute("data-kreveal")) {
      const r = await post("/api/keys/reveal", { id: t.getAttribute("data-kreveal") });
      if (r && r.ok && r.secret) showSecret(r.secret, "密钥 · " + (r.name || ""));
      else toast(r && r.error ? r.error : "读取密钥失败");
    }

    if (t.getAttribute("data-kregen")) {
      if (confirm("重新生成？旧密钥立即失效。")) {
        const r = await post("/api/keys/regenerate", { id: t.getAttribute("data-kregen") });
        await refresh();
        if (r.secret) showSecret(r.secret, "重新生成的密钥");
      }
    }

    if (t.getAttribute("data-kdel")) {
      if (confirm("删除此密钥？")) {
        await post("/api/keys/delete", { id: t.getAttribute("data-kdel") });
        await refresh();
      }
    }
  });

  /* ---------- 密钥策略弹窗 ---------- */
  const policyCancel = $("policy-cancel");
  if (policyCancel) {
    policyCancel.onclick = function () { $("policy-modal").hidden = true; POLICY_KEY_ID = null; };
  }
  const policySave = $("policy-save");
  if (policySave) {
    policySave.onclick = async function () {
      if (!POLICY_KEY_ID) return;
      const models = ($("pol-models").value || "").split(/[\\n,]+/).map(function (s) { return s.trim(); }).filter(Boolean);
      const splitList = function (id) { return (($(id) && $(id).value) || "").split(/[\\n,]+/).map(function (s) { return s.trim(); }).filter(Boolean); };
      const r = await post("/api/keys/policy", {
        id: POLICY_KEY_ID,
        enabled: !!$("pol-enabled").checked,
        expiresAt: ($("pol-expires").value || "").trim() || null,
        allowedModels: models,
        allowedPaths: splitList("pol-paths"),
        allowedHosts: splitList("pol-hosts"),
        allowedIps: splitList("pol-ips"),
        rpmLimit: Number($("pol-rpm").value || 0),
        dailyLimit: Number($("pol-daily").value || 0),
      });
      if (r && r.ok) {
        $("policy-modal").hidden = true;
        POLICY_KEY_ID = null;
        toast("密钥策略已保存");
        await refresh();
      } else {
        toast((r && r.error) || "保存策略失败");
      }
    };
  }

  /* ---------- 局域网 ---------- */
  $("lan-on").onclick = async function () {
    await post("/api/lan/enable", { on: true });
    await refresh();
  };

  $("lan-off").onclick = async function () {
    await post("/api/lan/enable", { on: false });
    await refresh();
  };

  async function loadLanSecret() {
    try {
      const d = await (await fetch("/api/lan/key-secret")).json();
      $("lan-key-input").value = d.secret || "";
    } catch (e) {}
  }

  $("lan-key-reset").onclick = async function () {
    await post("/api/lan/key", { key: "" });
    await loadLanSecret();
    await refresh();
    toast("网关密钥已重置");
  };

  const lanProxyBox = $("lan-proxy");
  if (lanProxyBox) {
    lanProxyBox.onchange = async function () {
      await post("/api/lan/proxy", { on: lanProxyBox.checked });
      await refresh();
      toast(lanProxyBox.checked ? "已开启 LAN 反代入口（端口 3487）" : "已关闭 LAN 反代入口");
    };
  }
  const accessSave = $("access-save");
  if (accessSave) {
    accessSave.onclick = async function () {
      const list = ($("access-ip").value || "").split(/[\\n,]+/).map(function (s) { return s.trim(); }).filter(Boolean);
      const r = await post("/api/access", { ipAllowlist: list, corsEnabled: !!$("access-cors").checked });
      toast(r.ok ? "访问控制已保存" : (r.error || "保存失败"));
      await refresh();
    };
  }
  const asCfSave = $("as-cf-save");
  if (asCfSave) asCfSave.onclick = async function () {
    const token = (($("as-cf-token") && $("as-cf-token").value) || "").trim();
    if (!token) { toast("请粘贴 Cloudflare API Token"); return; }
    asCfSave.disabled = true;
    toast("正在校验 Cloudflare 凭据…");
    try {
      const addNew = !!($("as-add-new") && $("as-add-new").checked);
      const r = await post("/api/accounts/connect/credentials", { provider: "cloudflare", token: token, addNew: addNew });
      if ($("as-cf-token")) $("as-cf-token").value = "";
      toast(r.ok ? "Cloudflare 已连接（凭据仅保存在本机）" : (r.error || "连接失败"));
      await refresh();
    } catch (e) { toast("连接失败：" + String((e && e.message) || e)); }
    finally { asCfSave.disabled = false; }
  };
  const asCdSave = $("as-cd-save");
  if (asCdSave) asCdSave.onclick = async function () {
    const type = ($("as-cd-type") && $("as-cd-type").value) || "main";
    const id = (($("as-cd-id") && $("as-cd-id").value) || "").trim();
    const pass = (($("as-cd-pass") && $("as-cd-pass").value) || "").trim();
    if (!id || !pass) { toast("请填写 ClouDNS auth-id 与 API 密码"); return; }
    asCdSave.disabled = true;
    toast("正在校验 ClouDNS 凭据…");
    try {
      const payload = { provider: "clouddns", addNew: !!($("as-add-new") && $("as-add-new").checked) };
      if (type === "sub") { payload.subAuthId = id; payload.subAuthPassword = pass; }
      else { payload.authId = id; payload.authPassword = pass; }
      const r = await post("/api/accounts/connect/credentials", payload);
      if ($("as-cd-id")) $("as-cd-id").value = "";
      if ($("as-cd-pass")) $("as-cd-pass").value = "";
      toast(r.ok ? "ClouDNS 已连接（凭据仅保存在本机）" : (r.error || "连接失败"));
      await refresh();
    } catch (e) { toast("连接失败：" + String((e && e.message) || e)); }
    finally { asCdSave.disabled = false; }
  };
  const asDpSave = $("as-dp-save");
  if (asDpSave) asDpSave.onclick = async function () {
    const token = (($("as-dp-token") && $("as-dp-token").value) || "").trim();
    if (!token) { toast("请粘贴 DNSPod API Token（ID,Token）"); return; }
    asDpSave.disabled = true;
    toast("正在校验 DNSPod 凭据…");
    try {
      const r = await post("/api/accounts/connect/credentials", { provider: "dnspod", token: token, addNew: !!($("as-add-new") && $("as-add-new").checked) });
      if ($("as-dp-token")) $("as-dp-token").value = "";
      toast(r.ok ? "DNSPod 已连接（凭据仅保存在本机）" : (r.error || "连接失败"));
      await refresh();
    } catch (e) { toast("连接失败：" + String((e && e.message) || e)); }
    finally { asDpSave.disabled = false; }
  };
  const asAliSave = $("as-ali-save");
  if (asAliSave) asAliSave.onclick = async function () {
    const accessKeyId = (($("as-ali-id") && $("as-ali-id").value) || "").trim();
    const accessKeySecret = (($("as-ali-secret") && $("as-ali-secret").value) || "").trim();
    if (!accessKeyId || !accessKeySecret) { toast("请填写阿里云 AccessKey ID 与 Secret"); return; }
    asAliSave.disabled = true;
    toast("正在校验阿里云 DNS 凭据…");
    try {
      const r = await post("/api/accounts/connect/credentials", { provider: "aliyun", accessKeyId: accessKeyId, accessKeySecret: accessKeySecret, addNew: !!($("as-add-new") && $("as-add-new").checked) });
      if ($("as-ali-id")) $("as-ali-id").value = "";
      if ($("as-ali-secret")) $("as-ali-secret").value = "";
      toast(r.ok ? "阿里云 DNS 已连接（凭据仅保存在本机）" : (r.error || "连接失败"));
      await refresh();
    } catch (e) { toast("连接失败：" + String((e && e.message) || e)); }
    finally { asAliSave.disabled = false; }
  };
  const asDoSave = $("as-do-save");
  if (asDoSave) asDoSave.onclick = async function () {
    const token = (($("as-do-token") && $("as-do-token").value) || "").trim();
    if (!token) { toast("请粘贴 DigitalOcean Personal Access Token"); return; }
    asDoSave.disabled = true;
    toast("正在校验 DigitalOcean 凭据…");
    try {
      const r = await post("/api/accounts/connect/credentials", { provider: "digitalocean", token: token, addNew: !!($("as-add-new") && $("as-add-new").checked) });
      if ($("as-do-token")) $("as-do-token").value = "";
      toast(r.ok ? "DigitalOcean 已连接（凭据仅保存在本机）" : (r.error || "连接失败"));
      await refresh();
    } catch (e) { toast("连接失败：" + String((e && e.message) || e)); }
    finally { asDoSave.disabled = false; }
  };
  const asTopology = $("as-topology");
  if (asTopology) asTopology.onclick = async function () {
    asTopology.disabled = true;
    try {
      const res = await fetch("/api/sync/topology", { headers: { "x-portal-hub": "1" }, cache: "no-store" });
      const r = await res.json();
      if (!r.ok) { toast(r.error || "生成拓扑文档失败"); return; }
      try {
        const blob = new Blob([r.markdown || ""], { type: "text/markdown;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = r.filename || "portal-hub-topology.md";
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
      } catch {}
      toast("已生成拓扑 / 排障文档" + (r.filename ? "：" + r.filename : ""));
    } catch (e) { toast("生成失败：" + String((e && e.message) || e)); }
    finally { asTopology.disabled = false; }
  };
  const asDiscover = $("as-discover");
  if (asDiscover) asDiscover.onclick = async function () {
    asDiscover.disabled = true;
    toast("正在只读发现账号现有资源…");
    try {
      const r = await post("/api/sync/discover", {});
      toast(r.ok ? "已发现可自动填充配置（" + ((r.diff && r.diff.suggestedCount) || 0) + " 项）" : (r.error || "未发现可填充配置"));
      await refresh();
    } catch (e) { toast("发现失败：" + String((e && e.message) || e)); }
    finally { asDiscover.disabled = false; }
  };
  const asRun = $("as-run");
  if (asRun) asRun.onclick = async function () {
    asRun.disabled = true;
    toast("正在对账并同步远端 DNS…");
    try {
      const r = await post("/api/sync/run", {});
      toast(r.message || (r.ok ? "同步完成" : (r.error || "同步失败")));
      await refresh();
    } catch (e) { toast("同步失败：" + String((e && e.message) || e)); }
    finally { asRun.disabled = false; }
  };
  const asSaveRules = $("as-save-rules");
  if (asSaveRules) asSaveRules.onclick = async function () {
    const payload = {
      enabled: !!($("as-enabled") && $("as-enabled").checked),
      mode: ($("as-notify-mode") && $("as-notify-mode").checked) ? "notify" : "auto",
      intervalSec: Number(($("as-interval") && $("as-interval").value) || 300),
      autoRefreshPreferred: !!($("as-auto-refresh") && $("as-auto-refresh").checked),
      scopes: {
        primaryDns: !!($("as-scope-primary") && $("as-scope-primary").checked),
        ingressDns: !!($("as-scope-ingress") && $("as-scope-ingress").checked),
        saasPreferred: !!($("as-scope-saas") && $("as-scope-saas").checked),
        syncPreferredIps: !!($("as-scope-ip") && $("as-scope-ip").checked),
      },
      autofill: {
        autoFillOnLogin: !!($("as-af-login") && $("as-af-login").checked),
        adoptMatching: !!($("as-af-adopt") && $("as-af-adopt").checked),
      },
      window: {
        enabled: !!($("as-window-enabled") && $("as-window-enabled").checked),
        start: ($("as-window-start") && $("as-window-start").value) || "00:00",
        end: ($("as-window-end") && $("as-window-end").value) || "23:59",
      },
      writeGapMs: Number(($("as-write-gap") && $("as-write-gap").value) || 60),
    };
    try {
      const r = await post("/api/sync/config", payload);
      toast(r.ok ? "同步设置已保存" : (r.error || "保存失败"));
      await refresh();
    } catch (e) { toast("保存失败：" + String((e && e.message) || e)); }
  };
  const asCard = $("accounts-sync-card");
  if (asCard) {
    asCard.addEventListener("change", async function (e) {
      const sel = e.target && e.target.getAttribute ? e.target.getAttribute("data-as-policy-key") : null;
      if (!sel) return;
      try {
        const r = await post("/api/sync/resource", { key: sel, op: "policy", policy: e.target.value });
        toast(r.message || (r.ok ? "资源同步策略已保存" : (r.error || "保存策略失败")));
        await refresh();
      } catch (err) { toast("保存策略失败：" + String((err && err.message) || err)); }
    });
  }
  const syncAreaClick = async function (e) {
      const target = e.target && e.target.closest ? e.target.closest("button") : null;
      if (!target) return;
      try {
        if (target.id === "as-apply-autofill") {
          target.disabled = true;
          toast("正在填充本机配置并同步 DNS…");
          const r = await post("/api/sync/autofill", {});
          toast(r.ok ? ("已填充本机配置" + (r.sync && r.sync.message ? "：" + r.sync.message : "")) : (r.error || "填充失败"));
          await refresh();
          return;
        }
        const recId = target.getAttribute("data-as-acc-reconnect");
        if (recId) {
          const r = await post("/api/accounts/" + encodeURIComponent(recId) + "/reconnect", {});
          toast(r.ok ? "账号校验通过" : (r.error || "重新校验失败"));
          await refresh();
          return;
        }
        if (target.id === "as-notify-read-all") {
          const r = await post("/api/sync/notifications/read", { all: true });
          toast(r.ok ? "全部通知已标为已读" : (r.error || "操作失败"));
          await refresh();
          return;
        }
        const notifyReadId = target.getAttribute("data-as-notify-read");
        if (notifyReadId) {
          const r = await post("/api/sync/notifications/read", { id: notifyReadId });
          toast(r.ok ? "已标为已读" : (r.error || "操作失败"));
          await refresh();
          return;
        }
        const rollbackRunId = target.getAttribute("data-as-rollback");
        if (rollbackRunId) {
          if (!confirm("回滚将把该次同步写入的 DNS 变更恢复为同步前状态，继续？")) return;
          target.disabled = true;
          toast("正在回滚上次同步…");
          const r = await post("/api/sync/rollback", { runId: rollbackRunId });
          toast(r.ok ? (r.message || "回滚完成") : (r.error || "回滚失败"));
          await refresh();
          return;
        }
        const disId = target.getAttribute("data-as-acc-disconnect");
        if (disId) {
          if (!confirm("断开账号将删除本机凭据（远端 DNS 记录与台账保留），继续？")) return;
          let payload = {};
          if (confirm("是否同时清理该账号在远端由 Hub 托管的 DNS 记录？（仅列出托管记录，不会触碰未托管记录）")) {
            const planRes = await fetch("/api/accounts/" + encodeURIComponent(disId), { method: "DELETE", headers: { "content-type": "application/json", "x-portal-hub": "1" }, body: JSON.stringify({ cleanup: true }) });
            const plan = await planRes.json();
            if (!plan.ok) { toast(plan.error || "生成清理计划失败"); return; }
            const items = (plan.cleanup && plan.cleanup.items) || [];
            if (items.length) {
              const listText = items.slice(0, 12).map(function (it) { return "· " + (it.name || it.key || ""); }).join("\\n");
              if (!confirm("将删除以下 Hub 托管记录（未托管记录不受影响）：\\n" + listText + (items.length > 12 ? "\\n… 共 " + items.length + " 项" : "") + "\\n\\n确认断开并清理？")) return;
              payload = { cleanup: true, cleanupConfirm: true };
            } else {
              toast("该账号没有 Hub 托管的远端记录，仅断开账号");
            }
          }
          const res = await fetch("/api/accounts/" + encodeURIComponent(disId), { method: "DELETE", headers: { "content-type": "application/json", "x-portal-hub": "1" }, body: JSON.stringify(payload) });
          const r = await res.json();
          toast(r.ok ? (r.note || "已断开账号") : (r.error || "断开失败"));
          await refresh();
          return;
        }
        const syncKey = target.getAttribute("data-as-sync-key");
        if (syncKey) {
          target.disabled = true;
          toast("正在同步该资源…");
          const r = await post("/api/sync/resource", { key: syncKey, op: "sync" });
          toast(r.message || (r.ok ? "已同步" : (r.error || "同步失败")));
          await refresh();
          return;
        }
        const releaseKey = target.getAttribute("data-as-release-key");
        if (releaseKey) {
          if (!confirm("释放托管仅解除本地托管标记，不删除远端记录，继续？")) return;
          const r = await post("/api/sync/resource", { key: releaseKey, op: "release" });
          toast(r.message || (r.ok ? "已释放托管" : (r.error || "操作失败")));
          await refresh();
          return;
        }
      } catch (err) { toast("操作失败：" + String((err && err.message) || err)); }
  };
  if (asCard) asCard.addEventListener("click", syncAreaClick);
  const syncActivityCard = $("sync-activity-card");
  if (syncActivityCard) syncActivityCard.addEventListener("click", syncAreaClick);

  const cfgExport = $("cfgExport");
  if (cfgExport) cfgExport.onclick = function () { window.location.href = "/api/config/export"; };
  const cfgImport = $("cfgImport");
  const cfgFile = $("cfgFile");
  if (cfgImport && cfgFile) {
    cfgImport.onclick = function () { cfgFile.value = ""; cfgFile.click(); };
    cfgFile.onchange = async function () {
      const f = cfgFile.files && cfgFile.files[0];
      if (!f) return;
      try {
        const obj = JSON.parse(await f.text());
        const r = await post("/api/config/import", obj);
        toast(r.ok ? "配置已导入" : (r.error || "导入失败"));
        await refresh();
      } catch (e) {
        toast("导入失败：JSON 格式无效");
      }
    };
  }

  /* ---------- 日志 ---------- */
  $("log-clear").onclick = async function () {
    if (!confirm("清空 Portal Hub 请求日志？此操作不可撤销。")) return;
    const r = await post("/api/requests/clear", {});
    if (r.ok) {
      toast("日志已清空");
      await refreshRequests();
    } else {
      toast("清空失败：" + (r.error || "未知错误"));
    }
  };

  const logFilterBtn = $("log-filter-btn");
  if (logFilterBtn) logFilterBtn.onclick = function () { refreshRequests().catch(function () {}); };
  ["log-key", "log-model", "log-path"].forEach(function (id) {
    const el = $(id);
    if (el) el.addEventListener("keydown", function (e) {
      if (e.key === "Enter") { e.preventDefault(); refreshRequests().catch(function () {}); }
    });
  });
  ["log-status", "log-hide-noise"].forEach(function (id) {
    const el = $(id);
    if (el) el.onchange = function () { refreshRequests().catch(function () {}); };
  });
  function exportLogs(format) {
    const qs = logQueryString();
    window.location.href = "/api/requests/export?format=" + encodeURIComponent(format) + (qs ? "&" + qs : "");
  }
  const logExportCsv = $("log-export-csv");
  if (logExportCsv) logExportCsv.onclick = function () { exportLogs("csv"); };
  const logExportJsonl = $("log-export-jsonl");
  if (logExportJsonl) logExportJsonl.onclick = function () { exportLogs("jsonl"); };

  const agentSave = $("agent-save");
  if (agentSave) {
    agentSave.onclick = async function () {
      const agentId = ($("agent-id").value || "").trim();
      if (!agentId) { $("agent-msg").textContent = "请填写 Agent ID"; return; }
      const name = ($("agent-name").value || "").trim();
      const file = $("agent-icon").files && $("agent-icon").files[0];
      const msgs = [];
      try {
        if (file) {
          const iconData = await new Promise(function (resolve, reject) {
            const fr = new FileReader();
            fr.onload = function () { resolve(fr.result); };
            fr.onerror = function () { reject(fr.error); };
            fr.readAsDataURL(file);
          });
          const r = await post("/api/agent/icon", { agentId: agentId, iconData: iconData });
          msgs.push(r.ok ? "图标已更新" : (r.error || "图标更新失败"));
        }
        if (name) {
          const r = await post("/api/agent/rename", { agentId: agentId, name: name });
          msgs.push(r.ok ? "名称已更新" : (r.error || "重命名失败"));
        }
        if (!msgs.length) msgs.push("请填写新名称或选择图标");
      } catch (e) {
        msgs.push("保存失败：" + String((e && e.message) || e));
      }
      $("agent-msg").textContent = msgs.join("；");
      setTimeout(function () { $("agent-msg").textContent = ""; }, 3000);
    };
  }

  /* ---------- Gradio 实验隧道（可选） ---------- */
  const gradioToggleBtn = $("gradioToggle");
  const gradioModal = $("gradio-modal");

  function closeGradioModal() {
    if (gradioModal) gradioModal.hidden = true;
  }

  async function enableGradioTunnel() {
    try {
      toast("正在启动 Gradio 隧道…");
      await post("/api/tunnel/gradio", {});
      await refresh();
    } catch (e) {
      toast("切换失败：" + String((e && e.message) || e));
    }
  }

  if (gradioToggleBtn) {
    gradioToggleBtn.onclick = async function () {
      try {
        if (currentTunnelMode === "gradio") {
          await post("/api/tunnel/auto", {});
          toast("已切回自动隧道");
          await refresh();
          return;
        }
        if (gradioModal) {
          gradioModal.hidden = false;
          return;
        }
        await enableGradioTunnel();
      } catch (e) {
        toast("切换失败：" + String((e && e.message) || e));
      }
    };
  }

  const gradioCancelBtn = $("gradio-cancel");
  if (gradioCancelBtn) gradioCancelBtn.onclick = closeGradioModal;

  const gradioConfirmBtn = $("gradio-confirm");
  if (gradioConfirmBtn) {
    gradioConfirmBtn.onclick = async function () {
      closeGradioModal();
      await enableGradioTunnel();
    };
  }

  if (gradioModal) {
    gradioModal.onclick = function (e) {
      if (e.target === gradioModal) closeGradioModal();
    };
  }
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && gradioModal && !gradioModal.hidden) closeGradioModal();
  });

  /* ---------- 启动 ---------- */
  refresh().catch(function () {});
  refreshRequests().catch(function () {});
  refreshModels().catch(function () {});
  loadLanSecret();

  setInterval(function () { refresh().catch(function () {}); }, 5000);
  setInterval(function () { refreshRequests().catch(function () {}); }, 8000);
})();
</script>
</body>
</html>`;
}

// ---------- 启动 ----------

let panelServer = null;

export function startPanel(client, attempt = 0) {
  const tryListen = (port) => new Promise((resolve) => {
    const srv = createServer(async (req, res) => {
      try {
        const url = new URL(req.url, "http://127.0.0.1");
        if (url.pathname.startsWith("/api/")) {
          return await handleApi(req, res, url);
        }
        if (url.pathname === "/icon.png") {
          res.writeHead(200, { "content-type": "image/png" });
          return res.end(existsSync(ICON_SRC) ? readFileSync(ICON_SRC) : Buffer.alloc(0));
        }
        if (url.pathname === "/assets/qrcode.js") {
          const f = join(ROOT, "assets", "qrcode.js");
          res.writeHead(200, { "content-type": "application/javascript" });
          return res.end(existsSync(f) ? readFileSync(f) : "/* qrcode.js 缺失 */");
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(pageHtml());
      } catch (e) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: String(e?.message || e) }));
      }
    });
    srv.on("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => resolve(true));
  });
  (async () => {
    for (const port of PANEL_PORTS) {
      if (await tryListen(port)) {
        panelState.port = port;
        panelState.error = null;
        log(`面板已启动: http://127.0.0.1:${port}`);
        client?.tui?.showToast?.({ title: "Portal Hub", message: `面板: http://127.0.0.1:${port}` });
        // 不自动打开浏览器（用户要求移除全部自动拉起）；打开面板走卡片按钮 openPanelNow()
        return;
      }
    }
    panelState.error = "面板端口都被占用";
    log(`面板端口 3455/3456 都不可用${attempt < 5 ? "，1.5s 后重试" : ""}`);
    // 热重载时旧宿主可能暂占端口：重试而不是放弃
    if (attempt < 5) setTimeout(() => startPanel(client, attempt + 1), 1500);
  })().catch((e) => { try { log(`startPanel 启动流程异常（已忽略）: ${e?.message}`); } catch {} });
}
