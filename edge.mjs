// magpie-portal-hub — Cloudflare Tunnel 边缘 IP 优选模块
//
// 背景：cloudflared 通过 TCP/UDP 7844 连接 Cloudflare 隧道边缘
//   region1.v2.argotunnel.com / region2.v2.argotunnel.com（198.41.192.0/24、198.41.200.0/24）。
// 国内直连时任播可能调度到较远机房，本模块提供：
//   · 对两个 /24 网段的 7844 端口做 TCP 建连测速，按延迟排序返回候选 IP；
//   · 把用户选定的 region1/region2 IP 写入 hosts（托管块，可清除）；
//   · 把 protocol / edge-ip-version 写入 ~/.cloudflared/config.yml。
// 实际提权写入 SYSTEM 配置并重启服务由 control.mjs + cfservice.mjs 的提权助手完成。

import { connect } from "node:net";
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import os from "node:os";
import { loadConfig, saveConfig, normalizeEdgeConfig } from "./models.mjs";

const HOME = process.env.USERPROFILE || os.homedir();
const MAGPIE_CACHE = join(HOME, ".cache", "magpie");
const EDGE_TEST_FILE = process.env.PORTAL_HUB_EDGE_TEST_FILE || join(MAGPIE_CACHE, "portal-hub-edge-test.json");
const USER_CF_CONFIG = process.env.PORTAL_HUB_CF_CONFIG || join(HOME, ".cloudflared", "config.yml");

export const EDGE_RANGES = ["198.41.192.0/24", "198.41.200.0/24"];
export const EDGE_PORT = 7844;
export const REGION1_HOST = "region1.v2.argotunnel.com";
export const REGION2_HOST = "region2.v2.argotunnel.com";
export const HOSTS_BLOCK_START = "# >>> portal-hub edge >>>";
export const HOSTS_BLOCK_END = "# <<< portal-hub edge <<<";

export function getHostsPath() {
  if (process.env.PORTAL_HUB_HOSTS_FILE) return process.env.PORTAL_HUB_HOSTS_FILE;
  if (process.platform === "win32") {
    const root = process.env.SystemRoot || "C:\\Windows";
    return join(root, "System32", "drivers", "etc", "hosts");
  }
  return "/etc/hosts";
}

// 把 /24 CIDR 展开为 254 个主机地址（跳过 .0 与 .255）
export function expandCidr24(cidr) {
  const m = String(cidr || "").trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.0\/24$/);
  if (!m) return [];
  const a = Number(m[1]), b = Number(m[2]), c = Number(m[3]);
  if ([a, b, c].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return [];
  const out = [];
  for (let d = 1; d <= 254; d++) out.push(`${a}.${b}.${c}.${d}`);
  return out;
}

// 对单个 IP 的 7844 端口做 TCP 建连测速（毫秒）
export function probeEdgeIp(ip, opts = {}) {
  const port = Number(opts.port) || EDGE_PORT;
  const timeoutMs = Math.min(5000, Math.max(200, Number(opts.timeoutMs) || 900));
  return new Promise((resolve) => {
    const started = Date.now();
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch {}
      resolve({ ip, ok: !!ok, ms: ok ? Math.max(0, Date.now() - started) : null });
    };
    const sock = connect({ host: ip, port });
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => done(true));
    sock.once("timeout", () => done(false));
    sock.once("error", () => done(false));
  });
}

// ---------- 测速运行态（可落盘，重启插件后仍可看到上次结果） ----------

const emptyTestState = () => ({
  running: false,
  startedAt: null,
  finishedAt: null,
  tested: 0,
  total: 0,
  results: [],
  error: null,
  elapsedMs: null,
  port: EDGE_PORT,
});

let testState = emptyTestState();
let activeTestPromise = null;

function loadTestState() {
  try {
    const j = JSON.parse(readFileSync(EDGE_TEST_FILE, "utf8"));
    if (j && typeof j === "object" && Array.isArray(j.results)) {
      testState = {
        ...emptyTestState(),
        ...j,
        running: false,
        results: j.results
          .filter((r) => r && typeof r.ip === "string" && Number.isFinite(Number(r.ms)))
          .map((r) => ({ ip: r.ip, ms: Math.round(Number(r.ms)) }))
          .slice(0, 100),
      };
    }
  } catch {}
}

