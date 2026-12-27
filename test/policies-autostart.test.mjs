// Portal Hub — v3.0.0 精细化密钥策略（路径/Host/IP）、自启体检、CLI 引导与 Pinggy 临时隧道测试
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";

const tempHome = mkdtempSync(join(tmpdir(), "portal-hub-v3-test-"));
const portProbe = createNetServer();
await new Promise((r) => portProbe.listen(0, "127.0.0.1", r));
const proxyPort = portProbe.address().port;
await new Promise((r) => portProbe.close(r));

process.env.USERPROFILE = tempHome;
process.env.HOME = tempHome;
process.env.PORTAL_HUB_NO_TUNNEL = "1";
process.env.PORTAL_HUB_NO_OPEN = "1";
process.env.PORTAL_HUB_NO_EDGE_WATCH = "1";
process.env.PORTAL_HUB_PROXY_PORT = String(proxyPort);
process.env.PORTAL_HUB_GATEWAY_PORT = "1";
process.env.PORTAL_HUB_CF_CONFIG = join(tempHome, ".cloudflared", "config.yml");
process.env.PORTAL_HUB_CF_SERVICE = "portal-hub-test-nonexistent-service";

mkdirSync(join(tempHome, ".cache", "magpie"), { recursive: true });
mkdirSync(join(tempHome, ".cloudflared"), { recursive: true });

const keys = await import("../keys.mjs");
const proxy = await import("../proxy.mjs");
const cfservice = await import("../cfservice.mjs");
const pinggy = await import("../pinggy.mjs");
const page = await import("../page.mjs");

// 本地假网关
const fakeGateway = createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true, path: req.url, host: req.headers.host }));
});
await new Promise((r) => fakeGateway.listen(0, "127.0.0.1", r));
// 注意：proxy.mjs 读取 PORTAL_HUB_GATEWAY_PORT 为 1（只用于测试非 /v1/models 路径会失败），
// 所以这里单独用 http 请求发到 proxy 测试被策略拦截的 403（策略在转发到网关之前执行）。

after(async () => {
  try { proxy.stopProxy(); } catch {}
  try { pinggy.disposePinggy(); } catch {}
  try { page.disposePageBridge(); } catch {}
  try { await new Promise((r) => fakeGateway.close(r)); } catch {}
  try { rmSync(tempHome, { recursive: true, force: true }); } catch {}
});

function httpReq(path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = (globalThis.fetch ? null : null);
    import("node:http").then(({ request }) => {
      const r = request({ host: "127.0.0.1", port: proxyPort, path, method: "GET", headers }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
      });
      r.on("error", reject);
      r.end();
    });
  });
}

test("keys policy helpers match paths, hosts and wildcards", () => {
  assert.equal(keys.isPathAllowedForKey("/v1/models", { allowedPaths: [] }), true);
  assert.equal(keys.isPathAllowedForKey("/v1/models", { allowedPaths: ["/v1/*"] }), true);
  assert.equal(keys.isPathAllowedForKey("/v1/chat/completions", { allowedPaths: ["/v1/*"] }), true);
  assert.equal(keys.isPathAllowedForKey("/admin/keys", { allowedPaths: ["/v1/*"] }), false);
  assert.equal(keys.isPathAllowedForKey("/v1/models", { allowedPaths: ["/v1/models"] }), true);
  assert.equal(keys.isPathAllowedForKey("/v1/models", { allowedPaths: ["/v1/chat/*"] }), false);

  assert.equal(keys.isHostAllowedForKey("api.cf.example.com", { allowedHosts: ["*.example.com"] }), true);
  assert.equal(keys.isHostAllowedForKey("example.com", { allowedHosts: ["*.example.com"] }), false);
  assert.equal(keys.isHostAllowedForKey("example.com", { allowedHosts: [".example.com"] }), true);
  assert.equal(keys.isHostAllowedForKey("gw.example.com:443", { allowedHosts: ["gw.example.com"] }), true);
  assert.equal(keys.isHostAllowedForKey("evil.com", { allowedHosts: ["gw.example.com"] }), false);
});

