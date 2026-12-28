// magpie-portal-hub — 本地 cloudflared 服务管理模块
//
// 管理 Windows 服务（默认名 cloudflared）：
//   · 状态检测（sc query / sc qc / cloudflared tunnel info -o json）
//   · 启动 / 停止 / 重启（普通权限直接执行，权限不足时 UAC 提权）
//   · 修复 / 安装（复制配置到 SYSTEM 配置目录、重写 ImagePath、自动启动）
//   · 自动维护（永久域名模式下异常时无提权尝试拉起/重启，不自动弹 UAC）
//
// 安全约定：
//   · 所有运行态文件（助手脚本、结果 JSON）只写 ~/.cache/magpie，不写插件目录
//   · 不杀任意进程；仅处理该服务自身 PID（Stop Pending）
//   · 所有异步/回调内部 try/catch，绝不向 Magpie 宿主抛异常

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, readdirSync } from "node:fs";
import { join, dirname, isAbsolute, resolve } from "node:path";
import os from "node:os";

import { cfBin, log, tunnelState, PROXY_PORT } from "./tunnel.mjs";
import { loadConfig } from "./models.mjs";
import { getHostsPath } from "./edge.mjs";
import { parseTunnelConfigFull } from "./ingress.mjs";

const HOME = process.env.USERPROFILE || os.homedir();
const MAGPIE_CACHE = join(HOME, ".cache", "magpie");
const USER_CF_DIR = join(HOME, ".cloudflared");
const USER_CF_CONFIG = process.env.PORTAL_HUB_CF_CONFIG || join(USER_CF_DIR, "config.yml");
const SYSTEM_CF_DIR = process.env.PORTAL_HUB_CF_SYSTEM_DIR
  || "C:\\Windows\\System32\\config\\systemprofile\\.cloudflared";
const RESULT_FILE = join(MAGPIE_CACHE, "portal-hub-cf-service-result.json");
const HELPER_SCRIPT = join(MAGPIE_CACHE, "portal-hub-cf-service.ps1");

function sanitizeServiceName(name) {
  const s = String(name || "cloudflared").trim();
  return /^[A-Za-z0-9._-]+$/.test(s) ? s : "cloudflared";
}

const SERVICE_NAME = sanitizeServiceName(process.env.PORTAL_HUB_CF_SERVICE || "cloudflared");

// ---------- 状态快照 ----------

export const serviceState = {
  supported: ["win32", "linux", "darwin"].includes(process.platform),
  platform: process.platform,
  installed: false,
  name: SERVICE_NAME,
  state: "unknown", // running | stopped | starting | stopping | paused | unknown | not-installed | unsupported
  startType: null, // auto | manual | disabled | unknown
  imagePath: null,
  tunnelName: null,
  configPath: USER_CF_CONFIG,
  configExists: false,
  credentialsFile: null,
  credentialsExists: false,
  hostname: null,
  ingressService: null,
  protocol: null,
  edgeIpVersion: null,
  connections: null,
  connectorVersion: null,
  lastCheck: null,
  lastError: null,
  lastAction: null,
  needsElevation: false,
  needsRepair: false,
  busy: false,
  autoMaintain: true,
  desired: "running",
  tunnelInfoError: null,
};

export function serviceStatus() {
  return {
    ...serviceState,
    lastAction: serviceState.lastAction ? { ...serviceState.lastAction } : null,
  };
}

// ---------- 配置解析 ----------

export function readUserTunnelConfig(path = USER_CF_CONFIG) {
  const base = {
    exists: false,
    path,
    tunnel: null,
    credentialsFile: null,
    credentialsExists: false,
    hostname: null,
    service: null,
    protocol: null,
    edgeIpVersion: null,
    ingress: [],
    hostnames: [],
  };
  try {
    if (!existsSync(path)) return base;
    const text = readFileSync(path, "utf8");
    const parsed = parseTunnelConfigFull(text);
    let credentialsFile = parsed.credentialsFile || null;
    if (credentialsFile && !isAbsolute(credentialsFile)) {
      credentialsFile = resolve(dirname(path), credentialsFile);
    }
    return {
      exists: true,
      path,
      tunnel: parsed.tunnel || null,
      credentialsFile: credentialsFile || null,
      credentialsExists: credentialsFile ? existsSync(credentialsFile) : false,
      hostname: parsed.hostname || null,
      service: parsed.service || null,
      protocol: parsed.protocol || null,
      edgeIpVersion: parsed.edgeIpVersion || null,
      ingress: parsed.ingress || [],
      hostnames: parsed.hostnames || [],
    };
  } catch (e) {
    return { ...base, error: String(e?.message || e).slice(0, 200) };
  }
}

function resolveTunnelName(cfg, imagePath) {
  const envName = (process.env.PORTAL_HUB_CF_TUNNEL || "").trim();
  if (envName) return envName;
  if (cfg && cfg.tunnel) return cfg.tunnel;
  if (imagePath) {
    const m = String(imagePath).match(/tunnel\s+run\s+([A-Za-z0-9._-]+)/i);
    if (m) return m[1];
  }
  return "portal-hub";
}

// ---------- 进程执行 ----------

function decodeOutput(buf) {
  if (!buf) return "";
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const utf8 = b.toString("utf8");
  if (!utf8.includes("\uFFFD")) return utf8;
  try { return new TextDecoder("gbk").decode(b); } catch { return utf8; }
}

function run(bin, args, timeout = 10000) {
  return new Promise((resolvePromise) => {
    try {
      execFile(bin, args, { timeout, windowsHide: true, encoding: "buffer" }, (err, stdout, stderr) => {
        resolvePromise({
          ok: !err,
          code: err && typeof err.code !== "undefined" ? err.code : (err ? 1 : 0),
          stdout: decodeOutput(stdout),
          stderr: decodeOutput(stderr),
          error: err ? String(err.message || err) : null,
        });
      });
    } catch (e) {
      resolvePromise({ ok: false, code: -1, stdout: "", stderr: "", error: String(e?.message || e) });
    }
  });
}

// ---------- sc.exe 输出解析（导出供测试） ----------

const SVC_STATES = {
  1: "stopped",
  2: "starting",
  3: "stopping",
  4: "running",
  5: "continue_pending",
  6: "pause_pending",
  7: "paused",
};

export function parseScQuery(text) {
  const s = String(text || "");
  if (/1060|does not exist|指定的服务未安装|服务未安装|不存在/i.test(s)) {
    return { installed: false, state: "not-installed" };
  }
  const mState = s.match(/STATE\s*:\s*(\d+)/i)
    || s.match(/状态\s*:\s*(\d+)/i)
    || s.match(/:\s*(\d)\s+(?:STOPPED|START_PENDING|STOP_PENDING|RUNNING|CONTINUE_PENDING|PAUSE_PENDING|PAUSED)/i);
  const stateCode = mState ? Number(mState[1]) : null;
  let state = "unknown";
  if (stateCode && SVC_STATES[stateCode]) state = SVC_STATES[stateCode];
  else if (/\bRUNNING\b/i.test(s)) state = "running";
  else if (/\bSTOPPED\b/i.test(s)) state = "stopped";
  return { installed: true, state, stateCode };
}

