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

import { tunnelState, PROXY_PORT, cfStatus, cfBin, CF_INSTALL_PATH, CF_PROXY } from "./tunnel.mjs";
import { gradioStatus } from "./gradio.mjs";
import { getProxyStatus, startLanProxy, stopLanProxy, getConcurrencyStatus } from "./proxy.mjs";
import { loadConfig, saveConfig, scanModels, ctxLabel, findStaleModels, pruneAllowedModels } from "./models.mjs";
import { listKeys, createKey, regenerateKey, renameKey, deleteKey, setKeyIcon, revealKey, setKeyPolicy } from "./keys.mjs";
import { recentCalls, clearRequests, installIcon, setAgentIcon, renameAgent, filterCalls, summarizeCalls, toCsv } from "./requests.mjs";
import { getLanStatus, setLanEnabled, setLanKey, getLanKeySecret, detectLanIp } from "./lan.mjs";
import { serviceStatus, refreshServiceStatus, controlService, repairService, checkAutostart, getAutostartStatus, getNamedTunnelGuide } from "./cfservice.mjs";
import { probeTunnelNow, applyPermanentDomain, enableGradioMode, enableAutoMode, runSelfCheck, checkDomainConfig, applyEdgeConfig, applyIngressRules, runNetworkDiagnoseNow, runClientEdgeScanNow, savePreferredIpsNow, checkPreferredIpsNow, benchmarkEntriesNow } from "./control.mjs";
import {
  getAccountsOverviewNow,
  connectAccountCredentialsNow,
  startAccountConnectNow,
  handleOAuthCallbackNow,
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
    // Windows 直接调用 shell 协议处理器，避免 cmd /c start 截断 OAuth 查询串中的 & / % 字符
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

// 供 OAuth 授权等显式浏览器入口使用（遵循 PORTAL_HUB_NO_OPEN 测试硬开关）
export function openBrowserUrl(url) {
  const u = String(url || "").trim();
  if (!u) return { ok: false, reason: "无效地址" };
  return openBrowser(u);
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
  try { rmSync(CF_INSTALL_PATH, { force: true }); } catch (e) {}
  renameSync(tmp, CF_INSTALL_PATH);
  try { if (process.platform !== "win32") chmodSync(CF_INSTALL_PATH, 0o755); } catch (e) {}

  cfInstall.state = "done";
  cfInstall.phase = "安装完成";
  cfInstall.at = Date.now();
}

function startCfInstall() {
  if (cfInstall.state === "running") return { ok: false, error: "正在安装" };
  cfInstall.state = "running";
  cfInstall.phase = "准备中";
  cfInstall.received = 0;
  cfInstall.total = 0;
  cfInstall.version = "";
  cfInstall.error = "";
  cfInstall.at = Date.now();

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
    return json(res, startCfInstall());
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
    return json(res, {
      recent: filtered.slice(0, 100),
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
  if (method === "POST" && p === "/api/accounts/connect/start") {
    const body = await readJsonBody(req);
    const r = startAccountConnectNow(body.provider, body.mode, { panelPort: panelState.port || undefined });
    return json(res, r);
  }
  if (method === "POST" && p === "/api/accounts/connect/credentials") {
    const body = await readJsonBody(req);
    const provider = String(body.provider || "");
    const payload = { provider, label: body.label };
    if (provider === "cloudflare") {
      if (body.token) payload.token = body.token;
      else if (body.accessToken) {
        payload.accessToken = body.accessToken;
        payload.refreshToken = body.refreshToken;
        payload.expiresAt = body.expiresAt;
      }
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

/* ---------- 设计令牌：参考 Magpie 的语义命名与派生规则 ---------- */
:root {
  --accent: #4f46e5;
  --accent-ink: #ffffff;

  --bg-raw: #f4f4f6;
  --card-raw: #ffffff;
  --pill-raw: #ededf2;

  --bg: var(--bg-raw);
  --card: var(--card-raw);
  --pill: var(--pill-raw);
  --pill-hover: #e5e5ec;

  --fg: #1b1b21;
  --fg-2: #3c3c46;
  --muted: #6c6c78;

  --line: #e4e4ea;
  --line-2: #d2d2db;

  --pop-bg: #ffffff;
  --shadow: 0 16px 48px rgba(20, 20, 32, 0.18);

  --ok: #15803d;
  --ok-soft: #e8f6ed;
  --warn: #b45309;
  --warn-soft: #fbf0e1;
  --danger: #b91c1c;
  --danger-soft: #fdecec;

  --code-font: ui-monospace, "Cascadia Mono", Consolas, "Courier New", monospace;
  --ui-font: -apple-system, "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei", system-ui, sans-serif;
  --ease: cubic-bezier(0.2, 0.7, 0.2, 1);
}

@supports (color: color-mix(in srgb, red 50%, transparent)) {
  :root {
    --bg: color-mix(in srgb, var(--accent) 5%, var(--bg-raw));
    --card: color-mix(in srgb, var(--accent) 5%, var(--card-raw));
    --pill: color-mix(in srgb, var(--accent) 5%, var(--pill-raw));
    --sel: color-mix(in srgb, var(--accent) 11%, transparent);
    --mark: color-mix(in srgb, var(--accent) 12%, transparent);
  }
}

:root[data-theme="dark"] {
  --accent: #8b84ff;
  --accent-ink: #14141a;

  --bg-raw: #1a1a1e;
  --card-raw: #232327;
  --pill-raw: #2e2e34;

  --bg: var(--bg-raw);
  --card: var(--card-raw);
  --pill: var(--pill-raw);
  --pill-hover: #383840;

  --fg: #f2f2f5;
  --fg-2: #c7c7d0;
  --muted: #9a9aa6;

  --line: #34343c;
  --line-2: #42424c;

  --pop-bg: #2a2a31;
  --shadow: 0 20px 56px rgba(0, 0, 0, 0.55);

  --ok: #4ade80;
  --ok-soft: rgba(74, 222, 128, 0.12);
  --warn: #fbbf24;
  --warn-soft: rgba(251, 191, 36, 0.12);
  --danger: #f87171;
  --danger-soft: rgba(248, 113, 113, 0.12);
}

@supports (color: color-mix(in srgb, red 50%, transparent)) {
  :root[data-theme="dark"] {
    --bg: color-mix(in srgb, var(--accent) 8%, var(--bg-raw));
    --card: color-mix(in srgb, var(--accent) 8%, var(--card-raw));
    --pill: color-mix(in srgb, var(--accent) 8%, var(--pill-raw));
    --sel: color-mix(in srgb, var(--accent) 20%, transparent);
    --mark: color-mix(in srgb, var(--accent) 26%, transparent);
  }
}

/* ---------- 基础 ---------- */
* { box-sizing: border-box; }

html, body { min-height: 100%; }

body {
  margin: 0;
  background: var(--bg);
  color: var(--fg);
  font: 13px/1.55 var(--ui-font);
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
}

h1, h2, h3, p { margin: 0; }

a { color: var(--accent); text-decoration: none; }

:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
  border-radius: 6px;
}

::selection { background: var(--mark); }

/* ---------- 布局 ---------- */
.wrap {
  max-width: 960px;
  margin: 0 auto;
  padding: 20px 16px 36px;
}

.top {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 16px;
}

.logo {
  width: 44px;
  height: 44px;
  border-radius: 11px;
  object-fit: contain;
  background: var(--card);
  border: 1px solid var(--line);
  padding: 4px;
  flex: none;
}

.titles { min-width: 0; }

.titles h1 {
  font-size: 18px;
  font-weight: 600;
  letter-spacing: -0.01em;
  line-height: 1.25;
}

.titles .sub {
  font-size: 11.5px;
  color: var(--muted);
  margin-top: 2px;
}

.top-actions {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

/* cloudflared 缺失提示 */
.notice {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 14px;
  padding: 12px 14px;
  border: 1px solid var(--line);
  border: 1px solid color-mix(in srgb, var(--accent) 38%, var(--line));
  border-radius: 14px;
  background: var(--card);
  background: color-mix(in srgb, var(--accent) 7%, var(--card));
}

.notice[hidden] { display: none; }

.notice-main { min-width: 0; }
.notice-main strong { display: block; font-size: 13px; font-weight: 600; margin-bottom: 3px; }
.notice-main p { color: var(--fg-2); font-size: 11.5px; line-height: 1.6; }

.notice-actions { display: flex; gap: 8px; flex-wrap: wrap; }

/* 安装进度 */
.cf-progress {
  height: 6px;
  margin: 14px 0 8px;
  border-radius: 3px;
  background: var(--pill);
  overflow: hidden;
}

.cf-progress span {
  display: block;
  width: 0;
  height: 100%;
  border-radius: 3px;
  background: var(--accent);
  transition: width 200ms var(--ease);
}

.cf-meta {
  color: var(--muted);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  word-break: break-all;
}

/* ---------- 卡片 ---------- */
.card {
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: 14px;
  padding: 14px 16px 12px;
  margin-bottom: 14px;
}

/* 卡片头：指示灯 / 标题 / 铭牌共用同一条中线 */
.card-head {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 20px;
  margin-bottom: 10px;
  flex-wrap: wrap;
}

.card-head h2 {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 20px;
  line-height: 20px;
  font-size: 13px;
  font-weight: 600;
  margin: 0;
}

.card-head .spacer { margin-left: auto; }

/* ---------- 基础组件 ---------- */
.dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 2.5px;
  background: var(--muted);
  flex: none;
}

.dot.ok { background: var(--ok); }
.dot.warn { background: var(--warn); }
.dot.bad { background: var(--danger); }

.badge .dot { background: currentColor; }

.badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 20px;
  padding: 0 8px;
  border-radius: 10px;
  background: var(--pill);
  color: var(--fg-2);
  font-size: 11px;
  white-space: nowrap;
}

.badge.ok { color: var(--ok); background: var(--ok-soft); }
.badge.warn { color: var(--warn); background: var(--warn-soft); }
.badge.bad { color: var(--danger); background: var(--danger-soft); }

.tag {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 20px;
  line-height: 1;
  padding: 0 7px;
  border-radius: 4px;
  background: var(--pill);
  color: var(--muted);
  font-family: var(--code-font);
  font-size: 10px;
  letter-spacing: 0.02em;
  white-space: nowrap;
}

.tag.accent { background: var(--mark); color: var(--accent); }

/* v2：铭牌文字在数学居中基础上再下移 1px（padding 2px + 内容区半高，净位移 1px） */
#tunnelModeTag { padding-top: 2px; padding-bottom: 0; }

.mono {
  font-family: var(--code-font);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.muted { color: var(--muted); }

.hint {
  color: var(--muted);
  font-size: 11.5px;
  line-height: 1.6;
}

.label {
  display: block;
  color: var(--muted);
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.06em;
  margin-bottom: 5px;
}

.row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.stack { display: flex; flex-direction: column; gap: 12px; }

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--line-2);
  border-radius: 8px;
  background: var(--card);
  color: var(--fg);
  font: inherit;
  font-size: 12px;
  white-space: nowrap;
  cursor: pointer;
  transition: background 140ms var(--ease), border-color 140ms var(--ease), opacity 140ms var(--ease);
}

.btn:hover { background: var(--pill-hover); }
.btn:active { transform: translateY(0.5px); }
.btn:disabled { opacity: 0.55; cursor: default; }

.btn.primary {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-ink);
}

.btn.primary:hover { filter: brightness(1.06); }

.btn.ghost {
  background: transparent;
  border-color: transparent;
  color: var(--fg-2);
}

.btn.ghost:hover { background: var(--pill); }

.btn.icon {
  width: 28px;
  padding: 0;
  color: var(--muted);
}

.btn.icon:hover { color: var(--fg); }

/* 隧道区六个操作按钮：统一 90×28，与「立即探测」同规格 */
.btn.act {
  width: 90px;
  padding: 0 6px;
}

.i {
  width: 14px;
  height: 14px;
  flex: none;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.6;
  stroke-linecap: round;
  stroke-linejoin: round;
}

input[type="text"] {
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--line-2);
  border-radius: 8px;
  background: var(--card);
  color: var(--fg);
  font: inherit;
  font-size: 12.5px;
  min-width: 0;
  flex: 1 1 180px;
  transition: border-color 140ms var(--ease);
}

input[type="text"]::placeholder { color: var(--muted); }
input[type="text"]:hover { border-color: var(--fg-2); }

input[type="checkbox"] {
  width: 14px;
  height: 14px;
  accent-color: var(--accent);
  flex: none;
  margin: 0;
}

.url-box {
  display: flex;
  align-items: center;
  min-height: 28px;
  max-width: 100%;
  padding: 0 8px;
  border-radius: 6px;
  background: var(--pill);
  font-family: var(--code-font);
  font-size: 12px;
  line-height: 28px;
  word-break: break-all;
}

/* 开关：28×16 轨道、12×12 拇指、内缩 2px */
.switch {
  position: relative;
  display: inline-flex;
  align-items: center;
  cursor: pointer;
}

.switch input {
  position: absolute;
  opacity: 0;
  width: 1px;
  height: 1px;
}

.switch .track {
  position: relative;
  width: 28px;
  height: 16px;
  border-radius: 8px;
  background: var(--line-2);
  transition: background 160ms var(--ease);
}

.switch .thumb {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: #ffffff;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.2);
  transition: transform 160ms var(--ease);
}

.switch input:checked + .track { background: var(--accent); }
.switch input:checked + .track .thumb { transform: translateX(12px); }
.switch input:focus-visible + .track { outline: 2px solid var(--accent); outline-offset: 2px; }

/* 分段控件 */
.seg {
  display: inline-flex;
  border: 1px solid var(--line-2);
  border-radius: 8px;
  overflow: hidden;
}

.seg button {
  height: 28px;
  padding: 0 12px;
  border: 0;
  background: transparent;
  color: var(--fg-2);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
  transition: background 140ms var(--ease), color 140ms var(--ease);
}

.seg button + button { border-left: 1px solid var(--line-2); }
.seg button.on { background: var(--mark); color: var(--accent); font-weight: 600; }

/* 快捷筛选 pill */
.chip {
  height: 26px;
  padding: 0 10px;
  border: 1px solid var(--line-2);
  border-radius: 13px;
  background: transparent;
  color: var(--fg-2);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
  transition: background 140ms var(--ease);
}

.chip:hover { background: var(--pill); }

.chip.on {
  background: var(--mark);
  border-color: var(--accent);
  color: var(--accent);
}

/* ---------- 隧道 ---------- */
.tunnel-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 14px;
  align-items: stretch;
}