function saveTestState() {
  try {
    mkdirSync(MAGPIE_CACHE, { recursive: true });
    const tmp = EDGE_TEST_FILE + ".tmp";
    const { running, ...rest } = testState;
    writeFileSync(tmp, JSON.stringify(rest, null, 2), "utf8");
    renameSync(tmp, EDGE_TEST_FILE);
  } catch {}
}

loadTestState();

export function getEdgeTestState() {
  return {
    ...testState,
    results: Array.isArray(testState.results) ? testState.results.map((r) => ({ ...r })) : [],
  };
}

// 并发扫描两个 /24 网段 7844 端口；opts.probe 可注入（测试用）
export async function runEdgeSpeedTest(opts = {}) {
  if (activeTestPromise) {
    return { ok: false, error: "测速进行中，请稍候", running: true, ...getEdgeTestState() };
  }
  const ranges = Array.isArray(opts.ranges) && opts.ranges.length ? opts.ranges : EDGE_RANGES;
  const port = Number(opts.port) || EDGE_PORT;
  const timeoutMs = Math.min(5000, Math.max(200, Number(opts.timeoutMs) || 900));
  const concurrency = Math.min(128, Math.max(1, Number(opts.concurrency) || 48));
  const limit = Math.min(100, Math.max(1, Number(opts.limit) || 20));
  const probe = typeof opts.probe === "function" ? opts.probe : probeEdgeIp;
  const ips = ranges.flatMap(expandCidr24);

  const started = Date.now();
  testState = {
    ...emptyTestState(),
    running: true,
    startedAt: started,
    total: ips.length,
    port,
  };

  activeTestPromise = (async () => {
    const okResults = [];
    let cursor = 0;
    const worker = async () => {
      while (cursor < ips.length) {
        const ip = ips[cursor++];
        let r;
        try { r = await probe(ip, { port, timeoutMs }); }
        catch { r = { ip, ok: false, ms: null }; }
        testState.tested += 1;
        if (r && r.ok && Number.isFinite(r.ms)) {
          okResults.push({ ip, ms: Math.round(r.ms) });
        }
      }
    };
    const workers = Array.from({ length: Math.min(concurrency, Math.max(1, ips.length)) }, () => worker());
    await Promise.all(workers);
    okResults.sort((a, b) => a.ms - b.ms || a.ip.localeCompare(b.ip));
    testState.results = okResults.slice(0, limit);
    testState.finishedAt = Date.now();
    testState.elapsedMs = testState.finishedAt - started;
    testState.running = false;
    saveTestState();
    return {
      ok: true,
      results: testState.results.map((r) => ({ ...r })),
      tested: testState.tested,
      total: testState.total,
      elapsedMs: testState.elapsedMs,
      at: testState.finishedAt,
      port,
    };
  })();

  try {
    return await activeTestPromise;
  } catch (e) {
    testState.running = false;
    testState.error = String(e?.message || e).slice(0, 200);
    testState.finishedAt = Date.now();
    saveTestState();
    return { ok: false, error: testState.error };
  } finally {
    activeTestPromise = null;
  }
}

// ---------- 配置持久化 ----------

export function getEdgeConfig() {
  return loadConfig().edgeConfig;
}

export function saveEdgeConfig(patch = {}) {
  const cfg = loadConfig();
  const merged = normalizeEdgeConfig({ ...cfg.edgeConfig, ...(patch || {}) });
  cfg.edgeConfig = merged;
  saveConfig(cfg);
  return merged;
}

// ---------- hosts 托管块 ----------

export function buildHostsBlock(edgeCfg) {
  const e = normalizeEdgeConfig(edgeCfg);
  const lines = [];
  if (e.region1Ip) lines.push(`${e.region1Ip} ${REGION1_HOST}`);
  if (e.region2Ip) lines.push(`${e.region2Ip} ${REGION2_HOST}`);
  if (!lines.length) return "";
  return [HOSTS_BLOCK_START, ...lines, HOSTS_BLOCK_END].join("\n");
}

function stripHostsBlock(text) {
  const re = new RegExp(`\\r?\\n?${HOSTS_BLOCK_START.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*?${HOSTS_BLOCK_END.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\r?\\n?`, "g");
  return String(text || "").replace(re, "\n");
}