export function parseScConfig(text) {
  const s = String(text || "");
  const startMatch = s.match(/START_TYPE\s*:\s*(\d+)/i)
    || s.match(/:\s*(\d)\s+(?:AUTO_START|DEMAND_START|DISABLED)/i);
  const startCode = startMatch ? Number(startMatch[1]) : null;
  const startType = startCode === 2 ? "auto"
    : startCode === 3 ? "manual"
    : startCode === 4 ? "disabled"
    : "unknown";
  const pathMatch = s.match(/BINARY_PATH_NAME\s*:\s*(.+?)\s*$/im);
  const userMatch = s.match(/SERVICE_START_NAME\s*:\s*(.+?)\s*$/im);
  return {
    startType,
    startCode,
    imagePath: pathMatch ? pathMatch[1].trim() : null,
    serviceStartName: userMatch ? userMatch[1].trim() : null,
  };
}

// ---------- Windows 服务查询 ----------

async function queryWindowsService() {
  const q = await run("sc.exe", ["query", SERVICE_NAME], 8000);
  const queryText = `${q.stdout}\n${q.stderr}`;
  const parsedQ = parseScQuery(queryText);
  if (q.code === 1060 || !parsedQ.installed) {
    if (q.code === 1060 || /1060|does not exist|指定的服务未安装|服务未安装/i.test(queryText)) {
      return { installed: false, state: "not-installed", startType: null, imagePath: null };
    }
  }

  let installed = parsedQ.installed;
  let state = parsedQ.state;
  let startType = "unknown";
  let imagePath = null;

  if (!installed) {
    // 本地化输出等解析失败时回退 PowerShell
    const ps = await run("powershell.exe", [
      "-NoProfile", "-Command",
      `Get-CimInstance Win32_Service -Filter "Name='${SERVICE_NAME}'" | Select-Object Name,State,StartMode,PathName | ConvertTo-Json -Compress`,
    ], 10000);
    if (ps.ok && ps.stdout.trim()) {
      try {
        const j = JSON.parse(ps.stdout.trim());
        installed = true;
        const st = String(j.State || "").toLowerCase();
        state = st === "running" ? "running"
          : st === "stopped" ? "stopped"
          : st === "start pending" ? "starting"
          : st === "stop pending" ? "stopping"
          : st === "paused" ? "paused"
          : "unknown";
        const mode = String(j.StartMode || "").toLowerCase();
        startType = mode === "auto" ? "auto" : mode === "manual" ? "manual" : mode === "disabled" ? "disabled" : "unknown";
        imagePath = j.PathName || null;
      } catch {}
    }
  }

  const qc = await run("sc.exe", ["qc", SERVICE_NAME], 8000);
  if (qc.ok) {
    const cfg = parseScConfig(`${qc.stdout}\n${qc.stderr}`);
    if (cfg.startType !== "unknown") startType = cfg.startType;
    if (cfg.imagePath) imagePath = cfg.imagePath;
  }

  return { installed, state, startType, imagePath };
}

// ---------- Linux systemd / macOS launchd 服务查询 ----------

async function queryLinuxService() {
  const r = await run("systemctl", ["show", SERVICE_NAME, "--property=LoadState,ActiveState,UnitFileState,ExecStart", "--no-pager"], 8000);
  if (!r.ok) {
    const txt = `${r.stderr}\n${r.stdout}\n${r.error || ""}`;
    if (/not found|No such file|System has not been booted|not been booted/i.test(txt)) {
      return { installed: false, state: "not-installed", startType: null, imagePath: null };
    }
    return { installed: false, state: "unknown", startType: null, imagePath: null, error: txt.trim().slice(0, 200) };
  }
  const map = {};
  for (const line of r.stdout.split(/\r?\n/)) {
    const i = line.indexOf("=");
    if (i > 0) map[line.slice(0, i)] = line.slice(i + 1);
  }
  if (map.LoadState === "not-found") return { installed: false, state: "not-installed", startType: null, imagePath: null };
  const active = map.ActiveState || "unknown";
  const state = active === "active" ? "running"
    : active === "inactive" || active === "failed" ? "stopped"
    : active === "activating" ? "starting"
    : active === "deactivating" ? "stopping"
    : "unknown";
  const uf = map.UnitFileState || "";
  const startType = uf === "enabled" ? "auto" : uf === "disabled" ? "disabled" : (uf === "static" || uf === "indirect") ? "manual" : "unknown";
  return { installed: true, state, startType, imagePath: map.ExecStart || null };
}

function macServiceLabel() {
  return SERVICE_NAME.includes(".") ? SERVICE_NAME : `com.cloudflare.${SERVICE_NAME}`;
}

async function queryMacService() {
  const uid = typeof process.getuid === "function" ? process.getuid() : 501;
  const label = macServiceLabel();
  const r = await run("launchctl", ["print", `gui/${uid}/${label}`], 8000);
  if (!r.ok) {
    const txt = `${r.stderr}\n${r.stdout}\n${r.error || ""}`;
    if (/could not find|not found|No such process|service not found/i.test(txt)) {
      return { installed: false, state: "not-installed", startType: null, imagePath: null };
    }
    return { installed: false, state: "unknown", startType: null, imagePath: null, error: txt.trim().slice(0, 200) };
  }
  const text = `${r.stdout}\n${r.stderr}`;
  const state = /state\s*=\s*running/i.test(text) ? "running" : /state\s*=\s*waiting/i.test(text) ? "stopped" : "unknown";
  return { installed: true, state, startType: "auto", imagePath: null };
}

async function queryPlatformService() {
  if (process.platform === "win32") return queryWindowsService();
  if (process.platform === "linux") return queryLinuxService();
  if (process.platform === "darwin") return queryMacService();
  return { installed: false, state: "unsupported", startType: null, imagePath: null };
}

export async function queryTunnelInfo(tunnelName, timeout = 8000) {
  const bin = cfBin();
  if (!bin) return { ok: false, error: "未找到 cloudflared" };
  const name = String(tunnelName || "portal-hub");
  if (!/^[A-Za-z0-9._-]+$/.test(name)) return { ok: false, error: "无效的隧道名" };
  const r = await run(bin, ["tunnel", "info", "-o", "json", name], timeout);
  if (!r.ok) {
    return { ok: false, error: String(r.stderr || r.error || "tunnel info 失败").trim().slice(0, 200) };
  }
  try {
    const j = JSON.parse(r.stdout);
    const conns = Array.isArray(j.conns) ? j.conns : [];
    let edges = 0;
    let version = null;
    for (const c of conns) {
      if (c && Array.isArray(c.conns)) edges += c.conns.length;
      if (c && c.version && !version) version = c.version;
    }
    return {
      ok: true,
      id: j.id || null,
      name: j.name || name,
      connections: edges,
      connectors: conns.length,
      connectorVersion: version,
    };
  } catch (e) {
    return { ok: false, error: "解析 tunnel info 输出失败" };
  }
}

// ---------- 状态刷新（节流 + 单飞） ----------

let refreshPromise = null;
let lastRefreshAt = 0;
let lastDeepAt = 0;

export async function refreshServiceStatus(opts = {}) {
  const now = Date.now();
  const force = opts.force === true;
  const deep = opts.deep === true;
  const throttleMs = Number.isFinite(opts.throttleMs) ? opts.throttleMs : 1500;

  if (!force && !deep && now - lastRefreshAt < throttleMs) return serviceStatus();
  if (refreshPromise) {
    try { await refreshPromise; } catch {}
    if (!deep || Date.now() - lastDeepAt < 3000) return serviceStatus();
  }

  refreshPromise = doRefresh({ deep })
    .catch((e) => {
      try { serviceState.lastError = String(e?.message || e).slice(0, 200); } catch {}
      return serviceStatus();
    })
    .finally(() => {
      refreshPromise = null;
    });
  return refreshPromise;
}