.tunnel-main {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}

.meta {
  color: var(--muted);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
}

.field-block { display: flex; flex-direction: column; gap: 6px; }

/* 值 + 操作：两列栅格，值列统一拉伸、操作列固定宽度右对齐 */
.line {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 212px;
  gap: 8px;
  align-items: center;
}

.line > .url-box {
  display: block;
  width: 100%;
  min-width: 0;
}

.line input[type="text"] {
  width: 100%;
  flex: none;
}

.line input[readonly] {
  background: var(--pill);
  border-color: transparent;
  color: var(--fg-2);
  cursor: default;
}

.line input[readonly]:hover { border-color: transparent; }

.line .acts {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
  flex-wrap: nowrap;
}

.line .acts.svc-acts {
  flex-wrap: wrap;
  row-gap: 6px;
}

/* QR 落在右侧中段：与操作列留出间距，不压按钮 */
.qr-wrap {
  align-self: center;
  position: relative;
  z-index: 2;
}

.qr {
  padding: 6px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: #ffffff;
  display: inline-block;
}

.qr svg { width: 116px; height: 116px; display: block; }

/* ---------- 表格 ---------- */
.tbl {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
}

#keys-table { table-layout: fixed; }

.tbl th {
  text-align: left;
  padding: 5px 8px;
  border-bottom: 1px solid var(--line);
  color: var(--muted);
  font-size: 11px;
  font-weight: 500;
  white-space: nowrap;
}

.tbl td {
  padding: 9px 8px;
  border-bottom: 1px solid var(--line);
  vertical-align: middle;
}

.tbl tr:last-child td { border-bottom: 0; }
.tbl td.num, .tbl th.num { text-align: right; font-variant-numeric: tabular-nums; }
.tbl td.actions { text-align: right; white-space: nowrap; }
.tbl td.actions .btn { height: 26px; padding: 0 8px; font-size: 11.5px; }

.table-wrap { overflow-x: auto; }

.kname {
  font-weight: 500;
  cursor: pointer;
  border-bottom: 1px dotted var(--line-2);
}

.kname:hover { color: var(--accent); }

.kicon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: 7px;
  background: var(--pill);
  color: var(--fg-2);
  font-size: 12px;
  font-weight: 600;
  flex: none;
}

.kicon.a { background: var(--mark); color: var(--accent); }

/* ---------- 供应商列表 ---------- */
.filters { display: flex; gap: 8px; flex-wrap: wrap; margin: 10px 0; }

.mgrid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 8px;
}

.mitem {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--card);
  cursor: pointer;
  transition: background 140ms var(--ease), border-color 140ms var(--ease);
}

.mitem:hover { background: var(--pill); }
.mitem.sel { border-color: var(--accent); background: var(--sel); }

.mname {
  flex: 1;
  min-width: 0;
  font-size: 12px;
  line-height: 1.35;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.mname .prov { color: var(--muted); }

.badges { display: inline-flex; gap: 4px; flex: none; }

.btag {
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--pill);
  color: var(--fg-2);
  font-family: var(--code-font);
  font-size: 10px;
  white-space: nowrap;
}

.btag.free { background: var(--ok-soft); color: var(--ok); }
.btag.ctx { background: var(--pill); }

/* ---------- 日志 ---------- */
.log-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
}

.log-toolbar .spacer { margin-left: auto; }

.stats { display: flex; gap: 22px; margin: 2px 0 12px; flex-wrap: wrap; }