test("proxy enforces per-key allowedHosts, allowedPaths and allowedIps with 403", async () => {
  const k = keys.createKey("策略客户端");
  const pol = keys.setKeyPolicy(k.id, {
    allowedHosts: ["api.cf.example.com"],
    allowedPaths: ["/v1/*"],
    allowedIps: ["203.0.113.0/24"],
  });
  assert.equal(pol.ok, true);
  assert.deepEqual(pol.key.allowedHosts, ["api.cf.example.com"]);
  assert.deepEqual(pol.key.allowedPaths, ["/v1/*"]);
  assert.deepEqual(pol.key.allowedIps, ["203.0.113.0/24"]);

  proxy.startProxy();
  const deadline = Date.now() + 2000;
  while (!proxy.getProxyStatus().running && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(proxy.getProxyStatus().running, true);

  // 错误 Host
  const rHost = await httpReq("/v1/models", {
    authorization: `Bearer ${k.secret}`,
    host: "evil.example.com",
    "cf-connecting-ip": "203.0.113.5",
  });
  assert.equal(rHost.status, 403);
  assert.match(rHost.body, /host_not_allowed/);

  // 错误路径
  const rPath = await httpReq("/admin/secret", {
    authorization: `Bearer ${k.secret}`,
    host: "api.cf.example.com",
    "cf-connecting-ip": "203.0.113.5",
  });
  assert.equal(rPath.status, 403);
  assert.match(rPath.body, /path_not_allowed/);

  // 错误 IP
  const rIp = await httpReq("/v1/models", {
    authorization: `Bearer ${k.secret}`,
    host: "api.cf.example.com",
    "cf-connecting-ip": "198.51.100.9",
  });
  assert.equal(rIp.status, 403);
  assert.match(rIp.body, /ip_not_allowed/);

  // 全部匹配：放行到 /v1/models 分支（上游网关端口 1 会返回 502，说明已通过策略校验）
  const rOk = await httpReq("/v1/models", {
    authorization: `Bearer ${k.secret}`,
    host: "api.cf.example.com",
    "cf-connecting-ip": "203.0.113.5",
  });
  assert.notEqual(rOk.status, 403);
});

test("checkAutostart reports service and magpie autostart warnings and proxy retry", async () => {
  const r = await cfservice.checkAutostart({
    platform: "win32",
    service: { supported: true, installed: true, state: "running", startType: "manual" },
    proxyStatus: { retrying: true, port: 3486, attempt: 2, error: "EADDRINUSE" },
    runCmd: async () => ({ ok: true, stdout: "    Magpie    REG_SZ    C:\\magpie\\magpie.exe tray", stderr: "" }),
  });
  assert.equal(r.serviceAuto, false);
  assert.equal(r.magpieAuto, true);
  assert.equal(r.ok, false);
  assert.ok(r.warnings.some((w) => w.code === "service_not_auto"));
  assert.ok(r.warnings.some((w) => w.code === "proxy_port_retrying"));
  assert.ok(r.warnings.some((w) => w.code === "magpie_login_only"));

  const ok = await cfservice.checkAutostart({
    platform: "linux",
    service: { supported: true, installed: true, state: "running", startType: "auto" },
    proxyStatus: { retrying: false },
    existsFn: (p) => p.includes("magpie.service"),
  });
  assert.equal(ok.serviceAuto, true);
  assert.equal(ok.magpieAuto, true);
  assert.equal(ok.ok, true);
});

test("getNamedTunnelGuide lists CLI steps and marks existing cert/credentials", () => {
  writeFileSync(join(tempHome, ".cloudflared", "cert.pem"), "fake-cert", "utf8");
  writeFileSync(join(tempHome, ".cloudflared", "c546b0e2-0000-0000-0000-000000000000.json"), "{}", "utf8");
  writeFileSync(process.env.PORTAL_HUB_CF_CONFIG, [
    "tunnel: portal-hub",
    `credentials-file: ${join(tempHome, ".cloudflared", "c546b0e2-0000-0000-0000-000000000000.json")}`,
    "ingress:",
    "  - hostname: gw.example.com",
    `    service: http://127.0.0.1:${proxyPort}`,
    "  - service: http_status:404",
  ].join("\n"), "utf8");

  const g = cfservice.getNamedTunnelGuide({ hostname: "gw.example.com", tunnelName: "portal-hub" });
  assert.equal(g.certExists, true);
  assert.ok(g.credentialFiles.length >= 1);
  assert.equal(g.tunnelName, "portal-hub");
  assert.equal(g.hostname, "gw.example.com");
  assert.equal(g.steps.length, 5);
  assert.equal(g.steps[0].done, true);
  assert.equal(g.steps[1].done, true);
  assert.match(g.steps[2].command, /tunnel route dns portal-hub gw\.example\.com/);
  assert.match(g.configTemplate, /service: http:\/\/127\.0\.0\.1:/);
});

test("pinggy helper parses URL, starts with injected spawn and stops cleanly", async () => {
  assert.equal(pinggy.parsePinggyUrl("Forwarding https://kiigj-183-6-91-119.run.pinggy-free.link to 127.0.0.1:3486"), "https://kiigj-183-6-91-119.run.pinggy-free.link");
  assert.equal(pinggy.parsePinggyUrl("no url here"), null);

  const fakeProc = new EventEmitter();
  fakeProc.pid = 4242;
  fakeProc.stdout = new EventEmitter();
  fakeProc.stderr = new EventEmitter();
  fakeProc.kill = () => { fakeProc.killed = true; };

  const spawnFn = () => {
    setTimeout(() => {
      fakeProc.stderr.emit("data", Buffer.from("http://x.a.pinggy.io\nhttps://abc-def.a.free.pinggy.link\n"));
    }, 10);
    return fakeProc;
  };

  const r = await pinggy.startPinggyTunnel({ spawnFn, timeoutMs: 2000, force: true, targetPort: 3486 });
  assert.equal(r.ok, true);
  assert.equal(r.url, "https://abc-def.a.free.pinggy.link");
  assert.equal(r.running, true);
  assert.equal(r.remainingMinutes, 60);

  const stopped = pinggy.stopPinggyTunnel();
  assert.equal(stopped.ok, true);
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.running, false);
  assert.equal(fakeProc.killed, true);
});