async function doRefresh({ deep }) {
  const cfg = readUserTunnelConfig();
  let appCfg = {};
  try { appCfg = loadConfig(); } catch {}

  serviceState.configPath = cfg.path;
  serviceState.configExists = !!cfg.exists;
  serviceState.credentialsFile = cfg.credentialsFile || null;
  serviceState.credentialsExists = !!cfg.credentialsExists;
  serviceState.hostname = cfg.hostname || null;
  serviceState.ingressService = cfg.service || null;
  serviceState.protocol = cfg.protocol || null;
  serviceState.edgeIpVersion = cfg.edgeIpVersion || null;
  serviceState.autoMaintain = appCfg.serviceAutoMaintain !== false;
  serviceState.desired = appCfg.serviceDesired === "stopped" ? "stopped" : "running";
  serviceState.lastCheck = Date.now();

  if (!serviceState.supported) {
    serviceState.installed = false;
    serviceState.state = "unsupported";
    serviceState.startType = null;
    serviceState.imagePath = null;
    serviceState.tunnelName = cfg.tunnel || "portal-hub";
    serviceState.needsRepair = false;
    serviceState.needsElevation = false;
    serviceState.connections = null;
    lastRefreshAt = Date.now();
    return serviceStatus();
  }

  const info = await queryPlatformService();
  serviceState.installed = !!info.installed;
  serviceState.state = info.installed ? (info.state || "unknown") : "not-installed";
  serviceState.startType = info.startType || null;
  serviceState.imagePath = info.imagePath || null;
  serviceState.tunnelName = resolveTunnelName(cfg, info.imagePath);

  const imagePathOk = process.platform !== "win32"
    || (!!info.imagePath && /--config/i.test(info.imagePath) && /tunnel\s+run/i.test(info.imagePath));
  serviceState.needsRepair = !info.installed || !imagePathOk || !cfg.exists || !cfg.credentialsExists;

  const now = Date.now();
  const shouldDeep = info.installed && info.state === "running"
    && (deep || now - lastDeepAt > 300_000);
  if (shouldDeep) {
    const ti = await queryTunnelInfo(serviceState.tunnelName);
    lastDeepAt = Date.now();
    if (ti.ok) {
      serviceState.connections = ti.connections;
      serviceState.connectorVersion = ti.connectorVersion || serviceState.connectorVersion;
      serviceState.tunnelInfoError = null;
    } else {
      serviceState.tunnelInfoError = ti.error || "tunnel info 失败";
      serviceState.connections = null;
    }
  } else if (!info.installed || info.state !== "running") {
    serviceState.connections = 0;
  }

  lastRefreshAt = Date.now();
  return serviceStatus();
}

// ---------- 服务控制 ----------

function normalizePathForCompare(p) {
  return String(p || "").trim().replace(/\//g, "\\").toLowerCase();
}

// 判断 Windows 服务 ImagePath 是否引用了目标 cloudflared.exe（路径大小写不敏感，允许引号/参数）。
export function serviceImagePathReferences(imagePath, targetPath) {
  const target = normalizePathForCompare(targetPath);
  const img = normalizePathForCompare(imagePath);
  if (!target || !img) return false;
  const isBoundary = (ch) => ch === "" || ch === '"' || /\s/.test(ch);
  let from = 0;
  while (from <= img.length) {
    const idx = img.indexOf(target, from);
    if (idx < 0) return false;
    const before = idx === 0 ? "" : img[idx - 1];
    const after = img[idx + target.length] || "";
    if (isBoundary(before) && isBoundary(after)) return true;
    from = idx + 1;
  }
  return false;
}

function isAccessDenied(r) {
  const txt = `${r?.stderr || ""}\n${r?.stdout || ""}\n${r?.error || ""}`;
  return r?.code === 5
    || /access is denied|拒绝访问|失败\s*5\b|error\s*5\b|permission denied|must be root|interactive authentication required|operation not permitted/i.test(txt);
}

function setLastAction(action, r) {
  const entry = {
    action,
    ok: !!r.ok,
    message: r.ok ? (r.message || "完成") : (r.error || "失败"),
    at: Date.now(),
    elevated: !!r.elevated,
    canceled: !!r.canceled,
  };
  serviceState.lastAction = entry;
  serviceState.lastError = r.ok ? null : (r.error || "操作失败");
  if (r.ok) serviceState.needsElevation = false;
  try { log(`[service] ${action}: ${entry.ok ? "OK" : "FAIL"} ${entry.message}`); } catch {}
}

async function waitForState(want, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let state = "unknown";
    if (process.platform === "win32") {
      const r = await run("sc.exe", ["query", SERVICE_NAME], 5000);
      const p = parseScQuery(`${r.stdout}\n${r.stderr}`);
      if (p.installed) state = p.state;
    } else {
      const p = await queryPlatformService();
      if (p.installed) state = p.state;
    }
    if (state === want) return true;
    await new Promise((res) => setTimeout(res, 500));
  }
  return false;
}

async function directAction(action) {
  if (process.platform === "linux") {
    const args = action === "restart" ? ["restart", SERVICE_NAME]
      : action === "start" ? ["start", SERVICE_NAME]
      : ["stop", SERVICE_NAME];
    const r = await run("systemctl", args, 15000);
    if (r.ok) await waitForState(action === "stop" ? "stopped" : "running", 15000);
    return r;
  }
  if (process.platform === "darwin") {
    const uid = typeof process.getuid === "function" ? process.getuid() : 501;
    const label = macServiceLabel();
    const r = action === "stop"
      ? await run("launchctl", ["stop", label], 15000)
      : await run("launchctl", ["kickstart", "-k", `gui/${uid}/${label}`], 15000);
    if (r.ok) await waitForState(action === "stop" ? "stopped" : "running", 15000);
    return r;
  }
  if (action === "start") {
    const r = await run("sc.exe", ["start", SERVICE_NAME], 15000);
    if (r.ok) await waitForState("running", 15000);
    return r;
  }
  if (action === "stop") {
    const r = await run("sc.exe", ["stop", SERVICE_NAME], 15000);
    if (r.ok) await waitForState("stopped", 15000);
    return r;
  }
  if (action === "restart") {
    const stop = await run("sc.exe", ["stop", SERVICE_NAME], 15000);
    if (!stop.ok && !/1062|not started|未启动/i.test(`${stop.stdout}\n${stop.stderr}`)) return stop;
    await waitForState("stopped", 15000);
    await new Promise((res) => setTimeout(res, 500));
    const start = await run("sc.exe", ["start", SERVICE_NAME], 15000);
    if (start.ok) await waitForState("running", 15000);
    return start;
  }
  return { ok: false, code: -1, stdout: "", stderr: "", error: "未知操作" };
}

