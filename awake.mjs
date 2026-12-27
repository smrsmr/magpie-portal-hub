// magpie-portal-hub — 防休眠保活（keep-awake）
//
// 目标：Portal Hub 提供服务期间阻止系统因熄屏 / 空闲进入睡眠（含 Windows Modern Standby），
// 避免 cloudflared 隧道断连导致公网入口返回 Cloudflare 530（Error 1033 Argo Tunnel error）。
//
// 实现：启动一个受管子进程持有系统唤醒请求：
//   · Windows: PowerShell 调用 SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED)
//   · macOS:   caffeinate -d -i -s
//   · Linux:   systemd-inhibit --what=idle:sleep ... sleep infinity
//
// 注意：Windows Modern Standby（S0 低电量待机）机型上，熄屏即进入 Modern Standby，
// 因此保活需要同时阻止熄屏（ES_DISPLAY_REQUIRED），开启期间屏幕会保持常亮。
// 子进程内置父进程 PID 看门狗，宿主异常退出后会自动退出，不残留孤儿保活进程。

import { spawn } from "node:child_process";
import { loadConfig, saveConfig, log } from "./models.mjs";

const WATCH_INTERVAL_MS = 30_000;
const RESTART_DELAY_MS = 3_000;

let child = null;
let startedAt = null;
let lastError = null;
let stopping = false;
let watchTimer = null;
let restartTimer = null;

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
      args: ["--what=idle:sleep", "--who=Portal Hub", "--why=Keep tunnel online", "sleep", "infinity"],
    };
  }
  return null;
}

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

// 按配置对齐保活进程状态（启用 → 保证子进程存活；关闭 → 停掉子进程）
export function ensureKeepAwake() {
  let cfg;
  try { cfg = loadConfig(); } catch { return getAwakeStatus(); }
  if (cfg.keepAwake === true) {
    if (!childAlive()) startChild();
  } else if (child || restartTimer) {
    stopChild();
  }
  return getAwakeStatus();
}

// 插件启动时调用：按配置启动保活并开始看门狗
export function startKeepAwake() {
  stopping = false;
  ensureWatchTimer();
  return ensureKeepAwake();
}

// 插件卸载时调用：停掉保活子进程与看门狗
export function stopKeepAwake() {
  stopping = true;
  if (watchTimer) {
    try { clearInterval(watchTimer); } catch {}
    watchTimer = null;
  }
  stopChild();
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
    if (!childAlive()) startChild();
  } else {
    stopChild();
    lastError = null;
  }
  const st = getAwakeStatus();
  try {
    log(`[portal-hub][awake] 防休眠${on ? "已开启" : "已关闭"}（active=${st.active}${st.error ? `, error=${st.error}` : ""}）`);
  } catch {}
  return st;
}
