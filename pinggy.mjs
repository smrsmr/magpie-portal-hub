// magpie-portal-hub — Pinggy 免安装临时验证隧道辅助
//
// 当没有公网域名 / 无法操作服务器 hosts / 需要快速验证链路时，
// 使用系统自带 ssh 连接 a.pinggy.io 建立临时 HTTPS 隧道（免费版约 60 分钟断开）。
// 默认指向本地 Portal Hub 反代 127.0.0.1:3486，自带 ph- 密钥鉴权，不会裸露网关。

import { spawn } from "node:child_process";
import { PROXY_PORT, log } from "./tunnel.mjs";

const PINGGY_EXPIRE_MS = 60 * 60 * 1000;

const state = {
  running: false,
  url: null,
  startedAt: null,
  expiresAt: null,
  targetHost: "127.0.0.1",
  targetPort: PROXY_PORT,
  pid: null,
  error: null,
};

let childProc = null;
let startPromise = null;
let urlResolver = null;

function resetState() {
  state.running = false;
  state.url = null;
  state.startedAt = null;
  state.expiresAt = null;
  state.pid = null;
  state.error = null;
}

// 从 ssh 输出中提取 pinggy 分配的临时 https 地址
export function parsePinggyUrl(text) {
  const s = String(text || "");
  const m = s.match(/https:\/\/[a-z0-9][a-z0-9.-]*\.(?:pinggy-free\.link|free\.pinggy\.net|a\.free\.pinggy\.link|pinggy\.link|pinggy\.io)(?:\/[^\s"']*)?/i)
    || s.match(/https:\/\/[a-z0-9][a-z0-9.-]+\.trycloudflare\.com/i);
  return m ? m[0].replace(/\/+$/, "") : null;
}

export function getPinggyStatus() {
  const now = Date.now();
  const remainingMs = state.expiresAt ? Math.max(0, state.expiresAt - now) : 0;
  return {
    ...state,
    remainingMinutes: state.running && state.expiresAt ? Math.ceil(remainingMs / 60000) : 0,
    expired: !!(state.running && state.expiresAt && remainingMs <= 0),
  };
}

export function startPinggyTunnel(opts = {}) {
  if (state.running || childProc) {
    return { ok: true, alreadyRunning: true, ...getPinggyStatus() };
  }
  if (process.env.PORTAL_HUB_NO_TUNNEL === "1" && !opts.force) {
    return { ok: false, error: "隔离测试模式（PORTAL_HUB_NO_TUNNEL=1）已禁止启动隧道" };
  }
  const targetHost = String(opts.targetHost || "127.0.0.1").trim();
  const targetPort = Number(opts.targetPort) || PROXY_PORT;
  const sshBin = String(opts.sshBin || process.env.PORTAL_HUB_SSH_BIN || "ssh");
  const forward = `-R0:${targetHost}:${targetPort}`;
  const args = [
    "-p", "443",
    "-o", "StrictHostKeyChecking=no",
    "-o", "UserKnownHostsFile=NUL",
    "-o", "ServerAliveInterval=30",
    "-o", "ExitOnForwardFailure=yes",
    forward,
    "a.pinggy.io",
  ];

  resetState();
  state.targetHost = targetHost;
  state.targetPort = targetPort;
  const startedAt = Date.now();
  state.startedAt = startedAt;
  state.expiresAt = startedAt + PINGGY_EXPIRE_MS;
  state.running = true;

  let proc;
  try {
    const spawnFn = typeof opts.spawnFn === "function" ? opts.spawnFn : spawn;
    proc = spawnFn(sshBin, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  } catch (e) {
    resetState();
    state.error = String(e?.message || e);
    return { ok: false, error: state.error, ...getPinggyStatus() };
  }
  childProc = proc;
  state.pid = proc.pid || null;

  startPromise = new Promise((resolve) => {
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      urlResolver = null;
      resolve(res);
    };
    urlResolver = finish;

    const timeoutMs = Math.min(30000, Math.max(1000, Number(opts.timeoutMs) || 15000));
    const timer = setTimeout(() => {
      finish({ ok: false, error: "等待 Pinggy 分配临时地址超时（请检查本机是否能访问 a.pinggy.io:443）", ...getPinggyStatus() });
    }, timeoutMs);
    try { if (timer.unref) timer.unref(); } catch {}

    const onData = (chunk) => {
      const text = chunk.toString("utf8");
      const url = parsePinggyUrl(text);
      if (url) {
        clearTimeout(timer);
        state.url = url;
        state.error = null;
        log(`Pinggy 临时隧道已建立: ${url} → ${targetHost}:${targetPort}`);
        finish({ ok: true, url, ...getPinggyStatus() });
      }
    };

    if (proc.stdout && typeof proc.stdout.on === "function") proc.stdout.on("data", onData);
    if (proc.stderr && typeof proc.stderr.on === "function") proc.stderr.on("data", onData);

    proc.on("error", (e) => {
      clearTimeout(timer);
      const msg = String(e?.message || e);
      if (childProc === proc) {
        childProc = null;
        resetState();
        state.error = msg;
      }
      finish({ ok: false, error: msg, ...getPinggyStatus() });
    });

    proc.on("exit", (code) => {
      clearTimeout(timer);
      if (childProc === proc) {
        childProc = null;
        const wasRunning = state.running;
        resetState();
        if (wasRunning) log(`Pinggy 临时隧道已退出（code=${code}）`);
      }
      finish({ ok: false, error: `ssh 已退出（code=${code}）`, ...getPinggyStatus() });
    });
  });

  return startPromise;
}

export function stopPinggyTunnel() {
  const proc = childProc;
  childProc = null;
  if (urlResolver) {
    try { urlResolver({ ok: false, error: "已取消启动", ...getPinggyStatus() }); } catch {}
    urlResolver = null;
  }
  if (proc) {
    try { proc.kill(); } catch {}
    log("Pinggy 临时隧道已停止");
  }
  resetState();
  return { ok: true, stopped: !!proc, ...getPinggyStatus() };
}

export function disposePinggy() {
  try { stopPinggyTunnel(); } catch {}
}