export async function controlService(action, opts = {}) {
  if (!["start", "stop", "restart"].includes(action)) {
    return { ok: false, error: "未知操作" };
  }
  if (!serviceState.supported) {
    return { ok: false, error: "当前平台不支持服务管理" };
  }
  if (serviceState.busy) {
    return { ok: false, error: "服务操作进行中，请稍候" };
  }
  serviceState.busy = true;
  serviceState.needsElevation = false;
  try {
    await refreshServiceStatus({ force: true });
    if (!serviceState.installed) {
      const r = { ok: false, error: "未安装 cloudflared 服务，请先点击“修复服务”" };
      setLastAction(action, r);
      return r;
    }
    if (action === "start" && serviceState.state === "running") {
      const r = { ok: true, message: "服务已在运行" };
      setLastAction(action, r);
      return r;
    }
    if (action === "stop" && serviceState.state === "stopped") {
      const r = { ok: true, message: "服务已停止" };
      setLastAction(action, r);
      return r;
    }

    const direct = await directAction(action);
    if (direct.ok) {
      await refreshServiceStatus({ force: true, deep: action !== "stop" });
      const verb = action === "start" ? "启动" : action === "stop" ? "停止" : "重启";
      const r = { ok: true, message: `服务已${verb}` };
      setLastAction(action, r);
      return r;
    }

    if (isAccessDenied(direct) && opts.elevate !== false) {
      if (process.platform === "win32") {
        const er = await runElevatedHelper(action, {});
        await refreshServiceStatus({ force: true, deep: action !== "stop" });
        if (er.ok) {
          const r = { ok: true, message: er.message || "服务操作完成（管理员权限）", elevated: true };
          setLastAction(action, r);
          return r;
        }
        if (er.canceled) {
          const r = { ok: false, canceled: true, error: "已取消管理员授权" };
          setLastAction(action, r);
          return r;
        }
        const r = { ok: false, error: er.error || "提权操作失败" };
        setLastAction(action, r);
        return r;
      }
      const cmd = process.platform === "linux" ? `sudo systemctl ${action} ${SERVICE_NAME}` : `sudo launchctl ${action === "stop" ? "stop" : "kickstart -k"} ${macServiceLabel()}`;
      const r = { ok: false, needsElevation: true, error: `需要管理员权限，请执行：${cmd}` };
      setLastAction(action, r);
      return r;
    }

    const detail = [direct.stderr, direct.stdout, direct.error].filter(Boolean).join(" ").trim();
    const r = {
      ok: false,
      needsElevation: isAccessDenied(direct),
      error: String(detail || "服务操作失败").slice(0, 300),
    };
    setLastAction(action, r);
    return r;
  } catch (e) {
    const r = { ok: false, error: String(e?.message || e).slice(0, 300) };
    setLastAction(action, r);
    return r;
  } finally {
    serviceState.busy = false;
  }
}