.conc-chart-wrap { margin: 4px 0 10px; }
.conc-chart { display: block; width: 100%; height: 120px; }
.conc-chart .conc-area { fill: var(--accent); opacity: .14; pointer-events: none; }
.conc-chart .conc-line { fill: none; stroke: var(--accent); stroke-width: 2.2; stroke-linejoin: round; pointer-events: none; }
.conc-chart .conc-empty { fill: var(--muted); font-size: 12px; }
.conc-list { display: flex; flex-direction: column; gap: 6px; }
.conc-item {
  display: grid; grid-template-columns: minmax(80px, 1fr) minmax(100px, 1.4fr) minmax(100px, 1.4fr) minmax(80px, 1fr) 56px;
  gap: 8px; align-items: center; padding: 7px 10px; border: 1px solid var(--line);
  border-radius: 9px; background: var(--card); font-size: 12px;
}
.conc-item .conc-key { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.conc-item .conc-model, .conc-item .conc-path { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.conc-item .conc-ip { color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.conc-item .conc-elapsed { text-align: right; font-variant-numeric: tabular-nums; color: var(--muted); }
@media (max-width: 640px) {
  .conc-item { grid-template-columns: 1fr 1fr 48px; }
  .conc-item .conc-path, .conc-item .conc-ip { display: none; }
}

.stat b {
  display: block;
  font-size: 28px;
  line-height: 1.1;
  font-weight: 600;
  letter-spacing: -0.02em;
  font-variant-numeric: tabular-nums;
}

.stat span { font-size: 11px; color: var(--muted); }

.log {
  max-height: 420px;
  overflow-y: auto;
  padding-right: 6px;
  scrollbar-width: thin;
  scrollbar-color: var(--line-2) transparent;
}

.log::-webkit-scrollbar { width: 8px; }
.log::-webkit-scrollbar-thumb { background: var(--line-2); border-radius: 4px; }
.log::-webkit-scrollbar-track { background: transparent; }

.logrow { padding: 8px 0; border-bottom: 1px solid var(--line); }
.logrow:last-child { border-bottom: 0; }

.logline {
  display: flex;
  align-items: baseline;
  gap: 10px;
  flex-wrap: wrap;
  font-size: 12.5px;
}

.lt { color: var(--muted); font-variant-numeric: tabular-nums; }
.lk { font-weight: 600; }
.lm { font-family: var(--code-font); font-size: 11.5px; }
.ld { color: var(--muted); font-variant-numeric: tabular-nums; font-size: 11.5px; }

.st { font-weight: 600; font-variant-numeric: tabular-nums; }
.st.s2 { color: var(--ok); }
.st.s3 { color: var(--fg-2); }
.st.s4 { color: var(--warn); }
.st.s5 { color: var(--danger); }

.logmeta {
  color: var(--muted);
  font-size: 11px;
  margin-top: 3px;
  word-break: break-all;
}

/* ---------- 弹窗 / Toast ---------- */
.modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 40;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: rgba(0, 0, 0, 0.38);
}

.modal-backdrop[hidden] { display: none; }

.modal {
  width: min(560px, 100%);
  padding: 18px 20px;
  border: 1px solid var(--line);
  border-radius: 14px;
  background: var(--pop-bg);
  box-shadow: var(--shadow);
}

.modal h3 { font-size: 15px; font-weight: 600; margin-bottom: 6px; }

.secret-box {
  margin: 12px 0;
  padding: 10px 12px;
  border: 1px dashed var(--line-2);
  border-radius: 8px;
  background: var(--pill);
  font-family: var(--code-font);
  font-size: 12.5px;
  line-height: 1.7;
  word-break: break-all;
}

.modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 12px;
}

/* hidden 属性是 UA 样式，会被上面的 display:flex / .btn 的 display 覆盖 */
.modal-actions[hidden], .btn[hidden] { display: none; }

.limit-list {
  margin: 10px 0 0;
  padding-left: 20px;
  color: var(--fg-2);
  font-size: 12px;
  line-height: 1.8;
}

.toast {
  position: fixed;
  left: 50%;
  bottom: 24px;
  z-index: 50;
  max-width: 80%;
  padding: 8px 14px;
  border-radius: 10px;
  background: rgba(24, 24, 32, 0.92);
  color: #ffffff;
  font-size: 12.5px;
  word-break: break-all;
  opacity: 0;
  pointer-events: none;
  transform: translate(-50%, 8px);
  transition: opacity 160ms var(--ease), transform 160ms var(--ease);
}

.toast.show { opacity: 1; transform: translate(-50%, 0); }

.foot {
  margin-top: 18px;
  text-align: center;
  color: var(--muted);
  font-size: 11px;
}

/* ---------- 响应式 ---------- */
@media (max-width: 720px) {
  .tunnel-grid { grid-template-columns: 1fr; }
  .tunnel-main { padding-right: 0; }
  .qr-wrap { position: static; justify-self: center; }
  .line { grid-template-columns: 1fr; }
  .line .acts { justify-content: flex-end; }
  .card > .row { justify-content: flex-end; }
  .top-actions { margin-left: 0; width: 100%; }
  .stats { gap: 16px; }
  .stat b { font-size: 24px; }
}

@media (max-width: 480px) {
  .wrap { padding: 14px 10px 28px; }
  .card { padding: 12px 12px 10px; }
  .tbl th:nth-child(1), .tbl td:nth-child(1) { display: none; }
  .tbl td.actions .btn { padding: 0 6px; }
  .logline { gap: 6px; }
}

.as-accounts { display: flex; flex-direction: column; gap: 8px; margin-bottom: 10px; }
.as-account { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding: 10px 12px; border: 1px solid var(--line); border-radius: 12px; background: var(--bg); }
.as-account-main { min-width: 0; }
.as-account-main b { display: block; font-size: 13px; }
.as-account-main span { display: block; font-size: 11.5px; color: var(--muted); margin-top: 2px; word-break: break-all; }
.as-connect-grid { display: grid; grid-template-columns: 1fr; gap: 10px; }
.as-box { margin-top: 10px; padding: 10px 12px; border: 1px solid var(--line); border-radius: 12px; background: var(--bg); font-size: 12px; line-height: 1.65; }
.as-box h4 { margin: 0 0 6px; font-size: 12.5px; }
.as-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 0; border-bottom: 1px dashed var(--line); flex-wrap: wrap; }
.as-row:last-child { border-bottom: 0; }
.as-row .mono { font-family: var(--code-font); font-size: 11.5px; word-break: break-all; }
.as-pill { display: inline-flex; align-items: center; height: 20px; padding: 0 8px; border-radius: 999px; font-size: 10.5px; font-weight: 650; background: var(--pill); }
.as-pill.ok { background: var(--ok-soft); color: var(--ok); }
.as-pill.warn { background: var(--warn-soft); color: var(--warn); }
.as-pill.danger { background: var(--danger-soft); color: var(--danger); }
.tag.ok { background: var(--ok-soft); color: var(--ok); }
.tag.warn { background: var(--warn-soft); color: var(--warn); }
.tag.danger { background: var(--danger-soft); color: var(--danger); }
.as-rules { margin-top: 8px; }

