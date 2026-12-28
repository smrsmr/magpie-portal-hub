// magpie-portal-hub — 防休眠保活（keep-awake）
//
// 目标：Portal Hub 提供服务期间阻止系统因熄屏 / 空闲进入睡眠（含 Windows Modern Standby），
// 避免 cloudflared 隧道断连导致公网入口返回 Cloudflare 530（Error 1033 Argo Tunnel error）。
//
// 实现：
//   · Windows:
//     1) 启动受管 PowerShell 子进程持有 SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED)
//     2) 锁屏守卫：Windows 锁屏后由隐藏电源项「控制台锁定显示关闭超时」（VIDEOCONLOCK，
//        GUID 8ec4b3a5-6868-48c2-be75-4f3044be88a7）接管熄屏，ES_DISPLAY_REQUIRED 在锁屏桌面不生效；
//        这里临时把交流/直流 VIDEOCONLOCK 设为 0（从不），原值落盘 portal-hub-awake-state.json，关闭时恢复。
//   · macOS: caffeinate -d -i -s
//   · Linux: systemd-inhibit --what=idle:sleep ... sleep infinity
//
// 注意：Windows Modern Standby（S0 低电量待机）机型上，熄屏即进入 Modern Standby，
// 因此保活需要同时阻止熄屏，开启期间屏幕（含锁屏界面）会保持常亮。
// 子进程内置父进程 PID 看门狗，宿主异常退出后会自动退出，不残留孤儿保活进程。

import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import os from "node:os";
import { loadConfig, saveConfig, log } from "./models.mjs";

const WATCH_INTERVAL_MS = 30_000;
const RESTART_DELAY_MS = 3_000;

const HOME = process.env.USERPROFILE || os.homedir();
const MAGPIE_CACHE = join(HOME, ".cache", "magpie");
const AWAKE_STATE_FILE = join(MAGPIE_CACHE, "portal-hub-awake-state.json");

// 隐藏电源设置：控制台锁定显示关闭超时（VIDEOCONLOCK）
const VIDEOCONLOCK_SUB = "SUB_VIDEO";
const VIDEOCONLOCK_GUID = "8ec4b3a5-6868-48c2-be75-4f3044be88a7";

let child = null;
let startedAt = null;
let lastError = null;
let stopping = false;
let watchTimer = null;
let restartTimer = null;
let lockGuardApplied = false;

export function isKeepAwakeSupported(platform = process.platform) {
  return platform === "win32" || platform === "darwin" || platform === "linux";
}

// 纯函数：生成各平台的保活子进程命令（便于单测）
export function buildKeepAwakeCommand(platform = process.platform, parentPid = process.pid) {
  if (platform === "win32") {
    const pid = Number(parentPid) || 0;
    // 0x80000003 = ES_CONTINUOUS(0x80000000) | ES_SYSTEM_REQUIRED(0x1) | ES_DISPLAY_REQUIRED(0x2)
    const script = [
      "$sig = @'",
      "using System;",
      "using System.Runtime.InteropServices;",
      "public static class PortalHubAwake {",
      "  [DllImport(\"kernel32.dll\", SetLastError = true)]",
      "  public static extern uint SetThreadExecutionState(uint esFlags);",
      "}",
      "'@",
      "Add-Type -TypeDefinition $sig",
      "$flags = [uint32]2147483651",
      `$parent = ${pid}`,
      "while ($true) {",
      "  [PortalHubAwake]::SetThreadExecutionState($flags) | Out-Null",
      "  Start-Sleep -Seconds 25",
      "  if ($parent -gt 0) {",
      "    try { $null = Get-Process -Id $parent -ErrorAction Stop } catch { break }",
      "  }",
      "}",
    ].join("\n");
    return {
      command: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-Command", script],
    };
  }
  if (platform === "darwin") {
    return { command: "caffeinate", args: ["-d", "-i", "-s"] };
  }
  if (platform === "linux") {
    return {
      command: "systemd-inhibit",
      args: ["--what=idle:sleep", "--who=Portal Gateway", "--why=Keep tunnel online", "sleep", "infinity"],
    };
  }
  return null;
}

// ---------- 锁屏守卫（Windows：VIDEOCONLOCK） ----------

function runPowercfg(args) {
  try {
    return execFileSync("powercfg.exe", args, { windowsHide: true, timeout: 4000, encoding: "utf8" });
  } catch {
    return "";
  }
}