async function replaceFileAtomic(tmpPath, targetPath) {
  let lastErr = null;
  for (let i = 0; i < 10; i++) {
    try {
      renameSync(tmpPath, targetPath);
      return { ok: true };
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  return { ok: false, error: lastErr };
}

// Windows 更新 cloudflared 时，正在运行的服务会锁住 exe 导致 rename 报 EPERM。
// 这里按需暂停 cloudflared 服务 → 替换二进制 → 重启服务；非管理员时用一次 UAC 完成三步。
export async function replaceCfBinaryWithService(tmpPath, targetPath, onPhase) {
  const notify = (msg) => { try { if (typeof onPhase === "function") onPhase(msg); } catch {} };
  if (process.platform !== "win32") {
    const r = await replaceFileAtomic(tmpPath, targetPath);
    if (r.ok) return { ok: true, replaced: true, restarted: false };
    return { ok: false, error: String(r.error?.message || r.error || "替换 cloudflared 失败").slice(0, 300) };
  }
  if (serviceState.busy) return { ok: false, error: "服务操作进行中，请稍候" };
  serviceState.busy = true;
  try {
    await refreshServiceStatus({ force: true });
    const running = serviceState.installed && serviceState.state === "running";
    const usesTarget = running && serviceImagePathReferences(serviceState.imagePath, targetPath);
    if (!usesTarget) {
      const r = await replaceFileAtomic(tmpPath, targetPath);
      if (r.ok) return { ok: true, replaced: true, restarted: false };
      const code = r.error && r.error.code ? `（${r.error.code}）` : "";
      const msg = `cloudflared.exe 正被其它进程占用，无法覆盖${code}；请先结束占用 cloudflared 的进程后重试`;
      setLastAction("upgrade", { ok: false, error: msg });
      return { ok: false, error: msg };
    }

    notify("停止 cloudflared 服务");
    const directStop = await directAction("stop");
    if (directStop.ok) {
      const r = await replaceFileAtomic(tmpPath, targetPath);
      if (!r.ok) {
        try { await directAction("start"); } catch {}
        await refreshServiceStatus({ force: true });
        const msg = `停止服务后仍无法覆盖 cloudflared.exe：${String(r.error?.message || r.error || "未知错误")}`.slice(0, 300);
        setLastAction("upgrade", { ok: false, error: msg });
        return { ok: false, error: msg };
      }
      notify("重启 cloudflared 服务");
      const start = await directAction("start");
      await refreshServiceStatus({ force: true, deep: true });
      if (!start.ok) {
        const detail = [start.stderr, start.stdout, start.error].filter(Boolean).join(" ").trim();
        const msg = `cloudflared 已更新，但重启服务失败：${detail || "请手动启动服务"}`.slice(0, 300);
        setLastAction("upgrade", { ok: false, error: msg });
        return { ok: false, replaced: true, error: msg };
      }
      const ok = { ok: true, message: "cloudflared 已更新并重启服务" };
      setLastAction("upgrade", ok);
      return { ok: true, replaced: true, restarted: true, message: ok.message };
    }

    if (!isAccessDenied(directStop)) {
      const detail = [directStop.stderr, directStop.stdout, directStop.error].filter(Boolean).join(" ").trim();
      const msg = `停止 cloudflared 服务失败：${detail || "未知错误"}`.slice(0, 300);
      setLastAction("upgrade", { ok: false, error: msg });
      return { ok: false, error: msg };
    }

    notify("等待管理员授权（将弹出 UAC）");
    const er = await runElevatedHelper("upgrade", { tmpPath, targetPath });
    await refreshServiceStatus({ force: true, deep: true });
    if (er.ok) {
      const ok = { ok: true, message: er.message || "cloudflared 已更新并重启服务", elevated: true };
      setLastAction("upgrade", ok);
      return { ok: true, replaced: true, restarted: true, elevated: true, message: ok.message };
    }
    if (er.canceled) {
      const msg = "已取消管理员授权，cloudflared 未更新";
      setLastAction("upgrade", { ok: false, canceled: true, error: msg });
      return { ok: false, canceled: true, error: msg };
    }
    const msg = String(er.error || "更新 cloudflared 失败").slice(0, 300);
    const replaced = /已更新/.test(msg);
    setLastAction("upgrade", { ok: false, error: msg });
    return { ok: false, replaced, error: msg };
  } catch (e) {
    const msg = String(e?.message || e).slice(0, 300);
    setLastAction("upgrade", { ok: false, error: msg });
    return { ok: false, error: msg };
  } finally {
    serviceState.busy = false;
  }
}

export async function tryStartServiceNoElevate() {
  await refreshServiceStatus({ force: true });
  if (!serviceState.supported) return { ok: false, error: "当前平台不支持服务管理" };
  if (!serviceState.installed) return { ok: false, error: "未安装 cloudflared 服务" };
  if (serviceState.state === "running") return { ok: true, message: "服务已在运行" };
  return controlService("start", { elevate: false });
}

export async function tryStopServiceNoElevate() {
  await refreshServiceStatus({ force: true });
  if (!serviceState.supported) return { ok: true, skipped: true };
  if (!serviceState.installed) return { ok: true, skipped: true };
  if (serviceState.state === "stopped") return { ok: true, message: "服务已停止" };
  return controlService("stop", { elevate: false });
}

// ---------- 提权助手脚本 ----------

const HELPER_SCRIPT_CONTENT = String.raw`param(
  [Parameter(Mandatory=$true)][ValidateSet('start','stop','restart','repair','upgrade')][string]$Action,
  [string]$ServiceName = 'cloudflared',
  [string]$UserConfig = '',
  [string]$CredFile = '',
  [string]$CfExe = '',
  [string]$TmpExe = '',
  [string]$TargetExe = '',
  [string]$SystemDir = 'C:\Windows\System32\config\systemprofile\.cloudflared',
  [string]$TunnelName = 'portal-hub',
  [string]$EdgeRegion1Ip = '',
  [string]$EdgeRegion2Ip = '',
  [string]$EdgeProtocol = 'auto',
  [string]$EdgeIpVersion = 'auto',
  [string]$HostsFile = '',
  [string]$ResultFile = ''
)

$ErrorActionPreference = 'Stop'
$result = @{ ok = $false; action = $Action; message = ''; at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }

function Write-Result {
  param([bool]$Ok, [string]$Message)
  $result.ok = $Ok
  $result.message = $Message
  $result.at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  if ($ResultFile) {
    try {
      $json = $result | ConvertTo-Json -Compress
      $dir = Split-Path -Parent $ResultFile
      if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
      [IO.File]::WriteAllText($ResultFile, $json, (New-Object System.Text.UTF8Encoding($false)))
    } catch {}
  }
}

function Get-SvcState {
  try {
    $s = Get-Service -Name $ServiceName -ErrorAction Stop
    return [string]$s.Status
  } catch { return 'NotInstalled' }
}

function Wait-SvcState {
  param([string]$Want, [int]$TimeoutSec = 15)
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  while ((Get-Date) -lt $deadline) {
    if ((Get-SvcState) -eq $Want) { return $true }
    Start-Sleep -Milliseconds 500
  }
  return ((Get-SvcState) -eq $Want)
}

function Stop-SvcForce {
  try { Stop-Service -Name $ServiceName -Force -ErrorAction SilentlyContinue } catch {}
  if (-not (Wait-SvcState -Want 'Stopped' -TimeoutSec 15)) {
    try {
      $svc = Get-CimInstance Win32_Service -Filter "Name='$ServiceName'" -ErrorAction SilentlyContinue
      if ($svc -and $svc.ProcessId) { Stop-Process -Id $svc.ProcessId -Force -ErrorAction SilentlyContinue }
    } catch {}
    Start-Sleep -Seconds 2
  }
}

try {
  if ($Action -eq 'start') {
    if ((Get-SvcState) -eq 'Running') { Write-Result $true '服务已在运行'; exit 0 }
    Start-Service -Name $ServiceName
    if (Wait-SvcState -Want 'Running' -TimeoutSec 15) { Write-Result $true '服务已启动'; exit 0 }
    Write-Result $false '服务启动超时'; exit 1
  }

  if ($Action -eq 'stop') {
    if ((Get-SvcState) -eq 'Stopped') { Write-Result $true '服务已停止'; exit 0 }
    Stop-SvcForce
    if ((Get-SvcState) -eq 'Stopped') { Write-Result $true '服务已停止'; exit 0 }
    Write-Result $false '服务停止失败'; exit 1
  }

  if ($Action -eq 'restart') {
    $cur = Get-SvcState
    if ($cur -ne 'Stopped' -and $cur -ne 'NotInstalled') { Stop-SvcForce }
    Start-Sleep -Milliseconds 500
    Start-Service -Name $ServiceName
    if (Wait-SvcState -Want 'Running' -TimeoutSec 15) { Write-Result $true '服务已重启'; exit 0 }
    Write-Result $false '服务重启超时'; exit 1
  }

  if ($Action -eq 'repair') {
    if (-not $UserConfig -or -not (Test-Path -LiteralPath $UserConfig)) { Write-Result $false "未找到配置文件: $UserConfig"; exit 1 }
    if (-not $CredFile -or -not (Test-Path -LiteralPath $CredFile)) { Write-Result $false "未找到凭据文件: $CredFile"; exit 1 }
    if (-not $CfExe -or -not (Test-Path -LiteralPath $CfExe)) { Write-Result $false "未找到 cloudflared 可执行文件: $CfExe"; exit 1 }
    if ($TunnelName -notmatch '^[A-Za-z0-9._-]+$') { Write-Result $false '隧道名包含非法字符'; exit 1 }
    if ($ServiceName -notmatch '^[A-Za-z0-9._-]+$') { Write-Result $false '服务名包含非法字符'; exit 1 }

    $cfgText = Get-Content -LiteralPath $UserConfig -Raw -Encoding UTF8
    if (-not (Test-Path -LiteralPath $SystemDir)) { New-Item -ItemType Directory -Force -Path $SystemDir | Out-Null }
    $dstCfg = Join-Path $SystemDir 'config.yml'
    $credName = Split-Path -Leaf $CredFile
    $dstCred = Join-Path $SystemDir $credName
    Copy-Item -LiteralPath $UserConfig -Destination $dstCfg -Force
    Copy-Item -LiteralPath $CredFile -Destination $dstCred -Force

    $lines = $cfgText -split '\r?\n'
    $foundCred = $false
    for ($i = 0; $i -lt $lines.Length; $i++) {
      if ($lines[$i] -match '^\s*credentials-file:') {
        $lines[$i] = 'credentials-file: ' + $dstCred
        $foundCred = $true
      }
    }
    if (-not $foundCred) { $lines = @('credentials-file: ' + $dstCred) + $lines }

    # 边缘优选：更新顶层 protocol / edge-ip-version（auto 则移除）
    $lines = @($lines | Where-Object { $_ -notmatch '^protocol\s*:' -and $_ -notmatch '^edge-ip-version\s*:' })
    $edgeLines = @()
    if ($EdgeProtocol -and $EdgeProtocol -ne 'auto') { $edgeLines += ('protocol: ' + $EdgeProtocol) }
    if ($EdgeIpVersion -and $EdgeIpVersion -ne 'auto') { $edgeLines += ('edge-ip-version: "' + $EdgeIpVersion + '"') }
    if ($edgeLines.Count -gt 0) {
      $ingressIdx = -1
      for ($i = 0; $i -lt $lines.Length; $i++) { if ($lines[$i] -match '^ingress\s*:') { $ingressIdx = $i; break } }
      if ($ingressIdx -gt 0) {
        $head = @($lines[0..($ingressIdx - 1)])
        $tail = @($lines[$ingressIdx..($lines.Length - 1)])
        $lines = $head + $edgeLines + $tail
      } elseif ($ingressIdx -eq 0) {
        $lines = $edgeLines + @($lines)
      } else {
        $lines = @($lines) + $edgeLines
      }
    }
    $newText = ($lines -join [Environment]::NewLine)
    [IO.File]::WriteAllText($dstCfg, $newText, (New-Object System.Text.UTF8Encoding($false)))

    # 边缘优选：写入 hosts 托管块（清除旧块后按需追加）
    if (-not $HostsFile) { $HostsFile = Join-Path $env:SystemRoot 'System32\drivers\etc\hosts' }
    try {
      $nl = [Environment]::NewLine
      $oldHosts = ''
      if (Test-Path -LiteralPath $HostsFile) { $oldHosts = [IO.File]::ReadAllText($HostsFile) }
      $stripped = [regex]::Replace($oldHosts, '(?s)\r?\n?# >>> portal-hub edge >>>.*?# <<< portal-hub edge <<<\r?\n?', $nl).Trim()
      $edgeBlock = @()
      if ($EdgeRegion1Ip) { $edgeBlock += ($EdgeRegion1Ip + ' region1.v2.argotunnel.com') }
      if ($EdgeRegion2Ip) { $edgeBlock += ($EdgeRegion2Ip + ' region2.v2.argotunnel.com') }
      if ($edgeBlock.Count -gt 0) {
        $blockText = '# >>> portal-hub edge >>>' + $nl + ($edgeBlock -join $nl) + $nl + '# <<< portal-hub edge <<<'
        if ($stripped) { $newHosts = $stripped + $nl + $nl + $blockText + $nl } else { $newHosts = $blockText + $nl }
      } else {
        if ($stripped) { $newHosts = $stripped + $nl } else { $newHosts = '' }
      }
      if ($newHosts -ne $oldHosts) {
        try {
          $bak = $HostsFile + '.portal-hub.bak'
          if ((Test-Path -LiteralPath $HostsFile) -and -not (Test-Path -LiteralPath $bak)) { Copy-Item -LiteralPath $HostsFile -Destination $bak -Force }
        } catch {}
        [IO.File]::WriteAllText($HostsFile, $newHosts, (New-Object System.Text.UTF8Encoding($false)))
      }
    } catch {}

    $svcExists = $null -ne (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue)
    if (-not $svcExists) {
      & $CfExe service install | Out-Null
      Start-Sleep -Seconds 2
    }

    Stop-SvcForce

    $binPath = '"' + $CfExe + '" --config "' + $dstCfg + '" tunnel run ' + $TunnelName
    Set-ItemProperty -Path "HKLM:\SYSTEM\CurrentControlSet\Services\$ServiceName" -Name ImagePath -Value $binPath
    try { Set-Service -Name $ServiceName -StartupType Automatic -ErrorAction Stop } catch {
      try { Set-ItemProperty -Path "HKLM:\SYSTEM\CurrentControlSet\Services\$ServiceName" -Name Start -Value 2 } catch {}
    }

    Start-Service -Name $ServiceName
    if (Wait-SvcState -Want 'Running' -TimeoutSec 15) {
      Write-Result $true "服务已修复并启动（隧道 $TunnelName）"
      exit 0
    }
    Write-Result $false '服务已配置但启动超时'
    exit 1
  }

  if ($Action -eq 'upgrade') {
    if (-not $TmpExe -or -not (Test-Path -LiteralPath $TmpExe)) { Write-Result $false '未找到待部署的 cloudflared 文件'; exit 1 }
    if (-not $TargetExe) { Write-Result $false '未指定 cloudflared 目标路径'; exit 1 }
    $cur = Get-SvcState
    $wasRunning = ($cur -eq 'Running' -or $cur -eq 'StopPending')
    if ($cur -ne 'Stopped' -and $cur -ne 'NotInstalled') { Stop-SvcForce }
    if ($wasRunning -and (Get-SvcState) -ne 'Stopped') { Write-Result $false '停止 cloudflared 服务超时'; exit 1 }

    $copied = $false
    for ($i = 0; $i -lt 20; $i++) {
      try {
        [IO.File]::Copy($TmpExe, $TargetExe, $true)
        $copied = $true
        break
      } catch {
        Start-Sleep -Milliseconds 300
      }
    }
    if (-not $copied) {
      if ($wasRunning) { try { Start-Service -Name $ServiceName -ErrorAction SilentlyContinue } catch {} }
      Write-Result $false 'cloudflared.exe 仍被占用，覆盖失败'
      exit 1
    }
    try { Remove-Item -LiteralPath $TmpExe -Force -ErrorAction SilentlyContinue } catch {}

    if ($wasRunning) {
      Start-Sleep -Milliseconds 500
      try { Start-Service -Name $ServiceName } catch {
        Write-Result $false ('cloudflared 已更新，但重启服务失败：' + $_.Exception.Message)
        exit 1
      }
      if (-not (Wait-SvcState -Want 'Running' -TimeoutSec 15)) {
        Write-Result $false 'cloudflared 已更新，但服务启动超时'
        exit 1
      }
      Write-Result $true 'cloudflared 已更新并重启服务'
      exit 0
    }
    Write-Result $true 'cloudflared 已更新'
    exit 0
  }

  Write-Result $false "未知操作: $Action"
  exit 1
} catch {
  Write-Result $false $_.Exception.Message
  exit 1
}
`;

export function writeHelperScript() {
  try {
    mkdirSync(MAGPIE_CACHE, { recursive: true });
    const tmp = HELPER_SCRIPT + ".tmp";
    // Windows PowerShell 5.1 读取无 BOM 的 UTF-8 脚本会把中文按 ANSI 解码，必须带 BOM
    writeFileSync(tmp, "\uFEFF" + HELPER_SCRIPT_CONTENT, "utf8");
    renameSync(tmp, HELPER_SCRIPT);
    return HELPER_SCRIPT;
  } catch (e) {
    try { log(`[service] 写助手脚本失败: ${e?.message}`); } catch {}
    return null;
  }
}

function readResultFile() {
  try {
    const raw = readFileSync(RESULT_FILE, "utf8").replace(/^\uFEFF/, "");
    return JSON.parse(raw);
  } catch { return null; }
}

function quoteWinArg(v) {
  return '"' + String(v).replace(/"/g, '\\"') + '"';
}

async function runElevatedHelper(action, ctx = {}) {
  const script = writeHelperScript();
  if (!script) return { ok: false, error: "无法写入服务助手脚本" };
  try { rmSync(RESULT_FILE, { force: true }); } catch {}

  const cfg = ctx.cfg || readUserTunnelConfig();
  const bin = ctx.bin || cfBin() || "";
  const tunnelName = ctx.tunnelName || resolveTunnelName(cfg, serviceState.imagePath);
  const edge = (ctx.edge && typeof ctx.edge === "object") ? ctx.edge : {};
  const rawEdge = (() => { try { return loadConfig().edgeConfig || {}; } catch { return {}; } })();
  const edgeCfg = {
    region1Ip: edge.region1Ip !== undefined ? edge.region1Ip : (rawEdge.region1Ip || ""),
    region2Ip: edge.region2Ip !== undefined ? edge.region2Ip : (rawEdge.region2Ip || ""),
    protocol: edge.protocol !== undefined ? edge.protocol : (rawEdge.protocol || "auto"),
    ipVersion: edge.ipVersion !== undefined ? edge.ipVersion : (rawEdge.ipVersion || "auto"),
  };

  const rawArgs = [
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script,
    "-Action", action,
    "-ServiceName", SERVICE_NAME,
    "-UserConfig", USER_CF_CONFIG,
    "-CredFile", (cfg && cfg.credentialsFile) || "",
    "-CfExe", bin,
    "-TmpExe", String(ctx.tmpPath || ""),
    "-TargetExe", String(ctx.targetPath || ""),
    "-SystemDir", SYSTEM_CF_DIR,
    "-TunnelName", tunnelName,
    "-EdgeRegion1Ip", String(edgeCfg.region1Ip || ""),
    "-EdgeRegion2Ip", String(edgeCfg.region2Ip || ""),
    "-EdgeProtocol", String(edgeCfg.protocol || "auto"),
    "-EdgeIpVersion", String(edgeCfg.ipVersion || "auto"),
    "-HostsFile", getHostsPath(),
    "-ResultFile", RESULT_FILE,
  ];
  const argString = rawArgs.map(quoteWinArg).join(" ");
  const launcher = `$p = Start-Process -FilePath 'powershell.exe' -ArgumentList '${argString.replace(/'/g, "''")}' -Verb RunAs -Wait -PassThru -WindowStyle Hidden; exit $p.ExitCode`;
  const r = await run("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", launcher], 120000);

  const res = readResultFile();
  if (res) {
    return {
      ok: !!res.ok,
      message: res.message || "",
      error: res.ok ? null : (res.message || "提权操作失败"),
      result: res,
    };
  }
  const text = `${r.stderr || ""}\n${r.stdout || ""}\n${r.error || ""}`;
  if (/cancel|取消|The operation was canceled/i.test(text)) {
    return { ok: false, canceled: true, error: "已取消管理员授权" };
  }
  return { ok: false, error: String(r.stderr || r.error || "提权操作失败").trim().slice(0, 300) };
}

export async function repairService() {
  if (!serviceState.supported) {
    return { ok: false, error: "当前平台不支持服务管理" };
  }
  if (process.platform !== "win32") {
    return { ok: false, error: "当前平台请手动配置 cloudflared 服务（Linux systemd / macOS launchd）" };
  }
  if (serviceState.busy) {
    return { ok: false, error: "服务操作进行中，请稍候" };
  }
  serviceState.busy = true;
  serviceState.needsElevation = false;
  try {
    const cfg = readUserTunnelConfig();
    const bin = cfBin();
    if (!cfg.exists) {
      const r = { ok: false, error: `未找到配置文件 ${cfg.path}` };
      setLastAction("repair", r);
      return r;
    }
    if (!cfg.credentialsFile || !cfg.credentialsExists) {
      const r = { ok: false, error: "未找到隧道凭据文件（请检查 config.yml 的 credentials-file）" };
      setLastAction("repair", r);
      return r;
    }
    if (!bin) {
      const r = { ok: false, error: "未找到 cloudflared 可执行文件，请先一键安装" };
      setLastAction("repair", r);
      return r;
    }
    const tunnelName = resolveTunnelName(cfg, serviceState.imagePath);
    if (!/^[A-Za-z0-9._-]+$/.test(tunnelName)) {
      const r = { ok: false, error: "隧道名包含非法字符" };
      setLastAction("repair", r);
      return r;
    }

    const er = await runElevatedHelper("repair", { cfg, bin, tunnelName, edge: (() => { try { return loadConfig().edgeConfig; } catch { return {}; } })() });
    await refreshServiceStatus({ force: true, deep: true });
    if (er.ok) {
      const r = { ok: true, message: er.message || "服务已修复", elevated: true };
      setLastAction("repair", r);
      return r;
    }
    if (er.canceled) {
      const r = { ok: false, canceled: true, error: "已取消管理员授权" };
      setLastAction("repair", r);
      return r;
    }
    const r = { ok: false, error: er.error || "修复服务失败" };
    setLastAction("repair", r);
    return r;
  } catch (e) {
    const r = { ok: false, error: String(e?.message || e).slice(0, 300) };
    setLastAction("repair", r);
    return r;
  } finally {
    serviceState.busy = false;
  }
}

// ---------- 自动维护 ----------

let watchTimer = null;
let lastAutoStartAt = 0;
let lastAutoRestartAt = 0;
let disconnectedStreak = 0;
let lastMaintainLogKey = "";

function logOnce(key, msg) {
  if (lastMaintainLogKey === key) return;
  lastMaintainLogKey = key;
  try { log(msg); } catch {}
}

export function startServiceWatch() {
  stopServiceWatchTimer();
  if (!serviceState.supported) {
    serviceState.state = "unsupported";
    serviceState.lastCheck = Date.now();
    return;
  }
  refreshServiceStatus({ force: true, deep: true }).catch(() => {});
  maintainOnce().catch((e) => {
    try { log(`[service] 初始维护异常: ${e?.message}`); } catch {}
  });
  watchTimer = setInterval(() => {
    maintainOnce().catch((e) => {
      try { log(`[service] 维护异常: ${e?.message}`); } catch {}
    });
  }, 60_000);
}

export function disposeServiceWatch() {
  stopServiceWatchTimer();
}

function stopServiceWatchTimer() {
  if (watchTimer) {
    try { clearInterval(watchTimer); } catch {}
    watchTimer = null;
  }
}

async function maintainOnce() {
  try {
    let appCfg = {};
    try { appCfg = loadConfig(); } catch {}
    serviceState.autoMaintain = appCfg.serviceAutoMaintain !== false;
    serviceState.desired = appCfg.serviceDesired === "stopped" ? "stopped" : "running";
    if (!serviceState.supported) return;
    if (!appCfg.serviceAutoMaintain) return;
    if (!appCfg.permanentDomain) return;

    const deep = serviceState.state === "running"
      && (Date.now() - lastDeepAt > 300_000 || tunnelState.lastProbeOk === false);
    await refreshServiceStatus({ force: true, deep });

    if (!serviceState.installed) {
      logOnce("not-installed", "本地 cloudflared 服务未安装，请在面板点击“修复服务”");
      return;
    }

    const now = Date.now();
    if (serviceState.state === "stopped") {
      disconnectedStreak = 0;
      if (serviceState.desired === "stopped") return;
      if (now - lastAutoStartAt < 60_000) return;
      lastAutoStartAt = now;
      const r = await controlService("start", { elevate: false });
      if (r.ok) {
        lastMaintainLogKey = "";
        logOnce("auto-start", "已自动启动 cloudflared 服务");
      } else if (r.needsElevation) {
        serviceState.needsElevation = true;
        logOnce("start-elevation", "cloudflared 服务已停止，自动启动需要管理员权限，请在面板点击“启动”");
      } else {
        logOnce("auto-start-fail", `自动启动服务失败：${r.error || "未知错误"}`);
      }
      return;
    }

    if (serviceState.state === "running") {
      const conns = serviceState.connections;
      if (conns === 0) disconnectedStreak += 1;
      else if (conns != null) disconnectedStreak = 0;

      if (disconnectedStreak >= 2 && now - lastAutoRestartAt >= 300_000) {
        lastAutoRestartAt = now;
        disconnectedStreak = 0;
        const r = await controlService("restart", { elevate: false });
        if (r.ok) {
          lastMaintainLogKey = "";
          logOnce("auto-restart", "检测到隧道无连接，已自动重启 cloudflared 服务");
        } else if (r.needsElevation) {
          serviceState.needsElevation = true;
          logOnce("restart-elevation", "cloudflared 服务运行中但无隧道连接，自动重启需要管理员权限，请在面板点击“重启”");
        } else {
          logOnce("auto-restart-fail", `自动重启服务失败：${r.error || "未知错误"}`);
        }
      } else if (conns > 0 && tunnelState.lastProbeOk === false) {
        logOnce("probe-fail-tunnel-ok", "cloudflared 隧道已连接但公网探测失败，请检查 Magpie 反代/网关");
      } else if (conns > 0) {
        lastMaintainLogKey = "";
      }
    }
  } catch (e) {
    try { log(`[service] maintainOnce 异常: ${e?.message}`); } catch {}
  }
}

// ---------- 开机自启体检与 Named Tunnel CLI 引导（v3.0.0） ----------

const autostartState = {
  checkedAt: null,
  serviceAuto: false,
  magpieAuto: null,
  platform: process.platform,
  warnings: [],
  note: "尚未检查",
  ok: true,
};

export function getAutostartStatus() {
  return {
    ...autostartState,
    warnings: Array.isArray(autostartState.warnings) ? autostartState.warnings.map((w) => ({ ...w })) : [],
  };
}

function readMagpieSettingsFile() {
  try {
    return JSON.parse(readFileSync(join(HOME, ".config", "magpie", "settings.json"), "utf8"));
  } catch { return null; }
}

// 检查 cloudflared 服务自动启动 + Magpie 登录自启 + 代理重试状态
export async function checkAutostart(opts = {}) {
  const platform = opts.platform || process.platform;
  if (!opts.service) {
    await refreshServiceStatus({ force: true }).catch(() => {});
  }
  const svc = opts.service || serviceStatus();
  const proxy = opts.proxyStatus || null;
  const warnings = [];

  const serviceAuto = !!(svc.supported && svc.installed && svc.startType === "auto");
  if (!svc.supported) {
    warnings.push({ level: "info", code: "service_unsupported", message: "当前平台不支持自动管理 cloudflared 系统服务" });
  } else if (!svc.installed) {
    warnings.push({ level: "warn", code: "service_not_installed", message: "未检测到 cloudflared 系统服务，开机不会自动拉起隧道" });
  } else if (svc.startType !== "auto") {
    warnings.push({ level: "warn", code: "service_not_auto", message: `cloudflared 服务启动类型为 ${svc.startType || "未知"}，建议在“修复服务”中设为自动启动` });
  }

  let magpieAuto = null;
  if (platform === "win32") {
    try {
      const r = await (typeof opts.runCmd === "function" ? opts.runCmd : run)(
        "reg.exe", ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run"], 6000
      );
      const txt = `${r.stdout || ""}\n${r.stderr || ""}`;
      magpieAuto = r.ok && /magpie/i.test(txt);
    } catch {
      magpieAuto = false;
    }
  } else if (platform === "linux") {
    const exists = typeof opts.existsFn === "function" ? opts.existsFn : existsSync;
    magpieAuto = exists(join(HOME, ".config", "systemd", "user", "magpie.service"))
      || exists(join(HOME, ".config", "autostart", "magpie.desktop"));
  } else if (platform === "darwin") {
    try {
      const dir = join(HOME, "Library", "LaunchAgents");
      const files = typeof opts.listDir === "function" ? opts.listDir(dir) : (existsSync(dir) ? readdirSync(dir) : []);
      magpieAuto = files.some((f) => /magpie/i.test(String(f)));
    } catch {
      magpieAuto = false;
    }
  }

  const settings = opts.settings !== undefined ? opts.settings : readMagpieSettingsFile();
  if (magpieAuto === false && settings && settings.autostart === true) magpieAuto = true;
  if (magpieAuto === false) {
    warnings.push({ level: "warn", code: "magpie_not_autostart", message: "未检测到 Magpie 登录自启，重启电脑后需手动启动 Magpie 才能恢复 3486/3425 服务" });
  }

  if (platform === "win32") {
    warnings.push({
      level: "info",
      code: "magpie_login_only",
      message: "Magpie 是登录自启（托盘），不是系统服务；若重启后停留在锁屏未登录 Windows，cloudflared 隧道虽连着但 Portal Gateway 3486 会返回 502。",
    });
  }

  if (proxy && proxy.retrying) {
    warnings.push({
      level: "warn",
      code: "proxy_port_retrying",
      message: `本地反代端口 ${proxy.port || ""} 暂被占用，已重试 ${proxy.attempt || 0} 次（${proxy.error || "等待释放"}）`,
    });
  }

  const ok = warnings.every((w) => w.level !== "warn");
  Object.assign(autostartState, {
    checkedAt: Date.now(),
    serviceAuto,
    magpieAuto,
    platform,
    warnings,
    ok,
    note: ok
      ? "开机自启体检通过（cloudflared 自动启动与 Magpie 自启均就绪）"
      : `自启体检发现 ${warnings.filter((w) => w.level === "warn").length} 项提示：${warnings.filter((w) => w.level === "warn").map((w) => w.message).join("；")}`,
  });
  return getAutostartStatus();
}

// Named Tunnel 命令行创建引导（绕开 Zero Trust Dashboard 绑卡限制）
export function getNamedTunnelGuide(opts = {}) {
  const cfDir = opts.cfDir || USER_CF_DIR;
  const exists = typeof opts.existsFn === "function" ? opts.existsFn : existsSync;
  const listDir = typeof opts.listDir === "function" ? opts.listDir : (d) => (existsSync(d) ? readdirSync(d) : []);
  const certPath = join(cfDir, "cert.pem");
  const certExists = exists(certPath);
  const files = listDir(cfDir);
  const credentialFiles = files.filter((f) => /\.json$/i.test(String(f)));
  const cfg = opts.config || readUserTunnelConfig();
  const tunnelName = opts.tunnelName || resolveTunnelName(cfg, serviceState.imagePath) || "portal-hub";
  let hostname = opts.hostname || cfg.hostname || "";
  if (!hostname) {
    try {
      const appCfg = loadConfig();
      hostname = String(appCfg.permanentDomain || "").replace(/^https?:\/\//, "").split("/")[0];
    } catch {}
  }
  if (!hostname) hostname = "gw.example.com";
  const bin = process.platform === "win32" ? "cloudflared.exe" : "cloudflared";
  const configTemplate = [
    `tunnel: ${tunnelName}`,
    `credentials-file: ${join(cfDir, "<tunnel-id>.json")}`,
    "protocol: http2",
    "ingress:",
    `  - hostname: ${hostname}`,
    `    service: http://127.0.0.1:${PROXY_PORT}`,
    "  - service: http_status:404",
  ].join("\n");

  const steps = [
    {
      id: "login",
      title: "1. 命令行登录授权（免 Zero Trust 绑卡）",
      command: `${bin} tunnel login`,
      note: certExists ? "已检测到 cert.pem，可跳过此步" : "在弹出页面登录 Cloudflare 并选择对应域名授权，生成 ~/.cloudflared/cert.pem",
      done: certExists,
    },
    {
      id: "create",
      title: "2. 创建命名隧道",
      command: `${bin} tunnel create ${tunnelName}`,
      note: credentialFiles.length ? `已检测到凭据文件：${credentialFiles.join(", ")}` : "生成隧道 ID 与 <tunnel-id>.json 凭据文件",
      done: credentialFiles.length > 0,
    },
    {
      id: "route",
      title: "3. 绑定 DNS 路由",
      command: `${bin} tunnel route dns ${tunnelName} ${hostname}`,
      note: "自动创建 CNAME 指向 <tunnel-id>.cfargotunnel.com",
      done: !!(cfg.exists && cfg.hostname),
    },
    {
      id: "config",
      title: "4. 写入 ~/.cloudflared/config.yml",
      command: `# 写入 ${cfg.path || join(cfDir, "config.yml")}\n${configTemplate}`,
      note: `入口 service 必须指向 Portal Gateway 反代端口 ${PROXY_PORT}，不要填网关端口 3425`,
      done: !!(cfg.exists && cfg.service && String(cfg.service).includes(`:${PROXY_PORT}`)),
    },
    {
      id: "run",
      title: "5. 启动隧道（或安装为系统服务）",
      command: `${bin} tunnel run ${tunnelName}`,
      note: "长期运行可在面板点击“修复服务”同步到 SYSTEM 并设为开机自启",
      done: !!(serviceState.installed && serviceState.state === "running"),
    },
  ];

  return {
    certPath,
    certExists,
    credentialFiles,
    tunnelName,
    hostname,
    configPath: cfg.path || join(cfDir, "config.yml"),
    configTemplate,
    steps,
    note: certExists
      ? "已具备命令行授权证书，可直接执行创建与路由命令"
      : "可通过 cloudflared tunnel login 命令行授权，无需在 Zero Trust Dashboard 绑卡",
  };
}