@media (prefers-reduced-motion: reduce) {
  * { transition: none !important; animation: none !important; }
}
</style>
</head>
<body>
<div class="wrap">

  <header class="top">
    <img class="logo" src="/icon.png" alt="Portal Hub 图标">
    <div class="titles">
      <h1>鹊枢</h1>
      <div class="sub">magpie-portal-hub · 本地服务隧道枢纽</div>
    </div>
    <div class="top-actions">
      <span class="badge" id="runBadge"><i class="dot" id="runDot"></i><span id="runText">运行中</span></span>
      <button class="btn ghost" id="cfgExport" type="button" title="导出脱敏配置">导出配置</button>
      <button class="btn ghost" id="cfgImport" type="button" title="导入配置">导入配置</button>
      <input type="file" id="cfgFile" accept=".json,application/json" hidden>
      <button class="btn ghost icon" id="themeBtn" type="button" aria-label="切换主题" title="切换主题">
        <svg class="i" aria-hidden="true"><use href="#i-theme"></use></svg>
      </button>
    </div>
  </header>

  <div class="notice" id="cfNotice" hidden>
    <div class="notice-main">
      <strong>未检测到 cloudflared</strong>
      <p>临时隧道需要 cloudflared。可以改用永久域名，或在这里一键安装（自动下载并部署，约 56 MB）。</p>
    </div>
    <div class="notice-actions">
      <button class="btn" type="button" id="cfUseDomain">使用永久域名</button>
      <button class="btn primary" type="button" id="cfInstall">一键安装 cloudflared</button>
    </div>
  </div>

  <div class="notice" id="cfUpdateNotice" hidden>
    <div class="notice-main">
      <strong id="cfUpdateTitle">cloudflared 有新版本</strong>
      <p id="cfUpdateBody"></p>
    </div>
    <div class="notice-actions">
      <button class="btn primary" type="button" id="cfUpdateBtn">更新 cloudflared</button>
    </div>
  </div>

  <main>

    <!-- ① 隧道 -->
    <section class="card" aria-labelledby="h-tunnel">
      <div class="card-head">
        <h2 id="h-tunnel"><i class="dot" id="t-dot"></i>隧道</h2>
        <span class="tag" id="tunnelModeTag">临时隧道</span>
      </div>

      <div class="tunnel-grid">
        <div class="tunnel-main">
          <div class="meta" id="t-meta">…</div>

          <div class="line">
            <span class="url-box" id="t-url">…</span>
            <div class="acts">
              <button class="btn act" type="button" data-copy>
                <svg class="i" aria-hidden="true"><use href="#i-copy"></use></svg>复制地址
              </button>
              <button class="btn act" type="button" id="t-probe">
                <svg class="i" aria-hidden="true"><use href="#i-probe"></use></svg>立即探测
              </button>
            </div>
          </div>

          <div class="field-block">
            <span class="label">调用地址（OpenAI 兼容）</span>
            <div class="line">
              <span class="url-box" id="t-base">…</span>
              <div class="acts">
                <button class="btn act" type="button" data-copy>
                  <svg class="i" aria-hidden="true"><use href="#i-copy"></use></svg>复制地址
                </button>
                <button class="btn act" type="button" data-refresh="probe">
                  <svg class="i" aria-hidden="true"><use href="#i-reload"></use></svg>刷新地址
                </button>
              </div>
            </div>
          </div>

          <div class="field-block">
            <span class="label">永久域名（留空则用临时隧道）</span>
            <div class="line">
              <input type="text" id="pd-input" placeholder="https://your-domain.com" aria-label="永久域名">
              <div class="acts">
                <button class="btn act" type="button" id="pd-save">启用永久隧道</button>
                <button class="btn act" type="button" id="pd-clear">改用临时隧道</button>
                <button class="btn act" type="button" id="pd-check">检查配置</button>
              </div>
            </div>
          </div>

          <div class="field-block" id="svc-block">
            <span class="label">本地 cloudflared 服务</span>
            <div class="line">
              <span class="url-box" id="svc-status">检测中…</span>
              <div class="acts svc-acts">
                <button class="btn act" type="button" id="svc-start">启动</button>
                <button class="btn act" type="button" id="svc-stop">停止</button>
                <button class="btn act" type="button" id="svc-restart">重启</button>
                <button class="btn act" type="button" id="svc-repair">修复服务</button>
              </div>
            </div>
            <label class="hint" style="display:flex;align-items:center;gap:6px">
              <input type="checkbox" id="svc-auto"> 自动维护（异常时尝试拉起/重启服务，不自动弹 UAC）
            </label>
            <span class="hint" id="svc-hint">…</span>
            <label class="hint" style="display:flex;align-items:center;gap:6px">
              <input type="checkbox" id="awake-on"> 防休眠（阻止熄屏 / Modern Standby；锁屏时也保持亮屏不熄屏，避免隧道断开 530）
            </label>
            <span class="hint" id="awake-hint">…</span>
          </div>

          <div class="field-block" id="edge-block">
            <span class="label">边缘 IP 优选（cloudflared 连接 Cloudflare 边缘 7844）</span>
            <div class="line">
              <span class="hint" id="edge-status">…</span>
              <div class="acts">
                <button class="btn act" type="button" id="edge-test">测速</button>
                <button class="btn act" type="button" id="edge-apply">应用并重启</button>
                <button class="btn act" type="button" id="edge-clear">清除优选</button>
              </div>
            </div>
            <div class="line" style="margin-top:6px">
              <input type="text" id="edge-r1" placeholder="region1 优选 IP（198.41.192.x）" aria-label="region1 优选 IP">
              <input type="text" id="edge-r2" placeholder="region2 优选 IP（198.41.200.x）" aria-label="region2 优选 IP">
            </div>
            <div class="line" style="margin-top:6px">
              <select class="input" id="edge-proto" aria-label="隧道协议">
                <option value="auto">协议：自动</option>
                <option value="http2">协议：http2（TCP 7844）</option>
                <option value="quic">协议：quic（UDP 7844）</option>
              </select>
              <select class="input" id="edge-ipver" aria-label="边缘 IP 版本">
                <option value="auto">IP 版本：自动</option>
                <option value="4">IPv4</option>
                <option value="6">IPv6</option>
              </select>
            </div>
            <div class="hint" id="edge-result">尚未测速（扫描 198.41.192.0/24 与 198.41.200.0/24 的 7844 端口）</div>
          </div>

          <div class="field-block" id="ingress-block">
            <span class="label">多入口 Ingress 管理（主域名之外的备用域名 / 自定义主机名 / 本地端口分流）</span>
            <div class="line">
              <span class="hint" id="ingress-status">读取中…</span>
              <div class="acts">
                <button class="btn act" type="button" id="ing-apply">保存并同步</button>
              </div>
            </div>
            <textarea class="input" id="ing-rules" rows="3" style="width:100%;margin-top:6px;font-family:var(--code-font);font-size:12px" placeholder="每行一条：hostname=service 或 hostname|service（例如 api.cf.example.com=http://127.0.0.1:3486）"></textarea>
            <div class="hint" id="ing-security" style="margin-top:4px"></div>
          </div>

          <div class="field-block" id="diagnose-block">
            <span class="label">网络与安全诊断（代理环境 / Clash 规则 / 多入口体检 / 错误归因）</span>
            <div class="line">
              <span class="hint" id="diag-summary">点击运行诊断</span>
              <div class="acts">
                <button class="btn act" type="button" id="diag-run">运行诊断</button>
              </div>
            </div>
            <div class="hint" id="diag-detail" style="margin-top:4px"></div>
          </div>

          <div class="field-block" id="client-edge-block">
            <span class="label">客户端入口优选与多入口测速（443 端口 TLS/TTFB 扫描 + 多入口对比）</span>
            <div class="line">
              <input type="text" id="ce-host" placeholder="目标域名（如 api.cf.example.com）" aria-label="客户端优选域名">
              <div class="acts">
                <button class="btn act" type="button" id="ce-scan">扫描优选 IP</button>
                <button class="btn act" type="button" id="ce-save">保存优选 IP</button>
                <button class="btn act" type="button" id="ce-check">巡检优选</button>
              </div>
            </div>
            <div class="line" style="margin-top:6px">
              <input type="text" id="ce-ips" placeholder="优选 IP（逗号分隔，留空使用扫描前3名）" aria-label="优选 IP 列表">
              <div class="acts">
                <button class="btn act" type="button" id="ce-bench">多入口对比测速</button>
              </div>
            </div>
            <div class="hint" id="ce-status" style="margin-top:4px">尚未扫描客户端入口优选 IP</div>
            <div class="hint" id="ce-result" style="margin-top:4px"></div>
          </div>

          <div class="field-block" id="autostart-block">
            <span class="label">开机自启体检与 Named Tunnel CLI 引导</span>
            <div class="line">
              <span class="hint" id="autostart-status">尚未体检</span>
              <div class="acts">
                <button class="btn act" type="button" id="autostart-run">自启体检</button>
                <button class="btn act" type="button" id="cli-guide-btn">查看 CLI 步骤</button>
              </div>
            </div>
            <pre id="cli-guide-box" style="display:none;white-space:pre-wrap;font-size:11px;background:var(--pill);padding:8px;border-radius:8px;margin-top:6px"></pre>
          </div>

          <div class="field-block" id="pinggy-block">
            <span class="label">Pinggy 免安装临时验证隧道（SSH 60 分钟临时地址，指向反代 3486）</span>
            <div class="line">
              <span class="hint" id="pinggy-status">未启动</span>
              <div class="acts">
                <button class="btn act" type="button" id="pinggy-start">启动临时隧道</button>
                <button class="btn act" type="button" id="pinggy-stop">停止</button>
              </div>
            </div>
          </div>

          <div class="field-block">
            <span class="label">实验隧道</span>
            <div class="line">
              <span class="hint">经 Gradio 公共中继（gradio.live），地址随机、约1周失效、可能被限流，仅作临时备用。</span>
              <div class="acts">
                <button class="btn" type="button" id="gradioToggle">启用 Gradio 隧道</button>
              </div>
            </div>
          </div>
        </div>

        <div class="qr-wrap" id="t-qr-wrap">
          <div class="qr" id="t-qr" aria-label="隧道地址二维码"></div>
        </div>
      </div>
    </section>

    <!-- ①.5 账号与自动同步（v3.2.0） -->
    <section class="card" aria-labelledby="h-accounts-sync" id="accounts-sync-card">
      <div class="card-head">
        <h2 id="h-accounts-sync">账号与自动同步</h2>
        <span class="tag" id="as-status-tag">未连接</span>
      </div>
      <p class="hint" style="margin:0 0 10px">登录 Cloudflare 与 ClouDNS 后自动填充域名、隧道与优选 IP，并持续同步 DNS 解析；<b>登录凭据只保存在本机 ~/.config/magpie/portal-hub-accounts.json（0600），不上传云端、不保存云端配置备份。</b></p>
      <label class="hint" style="display:inline-flex;align-items:center;gap:6px;margin:0 0 8px"><input type="checkbox" id="as-add-new"> 连接时追加为新账号（不覆盖同服务商已有账号，支持多账号 / 多 zone 绑定）</label>
      <div id="as-accounts" class="as-accounts"></div>
      <div class="as-connect-grid">
        <div class="field-block">
          <span class="label">登录 Cloudflare（OAuth 2.0 + PKCE 首选，API Token 备用）</span>
          <div class="line" style="flex-wrap:wrap;gap:6px">
            <button class="btn act primary" type="button" id="as-cf-oauth">使用浏览器登录 Cloudflare</button>
            <input class="input mono" id="as-cf-token" type="password" placeholder="或粘贴最小权限 API Token" aria-label="Cloudflare API Token" style="flex:1;min-width:220px">
            <button class="btn act" type="button" id="as-cf-save">连接 Cloudflare</button>
          </div>
          <span class="hint">权限：Zone:Read、DNS:Edit、Cloudflare Tunnel:Edit、SSL and Certificates:Edit（启用优选时）</span>
        </div>
        <div class="field-block">
          <span class="label">登录 ClouDNS（主账号 / 子账号 API 凭据）</span>
          <div class="line" style="flex-wrap:wrap;gap:6px">
            <select class="input" id="as-cd-type" style="width:120px" aria-label="ClouDNS 凭据类型"><option value="main">主账号</option><option value="sub">子账号</option></select>
            <input class="input mono" id="as-cd-id" type="password" placeholder="auth-id / sub-auth-id" aria-label="ClouDNS auth-id" style="flex:1;min-width:150px">
            <input class="input" id="as-cd-pass" type="password" placeholder="API 密码" aria-label="ClouDNS API 密码" style="flex:1;min-width:140px">
            <button class="btn act" type="button" id="as-cd-save">连接 ClouDNS</button>
          </div>
          <span class="hint">凭据仅提交到本机 127.0.0.1 面板，不会经过 Magpie 页面或上传云端。</span>
        </div>
        <div class="field-block">
          <span class="label">登录 DNSPod（API Token，格式 ID,Token；P1 可选 DNS 服务商）</span>
          <div class="line" style="flex-wrap:wrap;gap:6px">
            <input class="input mono" id="as-dp-token" type="password" placeholder="API Token（ID,Token）" aria-label="DNSPod API Token" style="flex:1;min-width:220px">
            <button class="btn act" type="button" id="as-dp-save">连接 DNSPod</button>
          </div>
          <span class="hint">DNSPod 免费版最低 TTL 600 秒（同步时自动钳制）；凭据仅保存在本机配置文件。</span>
        </div>
        <div class="field-block">
          <span class="label">登录阿里云 DNS（RAM AccessKey；P1 可选 DNS 服务商）</span>
          <div class="line" style="flex-wrap:wrap;gap:6px">
            <input class="input mono" id="as-ali-id" type="password" placeholder="AccessKey ID" aria-label="阿里云 AccessKey ID" style="flex:1;min-width:160px">
            <input class="input" id="as-ali-secret" type="password" placeholder="AccessKey Secret" aria-label="阿里云 AccessKey Secret" style="flex:1;min-width:180px">
            <button class="btn act" type="button" id="as-ali-save">连接阿里云 DNS</button>
          </div>
          <span class="hint">需要云解析 DNS 读写权限（最低 TTL 600 秒）；凭据仅保存在本机配置文件。</span>
        </div>
        <div class="field-block">
          <span class="label">登录 DigitalOcean DNS（Personal Access Token；P2 扩展 DNS 服务商）</span>
          <div class="line" style="flex-wrap:wrap;gap:6px">
            <input class="input mono" id="as-do-token" type="password" placeholder="Personal Access Token" aria-label="DigitalOcean Token" style="flex:1;min-width:220px">
            <button class="btn act" type="button" id="as-do-save">连接 DigitalOcean</button>
          </div>
          <span class="hint">需要 read/write 权限；最低 TTL 30 秒；凭据仅保存在本机配置文件。</span>
        </div>
      </div>
      <div class="line" style="flex-wrap:wrap;gap:6px;margin-top:8px">
        <button class="btn act" type="button" id="as-discover">预览自动填充</button>
        <button class="btn act primary" type="button" id="as-run">立即同步</button>
        <button class="btn act" type="button" id="as-save-rules">保存同步设置</button>
        <button class="btn act" type="button" id="as-topology">导出拓扑 / 排障文档</button>
        <span class="hint" id="as-sync-meta">尚未同步</span>
      </div>
      <div id="as-autofill-box" class="as-box" hidden></div>
      <div id="as-resources" class="as-box" hidden></div>
      <div id="as-notifications" class="as-box" hidden></div>
      <div id="as-history" class="as-box" hidden></div>
      <div class="as-rules">
        <div class="line" style="flex-wrap:wrap;gap:12px;margin-top:8px">
          <label class="hint"><input type="checkbox" id="as-enabled"> 自动同步总开关</label>
          <label class="hint"><input type="checkbox" id="as-notify-mode"> 仅提示模式（不自动写入）</label>
          <label class="hint"><input type="checkbox" id="as-auto-refresh"> 巡检发现更优 IP 自动刷新</label>
          <label class="hint">巡检间隔 <select class="input" id="as-interval" style="height:30px;width:auto;padding:0 8px"><option value="60">1 分钟</option><option value="300">5 分钟</option><option value="900">15 分钟</option><option value="1800">30 分钟</option><option value="3600">60 分钟</option></select></label>
        </div>
        <div class="line" style="flex-wrap:wrap;gap:12px;margin-top:6px">
          <label class="hint"><input type="checkbox" id="as-scope-primary"> 主域名解析</label>
          <label class="hint"><input type="checkbox" id="as-scope-ingress"> 多入口 ingress</label>
          <label class="hint"><input type="checkbox" id="as-scope-saas"> Cloudflare for SaaS</label>
          <label class="hint"><input type="checkbox" id="as-scope-ip"> 优选 IP → DNS</label>
          <label class="hint"><input type="checkbox" id="as-af-login"> 登录后自动发现并填充</label>
          <label class="hint"><input type="checkbox" id="as-af-adopt"> 匹配记录自动标记为 Hub 托管</label>
        </div>
        <div class="line" style="flex-wrap:wrap;gap:12px;margin-top:6px">
          <label class="hint"><input type="checkbox" id="as-window-enabled"> 启用同步窗口</label>
          <label class="hint">开始 <input class="input mono" id="as-window-start" type="time" value="00:00" style="height:30px;width:auto;padding:0 8px"></label>
          <label class="hint">结束 <input class="input mono" id="as-window-end" type="time" value="23:59" style="height:30px;width:auto;padding:0 8px"></label>
          <label class="hint">写入限速间隔(ms) <input class="input mono" id="as-write-gap" type="number" min="0" max="5000" step="10" value="60" style="height:30px;width:84px;padding:0 8px"></label>
        </div>
      </div>
    </section>

    <!-- ② 固定密钥 -->
    <section class="card" aria-labelledby="h-keys">
      <div class="card-head">
        <h2 id="h-keys">固定密钥</h2>
        <span class="muted" style="font-size:11px">每个密钥=一个客户端身份</span>
      </div>

      <div class="row" style="margin-bottom:10px">
        <input type="text" id="k-name" placeholder="新客户端名称（如 手机 / DSH）" aria-label="新客户端名称">
        <button class="btn primary" type="button" id="k-create">
          <svg class="i" aria-hidden="true"><use href="#i-key"></use></svg>签发新密钥
        </button>
      </div>

      <p class="hint" style="margin-bottom:8px">密钥列表默认只显示头尾掩码，可点击「查看」临时显示明文；重新生成会使旧密钥立即失效。</p>

      <div class="table-wrap">
        <table class="tbl" id="keys-table">
          <thead>
            <tr>
              <th style="width:38px"></th>
              <th style="width:22%">名称</th>
              <th style="width:40%">密钥</th>
              <th class="num" style="width:64px">调用</th>
              <th class="actions" style="width:280px"></th>
            </tr>
          </thead>
          <tbody id="keys"></tbody>
        </table>
      </div>
    </section>

    <!-- ③ 供应商列表 -->
    <section class="card" aria-labelledby="h-models">
      <div class="card-head">
        <h2 id="h-models">供应商列表</h2>
        <span class="spacer"></span>
        <label class="row" style="gap:6px;cursor:pointer">
          <span class="muted" style="font-size:11px">强制白名单</span>
          <span class="switch">
            <input type="checkbox" id="enforce" aria-label="强制白名单">
            <span class="track"><span class="thumb"></span></span>
          </span>
        </label>
        <button class="btn primary" type="button" id="m-save">保存</button>
        <span class="muted" id="m-msg" style="font-size:11px"></span>
      </div>

      <p class="hint" style="margin-bottom:6px">
        勾选允许外部调用的模型，未勾选的请求会被反代直接拒绝（403）。
        Magpie 供应商卡片中的「只允许免费模型 / 只允许路由组」会在此基础上进一步收窄。
        列表显示完整 provider/model ID，客户端配置时直接照抄。
      </p>

      <div class="filters">
        <button class="chip" type="button" data-mf="all">全选</button>
        <button class="chip" type="button" data-mf="none">全不选</button>
        <button class="chip" type="button" data-mf="free">只选免费</button>
        <button class="chip" type="button" id="m-only">仅所选</button>
        <button class="chip" type="button" id="m-prune" style="display:none">清理失效模型</button>
        <span class="spacer" style="margin-left:auto"></span>
        <span class="tag" id="m-count">已选 0/0</span>
      </div>

      <p class="hint" id="m-stale" style="display:none;color:#c2410c;margin-bottom:6px"></p>

      <div class="mgrid" id="models">加载中…</div>

      <details style="margin-top:12px">
        <summary class="hint" style="cursor:pointer">模型别名映射（可选）</summary>
        <p class="hint" style="margin:6px 0">JSON 对象：客户端请求的模型名 → 实际网关模型 ID，例如 {"claude-fast":"provider/model"}。</p>
        <textarea id="m-aliases" rows="4" style="width:100%;font-family:monospace;font-size:12px" placeholder='{"alias":"provider/model"}'></textarea>
        <div style="margin-top:6px"><button class="btn" type="button" id="m-aliases-save">保存别名</button> <span class="muted" id="m-aliases-msg" style="font-size:11px"></span></div>
      </details>
    </section>

    <!-- ④ 局域网共享 -->
    <section class="card" aria-labelledby="h-lan">
      <div class="card-head">
        <h2 id="h-lan">局域网共享</h2>
        <span class="spacer"></span>
        <div class="seg" role="group" aria-label="局域网共享开关">
          <button type="button" id="lan-off">关闭</button>
          <button type="button" id="lan-on">开启</button>
        </div>
      </div>

      <p class="hint" id="lan-note" style="margin-bottom:10px">开关/密钥写入 Magpie 配置；若局域网仍连不上，请重启 Magpie 使监听地址生效。</p>

      <div class="stack">
        <div class="field-block">
          <span class="label">LAN 地址（OpenAI 兼容）</span>
          <div class="line">
            <span class="url-box" id="lan-url">…</span>
            <div class="acts">
              <button class="btn act" type="button" data-copy>
                <svg class="i" aria-hidden="true"><use href="#i-copy"></use></svg>复制地址
              </button>
              <button class="btn act" type="button" data-refresh="state">
                <svg class="i" aria-hidden="true"><use href="#i-reload"></use></svg>刷新地址
              </button>
            </div>
          </div>
        </div>

        <div class="field-block">
          <span class="label">网关密钥</span>
          <div class="line">
            <input type="text" id="lan-key-input" readonly aria-label="当前网关密钥（只读）">
            <div class="acts">
              <button class="btn act" type="button" data-copy>
                <svg class="i" aria-hidden="true"><use href="#i-copy"></use></svg>复制密钥
              </button>
              <button class="btn act" type="button" id="lan-key-reset">
                <svg class="i" aria-hidden="true"><use href="#i-reload"></use></svg>重置密钥
              </button>
            </div>
          </div>
        </div>

        <div class="field-block">
          <span class="label">加入链接</span>
          <div class="line">
            <span class="url-box" id="lan-join">…</span>
            <div class="acts">
              <button class="btn act" type="button" data-copy>
                <svg class="i" aria-hidden="true"><use href="#i-copy"></use></svg>复制地址
              </button>
              <button class="btn act" type="button" data-refresh="state">
                <svg class="i" aria-hidden="true"><use href="#i-reload"></use></svg>刷新地址
              </button>
            </div>
          </div>
          <span class="hint" id="lan-join-note"></span>
        </div>

        <p class="hint" id="lan-allow"></p>

        <div class="field-block">
          <span class="label">经反代共享（可选）</span>
          <label class="hint" style="display:flex;align-items:center;gap:6px">
            <input type="checkbox" id="lan-proxy"> 让局域网设备走 Portal Hub 反代（复用 ph- 密钥 / 白名单 / 日志，端口 3487）
          </label>
          <span class="hint" id="lan-proxy-url"></span>
        </div>

        <div class="field-block">
          <span class="label">访问控制（可选）</span>
          <input type="text" id="access-ip" placeholder="来源 IP / CIDR 白名单，逗号分隔，留空不限制" aria-label="来源 IP 白名单">
          <label class="hint" style="display:flex;align-items:center;gap:6px;margin-top:6px">
            <input type="checkbox" id="access-cors"> 允许跨域请求（CORS，默认关闭）
          </label>
          <div class="acts" style="margin-top:6px">
            <button class="btn act" type="button" id="access-save">保存访问控制</button>
          </div>
        </div>
      </div>
    </section>

    <!-- ⑤ 并发情况 -->
    <section class="card" aria-labelledby="h-concurrency">
      <div class="card-head">
        <h2 id="h-concurrency"><i class="dot" id="conc-dot"></i>并发情况</h2>
        <span class="spacer"></span>
        <span class="badge" id="conc-badge">空闲</span>
      </div>
      <p class="hint" style="margin-bottom:10px">实时统计经过 Portal Hub 的在途请求（已通过鉴权、尚未完成响应），保留历史峰值与最近 30 分钟采样。</p>
      <div class="stats">
        <div class="stat"><b id="conc-active">0</b><span>当前并发</span></div>
        <div class="stat"><b id="conc-peak">0</b><span>历史峰值</span></div>
        <div class="stat"><b id="conc-window-peak">0</b><span>窗口峰值</span></div>
        <div class="stat"><b id="conc-total">0</b><span>累计请求</span></div>
        <div class="stat"><b id="conc-done">0</b><span>已完成</span></div>
      </div>
      <div class="conc-chart-wrap">
        <svg class="conc-chart" id="conc-chart" viewBox="0 0 900 120" preserveAspectRatio="none" role="img" aria-label="最近并发趋势"></svg>
      </div>
      <div class="conc-list" id="conc-list"></div>
    </section>

    <!-- ⑥ 日志 -->
    <section class="card" aria-labelledby="h-logs">
      <div class="log-toolbar">
        <h2 id="h-logs">日志</h2>
        <span class="spacer"></span>
        <button class="btn" type="button" id="log-clear">
          <svg class="i" aria-hidden="true"><use href="#i-trash"></use></svg>清空日志
        </button>
      </div>

      <p class="hint" style="margin-bottom:8px">最近请求与详细信息（最多 100 条，窗口内可滚动）：支持按密钥 / 模型 / 状态 / 路径筛选与导出，可折叠探测噪声。来源 IP、请求路径、Token 用量与 User-Agent。</p>

      <div class="filters" style="margin-bottom:8px">
        <input class="input" id="log-key" placeholder="密钥" style="width:110px" aria-label="按密钥筛选">
        <input class="input" id="log-model" placeholder="模型" style="width:150px" aria-label="按模型筛选">
        <select class="input" id="log-status" aria-label="按状态码筛选" style="width:110px">
          <option value="">全部状态</option>
          <option value="2xx">2xx</option>
          <option value="3xx">3xx</option>
          <option value="4xx">4xx</option>
          <option value="5xx">5xx</option>
        </select>
        <input class="input" id="log-path" placeholder="路径" style="width:120px" aria-label="按路径筛选">
        <label class="row" style="gap:4px;font-size:12px"><input type="checkbox" id="log-hide-noise" checked> 折叠噪声</label>
        <button class="chip" type="button" id="log-filter-btn">筛选</button>
        <button class="chip" type="button" id="log-export-csv">导出 CSV</button>
        <button class="chip" type="button" id="log-export-jsonl">导出 JSONL</button>
      </div>

      <div class="stats">
        <div class="stat"><b id="log-total">0</b><span>最近请求</span></div>
        <div class="stat"><b id="log-rejected">0</b><span>被拒绝</span></div>
        <div class="stat"><b id="log-canceled">0</b><span>客户端取消</span></div>
        <div class="stat"><b id="log-avg">—</b><span>平均耗时</span></div>
        <div class="stat"><b id="log-p95">—</b><span>24h P95</span></div>
        <div class="stat"><b id="log-tokens">0</b><span>24h Tokens</span></div>
      </div>

      <div class="log" id="recent"></div>

      <details style="margin-top:12px">
        <summary class="hint" style="cursor:pointer">Agent 分类 / 图标（高级）</summary>
        <p class="hint" style="margin:6px 0">写入 Magpie 的 agents-state.json（改动前自动备份）；用于 Magpie 客户端分类展示。</p>
        <div class="filters" style="margin:6px 0">
          <input class="input" id="agent-id" placeholder="Agent ID（如 curl / phone）" style="width:160px">
          <input class="input" id="agent-name" placeholder="新名称（可选）" style="width:140px">
          <input type="file" id="agent-icon" accept="image/png" style="font-size:12px">
          <button class="chip" type="button" id="agent-save">保存</button>
          <span class="hint" id="agent-msg"></span>
        </div>
      </details>
    </section>

  </main>

  <footer class="foot">鹊枢 — 本地控制面板</footer>
