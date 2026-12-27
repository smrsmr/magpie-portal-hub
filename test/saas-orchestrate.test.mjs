// Portal Hub — v2.4.0 Cloudflare for SaaS + ClouDNS 两阶段编排与拓扑文档测试
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const tempHome = mkdtempSync(join(tmpdir(), "portal-hub-saas-test-"));
process.env.USERPROFILE = tempHome;
process.env.HOME = tempHome;
process.env.PORTAL_HUB_NO_TUNNEL = "1";
process.env.PORTAL_HUB_GATEWAY_PORT = "1";
process.env.PORTAL_HUB_SAAS_SECRETS = join(tempHome, ".cache", "magpie", "portal-hub-saas-secrets.json");

mkdirSync(join(tempHome, ".cache", "magpie"), { recursive: true });

const saas = await import("../saas.mjs");
const models = await import("../models.mjs");

after(() => {
  try { rmSync(tempHome, { recursive: true, force: true }); } catch {}
});

test("validateFallbackOrigin rejects 100:: worker placeholder and accepts tunnel domain", () => {
  const bad = saas.validateFallbackOrigin("100::");
  assert.equal(bad.ok, false);
  assert.match(bad.error, /100::/);
  const bad2 = saas.validateFallbackOrigin("https://100::");
  assert.equal(bad2.ok, false);

  const good = saas.validateFallbackOrigin("https://gw.example.com/");
  assert.equal(good.ok, true);
  assert.equal(good.hostname, "gw.example.com");
});

test("suggestNonRootHostname adjusts root ClouDNS zone to api.<zone>", () => {
  const root = saas.suggestNonRootHostname("cf.example.com", "cf.example.com");
  assert.equal(root.adjusted, true);
  assert.equal(root.hostname, "api.cf.example.com");

  const sub = saas.suggestNonRootHostname("api.cf.example.com", "cf.example.com");
  assert.equal(sub.adjusted, false);
  assert.equal(sub.hostname, "api.cf.example.com");
});

test("buildDelegationInstructions builds NS delegation table", () => {
  const d = saas.buildDelegationInstructions("cf.example.com", ["ns71.cloudns.net", "ns72.cloudns.com"]);
  assert.equal(d.zone, "cf.example.com");
  assert.equal(d.parentHint, "example.com");
  assert.equal(d.records.length, 2);
  assert.deepEqual(d.records[0], { host: "cf", type: "NS", value: "ns71.cloudns.net" });
});

test("orchestrateSaasSetup runs two-phase CNAME verification then switches to preferred A records", async () => {
  const cfCalls = [];
  const cdCalls = [];
  let hostState = {
    id: "ch-123",
    hostname: "api.cf.example.com",
    status: "pending",
    ssl: {
      status: "pending",
      validation_records: [{ txt_name: "_acme-challenge.api.cf.example.com", txt_value: "acme-token-1" }],
    },
    ownership_verification: { name: "_cf-custom-hostname.api.cf.example.com", value: "own-token-1" },
  };

  const cfApi = {
    verifyToken: async () => ({ ok: true, result: { status: "active" } }),
    listZones: async () => ({ ok: true, result: [{ id: "zone-1", name: "example.com" }] }),
    setFallbackOrigin: async (zoneId, origin) => { cfCalls.push(["setFallbackOrigin", zoneId, origin]); return { ok: true }; },
    listCustomHostnames: async () => ({ ok: true, result: [] }),
    createCustomHostname: async (zoneId, hostname) => { cfCalls.push(["createCustomHostname", zoneId, hostname]); return { ok: true, result: hostState }; },
    getCustomHostname: async () => {
      hostState = { ...hostState, status: "active", ssl: { ...hostState.ssl, status: "active" } };
      return { ok: true, result: hostState };
    },
  };

  const cdRecords = [];
  let nextId = 1;
  const clouddnsApi = {
    listRecords: async () => ({ ok: true, result: Object.fromEntries(cdRecords.map((r) => [r.id, r])) }),
    addRecord: async (zone, rec) => {
      const item = { id: String(nextId++), host: rec.host, type: rec.type, value: rec.value };
      cdRecords.push(item);
      cdCalls.push(["add", zone, rec]);
      return { ok: true, result: item };
    },
    deleteRecord: async (zone, id) => {
      const idx = cdRecords.findIndex((r) => r.id === id);
      if (idx >= 0) cdRecords.splice(idx, 1);
      cdCalls.push(["del", zone, id]);
      return { ok: true };
    },
    getZoneNs: async () => ({ ok: true, result: { 1: { value: "ns71.cloudns.net" }, 2: { value: "ns72.cloudns.com" } } }),
  };

  const r = await saas.orchestrateSaasSetup({
    cfZone: "example.com",
    fallbackOrigin: "gw.example.com",
    customHostname: "cf.example.com", // root zone -> auto adjust to api.cf.example.com
    clouddnsZone: "cf.example.com",
    preferredIps: ["203.0.113.10", "203.0.113.11"],
  }, {
    cfApi,
    clouddnsApi,
    pollAttempts: 2,
    pollIntervalMs: 0,
    sleep: async () => {},
  });

  assert.equal(r.ok, true);
  assert.equal(r.status, "completed");
  assert.equal(r.customHostname, "api.cf.example.com");
  assert.equal(r.plan.hostnameAdjusted, true);
  assert.ok(cfCalls.some((c) => c[0] === "setFallbackOrigin" && c[2] === "gw.example.com"));
  // 验证写入过临时 CNAME 和 TXT，最终 A 记录为优选 IP 且 CNAME 已被删除
  assert.ok(cdCalls.some((c) => c[0] === "add" && c[2].type === "CNAME" && c[2].value === "gw.example.com"));
  assert.ok(cdCalls.some((c) => c[0] === "add" && c[2].type === "TXT"));
  const finalA = cdRecords.filter((rec) => rec.type === "A").map((rec) => rec.value).sort();
  assert.deepEqual(finalA, ["203.0.113.10", "203.0.113.11"]);
  assert.equal(cdRecords.filter((rec) => rec.type === "CNAME").length, 0);
  assert.equal(r.ingressRule.hostname, "api.cf.example.com");
  assert.equal(r.delegation.records[0].value, "ns71.cloudns.net");
});

