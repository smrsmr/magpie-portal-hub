// Portal Hub — v2.2.0 多入口 Ingress 管理与网络诊断测试
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const tempHome = mkdtempSync(join(tmpdir(), "portal-hub-ingress-test-"));
process.env.USERPROFILE = tempHome;
process.env.HOME = tempHome;
process.env.PORTAL_HUB_NO_TUNNEL = "1";
process.env.PORTAL_HUB_NO_OPEN = "1";
process.env.PORTAL_HUB_PROXY_PORT = "34861";
process.env.PORTAL_HUB_GATEWAY_PORT = "34250";
process.env.PORTAL_HUB_CF_CONFIG = join(tempHome, ".cloudflared", "config.yml");
process.env.PORTAL_HUB_CF_SERVICE = "portal-hub-test-nonexistent-service";

mkdirSync(join(tempHome, ".cache", "magpie"), { recursive: true });
mkdirSync(join(tempHome, ".cloudflared"), { recursive: true });

const ingress = await import("../ingress.mjs");
const diagnose = await import("../diagnose.mjs");
const control = await import("../control.mjs");
const models = await import("../models.mjs");

after(() => {
  try { rmSync(tempHome, { recursive: true, force: true }); } catch {}
});

test("parseTunnelConfigFull parses multiple ingress hostnames, wildcard and fallback 404", () => {
  const yml = [
    "tunnel: portal-hub",
    "credentials-file: C:\\Users\\x\\.cloudflared\\abc.json",
    "protocol: http2",
    "edge-ip-version: \"4\"",
    "ingress:",
    "  - hostname: gw.example.com",
    "    service: http://127.0.0.1:3486",
    "  - hostname: api.cf.example.com",
    "    service: http://127.0.0.1:3486",
    "  - hostname: app.example.com",
    "    service: http://127.0.0.1:8080",
    "  - hostname: \"*.tools.example.com\"",
    "    service: http://127.0.0.1:3486",
    "  - service: http_status:404",
    "",
  ].join("\n");
  const parsed = ingress.parseTunnelConfigFull(yml);
  assert.equal(parsed.tunnel, "portal-hub");
  assert.equal(parsed.protocol, "http2");
  assert.equal(parsed.edgeIpVersion, "4");
  assert.equal(parsed.hostname, "gw.example.com");
  assert.equal(parsed.service, "http://127.0.0.1:3486");
  assert.equal(parsed.ingress.length, 5);
  assert.deepEqual(parsed.hostnames, ["gw.example.com", "api.cf.example.com", "app.example.com", "*.tools.example.com"]);
  assert.equal(parsed.ingress[4].service, "http_status:404");
});

test("buildEffectiveIngressRules keeps primary domain -> proxy, merges extra rules and appends 404 fallback", () => {
  const rules = ingress.buildEffectiveIngressRules({
    permanentDomain: "https://gw.example.com/",
    extraRules: [
      { hostname: "api.cf.example.com", service: "http://127.0.0.1:3486" },
      { hostname: "app.example.com", service: "http://127.0.0.1:8080" },
      { hostname: "gw.example.com", service: "http://127.0.0.1:3425" }, // 不应覆盖主域名
      { hostname: "bad host", service: "http://127.0.0.1:3486" }, // 非法主机名忽略
    ],
    proxyPort: 3486,
  });
  assert.equal(rules[0].hostname, "gw.example.com");
  assert.equal(rules[0].service, "http://127.0.0.1:3486");
  assert.equal(rules[1].hostname, "api.cf.example.com");
  assert.equal(rules[2].hostname, "app.example.com");
  assert.equal(rules[2].service, "http://127.0.0.1:8080");
  assert.equal(rules[rules.length - 1].service, "http_status:404");
});

test("patchTunnelIngressText preserves top-level keys and replaces ingress cleanly", () => {
  const base = [
    "tunnel: portal-hub",
    "credentials-file: /tmp/cred.json",
    "protocol: http2",
    "ingress:",
    "  - hostname: old.example.com",
    "    service: http://127.0.0.1:3486",
    "",
  ].join("\n");
  const next = ingress.patchTunnelIngressText(base, [
    { hostname: "gw.example.com", service: "http://127.0.0.1:3486" },
    { hostname: "api.cf.example.com", service: "http://127.0.0.1:3486" },
  ]);
  assert.match(next, /^tunnel: portal-hub$/m);
  assert.match(next, /^protocol: http2$/m);
  assert.doesNotMatch(next, /old\.example\.com/);
  assert.match(next, /hostname: gw\.example\.com/);
  assert.match(next, /hostname: api\.cf\.example\.com/);
  assert.match(next, /service: http_status:404/);
});