</div>

<!-- 密钥明文展示弹窗 -->
<div class="modal-backdrop" id="secret-modal" hidden>
  <div class="modal" role="dialog" aria-modal="true" aria-labelledby="secret-title">
    <h3 id="secret-title">新密钥</h3>
    <p class="hint">密钥明文仅在本次弹窗中临时显示；关闭后可随时再次点击「查看」重新读取。</p>
    <div class="secret-box" id="secret-value"></div>
    <div class="modal-actions">
      <button class="btn" type="button" id="secret-close">关闭</button>
      <button class="btn primary" type="button" id="secret-copy">复制密钥</button>
    </div>
    <p class="hint" id="secret-note" style="margin-top:8px"></p>
  </div>
</div>

<div class="modal-backdrop" id="policy-modal" hidden>
  <div class="modal" role="dialog" aria-modal="true" aria-labelledby="policy-title">
    <h3 id="policy-title">密钥策略</h3>
    <p class="hint" style="margin-bottom:8px">单密钥限制会与全局白名单叠加生效；留空表示不限制。</p>
    <label class="row" style="gap:6px;margin-bottom:6px"><input type="checkbox" id="pol-enabled"> 启用此密钥</label>
    <div class="field-block" style="margin-bottom:6px"><span class="label">过期时间（可选，ISO 时间）</span><input class="input" id="pol-expires" type="text" placeholder="2026-12-31T23:59:00+08:00"></div>
    <div class="field-block" style="margin-bottom:6px"><span class="label">允许的模型（每行或逗号分隔，留空继承全局）</span><textarea id="pol-models" rows="3" style="width:100%;font-family:monospace;font-size:12px"></textarea></div>
    <div class="field-block" style="margin-bottom:6px"><span class="label">允许的路径（如 /v1/*，每行一条，留空不限）</span><textarea id="pol-paths" rows="2" style="width:100%;font-family:monospace;font-size:12px"></textarea></div>
    <div class="field-block" style="margin-bottom:6px"><span class="label">允许的入口 Host（如 *.example.com，每行一条，留空不限）</span><textarea id="pol-hosts" rows="2" style="width:100%;font-family:monospace;font-size:12px"></textarea></div>
    <div class="field-block" style="margin-bottom:6px"><span class="label">允许的来源 IP/CIDR（每行一条，留空不限）</span><textarea id="pol-ips" rows="2" style="width:100%;font-family:monospace;font-size:12px"></textarea></div>
    <div class="row" style="gap:8px;margin-bottom:8px">
      <div class="field-block" style="flex:1"><span class="label">每分钟上限（RPM）</span><input class="input" id="pol-rpm" type="number" min="0" value="0"></div>
      <div class="field-block" style="flex:1"><span class="label">每日调用上限</span><input class="input" id="pol-daily" type="number" min="0" value="0"></div>
    </div>
    <div class="modal-actions">
      <button class="btn" type="button" id="policy-cancel">取消</button>
      <button class="btn primary" type="button" id="policy-save">保存策略</button>
    </div>
  </div>
</div>

<div class="modal-backdrop" id="cfModal" hidden>
  <div class="modal" role="dialog" aria-modal="true" aria-labelledby="cfTitle">
    <h3 id="cfTitle">安装 cloudflared</h3>
    <p class="hint" id="cfPhase">准备中…</p>
    <div class="cf-progress" aria-hidden="true"><span id="cfBar"></span></div>
    <div class="cf-meta" id="cfMeta"></div>
    <p class="hint" id="cfHint" hidden>安装完成，请重启 Magpie 生效。</p>
    <div class="modal-actions" id="cfActions" hidden>
      <button class="btn" type="button" id="cfClose">关闭</button>
      <button class="btn primary" type="button" id="cfRetry" hidden>重试</button>
    </div>
  </div>
</div>

<div class="modal-backdrop" id="gradio-modal" hidden>
  <div class="modal" role="dialog" aria-modal="true" aria-labelledby="gradio-title">
    <h3 id="gradio-title">启用 Gradio 实验隧道？</h3>
    <p class="hint">该隧道仅用于临时测试，启用前请确认以下限制：</p>
    <ul class="limit-list">
      <li>地址随机，每次重连都会变化；</li>
      <li>约1周后失效；</li>
      <li>请求经 Gradio/Hugging Face 第三方中继；</li>
      <li>多次创建隧道会触发限流（HTTP 503）。</li>
    </ul>
    <div class="modal-actions">
      <button class="btn" type="button" id="gradio-cancel">取消</button>
      <button class="btn primary" type="button" id="gradio-confirm">仍要启用</button>
    </div>
  </div>
</div>

<div class="toast" id="toast" role="status" aria-live="polite"></div>

<!-- 内联图标 -->
<svg width="0" height="0" style="position:absolute" aria-hidden="true">
  <symbol id="i-copy" viewBox="0 0 16 16">
    <rect x="5.5" y="5.5" width="8" height="8" rx="1.6"></rect>
    <path d="M10.5 5.5V3.2A1.2 1.2 0 0 0 9.3 2H3.2A1.2 1.2 0 0 0 2 3.2v6.1A1.2 1.2 0 0 0 3.2 10.5h2.3"></path>
  </symbol>
  <symbol id="i-probe" viewBox="0 0 16 16">
    <path d="M13 8a5 5 0 1 1-1.6-3.7"></path>
    <path d="M13 2.8V5.6h-2.8"></path>
  </symbol>
  <symbol id="i-reload" viewBox="0 0 16 16">
    <path d="M2.8 8a5.2 5.2 0 0 1 8.9-3.7"></path>
    <path d="M13.2 8a5.2 5.2 0 0 1-8.9 3.7"></path>
    <path d="M11.9 1.9v2.5H9.4"></path>
    <path d="M4.1 14.1v-2.5h2.5"></path>
  </symbol>
  <symbol id="i-key" viewBox="0 0 16 16">
    <circle cx="5.6" cy="10.4" r="2.6"></circle>
    <path d="M7.5 8.5 13 3m-2 0h2v2"></path>
  </symbol>
  <symbol id="i-trash" viewBox="0 0 16 16">
    <path d="M3 4.5h10M6 2.8h4M5 4.5l.5 8.2h5L11 4.5"></path>
  </symbol>
  <symbol id="i-theme" viewBox="0 0 16 16">
    <circle cx="8" cy="8" r="3.2"></circle>
    <path d="M8 1.6v1.4M8 13v1.4M1.6 8H3m10 0h1.4M3.5 3.5l1 1M11.5 11.5l1 1M12.5 3.5l-1 1M4.5 11.5l-1 1"></path>
  </symbol>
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

  function cfRender(s) {
    if (!cfModal) return;
    const done = s.state === "done";
    const failed = s.state === "error";
    $("cfPhase").textContent = done ? "安装完成" : failed ? "安装失败" : (s.phase || "安装中…");
    $("cfBar").style.width = (done ? 100 : (s.percent || 0)) + "%";

    let meta = "";
    if (done) {
      meta = "cloudflared " + (s.version || "") + " 已部署";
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

  async function cfStart() {
    if (!cfModal) return;
    cfModal.hidden = false;
    cfRender({ state: "running", phase: "准备中", percent: 0 });
    try {
      const r = await post("/api/cloudflared/install", {});
      if (!r.ok) {
        cfRender({ state: "error", error: r.error || "启动失败" });
        return;
      }
      cfPoll();
    } catch (e) {
      cfRender({ state: "error", error: String((e && e.message) || e) });
    }
  }

  const cfInstallBtn = $("cfInstall");
  if (cfInstallBtn) cfInstallBtn.onclick = cfStart;
  const cfUpdateBtn = $("cfUpdateBtn");
  if (cfUpdateBtn) cfUpdateBtn.onclick = cfStart;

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
  if (cfRetryBtn) cfRetryBtn.onclick = cfStart;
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
    const auto = $("svc-auto");
    if (auto) auto.checked = svc.autoMaintain !== false;
    if (!svc.supported) {
      if (st) st.textContent = "当前平台不支持 Windows 服务管理";
      if (hint) hint.textContent = "仅 Windows 支持管理本机 cloudflared 服务。";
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
    if (startBtn) startBtn.disabled = busy || !svc.installed || running;
    if (stopBtn) stopBtn.disabled = busy || !stopped;
    if (restartBtn) restartBtn.disabled = busy || !svc.installed;
    if (repairBtn) {
      repairBtn.disabled = busy;
      repairBtn.textContent = svc.installed ? "修复服务" : "安装服务";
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
    if (box) box.checked = awake.enabled === true;
    if (!hint) return;
    if (!awake.supported) {
      hint.textContent = "当前平台不支持防休眠（仅 Windows / macOS / Linux）。";
      return;
    }
    if (!awake.enabled) {
      hint.textContent = "未开启：系统休眠/熄屏时隧道会断开，公网请求可能返回 530。";
      return;
    }
    if (awake.active) {
      hint.textContent = "保活运行中（PID " + awake.pid + (awake.since ? "，自 " + new Date(awake.since).toLocaleTimeString() : "") + "）：阻止熄屏与 Modern Standby" + (awake.lockScreenGuarded ? "；锁屏守卫已开启（锁屏后不熄屏）" : "") + "。";
    } else {
      hint.textContent = "已开启但保活未生效" + (awake.error ? "：" + awake.error : "（启动中…）");
    }
  }

  let EDGE_RESULTS = [];
  function renderEdge(edge) {
    edge = edge || {};
    const cfg = edge.config || {};
    const st = $("edge-status");
    const r1 = $("edge-r1");
    const r2 = $("edge-r2");
    const proto = $("edge-proto");
    const ver = $("edge-ipver");
    const resBox = $("edge-result");
    if (r1 && document.activeElement !== r1) r1.value = cfg.region1Ip || "";
    if (r2 && document.activeElement !== r2) r2.value = cfg.region2Ip || "";
    if (proto && document.activeElement !== proto) proto.value = cfg.protocol || "auto";
    if (ver && document.activeElement !== ver) ver.value = cfg.ipVersion || "auto";
    const test = edge.test || {};
    if (st) {
      if (test.running) st.textContent = "测速中… 已测 " + (test.tested || 0) + " / " + (test.total || 0);
      else if (cfg.enabled) st.textContent = "已配置：region1=" + (cfg.region1Ip || "自动") + " · region2=" + (cfg.region2Ip || "自动") + " · 协议=" + (cfg.protocol || "auto") + " · IP=" + (cfg.ipVersion || "auto");
      else st.textContent = "未启用（hosts 路径：" + (edge.hostsPath || "—") + "）";
    }
    EDGE_RESULTS = Array.isArray(test.results) ? test.results : [];
    if (!resBox) return;
    if (test.running) {
      resBox.textContent = "正在扫描 198.41.192.0/24 与 198.41.200.0/24 的 7844 端口…";
      return;
    }
    if (!EDGE_RESULTS.length) {
      resBox.textContent = test.error ? ("测速失败：" + test.error) : "尚未测速（扫描 198.41.192.0/24 与 198.41.200.0/24 的 7844 端口）";
      return;
    }
    let html = "最快 " + EDGE_RESULTS.length + " 个（共测 " + (test.total || 0) + " 个，耗时 " + (test.elapsedMs || 0) + "ms）：";
    html += '<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:6px">';
    EDGE_RESULTS.slice(0, 12).forEach(function (r) {
      const region = r.ip.indexOf("198.41.200.") === 0 ? "2" : "1";
      html += '<button class="btn act" type="button" data-edge-ip="' + esc(r.ip) + '" data-edge-region="' + region + '" title="点击填入对应 region">' + esc(r.ip) + ' · ' + r.ms + 'ms</button>';
    });
    html += "</div>";
    resBox.innerHTML = html;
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
      const parts = [];
      if ((pref.alerts || []).length) parts.push("告警：" + pref.alerts.map(function (a) { return a.message; }).join("；"));
      if ((scan.results || []).length) parts.push("Top IP：" + scan.results.slice(0, 6).map(function (r) { return r.ip + "(" + r.ms + "ms)"; }).join(", "));
      if (scan.hostsSnippet) parts.push("hosts 片段已生成");
      if (bench && Array.isArray(bench.entries)) {
        parts.push("入口对比：" + bench.entries.map(function (e) { return e.label + "=" + (e.ok ? (e.avgMs + "ms") : "失败") + (e.vsBaselinePct != null && e.vsBaselinePct !== 0 ? "(" + (e.vsBaselinePct > 0 ? "快" : "慢") + Math.abs(e.vsBaselinePct) + "%)" : ""); }).join(" · "));
      }
      res.textContent = parts.join(" | ");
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
          return '<div class="as-account">' +
            '<div class="as-account-main"><b>' + esc(name) + ' · ' + esc(a.label || "") + ' <span class="as-pill ' + cls + '">' + statusText + '</span></b>' +
            '<span>' + esc(a.authType || "") + ' · zone：' + esc(zones) + ' · 校验：' + esc(a.lastVerifiedAt ? new Date(a.lastVerifiedAt).toLocaleString() : "—") + (a.error ? ' · ' + esc(a.error) : "") + '</span></div>' +
            '<div class="acts">' +
            '<button class="btn act" type="button" data-as-acc-reconnect="' + esc(a.id) + '">重新登录</button>' +
            '<button class="btn act" type="button" data-as-acc-disconnect="' + esc(a.id) + '">断开</button>' +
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
            '<select class="input" data-as-policy-key="' + esc(r.key) + '" aria-label="资源同步策略" style="height:28px;width:auto;padding:0 6px">' +
            '<option value="auto"' + ((r.policy || "auto") === "auto" ? " selected" : "") + '>自动</option>' +
            '<option value="notify"' + (r.policy === "notify" ? " selected" : "") + '>仅提示</option>' +
            '<option value="manual"' + (r.policy === "manual" ? " selected" : "") + '>暂停自动</option>' +
            '</select>' + btn + '</div></div>';
        }).join("");
        resBox.innerHTML = html;
        resBox.hidden = false;
      }
    }
    const notifBox = $("as-notifications");
    if (notifBox) {
      const nf = sync.notifications || {};
      const items = Array.isArray(nf.items) ? nf.items : [];
      const unread = Number(nf.unread) || 0;
      if (!items.length) {
        notifBox.hidden = true;
        notifBox.innerHTML = "";
      } else {
        let html = '<h4>通知（' + unread + ' 条未读）' +
          (unread > 0 ? ' <button class="btn act" type="button" id="as-notify-read-all">全部标为已读</button>' : '') + '</h4>';
        html += items.slice(0, 8).map(function (n) {
          const lv = n.level === "error" ? "danger" : (n.level === "warn" ? "warn" : "ok");
          return '<div class="as-row"><div><b>' + esc(n.title || "") + '</b> <span class="as-pill ' + lv + '">' + (n.read ? "已读" : "未读") + '</span>' +
            '<div class="mono">' + esc(n.message || "") + (n.at ? ' · ' + esc(new Date(n.at).toLocaleString()) : '') + '</div></div>' +
            (n.read ? '' : '<div class="acts"><button class="btn act" type="button" data-as-notify-read="' + esc(n.id) + '">标为已读</button></div>') +
            '</div>';
        }).join("");
        notifBox.innerHTML = html;
        notifBox.hidden = false;
      }
    }
    const histBox = $("as-history");
    if (histBox) {
      const list = Array.isArray(sync.history) ? sync.history : [];
      if (!list.length) {
        histBox.hidden = true;
        histBox.innerHTML = "";
      } else {
        let html = '<h4>同步历史（最近 ' + list.length + ' 次）</h4>';
        html += list.slice(0, 8).map(function (h) {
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
        histBox.innerHTML = html;
        histBox.hidden = false;
      }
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

    $("t-dot").className = "dot" + (alive ? " ok" : "");
    const badge = $("runBadge");
    if (badge) badge.className = "badge" + (alive ? " ok" : " warn");
    const runText = $("runText");
    if (runText) runText.textContent = alive ? "运行中" : "未在线";

    $("t-url").textContent = activeUrl || (isGradio ? "Gradio 隧道连接中…" : "尚未获得地址（等待 cloudflared 输出 / 或配置永久域名）");
    $("t-base").textContent = activeUrl ? activeUrl + "/v1" : "…";

    const permanent = !!(s.tunnel.permanent || s.config.permanentDomain);
    const modeTag = $("tunnelModeTag");
    modeTag.textContent = isGradio ? "Gradio 隧道" : permanent ? "永久隧道" : "临时隧道";
    modeTag.classList.toggle("accent", permanent || isGradio);
    const saveBtn = $("pd-save");
    if (saveBtn) saveBtn.classList.toggle("primary", permanent && !isGradio);

    const gradioBtn = $("gradioToggle");
    if (gradioBtn) gradioBtn.textContent = isGradio ? "切回自动隧道" : "启用 Gradio 隧道";

    const cf = s.cf || {};
    const cfNotice = $("cfNotice");
    if (cfNotice) cfNotice.hidden = !(cf.available === false && !permanent && !isGradio);
    const cfUp = s.cfUpdate || {};
    const cfUpdateNotice = $("cfUpdateNotice");
    if (cfUpdateNotice) {
      const show = !!cfUp.hasUpdate && cf.available !== false;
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
    renderService(s.service);
    renderAwake(s.awake);
    renderEdge(s.edge);
    renderIngress(s.ingress, s.config && s.config.ingressRules);
    renderDiagnose(s.diagnose);
    renderClientEdge(s.clientEdge);
    renderAccountsSync(s);
    renderRobustness(s.autostart, s.tunnelCli, s.pinggy);
    renderConcurrency(s.concurrency);
    if (activeUrl) qr($("t-qr"), activeUrl + "/v1");
    else $("t-qr").innerHTML = "";
    const qrWrap = $("t-qr-wrap");
    if (qrWrap) qrWrap.style.display = activeUrl ? "" : "none";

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
    $("keys").innerHTML = s.keys.map(function (k) {
      const initial = (k.name || "?").slice(0, 1);
      const ic = k.icon
        ? '<img class="kicon" src="' + k.icon + '" alt="">'
        : '<span class="kicon">' + esc(initial) + '</span>';
      const expired = k.expiresAt && Date.parse(k.expiresAt) <= Date.now();
      const stateTag = k.enabled === false ? ' <span class="btag">已停用</span>' : (expired ? ' <span class="btag">已过期</span>' : '');
      const policyBits = [];
      if (k.allowedModels && k.allowedModels.length) policyBits.push(k.allowedModels.length + " 模型");
      if (k.allowedPaths && k.allowedPaths.length) policyBits.push(k.allowedPaths.length + " 路径");
      if (k.allowedHosts && k.allowedHosts.length) policyBits.push(k.allowedHosts.length + " Host");
      if (k.allowedIps && k.allowedIps.length) policyBits.push(k.allowedIps.length + " IP");
      if (k.rpmLimit) policyBits.push(k.rpmLimit + "/分");
      if (k.dailyLimit) policyBits.push(k.dailyLimit + "/日");
      const policyTitle = policyBits.join(" · ") || "未设置限制";
      return '<tr><td>' + ic + '</td>' +
        '<td><span class="kname" data-kid="' + k.id + '" title="点击重命名">' + esc(k.name) + '</span>' + stateTag + '</td>' +
        '<td><span class="mono">' + k.masked + '</span></td><td class="num">' + (k.callCount || 0) + '</td>' +
        '<td class="actions">' +
        '<button class="btn" type="button" data-kpolicy="' + k.id + '" title="' + esc(policyTitle) + '">策略</button> ' +
        '<button class="btn" type="button" data-kicon="' + k.id + '">换图标</button> ' +
        '<button class="btn" type="button" data-kreveal="' + k.id + '">查看</button> ' +
        '<button class="btn" type="button" data-kregen="' + k.id + '">重新生成</button> ' +
        '<button class="btn" type="button" data-kdel="' + k.id + '">删除</button></td></tr>';
    }).join("") || '<tr><td colspan="5" class="muted">暂无</td></tr>';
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
        return '<span class="btag' + (b === "免费" ? " free" : "") + '">' + esc(b) + '</span>';
      }).join("");
      const slash = m.id.indexOf("/");
      const prov = slash > 0 ? m.id.slice(0, slash + 1) : "";
      const bare = slash > 0 ? m.id.slice(slash + 1) : m.id;
      return '<div class="mitem' + (sel ? " sel" : "") + '" data-mid="' + esc(m.id) + '">' +
        '<input type="checkbox" ' + (sel ? "checked" : "") + '>' +
        '<span class="mname" title="' + esc(m.id) + '"><span class="prov">' + esc(prov) + '</span>' + esc(bare) + '</span>' +
        '<span class="badges">' + badges + '</span></div>';
    }).join("") || '<div class="hint">' + (ONLY_SELECTED ? "尚未选择任何模型" : "未扫描到模型") + '</div>';

    $("m-count").textContent = (ONLY_SELECTED ? "仅所选 " : "已选 ") + ALLOWED.filter(function (id) { return MODELS.some(function (m) { return m.id === id; }); }).length + "/" + MODELS.length + (STALE.length ? " · 失效 " + STALE.length : "");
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
    Array.prototype.forEach.call(document.querySelectorAll("[data-mid] input[type=checkbox]"), function (el) {
      el.onchange = function () {
        toggleModel(el.closest("[data-mid]").getAttribute("data-mid"));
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

  /* ---------- 边缘 IP 优选 ---------- */
  const edgeTestBtn = $("edge-test");
  if (edgeTestBtn) {
    edgeTestBtn.onclick = async function () {
      if (edgeTestBtn.disabled) return;
      edgeTestBtn.disabled = true;
      const oldTxt = edgeTestBtn.textContent;
      edgeTestBtn.textContent = "测速中…";
      toast("正在测速 198.41.192.0/24 与 198.41.200.0/24 的 7844 端口…");
      try {
        const r = await post("/api/edge/speedtest", { timeoutMs: 900, concurrency: 48, limit: 20 });
        if (r && r.ok) toast("测速完成：最快 " + (r.results[0] ? r.results[0].ip + " " + r.results[0].ms + "ms" : "无可用结果"));
        else toast((r && r.error) || "测速失败");
        await refresh();
      } catch (e) {
        toast("测速失败：" + String((e && e.message) || e));
      } finally {
        edgeTestBtn.disabled = false;
        edgeTestBtn.textContent = oldTxt || "测速";
      }
    };
  }
  const edgeApplyBtn = $("edge-apply");
  if (edgeApplyBtn) {
    edgeApplyBtn.onclick = async function () {
      const payload = {
        region1Ip: (($("edge-r1") && $("edge-r1").value) || "").trim(),
        region2Ip: (($("edge-r2") && $("edge-r2").value) || "").trim(),
        protocol: $("edge-proto") ? $("edge-proto").value : "auto",
        ipVersion: $("edge-ipver") ? $("edge-ipver").value : "auto",
      };
      if (!confirm("应用边缘优选需要写入 hosts 并重启 cloudflared 服务（Windows 会弹出管理员 UAC），继续？")) return;
      try {
        toast("正在应用边缘优选…");
        const r = await post("/api/edge/config", payload);
        if (r && r.canceled) toast("已取消管理员授权");
        else if (r && r.ok) toast(r.note || "已应用边缘优选");
        else toast((r && (r.error || r.note)) || "应用失败");
        await refresh();
      } catch (e) {
        toast("应用失败：" + String((e && e.message) || e));
      }
    };
  }
  const edgeClearBtn = $("edge-clear");
  if (edgeClearBtn) {
    edgeClearBtn.onclick = async function () {
      if (!confirm("清除边缘优选（移除 hosts 托管块并恢复默认协议）并重启服务？")) return;
      try {
        toast("正在清除边缘优选…");
        const r = await post("/api/edge/config", { protocol: "auto", ipVersion: "auto", region1Ip: "", region2Ip: "" });
        if (r && r.ok) toast(r.note || "已清除边缘优选");
        else toast((r && (r.error || r.note)) || "清除失败");
        await refresh();
      } catch (e) {
        toast("清除失败：" + String((e && e.message) || e));
      }
    };
  }
  document.addEventListener("click", function (e) {
    const t = e.target && e.target.closest ? e.target.closest("[data-edge-ip]") : null;
    if (!t) return;
    const ip = t.getAttribute("data-edge-ip");
    const region = t.getAttribute("data-edge-region");
    const input = $(region === "2" ? "edge-r2" : "edge-r1");
    if (input) { input.value = ip; toast("已填入 region" + region + "：" + ip); }
  });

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
      const line = b.closest(".line");
      const src = line ? line.firstElementChild : null;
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
    const t = e.target;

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
  const asCfOauth = $("as-cf-oauth");
  if (asCfOauth) asCfOauth.onclick = async function () {
    try {
      const r = await post("/api/accounts/connect/start", { provider: "cloudflare", mode: "oauth" });
      if (r && r.ok && r.authorizeUrl) {
        window.open(r.authorizeUrl, "_blank", "noopener");
        toast("已打开 Cloudflare 授权页，完成后回到本面板刷新");
      } else if (r && r.needsCredentials) {
        toast(r.error || "未配置 OAuth 客户端，请使用 API Token 连接");
      } else toast((r && r.error) || "启动 OAuth 登录失败");
    } catch (e) { toast("OAuth 登录失败：" + String((e && e.message) || e)); }
  };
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
    asCard.addEventListener("click", async function (e) {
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
    });
  }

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
        if (url.pathname === "/oauth/cloudflare/callback") {
          const params = Object.fromEntries(url.searchParams.entries());
          const r = await handleOAuthCallbackNow("cloudflare", params);
          const ok = !!r.ok;
          const escHtml = (s) => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
          res.writeHead(ok ? 200 : 400, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
          return res.end(
            '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>鹊枢 · Cloudflare 授权</title></head>' +
            '<body style="font-family:system-ui;padding:32px;line-height:1.6;max-width:640px">' +
            '<h2>' + (ok ? "Cloudflare 授权完成" : "Cloudflare 授权失败") + '</h2>' +
            '<p>' + (ok ? "凭据已保存到本机配置文件，可关闭此窗口并返回鹊枢面板。" : escHtml(r.error || "请返回面板重试")) + '</p>' +
            '</body></html>'
          );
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
