// magpie-portal-hub — 共享控制编排（浏览器面板与 Magpie 页面共用）
//
// 把「永久域名 / 隧道模式 / 立即探测」等跨模块操作集中在这里，
// 保证 panel.mjs 的 HTTP API 与 page.mjs 的 Magpie 请求处理行为一致。

import { loadConfig, saveConfig } from "./models.mjs";
import { tunnelState, saveTunnelState, stopTunnel, startTunnel, rawProbe, log } from "./tunnel.mjs";
import { stopGradioTunnel, startGradioTunnel, startGradioProbe, gradioStatus } from "./gradio.mjs";
import { tryStartServiceNoElevate, tryStopServiceNoElevate, serviceStatus } from "./cfservice.mjs";

export async function probeTunnelNow() {
  const cfg = loadConfig();
  const url = cfg.tunnelMode === "gradio" ? gradioStatus().url : tunnelState.url;
  const target = url ? `${url}/portal-hub/health` : null;
  const r = target ? await rawProbe(target) : { alive: false, reason: "无地址" };
  if (cfg.tunnelMode !== "gradio") {
    tunnelState.lastProbe = Date.now();
    tunnelState.lastProbeOk = r.alive;
    saveTunnelState();
  }
  return { alive: !!r.alive, reason: r.reason || "", url: url || null, mode: cfg.tunnelMode };
}

export async function clearPermanentDomain() {
  const cfg = loadConfig();
  cfg.permanentDomain = "";
  cfg.tunnelMode = "auto";
  cfg.serviceDesired = "stopped";
  saveConfig(cfg);
  stopGradioTunnel();
  await tryStopServiceNoElevate().catch(() => {});
  tunnelState.permanent = null;
  tunnelState.url = null;
  tunnelState.alive = false;
  saveTunnelState();
  startTunnel(null);
  return { permanentDomain: "", note: "已切回临时隧道", service: serviceStatus() };
}

export async function applyPermanentDomain(domainRaw) {
  const domain = String(domainRaw || "").trim().replace(/\/+$/, "");
  if (!domain) return clearPermanentDomain();

  const cfg = loadConfig();
  cfg.permanentDomain = domain;
  cfg.tunnelMode = "auto";
  cfg.serviceDesired = "running";
  saveConfig(cfg);
  stopGradioTunnel();

  await stopTunnel();
  tunnelState.permanent = domain;
  tunnelState.url = domain;
  tunnelState.alive = false;
  saveTunnelState();

  const svcRes = await tryStartServiceNoElevate().catch(() => ({ ok: false, error: "服务状态检查失败" }));
  let note = "永久域名已保存";
  if (svcRes.ok) note = "永久域名已激活，cloudflared 服务运行中";
  else if (svcRes.needsElevation) note = "永久域名已保存；cloudflared 服务未运行，请在下方点击“启动”并确认管理员授权";
  else if (/未安装|未找到/.test(svcRes.error || "")) note = "永久域名已保存；未检测到 cloudflared 服务，请点击“修复服务”";
  else note = `永久域名已保存（${svcRes.error || "服务未启动"}）`;

  rawProbe(`${domain}/portal-hub/health`).then((r) => {
    try {
      tunnelState.lastProbe = Date.now();
      tunnelState.lastProbeOk = r.alive;
      tunnelState.alive = r.alive;
      saveTunnelState();
    } catch {}
  }).catch(() => {});

  return { permanentDomain: domain, note, service: serviceStatus() };
}

export async function enableGradioMode() {
  const cfg = loadConfig();
  cfg.tunnelMode = "gradio";
  saveConfig(cfg);
  try { await stopTunnel(); } catch (e) { try { log(`切换 Gradio 停止临时隧道失败: ${e?.message}`); } catch {} }
  stopGradioTunnel();
  startGradioTunnel(null);
  startGradioProbe();
  return { mode: "gradio", gradio: gradioStatus() };
}

export async function enableAutoMode() {
  const cfg = loadConfig();
  cfg.tunnelMode = "auto";
  saveConfig(cfg);
  stopGradioTunnel();
  tunnelState.permanent = cfg.permanentDomain || null;
  startTunnel(null);
  return { mode: "auto" };
}
