// Portal Hub — v2.3.0 客户端入口优选 IP 扫描、漂移巡检与多入口对比测速测试
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const tempHome = mkdtempSync(join(tmpdir(), "portal-hub-client-edge-test-"));
process.env.USERPROFILE = tempHome;
process.env.HOME = tempHome;
process.env.PORTAL_HUB_NO_TUNNEL = "1";
process.env.PORTAL_HUB_GATEWAY_PORT = "1";
process.env.PORTAL_HUB_CLIENT_EDGE_FILE = join(tempHome, ".cache", "magpie", "portal-hub-client-edge-test.json");

mkdirSync(join(tempHome, ".cache", "magpie"), { recursive: true });

const clientEdge = await import("../client-edge.mjs");
const models = await import("../models.mjs");

after(() => {
  try { rmSync(tempHome, { recursive: true, force: true }); } catch {}
});

test("expandCidrPrefixes and sampleCandidateIps generate bounded Cloudflare candidates", () => {
  const prefixes = clientEdge.expandCidrPrefixes("104.16.0.0/13", 16);
  assert.equal(prefixes.length, 16);
  assert.equal(prefixes[0], "104.16.0.0/24");
  assert.equal(prefixes[1], "104.16.1.0/24");

  const ips = clientEdge.sampleCandidateIps(["104.16.0.0/22", "172.64.0.0/22"], { samplePer24: 1 });
  assert.ok(ips.length >= 4 && ips.length <= 32);
  assert.ok(ips.every((ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip)));
});

test("buildClientHostsSnippet and buildDnsARecords export top preferred IPs", () => {
  const snippet = clientEdge.buildClientHostsSnippet("api.cf.example.com", ["203.0.113.10", "203.0.113.11"]);
  assert.match(snippet, /# >>> portal-hub client-edge api\.cf\.example\.com >>>/);
  assert.match(snippet, /203\.0\.113\.10 api\.cf\.example\.com/);
  assert.match(snippet, /# <<< portal-hub client-edge api\.cf\.example\.com <<</);

  const dns = clientEdge.buildDnsARecords("api.cf.example.com", ["203.0.113.10"]);
  assert.deepEqual(dns, [{ type: "A", name: "api.cf.example.com", value: "203.0.113.10", ttl: 300 }]);
});

test("runClientEdgeScan sorts results, computes percentiles and persists state", async () => {
  const fakeProbe = async (ip) => {
    if (ip === "104.16.0.1") return { ip, ok: true, status: 401, ms: 480, tcpMs: 160, tlsMs: 320, ttfbMs: 470 };
    if (ip === "104.16.0.2") return { ip, ok: true, status: 200, ms: 220, tcpMs: 80, tlsMs: 150, ttfbMs: 210 };
    if (ip === "104.16.0.3") return { ip, ok: true, status: 401, ms: 600, tcpMs: 200, tlsMs: 400, ttfbMs: 580 };
    return { ip, ok: false, ms: null };
  };
  const r = await clientEdge.runClientEdgeScan({
    host: "api.cf.example.com",
    ips: ["104.16.0.1", "104.16.0.2", "104.16.0.3", "104.16.0.4"],
    probe: fakeProbe,
    limit: 2,
  });
  assert.equal(r.ok, true);
  assert.equal(r.tested, 4);
  assert.equal(r.total, 4);
  assert.equal(r.availableCount, 3);
  assert.equal(r.results.length, 2);
  assert.equal(r.results[0].ip, "104.16.0.2");
  assert.equal(r.results[0].ms, 220);
  assert.equal(r.results[1].ip, "104.16.0.1");
  assert.match(r.hostsSnippet, /104\.16\.0\.2 api\.cf\.example\.com/);
  assert.equal(r.dnsARecords.length, 2);

  const state = clientEdge.getClientEdgeState();
  assert.equal(state.host, "api.cf.example.com");
  assert.equal(state.running, false);
  assert.equal(state.results.length, 2);
});

test("savePreferredIpsConfig and checkPreferredIps detect slow or down IPs", async () => {
  const saved = clientEdge.savePreferredIpsConfig({
    host: "api.cf.example.com",
    ips: ["203.0.113.10", "203.0.113.11"],
    baselineMs: 500,
  });
  assert.equal(saved.host, "api.cf.example.com");
  assert.equal(saved.ips.length, 2);
  assert.equal(models.loadConfig().preferredIps.ips.length, 2);

  const okCheck = await clientEdge.checkPreferredIps({
    probe: async (ip) => ({ ip, ok: true, status: 401, ms: ip === "203.0.113.10" ? 450 : 520 }),
  });
  assert.equal(okCheck.ok, true);
  assert.equal(okCheck.alerts.length, 0);
  assert.equal(okCheck.okCount, 2);

  const driftCheck = await clientEdge.checkPreferredIps({
    probe: async (ip) => (ip === "203.0.113.10" ? { ip, ok: false, error: "timeout" } : { ip, ok: true, status: 401, ms: 2200 }),
  });
  assert.equal(driftCheck.ok, false);
  assert.ok(driftCheck.alerts.some((a) => a.code === "preferred_ip_down"));
  assert.ok(driftCheck.alerts.some((a) => a.code === "preferred_ip_slow"));
  assert.equal(models.loadConfig().preferredIps.alerts.length, 2);
});

test("benchmarkEntries computes avg/median/min and relative speedup percentage", async () => {
  const fakeProbe = async (url) => {
    if (url.includes("gw.example.com")) return { ok: true, status: 200, totalMs: 1600 };
    if (url.includes("api.cf.example.com")) return { ok: true, status: 200, totalMs: 1000 };
    return { ok: false, status: 0, totalMs: null, error: "timeout" };
  };
  const r = await clientEdge.benchmarkEntries([
    { id: "primary", label: "主域名", url: "https://gw.example.com" },
    { id: "preferred", label: "优选入口", url: "https://api.cf.example.com", pinIp: "203.0.113.10" },
    { id: "broken", label: "故障入口", url: "https://down.example.com" },
  ], { rounds: 2, probe: fakeProbe });

  assert.equal(r.ok, true);
  assert.equal(r.fastestId, "preferred");
  assert.equal(r.baselineId, "primary");
  const preferred = r.entries.find((e) => e.id === "preferred");
  assert.equal(preferred.avgMs, 1000);
  assert.equal(preferred.vsBaselinePct, 37.5);
  assert.equal(r.entries.find((e) => e.id === "broken").ok, false);
  assert.equal(clientEdge.getLastBenchmark().fastestId, "preferred");
});
