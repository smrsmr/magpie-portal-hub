// Portal Hub — 进阶能力测试：IP/CIDR 白名单、CORS、LAN 反代、永久域名体检与跨平台服务状态
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer as createNetServer } from "node:net";

const tempHome = mkdtempSync(join(tmpdir(), "portal-hub-advanced-test-"));
const probe = createNetServer();
await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
const lanPort = probe.address().port;
await new Promise((resolve) => probe.close(resolve));

process.env.USERPROFILE = tempHome;
process.env.HOME = tempHome;
process.env.PORTAL_HUB_NO_TUNNEL = "1";
process.env.PORTAL_HUB_NO_OPEN = "1";
process.env.PORTAL_HUB_PROXY_PORT = "34860";
process.env.PORTAL_HUB_LAN_PROXY_PORT = String(lanPort);
process.env.PORTAL_HUB_GATEWAY_PORT = "1";
process.env.PORTAL_HUB_CF_CONFIG = join(tempHome, ".cloudflared", "config.yml");
process.env.PORTAL_HUB_CF_SERVICE = "portal-hub-test-nonexistent-service";

mkdirSync(join(tempHome, ".cache", "magpie"), { recursive: true });
mkdirSync(join(tempHome, ".cloudflared"), { recursive: true });
mkdirSync(join(tempHome, ".config", "magpie"), { recursive: true });
writeFileSync(join(tempHome, ".config", "magpie", "settings.json"), JSON.stringify({ lan: true }), "utf8");

const proxy = await import("../proxy.mjs");
const control = await import("../control.mjs");
const lan = await import("../lan.mjs");
const cfservice = await import("../cfservice.mjs");

after(async () => {
  try { proxy.stopLanProxy(); } catch {}
  try { rmSync(tempHome, { recursive: true, force: true }); } catch {}
});

test("isIpAllowed supports IPv4/IPv6 CIDR, loopback exemption and mapped addresses", () => {
  assert.equal(proxy.isIpAllowed("198.51.100.1", []), true);
  assert.equal(proxy.isIpAllowed("127.0.0.1", ["203.0.113.0/24"]), true);
  assert.equal(proxy.isIpAllowed("::ffff:127.0.0.1", ["203.0.113.0/24"]), true);
  assert.equal(proxy.isIpAllowed("203.0.113.5", ["203.0.113.0/24"]), true);
  assert.equal(proxy.isIpAllowed("::ffff:203.0.113.5", ["203.0.113.0/24"]), true);
  assert.equal(proxy.isIpAllowed("198.51.100.1", ["203.0.113.0/24"]), false);
  assert.equal(proxy.isIpAllowed("2001:db8::1", ["2001:db8::/32"]), true);
  assert.equal(proxy.isIpAllowed("2001:db9::1", ["2001:db8::/32"]), false);
});

test("getClientIp prefers Cloudflare header, then X-Forwarded-For, then socket", () => {
  assert.equal(proxy.getClientIp({ headers: { "cf-connecting-ip": "198.51.100.1, 10.0.0.1", "x-forwarded-for": "1.2.3.4" }, socket: { remoteAddress: "127.0.0.1" } }), "198.51.100.1");
  assert.equal(proxy.getClientIp({ headers: { "x-forwarded-for": "1.2.3.4, 5.6.7.8" }, socket: { remoteAddress: "127.0.0.1" } }), "1.2.3.4");
  assert.equal(proxy.getClientIp({ headers: {}, socket: { remoteAddress: "127.0.0.1" } }), "127.0.0.1");
});

test("LAN proxy starts and stops on configured port", async () => {
  const r = proxy.startLanProxy();
  assert.equal(r.ok, true);
  assert.equal(r.port, lanPort);
  const deadline = Date.now() + 2000;
  while (!proxy.getLanProxyStatus().running && Date.now() < deadline) {
    await new Promise((res) => setTimeout(res, 20));
  }
  assert.equal(proxy.getLanProxyStatus().running, true);
  proxy.stopLanProxy();
  assert.equal(proxy.getLanProxyStatus().running, false);
});

test("checkDomainConfig validates config.yml fields and ingress port", async () => {
  const credFile = join(tempHome, ".cloudflared", "cred.json");
  writeFileSync(credFile, "{}", "utf8");
  const cfgFile = process.env.PORTAL_HUB_CF_CONFIG;
  const good = [
    "tunnel: portal-hub",
    `credentials-file: ${credFile}`,
    "ingress:",
    "  - hostname: example.com",
    "    service: http://127.0.0.1:34860",
    "  - service: http_status:404",
  ].join("\n");
  writeFileSync(cfgFile, good, "utf8");
  writeFileSync(join(tempHome, ".cache", "magpie", "portal-hub-config.json"), JSON.stringify({
    permanentDomain: "https://example.com",
    tunnelMode: "auto",
  }), "utf8");

  const ok = await control.checkDomainConfig();
  assert.equal(ok.ok, true, JSON.stringify(ok.issues));
  assert.deepEqual(ok.issues, []);
  assert.equal(ok.config.hostname, "example.com");
  assert.equal(ok.config.service, "http://127.0.0.1:34860");

  const bad = good.replace("34860", "9999");
  writeFileSync(cfgFile, bad, "utf8");
  const fail = await control.checkDomainConfig();
  assert.equal(fail.ok, false);
  assert.ok(fail.issues.some((x) => x.includes("反代端口 34860")), JSON.stringify(fail.issues));
});

test("lan status exposes proxy entry fields and service supports platform detection", () => {
  const st = lan.getLanStatus();
  assert.equal(typeof st.lanProxyEnabled, "boolean");
  assert.equal(st.lanProxyPort, lanPort);
  assert.match(st.lanProxyUrl, /\/v1$/);
  assert.equal(cfservice.serviceStatus().supported, true);
});