function readAwakeState() {
  try { return JSON.parse(readFileSync(AWAKE_STATE_FILE, "utf8")) || {}; }
  catch { return {}; }
}

function writeAwakeState(state) {
  try {
    mkdirSync(dirname(AWAKE_STATE_FILE), { recursive: true });
    writeFileSync(AWAKE_STATE_FILE, JSON.stringify(state, null, 2), "utf8");
  } catch {}
}

// 读取当前「控制台锁定显示关闭超时」（秒；0 = 从不）
export function getLockScreenTimeout() {
  if (process.platform !== "win32") return null;
  const out = runPowercfg(["/qh", "SCHEME_CURRENT", VIDEOCONLOCK_SUB, VIDEOCONLOCK_GUID]);
  const vals = [...out.matchAll(/0x([0-9a-fA-F]+)/g)].map((m) => parseInt(m[1], 16));
  if (vals.length < 2) return null;
  return { ac: vals[vals.length - 2], dc: vals[vals.length - 1] };
}

// 开启防休眠时：保存原值并把 VIDEOCONLOCK 设为 0（锁屏后不熄屏）
export function applyLockScreenGuard() {
  if (process.platform !== "win32") return { applied: false, reason: "unsupported" };
  const cur = getLockScreenTimeout();
  if (!cur) return { applied: false, reason: "read_failed" };
  const state = readAwakeState();
  // 已有保存的原值（例如上次宿主异常退出后遗留）则不覆盖
  if (!state.videoconlock || typeof state.videoconlock !== "object") {
    state.videoconlock = { ac: cur.ac, dc: cur.dc, savedAt: new Date().toISOString() };
    writeAwakeState(state);
  }
  if (cur.ac !== 0) runPowercfg(["/setacvalueindex", "SCHEME_CURRENT", VIDEOCONLOCK_SUB, VIDEOCONLOCK_GUID, "0"]);
  if (cur.dc !== 0) runPowercfg(["/setdcvalueindex", "SCHEME_CURRENT", VIDEOCONLOCK_SUB, VIDEOCONLOCK_GUID, "0"]);
  if (cur.ac !== 0 || cur.dc !== 0) runPowercfg(["/setactive", "SCHEME_CURRENT"]);
  const now = getLockScreenTimeout();
  const applied = !!now && now.ac === 0 && now.dc === 0;
  if (applied) lockGuardApplied = true;
  return { applied, original: state.videoconlock, current: now };
}

// 关闭防休眠时：恢复原值并清理状态文件
export function restoreLockScreenGuard() {
  if (process.platform !== "win32") { lockGuardApplied = false; return false; }
  const state = readAwakeState();
  const orig = state && state.videoconlock;
  if (orig && typeof orig === "object") {
    if (Number.isInteger(orig.ac)) runPowercfg(["/setacvalueindex", "SCHEME_CURRENT", VIDEOCONLOCK_SUB, VIDEOCONLOCK_GUID, String(orig.ac)]);
    if (Number.isInteger(orig.dc)) runPowercfg(["/setdcvalueindex", "SCHEME_CURRENT", VIDEOCONLOCK_SUB, VIDEOCONLOCK_GUID, String(orig.dc)]);
    runPowercfg(["/setactive", "SCHEME_CURRENT"]);
  }
  try { if (existsSync(AWAKE_STATE_FILE)) rmSync(AWAKE_STATE_FILE, { force: true }); } catch {}
  lockGuardApplied = false;
  return !!orig;
}

// ---------- 保活子进程管理 ----------

function safeLoadCfg() {
  try { return loadConfig(); } catch { return { keepAwake: false }; }
}

function childAlive() {
  return !!child && child.exitCode === null && !child.killed;
}

export function getAwakeStatus() {
  const cfg = safeLoadCfg();
  const active = childAlive();
  return {
    enabled: cfg.keepAwake === true,
    active,
    supported: isKeepAwakeSupported(),
    platform: process.platform,
    pid: active ? child.pid : null,
    since: active ? startedAt : null,
    lockScreenGuarded: process.platform === "win32" ? lockGuardApplied : null,
    error: lastError || null,
  };
}

function clearRestartTimer() {
  if (restartTimer) {
    try { clearTimeout(restartTimer); } catch {}
    restartTimer = null;
  }
}