export function applyHostsBlock(hostsPath, edgeCfg) {
  const block = buildHostsBlock(edgeCfg);
  let existing = "";
  try { existing = existsSync(hostsPath) ? readFileSync(hostsPath, "utf8") : ""; } catch (e) {
    return { ok: false, path: hostsPath, error: String(e?.message || e).slice(0, 200) };
  }
  let base = stripHostsBlock(existing).replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  const next = (base ? base + "\n" : "") + (block ? block + "\n" : "");
  const changed = next !== existing;
  if (changed) {
    try {
      const tmp = hostsPath + ".portal-hub.tmp";
      writeFileSync(tmp, next, "utf8");
      renameSync(tmp, hostsPath);
    } catch (e) {
      try { writeFileSync(hostsPath, next, "utf8"); } catch (e2) {
        return { ok: false, path: hostsPath, error: String(e2?.message || e2).slice(0, 200) };
      }
    }
  }
  return { ok: true, path: hostsPath, changed, block };
}

// ---------- config.yml 补丁（protocol / edge-ip-version） ----------

export function patchTunnelConfigText(text, edgeCfg) {
  const e = normalizeEdgeConfig(edgeCfg);
  const src = String(text || "");
  const eol = src.includes("\r\n") ? "\r\n" : "\n";
  const hadTrailingEol = /\r?\n$/.test(src);
  let lines = src.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  // 只删除顶层同名键（缩进的 originRequest 配置不动）
  lines = lines.filter((l) => !/^protocol\s*:/i.test(l) && !/^edge-ip-version\s*:/i.test(l));
  const insert = [];
  if (e.protocol !== "auto") insert.push(`protocol: ${e.protocol}`);
  if (e.ipVersion !== "auto") insert.push(`edge-ip-version: "${e.ipVersion}"`);
  if (insert.length) {
    const idx = lines.findIndex((l) => /^ingress\s*:/i.test(l));
    if (idx >= 0) lines.splice(idx, 0, ...insert);
    else lines.push(...insert);
  }
  let out = lines.join(eol);
  if (hadTrailingEol) out += eol;
  return out;
}

export function patchUserTunnelConfig(edgeCfg, configPath = USER_CF_CONFIG) {
  try {
    if (!existsSync(configPath)) {
      return { ok: false, path: configPath, error: `未找到配置文件 ${configPath}` };
    }
    const before = readFileSync(configPath, "utf8");
    const after = patchTunnelConfigText(before, edgeCfg);
    const changed = after !== before;
    if (changed) {
      const tmp = configPath + ".tmp";
      writeFileSync(tmp, after, "utf8");
      renameSync(tmp, configPath);
    }
    return { ok: true, path: configPath, changed };
  } catch (e) {
    return { ok: false, path: configPath, error: String(e?.message || e).slice(0, 200) };
  }
}

// v3.5.2：边缘 IP 优选 UI 已移除（cloudflared 按默认自动选择）；启动时把历史自定义配置迁回默认
export function resetLegacyEdgePreference() {
  try {
    const def = normalizeEdgeConfig({});
    let hostsNeedsCleanup = false;
    try {
      const hp = getHostsPath();
      if (existsSync(hp)) hostsNeedsCleanup = readFileSync(hp, "utf8").includes(HOSTS_BLOCK_START);
    } catch {}
    let patch = { ok: false, changed: false };
    try { patch = patchUserTunnelConfig(def); } catch {}
    const cfg = loadConfig();
    const cur = normalizeEdgeConfig(cfg.edgeConfig);
    const custom = cur.enabled || cur.protocol !== "auto" || cur.ipVersion !== "auto" || !!cur.region1Ip || !!cur.region2Ip;
    if (custom || !cfg.edgeConfig) {
      cfg.edgeConfig = def;
      saveConfig(cfg);
      return { reset: true, userConfigChanged: !!patch.changed, hostsNeedsCleanup };
    }
    return { reset: false, userConfigChanged: !!patch.changed, hostsNeedsCleanup };
  } catch (e) {
    return { reset: false, userConfigChanged: false, hostsNeedsCleanup: false, error: String(e?.message || e) };
  }
}

export function getEdgeOverview() {
  const cfg = loadConfig();
  const edgeConfig = cfg.edgeConfig || normalizeEdgeConfig({});
  return {
    config: edgeConfig,
    ranges: EDGE_RANGES.slice(),
    port: EDGE_PORT,
    hostsPath: getHostsPath(),
    hostsBlock: buildHostsBlock(edgeConfig),
    test: getEdgeTestState(),
    tunnelConfigPath: USER_CF_CONFIG,
  };
}