test("page snapshot exposes v3.0.0 fields and accepts extended key-policy action", async () => {
  const snap = page.buildPageSnapshot();
  assert.ok(snap.autostart && typeof snap.autostart === "object");
  assert.ok(snap.tunnelCli && Array.isArray(snap.tunnelCli.steps));
  assert.ok(snap.pinggy && typeof snap.pinggy === "object");
  assert.ok(snap.ingress && typeof snap.ingress === "object");


  const check = page.validatePageRequest({
    id: "req_v3_policy_test_001",
    action: "key-policy",
    at: Date.now(),
    keyId: "k1",
    allowedPaths: ["/v1/*"],
    allowedHosts: ["*.example.com"],
    allowedIps: ["203.0.113.0/24"],
  });
  assert.equal(check.ok, true);
  assert.deepEqual(check.payload.allowedPaths, ["/v1/*"]);
  assert.deepEqual(check.payload.allowedHosts, ["*.example.com"]);
  assert.deepEqual(check.payload.allowedIps, ["203.0.113.0/24"]);
});

test("panel inline scripts compile without syntax errors", async () => {
  const { getPanelHtml } = await import("../panel.mjs");
  const html = getPanelHtml();
  const scripts = [...html.matchAll(/<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  assert.ok(scripts.length >= 1);
  for (const s of scripts) {
    if (!s.trim()) continue;
    assert.doesNotThrow(() => new Function(s));
  }
  assert.match(html, /client-edge-block/);
  assert.match(html, /id="ce-scan"/);
  assert.match(html, /id="ce-bench"/);
  // 小米 HyperOS 本地面板重设计：胶囊页签分区与设计令牌
  assert.match(html, /id="panel-tabs"/);
  for (const panel of ["overview", "sync", "activity", "keys", "models", "lan", "monitor", "advanced"]) {
    assert.match(html, new RegExp('data-panel="' + panel + '"'));
  }
  assert.match(html, /data-tab="activity"/);
  assert.match(html, /id="tab-activity-count"/);
  assert.match(html, /id="sync-activity-card"/);
  // 通知与同步历史独立成 tab，不再放在「账号与同步」面板内
  const syncPanelMatch = html.match(/data-panel="sync"[\s\S]*?data-panel="activity"/);
  assert.ok(syncPanelMatch);
  assert.doesNotMatch(syncPanelMatch[0], /id="as-notifications"/);
  assert.doesNotMatch(syncPanelMatch[0], /id="as-history"/);
  assert.match(html, /data-provider-target="cloudflare"/);
  assert.match(html, /--orange: #ff6900/);
  assert.match(html, /--r-xl: 28px/);
  assert.doesNotMatch(html, /id="edge-block"/);
  // 客户端入口优选可视化结果面板 & Hero 展示单一优选调用地址
  assert.match(html, /ce-visual/);
  assert.match(html, /ce-bench-row/);
  assert.match(html, /hosts 片段/);
  assert.match(html, /id="hero-entry-tag"/);
  assert.match(html, /id="hero-endpoint-label"/);
});