function stopChild() {
  clearRestartTimer();
  const c = child;
  child = null;
  startedAt = null;
  if (c && c.exitCode === null) {
    try { c.kill(); } catch {}
  }
}

function scheduleRestart() {
  if (stopping || restartTimer) return;
  restartTimer = setTimeout(() => {
    restartTimer = null;
    ensureKeepAwake();
  }, RESTART_DELAY_MS);
  try { if (restartTimer.unref) restartTimer.unref(); } catch {}
}

function startChild() {
  if (childAlive()) return;
  if (!isKeepAwakeSupported()) {
    lastError = `当前平台不支持防休眠（${process.platform}）`;
    return;
  }
  const spec = buildKeepAwakeCommand(process.platform, process.pid);
  if (!spec) {
    lastError = "无法生成防休眠命令";
    return;
  }
  lastError = null;
  try {
    const c = spawn(spec.command, spec.args, { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    child = c;
    startedAt = Date.now();
    let stderr = "";
    if (c.stderr) {
      c.stderr.on("data", (d) => { stderr = (stderr + String(d)).slice(-500); });
    }
    c.on("error", (e) => {
      if (child === c) { child = null; startedAt = null; }
      lastError = String(e?.message || e).slice(0, 200);
      try { log(`[portal-hub][awake] 启动失败: ${lastError}`); } catch {}
      if (!stopping && safeLoadCfg().keepAwake === true) scheduleRestart();
    });
    c.on("exit", (code) => {
      if (child === c) { child = null; startedAt = null; }
      if (code && code !== 0) {
        const detail = stderr.trim();
        lastError = (detail ? detail.slice(0, 200) : `防休眠进程退出（code ${code}）`);
      }
      if (!stopping && safeLoadCfg().keepAwake === true) scheduleRestart();
    });
    try { log(`[portal-hub][awake] 已启动防休眠保活（PID ${c.pid}）`); } catch {}
  } catch (e) {
    lastError = String(e?.message || e).slice(0, 200);
    try { log(`[portal-hub][awake] 启动异常: ${lastError}`); } catch {}
  }
}

function ensureWatchTimer() {
  if (watchTimer) return;
  watchTimer = setInterval(() => { try { ensureKeepAwake(); } catch {} }, WATCH_INTERVAL_MS);
  try { if (watchTimer.unref) watchTimer.unref(); } catch {}
}

// 按配置对齐保活进程与锁屏守卫状态
export function ensureKeepAwake() {
  let cfg;
  try { cfg = loadConfig(); } catch { return getAwakeStatus(); }
  if (cfg.keepAwake === true) {
    if (process.platform === "win32" && !lockGuardApplied) applyLockScreenGuard();
    if (!childAlive()) startChild();
  } else {
    if (child || restartTimer) stopChild();
    if (lockGuardApplied) restoreLockScreenGuard();
  }
  return getAwakeStatus();
}

// 插件启动时调用：按配置启动保活并开始看门狗
export function startKeepAwake() {
  stopping = false;
  ensureWatchTimer();
  return ensureKeepAwake();
}

// 插件卸载时调用：停掉保活子进程、恢复锁屏超时并停掉看门狗
export function stopKeepAwake() {
  stopping = true;
  if (watchTimer) {
    try { clearInterval(watchTimer); } catch {}
    watchTimer = null;
  }
  stopChild();
  if (process.platform === "win32") restoreLockScreenGuard();
  return getAwakeStatus();
}

// 面板 / 页面开关：保存配置并立即生效
export function setKeepAwake(enabled) {
  const on = enabled === true;
  const cfg = loadConfig();
  cfg.keepAwake = on;
  saveConfig(cfg);
  if (on) {
    stopping = false;
    ensureWatchTimer();
    lastError = null;
    if (process.platform === "win32") applyLockScreenGuard();
    if (!childAlive()) startChild();
  } else {
    stopChild();
    if (process.platform === "win32") restoreLockScreenGuard();
    lastError = null;
  }
  const st = getAwakeStatus();
  try {
    log(`[portal-hub][awake] 防休眠${on ? "已开启" : "已关闭"}（active=${st.active}${st.lockScreenGuarded ? ", lockScreenGuarded=true" : ""}${st.error ? `, error=${st.error}` : ""}）`);
  } catch {}
  return st;
}