test("orchestrateSaasSetup surfaces CF SaaS not-enabled guidance and stops cleanly", async () => {
  const cfApi = {
    verifyToken: async () => ({ ok: true }),
    listZones: async () => ({ ok: true, result: [{ id: "zone-1" }] }),
    setFallbackOrigin: async () => ({
      ok: false,
      error: "当前 Cloudflare zone 尚未启用 Cloudflare for SaaS（自定义主机名）。",
      advice: "请到 Cloudflare Dashboard 开启 Cloudflare for SaaS",
    }),
  };
  const r = await saas.orchestrateSaasSetup({
    cfZone: "example.com",
    fallbackOrigin: "gw.example.com",
    customHostname: "api.cf.example.com",
  }, { cfApi });
  assert.equal(r.ok, false);
  assert.equal(r.status, "fallback_origin_failed");
  assert.match(r.advice, /Cloudflare for SaaS/);
});

test("saveSaasSecrets keeps secrets out of config and overview", () => {
  saas.saveSaasConfigPatch(
    { cfZone: "example.com", fallbackOrigin: "gw.example.com", customHostname: "api.cf.example.com", clouddnsZone: "cf.example.com" },
    { cfToken: "cf-secret-token", clouddnsSubAuthId: "12345", clouddnsSubAuthPassword: "cd-secret" }
  );
  const ov = saas.getSaasConfigOverview();
  assert.equal(ov.secretsConfigured.cfToken, true);
  assert.equal(ov.secretsConfigured.clouddns, true);
  const ovText = JSON.stringify(ov);
  assert.doesNotMatch(ovText, /cf-secret-token|cd-secret/);
  const cfgText = readFileSync(join(tempHome, ".cache", "magpie", "portal-hub-config.json"), "utf8");
  assert.doesNotMatch(cfgText, /cf-secret-token|cd-secret/);
  assert.equal(models.loadConfig().saasConfig.cfZone, "example.com");
});

test("generateTopologyDoc produces HTML and Markdown with current chain", () => {
  const html = saas.generateTopologyDoc({ format: "html" });
  assert.equal(html.format, "html");
  assert.match(html.content, /<!doctype html>/i);
  assert.match(html.content, /api\.cf\.example\.com/);
  assert.match(html.content, /gw\.example\.com/);

  const md = saas.generateTopologyDoc({ format: "md" });
  assert.equal(md.format, "md");
  assert.match(md.content, /^# Portal Hub 国内优选地址接入拓扑文档/m);
  assert.match(md.content, /530 \/ Error 1033/);
});
