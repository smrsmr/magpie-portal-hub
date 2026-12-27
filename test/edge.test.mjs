// Portal Hub — 边缘 IP 优选（测速 / hosts 托管块 / config.yml 补丁）测试
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const tempHome = mkdtempSync(join(tmpdir(), "portal-hub-edge-test-"));
process.env.USERPROFILE = tempHome;
process.env.HOME = tempHome;
process.env.PORTAL_HUB_NO_TUNNEL = "1";
process.env.PORTAL_HUB_GATEWAY_PORT = "1";
const hostsFile = join(tempHome, "hosts");
const cfConfigFile = join(tempHome, ".cloudflared", "config.yml");
process.env.PORTAL_HUB_HOSTS_FILE = hostsFile;
process.env.PORTAL_HUB_CF_CONFIG = cfConfigFile;
process.env.PORTAL_HUB_EDGE_TEST_FILE = join(tempHome, ".cache", "magpie", "portal-hub-edge-test.json");

mkdirSync(join(tempHome, ".cache", "magpie"), { recursive: true });
mkdirSync(join(tempHome, ".cloudflared"), { recursive: true });

const models = await import("../models.mjs");
const edge = await import("../edge.mjs");

after(() => {
  try { rmSync(tempHome, { recursive: true, force: true }); } catch {}
});

test("normalizeEdgeConfig validates protocol, ipVersion and IP addresses", () => {
  const empty = models.normalizeEdgeConfig(null);
  assert.deepEqual(empty, { enabled: false, protocol: "auto", ipVersion: "auto", region1Ip: "", region2Ip: "" });

  const ok = models.normalizeEdgeConfig({
    protocol: "HTTP2",
    ipVersion: "4",
    region1Ip: "198.41.192.47",
    region2Ip: "198.41.200.113",
  });
  assert.equal(ok.enabled, true);
  assert.equal(ok.protocol, "http2");
  assert.equal(ok.ipVersion, "4");
  assert.equal(ok.region1Ip, "198.41.192.47");
  assert.equal(ok.region2Ip, "198.41.200.113");

  const bad = models.normalizeEdgeConfig({
    protocol: "ftp",
    ipVersion: "9",
    region1Ip: "not-an-ip",
    region2Ip: "198.41.200.1; rm -rf",
  });
  assert.equal(bad.enabled, false);
  assert.equal(bad.protocol, "auto");
  assert.equal(bad.ipVersion, "auto");
  assert.equal(bad.region1Ip, "");
  assert.equal(bad.region2Ip, "");
});

test("expandCidr24 returns 254 host addresses and rejects invalid input", () => {
  const list = edge.expandCidr24("198.41.192.0/24");
  assert.equal(list.length, 254);
  assert.equal(list[0], "198.41.192.1");
  assert.equal(list[253], "198.41.192.254");
  assert.deepEqual(edge.expandCidr24("bad"), []);
});