test("checkIngressSecurity flags direct gateway exposure and missing fallback", () => {
  const bad = ingress.checkIngressSecurity({
    ingress: [
      { hostname: "gw.example.com", service: "http://127.0.0.1:3425" },
    ],
    proxyPort: 3486,
    gatewayPort: 3425,
    permanentDomain: "https://gw.example.com",
    keys: [],
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.warnings.some((w) => w.code === "ingress_points_to_gateway"));
  assert.ok(bad.warnings.some((w) => w.code === "ingress_missing_fallback"));
  assert.ok(bad.warnings.some((w) => w.code === "permanent_domain_without_key"));
});

test("checkDomainConfig checks multi-ingress rules and DNS checks with injectable lookup", async () => {
  const credFile = join(tempHome, ".cloudflared", "cred.json");
  writeFileSync(credFile, "{}", "utf8");
  const cfgFile = process.env.PORTAL_HUB_CF_CONFIG;
  const good = [
    "tunnel: portal-hub",
    `credentials-file: ${credFile}`,
    "ingress:",
    "  - hostname: gw.example.com",
    "    service: http://127.0.0.1:34861",
    "  - hostname: api.cf.example.com",
    "    service: http://127.0.0.1:34861",
    "  - service: http_status:404",
  ].join("\n");
  writeFileSync(cfgFile, good, "utf8");
  writeFileSync(join(tempHome, ".cache", "magpie", "portal-hub-config.json"), JSON.stringify({
    permanentDomain: "https://gw.example.com",
    tunnelMode: "auto",
  }), "utf8");

  const fakeLookup = async (host) => [{ address: host.startsWith("api") ? "203.0.113.10" : "104.21.64.208" }];
  const ok = await control.checkDomainConfig({ lookup: fakeLookup });
  assert.equal(ok.ok, true, JSON.stringify(ok.issues));
  assert.equal(ok.ingressChecks.length, 2);
  assert.equal(ok.ingressChecks[1].hostname, "api.cf.example.com");
  assert.equal(ok.ingressChecks[1].dns.addresses[0], "203.0.113.10");
});

test("diagnoseProxyEnv detects missing NO_PROXY coverage and generates Clash rules", () => {
  const diag = diagnose.diagnoseProxyEnv(
    { HTTP_PROXY: "http://127.0.0.1:7890", NO_PROXY: "localhost,127.0.0.1,192.168.*" },
    [{ host: "198.51.100.23", label: "VPN" }, { host: "gw.example.com", label: "域名" }]
  );
  assert.equal(diag.enabled, true);
  assert.ok(diag.uncovered.some((x) => x.host === "198.51.100.23"));
  assert.ok(diag.uncovered.some((x) => x.host === "gw.example.com"));
  assert.match(diag.suggestedNoProxy, /198\.41\.192\.\*/);
  assert.match(diag.clashRules, /PROCESS-NAME,cloudflared\.exe,DIRECT/);
  assert.match(diag.clashRules, /IP-CIDR,198\.41\.192\.0\/24,DIRECT,no-resolve/);
});

test("classifyError distinguishes Portal Hub 401, Magpie Gateway 401, CF 530/522/1000 and timeouts", () => {
  const ph = diagnose.classifyError({ status: 401, body: JSON.stringify({ error: { type: "invalid_api_key", message: "无效或缺失的 Portal Hub 密钥" } }) });
  assert.equal(ph.source, "portal-hub");
  assert.equal(ph.code, "portal_hub_invalid_key");

  const gw = diagnose.classifyError({ status: 401, body: "no API key was sent: send a magpie gateway key" });
  assert.equal(gw.source, "magpie-gateway");
  assert.equal(gw.code, "gateway_missing_key");

  const cf530 = diagnose.classifyError({ status: 530, body: "Error 1033" });
  assert.equal(cf530.layer, "tunnel");
  assert.equal(cf530.code, "cf_tunnel_disconnected");

  const cf522 = diagnose.classifyError({ status: 522 });
  assert.equal(cf522.layer, "origin");
  assert.equal(cf522.code, "cf_origin_timeout");

  const cf1000 = diagnose.classifyError({ status: 1000 });
  assert.equal(cf1000.layer, "dns");

  const timeout = diagnose.classifyError({ error: "context deadline exceeded" });
  assert.equal(timeout.code, "timeout");
});

test("models.loadConfig normalizes ingressRules", () => {
  const cfg = models.loadConfig();
  assert.deepEqual(cfg.ingressRules, []);
});