test("buildHostsBlock and applyHostsBlock manage a replaceable block", () => {
  const block = edge.buildHostsBlock({ region1Ip: "198.41.192.47", region2Ip: "198.41.200.113" });
  assert.match(block, /# >>> portal-hub edge >>>/);
  assert.match(block, /198\.41\.192\.47 region1\.v2\.argotunnel\.com/);
  assert.match(block, /198\.41\.200\.113 region2\.v2\.argotunnel\.com/);
  assert.equal(edge.buildHostsBlock({}), "");

  writeFileSync(hostsFile, "127.0.0.1 localhost\n", "utf8");
  const r1 = edge.applyHostsBlock(hostsFile, { region1Ip: "198.41.192.47", region2Ip: "198.41.200.113" });
  assert.equal(r1.ok, true);
  const text1 = readFileSync(hostsFile, "utf8");
  assert.match(text1, /127\.0\.0\.1 localhost/);
  assert.match(text1, /198\.41\.192\.47 region1\.v2\.argotunnel\.com/);

  // 再次应用会替换旧块，而不是重复追加
  edge.applyHostsBlock(hostsFile, { region1Ip: "198.41.192.99", region2Ip: "" });
  const text2 = readFileSync(hostsFile, "utf8");
  assert.equal((text2.match(/# >>> portal-hub edge >>>/g) || []).length, 1);
  assert.match(text2, /198\.41\.192\.99 region1\.v2\.argotunnel\.com/);
  assert.doesNotMatch(text2, /198\.41\.192\.47/);
  assert.doesNotMatch(text2, /198\.41\.200\.113/);

  // 清除
  edge.applyHostsBlock(hostsFile, {});
  const text3 = readFileSync(hostsFile, "utf8");
  assert.doesNotMatch(text3, /portal-hub edge/);
  assert.match(text3, /127\.0\.0\.1 localhost/);
});

test("patchTunnelConfigText inserts, updates and removes protocol and edge-ip-version", () => {
  const base = [
    "tunnel: portal-hub",
    "credentials-file: C:\\Users\\x\\.cloudflared\\abc.json",
    "ingress:",
    "  - hostname: gw.example.com",
    "    service: http://127.0.0.1:3486",
    "    originRequest:",
    "      protocol: keep-me",
    "  - service: http_status:404",
    "",
  ].join("\n");

  const withEdge = edge.patchTunnelConfigText(base, { protocol: "http2", ipVersion: "4" });
  assert.match(withEdge, /^protocol: http2$/m);
  assert.match(withEdge, /^edge-ip-version: "4"$/m);
  assert.match(withEdge, /^      protocol: keep-me$/m); // 缩进的 originRequest 配置不受影响
  // 顶层键位于 ingress 之前
  assert.ok(withEdge.indexOf("protocol: http2") < withEdge.indexOf("ingress:"));

  const changed = edge.patchTunnelConfigText(withEdge, { protocol: "quic", ipVersion: "6" });
  assert.match(changed, /^protocol: quic$/m);
  assert.match(changed, /^edge-ip-version: "6"$/m);
  assert.equal((changed.match(/^protocol:/gm) || []).length, 1);

  const cleared = edge.patchTunnelConfigText(changed, {});
  assert.doesNotMatch(cleared, /^protocol:/m);
  assert.doesNotMatch(cleared, /^edge-ip-version:/m);
  assert.match(cleared, /^      protocol: keep-me$/m);
});

test("patchUserTunnelConfig updates the user config file", () => {
  const base = "tunnel: portal-hub\ncredentials-file: /tmp/cred.json\ningress:\n  - hostname: gw.example.com\n    service: http://127.0.0.1:3486\n";
  writeFileSync(cfConfigFile, base, "utf8");
  const r = edge.patchUserTunnelConfig({ protocol: "http2", ipVersion: "4" }, cfConfigFile);
  assert.equal(r.ok, true);
  assert.equal(r.changed, true);
  const text = readFileSync(cfConfigFile, "utf8");
  assert.match(text, /^protocol: http2$/m);
  assert.match(text, /^edge-ip-version: "4"$/m);
  assert.match(text, /hostname: gw\.example\.com/);
});

test("resetLegacyEdgePreference restores default edge config, cleans user config.yml and reports hosts cleanup", () => {
  const cfg = models.loadConfig();
  cfg.edgeConfig = { protocol: "http2", ipVersion: "4", region1Ip: "198.41.192.196", region2Ip: "198.41.200.110" };
  models.saveConfig(cfg);
  writeFileSync(cfConfigFile, "tunnel: portal-hub\nprotocol: http2\nedge-ip-version: \"4\"\ningress:\n  - hostname: gw.example.com\n    service: http://127.0.0.1:3486\n", "utf8");
  writeFileSync(hostsFile, "127.0.0.1 localhost\n" + edge.buildHostsBlock({ region1Ip: "198.41.192.196", region2Ip: "198.41.200.110" }) + "\n", "utf8");

  const r = edge.resetLegacyEdgePreference();
  assert.equal(r.reset, true);
  assert.equal(r.userConfigChanged, true);
  assert.equal(r.hostsNeedsCleanup, true);
  assert.deepEqual(models.loadConfig().edgeConfig, {
    enabled: false,
    protocol: "auto",
    ipVersion: "auto",
    region1Ip: "",
    region2Ip: "",
  });
  const cfgText = readFileSync(cfConfigFile, "utf8");
  assert.doesNotMatch(cfgText, /^protocol:/m);
  assert.doesNotMatch(cfgText, /^edge-ip-version:/m);
  assert.match(cfgText, /hostname: gw\.example\.com/);

  const again = edge.resetLegacyEdgePreference();
  assert.equal(again.reset, false);
  assert.equal(again.userConfigChanged, false);
});

test("Edge IP preference card is no longer rendered in the Magpie page or local panel", () => {
  const app = readFileSync(new URL("../page/app.js", import.meta.url), "utf8");
  const panelSrc = readFileSync(new URL("../panel.mjs", import.meta.url), "utf8");
  assert.doesNotThrow(() => new Function(app), "app.js must compile");
  assert.doesNotMatch(app, /边缘 IP 优选/);
  assert.doesNotMatch(app, /buildEdgeCard/);
  assert.doesNotMatch(app, /edge-speedtest/);
  assert.doesNotMatch(app, /edge-config/);
  assert.doesNotMatch(app, /边缘优选：/);
  assert.doesNotMatch(panelSrc, /id="edge-block"/);
  assert.doesNotMatch(panelSrc, /edge-r1/);
  assert.doesNotMatch(panelSrc, /边缘优选/);
});

test("runEdgeSpeedTest sorts results, respects limit and updates state", async () => {
  const fakeProbe = async (ip) => {
    if (ip === "198.41.192.10") return { ip, ok: true, ms: 120 };
    if (ip === "198.41.192.20") return { ip, ok: true, ms: 35 };
    if (ip === "198.41.200.30") return { ip, ok: true, ms: 80 };
    return { ip, ok: false, ms: null };
  };
  const r = await edge.runEdgeSpeedTest({ probe: fakeProbe, limit: 2, concurrency: 64 });
  assert.equal(r.ok, true);
  assert.equal(r.total, 508);
  assert.equal(r.tested, 508);
  assert.equal(r.results.length, 2);
  assert.equal(r.results[0].ip, "198.41.192.20");
  assert.equal(r.results[0].ms, 35);
  assert.equal(r.results[1].ip, "198.41.200.30");

  const state = edge.getEdgeTestState();
  assert.equal(state.running, false);
  assert.equal(state.results.length, 2);
  assert.equal(state.total, 508);
});
