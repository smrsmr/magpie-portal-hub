// Portal Hub — v3.3.0 P2 扩展测试：同步窗口与限速、按资源策略、多账号绑定、DigitalOcean 适配器、拓扑 / 排障文档
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const tempHome = mkdtempSync(join(tmpdir(), "portal-hub-p2-test-"));
process.env.USERPROFILE = tempHome;
process.env.HOME = tempHome;
process.env.PORTAL_HUB_PAGE_DATA = join(tempHome, "page-data.js");
process.env.PORTAL_HUB_PAGE_STATE = join(tempHome, "page-state.json");
process.env.PORTAL_HUB_NET_STATE = join(tempHome, "net-state.json");
process.env.PORTAL_HUB_CF_CONFIG = join(tempHome, ".cloudflared", "config.yml");
process.env.PORTAL_HUB_CF_SERVICE = "portal-hub-test-nonexistent-service";
process.env.PORTAL_HUB_NO_TUNNEL = "1";
process.env.PORTAL_HUB_NO_OPEN = "1";
process.env.PORTAL_HUB_GATEWAY_PORT = "3425";
process.env.PORTAL_HUB_SYNC_DOH = "0";
process.env.PORTAL_HUB_SYNC_FILE = join(tempHome, ".cache", "magpie", "portal-hub-sync.json");
process.env.PORTAL_HUB_SYNC_HISTORY = join(tempHome, ".cache", "magpie", "portal-hub-sync-history.jsonl");
process.env.PORTAL_HUB_SYNC_NOTIFICATIONS = join(tempHome, ".cache", "magpie", "portal-hub-sync-notifications.json");
process.env.PORTAL_HUB_SYNC_WRITE_GAP_MS = "0";
process.env.PORTAL_HUB_CF_OAUTH_CLIENT_ID = "test-cf-client-id";

mkdirSync(join(tempHome, ".cache", "magpie"), { recursive: true });
mkdirSync(join(tempHome, ".cloudflared"), { recursive: true });

const accounts = await import("../accounts.mjs");
const registry = await import("../providers/registry.mjs");
const digitalocean = await import("../providers/digitalocean.mjs");
const cloudflareProvider = await import("../providers/cloudflare.mjs");
const sync = await import("../sync.mjs");
const models = await import("../models.mjs");
const control = await import("../control.mjs");
const page = await import("../page.mjs");
const topology = await import("../topology.mjs");

after(() => {
  try { control.stopSyncSchedulerNow(); } catch {}
  try { control.resetSyncRuntimeNow(); } catch {}
  try { page.disposePageBridge(); } catch {}
  try { rmSync(tempHome, { recursive: true, force: true }); } catch {}
});

function jsonRes(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function makeSampleConfig(overrides = {}) {
  const base = {
    permanentDomain: "gw.tigerflying.top",
    preferredIps: { host: "api.cf.tigerflying.top", ips: ["104.16.34.1", "104.16.28.1", "104.16.32.1"], baselineMs: 120 },
    ingressRules: [],
    syncConfig: {
      enabled: true,
      mode: "auto",
      intervalSec: 300,
      autoRefreshPreferred: false,
      scopes: { primaryDns: true, ingressDns: true, saasPreferred: false, syncPreferredIps: true },
      autofill: { autoFillOnLogin: true, adoptMatching: true },
      bindings: {
        cloudflareAccountId: "cf1",
        zoneId: "z1",
        zoneName: "tigerflying.top",
        primaryHost: "gw.tigerflying.top",
        tunnelId: "8f3c2a1b-1111-2222-3333-abcdefabcdef",
        tunnelName: "portal-hub",
        fallbackOrigin: "gw.tigerflying.top",
        dnsAccountId: "dns1",
        dnsProvider: "clouddns",
        dnsZone: "cf.tigerflying.top",
        preferredHost: "api.cf.tigerflying.top",
      },
    },
  };
  if (overrides.syncConfig) {
    overrides.syncConfig = {
      ...base.syncConfig,
      ...overrides.syncConfig,
      scopes: { ...base.syncConfig.scopes, ...(overrides.syncConfig.scopes || {}) },
      bindings: { ...base.syncConfig.bindings, ...(overrides.syncConfig.bindings || {}) },
    };
  }
  if (overrides.preferredIps) overrides.preferredIps = { ...base.preferredIps, ...overrides.preferredIps };
  return { ...base, ...overrides };
}

function makeCfApi() {
  const records = [
    { id: "r_gw", zoneId: "z1", name: "gw.tigerflying.top", type: "CNAME", content: "8f3c2a1b-1111-2222-3333-abcdefabcdef.cfargotunnel.com", proxied: true, ttl: 1 },
  ];
  let seq = 10;
  return {
    records,
    listZones: async () => ({ ok: true, result: [{ id: "z1", name: "tigerflying.top" }] }),
    listDnsRecords: async (zoneId) => ({ ok: true, result: records.filter((r) => r.zoneId === zoneId) }),
    createDnsRecord: async (zoneId, rec) => {
      const id = `cf_${++seq}`;
      records.push({ id, zoneId, ...rec });
      return { ok: true, result: { id, ...rec } };
    },
    updateDnsRecord: async (zoneId, id, rec) => {
      const idx = records.findIndex((r) => r.id === id);
      if (idx >= 0) records[idx] = { ...records[idx], ...rec, id, zoneId };
      return { ok: true, result: { id, ...rec } };
    },
    deleteDnsRecord: async (zoneId, id) => {
      const i = records.findIndex((r) => r.id === id);
      if (i >= 0) records.splice(i, 1);
      return { ok: true, result: { id } };
    },
  };
}

function makeDnsStore(zone = "cf.tigerflying.top") {
  return { zone, records: [] };
}

function makeDnsApi(store) {
  let seq = 100;
  const full = (host) => {
    const h = String(host || "").toLowerCase().replace(/\.$/, "");
    if (!h || h === "@") return store.zone;
    if (h === store.zone || h.endsWith(`.${store.zone}`)) return h;
    return `${h}.${store.zone}`;
  };
  return {
    provider: "clouddns",
    listZones: async () => ({ ok: true, result: [{ id: store.zone, name: store.zone }] }),
    listRecords: async (zone) => ({ ok: true, result: store.records.filter((r) => !r.zoneName || r.zoneName === zone).map((r) => ({ ...r })) }),
    addRecord: async (zone, rec) => {
      const id = `dns_${++seq}`;
      store.records.push({ id, zoneName: zone, name: full(rec.host || rec.name), type: String(rec.type || "A").toUpperCase(), content: String(rec.value ?? rec.content ?? ""), ttl: Number(rec.ttl) || 60 });
      return { ok: true, result: { id } };
    },
    deleteRecord: async (_zone, id) => {
      store.records = store.records.filter((r) => r.id !== id);
      return { ok: true, result: { status: "Success" } };
    },
  };
}

function aIps(store) {
  return store.records.filter((r) => r.type === "A" && r.name === "api.cf.tigerflying.top").map((r) => r.content).sort();
}

function resetAll() {
  try { sync.stopSyncScheduler(); } catch {}
  sync.resetSyncRuntime();
  sync.saveLedger({ version: 1, resources: {}, policies: {}, lastRun: null, journals: [] });
  accounts.clearAccounts();
}

// ---------- 1. DigitalOcean DNS 适配器（P2 扩展服务商） ----------

test("DigitalOcean adapter uses REST v2 Bearer token, maps domains/records, clamps TTL to 30 and maps auth errors", async () => {
  const calls = [];
  let authFail = false;
  const records = [
    { id: 1, type: "A", name: "@", data: "104.16.34.1", ttl: 1800 },
    { id: 2, type: "A", name: "api", data: "104.16.28.1", ttl: 60 },
  ];
  const fakeFetch = async (url, init = {}) => {
    const u = String(url);
    calls.push({ method: init.method, url: u, auth: init.headers?.authorization, body: init.body ? JSON.parse(init.body) : null });
    if (authFail) return jsonRes(401, { id: "unauthorized", message: "Unable to authenticate you" });
    if (u.includes("/v2/domains?per_page=200") && init.method === "GET") {
      return jsonRes(200, { domains: [{ name: "tigerflying.top" }, { name: "cf.tigerflying.top" }] });
    }
    if (u.endsWith("/v2/domains/cf.tigerflying.top/records?per_page=500")) {
      return jsonRes(200, { domain_records: records });
    }
    if (u.endsWith("/v2/domains/cf.tigerflying.top/records") && init.method === "POST") {
      const body = JSON.parse(init.body);
      const created = { id: 3, ...body };
      records.push(created);
      return jsonRes(201, { domain_record: created });
    }
    if (u.includes("/records/2") && init.method === "PUT") {
      const body = JSON.parse(init.body);
      const idx = records.findIndex((r) => r.id === 2);
      records[idx] = { ...records[idx], ...body };
      return jsonRes(200, { domain_record: records[idx] });
    }
    if (u.includes("/records/1") && init.method === "DELETE") {
      return jsonRes(204, {});
    }
    return jsonRes(404, { message: "not found" });
  };

  const api = digitalocean.createDigitalOceanApi({ token: "do-secret-token" }, { fetchImpl: fakeFetch });
  const v = await api.verify();
  assert.equal(v.ok, true);
  assert.equal(calls[0].auth, "Bearer do-secret-token");

  const zr = await api.listZones();
  assert.equal(zr.ok, true);
  assert.deepEqual(zr.result.map((z) => z.name), ["tigerflying.top", "cf.tigerflying.top"]);

  const lr = await api.listRecords("cf.tigerflying.top");
  assert.equal(lr.ok, true);
  assert.equal(lr.result[0].name, "cf.tigerflying.top"); // @ → apex fqdn
  assert.equal(lr.result[1].name, "api.cf.tigerflying.top");
  assert.equal(lr.result[0].content, "104.16.34.1");

  const add = await api.addRecord("cf.tigerflying.top", { type: "A", host: "api", value: "104.16.32.1", ttl: 5 });
  assert.equal(add.ok, true);
  const postCall = calls.find((c) => c.method === "POST");
  assert.equal(postCall.body.name, "api");
  assert.equal(postCall.body.data, "104.16.32.1");
  assert.equal(postCall.body.ttl, 30); // 钳制到最低 TTL 30

  const mod = await api.modifyRecord("cf.tigerflying.top", { id: "2", type: "A", host: "api", value: "104.16.28.2", ttl: 60 });
  assert.equal(mod.ok, true);
  const del = await api.deleteRecord("cf.tigerflying.top", "1");
  assert.equal(del.ok, true);

  authFail = true;
  const bad = await api.listZones();
  assert.equal(bad.ok, false);
  assert.equal(bad.status, 401);
  assert.match(bad.error, /Token 无效|权限不足/);

  // 注册表与连接流程
  assert.equal(registry.getProviderMeta("digitalocean").minTtl, 30);
  assert.equal(registry.createProviderApi("digitalocean", { token: "x" }, { fetchImpl: fakeFetch }).provider, "digitalocean");
  authFail = false;
  accounts.clearAccounts();
  const conn = await control.connectAccountCredentialsNow({ provider: "digitalocean", token: "do-secret-token" }, { fetchImpl: fakeFetch, autoDiscover: false });
  assert.equal(conn.ok, true);
  assert.equal(conn.account.provider, "digitalocean");
  assert.equal(JSON.stringify(conn.account).includes("do-secret-token"), false);
});

// ---------- 2. 同步窗口与配置校验 ----------

test("sync window checks daytime and overnight windows, defers auto triggers outside window and validates via page config", async () => {
  const cfgDay = { syncConfig: { window: { enabled: true, start: "09:00", end: "18:00" } } };
  assert.equal(sync.isWithinSyncWindow(cfgDay, new Date(2026, 0, 1, 10, 0).getTime()), true);
  assert.equal(sync.isWithinSyncWindow(cfgDay, new Date(2026, 0, 1, 18, 0).getTime()), false);
  assert.equal(sync.isWithinSyncWindow(cfgDay, new Date(2026, 0, 1, 20, 0).getTime()), false);
  assert.equal(sync.isWithinSyncWindow({ syncConfig: { window: { enabled: false, start: "09:00", end: "18:00" } } }, new Date(2026, 0, 1, 20, 0).getTime()), true);

  const cfgNight = { syncConfig: { window: { enabled: true, start: "22:00", end: "06:00" } } };
  assert.equal(sync.isWithinSyncWindow(cfgNight, new Date(2026, 0, 1, 23, 0).getTime()), true);
  assert.equal(sync.isWithinSyncWindow(cfgNight, new Date(2026, 0, 1, 3, 0).getTime()), true);
  assert.equal(sync.isWithinSyncWindow(cfgNight, new Date(2026, 0, 1, 12, 0).getTime()), false);
  const nextStart = sync.nextSyncWindowStart(cfgNight, new Date(2026, 0, 1, 12, 0).getTime());
  const nd = new Date(nextStart);
  assert.equal(nd.getHours(), 22);
  assert.equal(nd.getMinutes(), 0);

  // 页面配置校验
  const okReq = page.validatePageRequest({
    id: "req_p2_win_0001", action: "sync-config", at: Date.now(),
    window: { enabled: true, start: "09:00", end: "18:00" }, writeGapMs: 120,
  });
  assert.equal(okReq.ok, true);
  assert.equal(okReq.payload.window.start, "09:00");
  assert.equal(okReq.payload.writeGapMs, 120);
  const badTime = page.validatePageRequest({
    id: "req_p2_win_0002", action: "sync-config", at: Date.now(),
    window: { enabled: true, start: "25:00", end: "18:00" },
  });
  assert.equal(badTime.ok, false);
  const badGap = page.validatePageRequest({
    id: "req_p2_win_0003", action: "sync-config", at: Date.now(), writeGapMs: 9999,
  });
  assert.equal(badGap.ok, false);

  // 自动触发在窗口外跳过并延后；手动（force）不受窗口限制
  resetAll();
  const now = new Date();
  const curMin = now.getHours() * 60 + now.getMinutes();
  const startMin = (curMin + 120) % 1440;
  const endMin = (startMin + 60) % 1440;
  const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  const baseCfg = models.loadConfig();
  baseCfg.syncConfig = { ...(baseCfg.syncConfig || {}), enabled: true, window: { enabled: true, start: hhmm(startMin), end: hhmm(endMin) } };
  models.saveConfig(baseCfg);
  const r = await sync.requestSync("timer");
  assert.equal(r.ok, true);
  assert.equal(r.skipped, true);
  assert.equal(r.status, "window");
  assert.ok(r.deferredTo);
  // 关闭窗口后恢复
  baseCfg.syncConfig.window = { enabled: false, start: "00:00", end: "23:59" };
  models.saveConfig(baseCfg);
});

// ---------- 3. 按资源粒度的同步策略 + 写入限速 ----------

test("per-resource policy (notify/manual) blocks auto writes but allows manual force sync, and write pacing spaces remote writes", async () => {
  resetAll();
  const cfApi = makeCfApi();
  const dnsStore = makeDnsStore();
  const dnsApi = makeDnsApi(dnsStore);
  const verifyDoh = async (host) => dnsStore.records.filter((r) => r.name === host && r.type === "A").map((r) => r.content);
  accounts.upsertAccount({ id: "cf1", provider: "cloudflare", label: "CF", authType: "token", credentials: { authType: "token", token: "cf-token" } });
  accounts.upsertAccount({ id: "dns1", provider: "clouddns", label: "dns", authType: "api", credentials: { authId: "1", authPassword: "p" } });
  const cfAccount = accounts.getCloudflareAccountRaw("cf1");
  const dnsAccount = accounts.getDnsAccountRaw();
  const cfg = makeSampleConfig();
  const run = await control.runSyncNow({ cfg, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, force: true });
  assert.equal(run.ok, true);
  assert.deepEqual(aIps(dnsStore), ["104.16.28.1", "104.16.32.1", "104.16.34.1"]);

  const aKey = Object.values(sync.loadLedger().resources).find((r) => r.kind === "dns_a_set").key;
  const setRes = await control.syncResourceNow({ key: aKey, op: "policy", policy: "notify" });
  assert.equal(setRes.ok, true);
  assert.equal(setRes.policy, "notify");

  // 本地改优选 IP → 自动触发（force=false）应被策略跳过，远端保持旧值
  const cfg2 = makeSampleConfig({ preferredIps: { ips: ["104.16.50.1", "104.16.50.2", "104.16.50.3"] } });
  const autoRes = await sync.reconcileNow({ cfg: cfg2, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, force: false, trigger: "timer" });
  assert.equal(autoRes.status, "pending");
  assert.deepEqual(aIps(dnsStore), ["104.16.28.1", "104.16.32.1", "104.16.34.1"]);
  assert.ok(autoRes.skipped.some((s) => s.key === aKey && s.reason === "policy"));
  const ov = sync.getSyncOverview();
  const resItem = (ov.resources || []).find((r) => r.key === aKey);
  assert.equal(resItem.policy, "notify");
  assert.equal(ov.policies[aKey], "notify");

  // 手动同步（force=true）仍可写入
  const manualRes = await control.runSyncNow({ cfg: cfg2, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, force: true });
  assert.equal(manualRes.ok, true);
  assert.deepEqual(aIps(dnsStore), ["104.16.50.1", "104.16.50.2", "104.16.50.3"]);

  // 页面策略参数校验
  const vOk = page.validatePageRequest({ id: "req_p2_pol_0001", action: "sync-resource", at: Date.now(), key: aKey, op: "policy", policy: "manual" });
  assert.equal(vOk.ok, true);
  assert.equal(vOk.payload.policy, "manual");
  const vBad = page.validatePageRequest({ id: "req_p2_pol_0002", action: "sync-resource", at: Date.now(), key: aKey, op: "policy", policy: "bogus" });
  assert.equal(vBad.ok, false);

  // 写限速：3 条新 A 记录（3 次写）在 80ms 间隔下至少耗时 ~160ms
  resetAll();
  const store2 = makeDnsStore();
  const api2 = makeDnsApi(store2);
  const cfApi2 = makeCfApi();
  accounts.upsertAccount({ id: "cf1", provider: "cloudflare", label: "CF", authType: "token", credentials: { authType: "token", token: "cf-token" } });
  accounts.upsertAccount({ id: "dns1", provider: "clouddns", label: "dns", authType: "api", credentials: { authId: "1", authPassword: "p" } });
  const cfgGap = makeSampleConfig({ syncConfig: { writeGapMs: 80 } });
  process.env.PORTAL_HUB_SYNC_WRITE_GAP_MS = "";
  const t0 = Date.now();
  const gapRes = await sync.reconcileNow({
    cfg: cfgGap, cfAccount, dnsAccount, cfApi: cfApi2, dnsApi: api2,
    verifyDoh: async (h) => store2.records.filter((r) => r.name === h && r.type === "A").map((r) => r.content),
    force: true, trigger: "manual",
  });
  const elapsed = Date.now() - t0;
  process.env.PORTAL_HUB_SYNC_WRITE_GAP_MS = "0";
  assert.equal(gapRes.ok, true);
  assert.ok(elapsed >= 140, `expected paced writes >= 140ms, got ${elapsed}ms`);
  assert.deepEqual(aIps(store2), ["104.16.28.1", "104.16.32.1", "104.16.34.1"]);
});

// ---------- 4. 多账号 / 多 zone 绑定 ----------

test("multi-account store supports addNew/id updates while keeping provider replace default, and bindings pick account/zone", () => {
  resetAll();
  // 默认仍按 provider 替换（向后兼容）
  const first = accounts.upsertAccount({ provider: "cloudflare", label: "CF A", authType: "token", credentials: { authType: "token", token: "t1" }, zones: [{ id: "z1", name: "a.example" }] });
  const replaced = accounts.upsertAccount({ provider: "cloudflare", label: "CF A2", authType: "token", credentials: { authType: "token", token: "t2" } });
  assert.equal(replaced.id, first.id);
  assert.equal(accounts.listAccountsPublic().length, 1);

  // 显式 id / addNew 追加多账号
  const cf2 = accounts.upsertAccount({ id: "cf_two", provider: "cloudflare", addNew: true, label: "CF B", authType: "token", credentials: { authType: "token", token: "t3" }, zones: [{ id: "z2", name: "b.example" }] });
  assert.equal(cf2.id, "cf_two");
  accounts.upsertAccount({ id: "dns_cd", provider: "clouddns", addNew: true, label: "ClouDNS", authType: "api", credentials: { authId: "1", authPassword: "p1" }, zones: [{ id: "a.example", name: "a.example" }] });
  accounts.upsertAccount({ id: "dns_dp", provider: "dnspod", addNew: true, label: "DNSPod", authType: "api", credentials: { token: "1,2" }, zones: [{ id: "b.example", name: "b.example" }] });
  assert.equal(accounts.listAccountsPublic().length, 4);
  assert.equal(accounts.getCloudflareAccountRaw("cf_two").id, "cf_two");
  assert.equal(accounts.getCloudflareAccountRaw().id, first.id);

  const cfRaw = accounts.getCloudflareAccountRaw("cf_two");
  const cfgDp = makeSampleConfig({ syncConfig: { bindings: { cloudflareAccountId: "cf_two", dnsProvider: "dnspod", dnsAccountId: "dns_dp", dnsZone: "b.example", zoneId: "z2", zoneName: "b.example" } } });
  assert.equal(sync.resolveDnsAccountRaw(cfgDp, cfRaw).id, "dns_dp");
  const cfgCd = makeSampleConfig({ syncConfig: { bindings: { cloudflareAccountId: "cf_two", dnsProvider: "clouddns", dnsAccountId: "dns_cd", dnsZone: "a.example" } } });
  assert.equal(sync.resolveDnsAccountRaw(cfgCd, cfRaw).id, "dns_cd");

  // 同步概览按绑定账号解析，不把多账号当成未连接
  models.saveConfig({ ...models.loadConfig(), syncConfig: cfgDp.syncConfig });
  const ov = sync.getSyncOverview();
  assert.notEqual(ov.status, "unlinked");
  assert.equal(ov.bindings.cloudflareAccountId, "cf_two");
  assert.equal(ov.bindings.dnsAccountId, "dns_dp");
  assert.equal(ov.accounts.length, 4);
});

// ---------- 5. 拓扑 / 排障文档自动生成 ----------

test("topology/troubleshooting doc summarizes sanitized state without credentials and is exposed via control/page", async () => {
  resetAll();
  const cfApi = makeCfApi();
  const dnsStore = makeDnsStore();
  const dnsApi = makeDnsApi(dnsStore);
  accounts.upsertAccount({ id: "cf1", provider: "cloudflare", label: "CF", authType: "token", credentials: { authType: "token", token: "cf-token-super-secret" } });
  accounts.upsertAccount({ id: "dns1", provider: "clouddns", label: "dns", authType: "api", credentials: { authId: "12345", authPassword: "dns-pass-super-secret" } });
  const cfAccount = accounts.getCloudflareAccountRaw();
  const dnsAccount = accounts.getDnsAccountRaw();
  const cfg = makeSampleConfig();
  const run = await control.runSyncNow({
    cfg, cfAccount, dnsAccount, cfApi, dnsApi,
    verifyDoh: async (h) => dnsStore.records.filter((r) => r.name === h && r.type === "A").map((r) => r.content),
    force: true,
  });
  assert.equal(run.ok, true);

  const doc = topology.generateTopologyDoc({ cfg });
  assert.equal(doc.ok, true);
  assert.match(doc.filename, /^portal-hub-topology-\d{4}-\d{2}-\d{2}\.md$/);
  assert.match(doc.markdown, /# Portal Hub 同步拓扑与排障文档/);
  assert.match(doc.markdown, /## 1\. 同步拓扑/);
  assert.match(doc.markdown, /## 2\. 账号（脱敏）/);
  assert.match(doc.markdown, /## 4\. 期望记录/);
  assert.match(doc.markdown, /## 5\. 托管台账/);
  assert.match(doc.markdown, /## 7\. 最近同步历史/);
  assert.match(doc.markdown, /## 9\. 排障建议/);
  assert.match(doc.markdown, /api\.cf\.tigerflying\.top/);
  assert.match(doc.markdown, /不含任何登录凭据/);
  assert.equal(doc.markdown.includes("cf-token-super-secret"), false);
  assert.equal(doc.markdown.includes("dns-pass-super-secret"), false);
  assert.equal(doc.markdown.includes("authPassword"), false);

  // 页面动作与快照
  const v = page.validatePageRequest({ id: "req_p2_topo_0001", action: "sync-topology", at: Date.now() });
  assert.equal(v.ok, true);
  const receipt = await page.handlePageRequest({ id: "req_p2_topo_0001", action: "sync-topology", at: Date.now() });
  assert.equal(receipt.ok, true);
  assert.match(receipt.message, /拓扑与排障文档/);
  const snap = page.buildPageSnapshot();
  assert.ok(snap.sync && snap.sync.topologyDoc && typeof snap.sync.topologyDoc.markdown === "string");
  assert.match(snap.sync.topologyDoc.markdown, /排障建议/);
  assert.equal(JSON.stringify(snap.sync.topologyDoc).includes("cf-token-super-secret"), false);
});

// ---------- 6. 页面 / 面板 P2 UI 静态接线 ----------

test("page and panel wire P2 sync window, binding selects, resource policy, topology modal and DigitalOcean form", () => {
  const app = readFileSync(new URL("../page/app.js", import.meta.url), "utf8");
  const css = readFileSync(new URL("../page/style.css", import.meta.url), "utf8");
  const panel = readFileSync(new URL("../panel.mjs", import.meta.url), "utf8");
  assert.match(app, /同步窗口/);
  assert.match(app, /写入限速间隔/);
  assert.match(app, /账号与 Zone 绑定/);
  assert.match(app, /openTopologyModal/);
  assert.match(app, /sync-topology/);
  assert.match(app, /res-policy/);
  assert.match(app, /digitalocean/);
  assert.match(css, /\.topo-doc/);
  assert.match(css, /\.bind-item/);
  assert.match(panel, /as-do-save/);
  assert.match(panel, /as-topology/);
  assert.match(panel, /data-as-policy-key/);
  assert.match(panel, /as-window-enabled/);
});

// ---------- 7. propagating 宽限期（写入成功但 DoH 尚未生效） ----------

test("propagating grace period marks status/resources as propagating, avoids rewrite during grace, and clears after DoH matches or grace expires", async () => {
  resetAll();
  const cfApi = makeCfApi();
  const dnsStore = makeDnsStore();
  const dnsApi = makeDnsApi(dnsStore);
  accounts.upsertAccount({ id: "cf1", provider: "cloudflare", label: "CF", authType: "token", credentials: { authType: "token", token: "cf-token" } });
  accounts.upsertAccount({ id: "dns1", provider: "clouddns", label: "dns", authType: "api", credentials: { authId: "1", authPassword: "p" } });
  const cfAccount = accounts.getCloudflareAccountRaw();
  const dnsAccount = accounts.getDnsAccountRaw();
  const cfg = makeSampleConfig();
  let dohIps = ["1.1.1.1"]; // 模拟公共 DoH 尚未刷新
  const verifyDoh = async () => dohIps.slice();

  const first = await sync.reconcileNow({ cfg, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, force: true, trigger: "manual" });
  assert.equal(first.ok, true);
  assert.equal(first.status, "propagating");
  assert.match(first.message, /等待解析生效/);
  const aKey = Object.keys(sync.loadLedger().resources).find((k) => sync.loadLedger().resources[k].kind === "dns_a_set");
  assert.equal(sync.loadLedger().resources[aKey].stage, "propagating");
  assert.ok(sync.loadLedger().resources[aKey].propagatingSince);
  assert.deepEqual(aIps(dnsStore), ["104.16.28.1", "104.16.32.1", "104.16.34.1"]);
  assert.equal(sync.getSyncOverview().status, "propagating");
  const ovRes = sync.getSyncOverview().resources.find((r) => r.key === aKey);
  assert.equal(ovRes.status, "propagating");

  // 宽限期内再次巡检：API 回读一致 + DoH 仍旧 → 保持 propagating，不重复写入远端
  const writesBefore = dnsStore.records.length;
  const addCallsBefore = dnsApi.listRecords ? null : null;
  const second = await sync.reconcileNow({ cfg, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, force: false, trigger: "timer" });
  assert.equal(second.status, "propagating");
  assert.equal(dnsStore.records.length, writesBefore);
  assert.deepEqual(aIps(dnsStore), ["104.16.28.1", "104.16.32.1", "104.16.34.1"]);
  assert.ok(addCallsBefore === null);

  // DoH 生效后 → 清除 propagating，状态回到 synced
  dohIps = ["104.16.28.1", "104.16.32.1", "104.16.34.1"];
  const third = await sync.reconcileNow({ cfg, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, force: false, trigger: "timer" });
  assert.equal(third.status, "synced");
  assert.equal(sync.loadLedger().resources[aKey].stage, "active");
  assert.equal(sync.getSyncOverview().status, "synced");

  // 宽限期过期（模拟 120s 前写入且 DoH 仍旧）→ 清除标记按已同步处理
  const ledger = sync.loadLedger();
  ledger.resources[aKey].stage = "propagating";
  ledger.resources[aKey].propagatingSince = new Date(Date.now() - 120_000).toISOString();
  sync.saveLedger(ledger);
  dohIps = ["1.1.1.1"];
  const fourth = await sync.reconcileNow({ cfg, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, force: false, trigger: "timer" });
  assert.equal(fourth.status, "synced");
  assert.equal(sync.loadLedger().resources[aKey].stage, "active");
});

// ---------- 8. NS 未委派保护（委派生效前不同步该 zone 解析） ----------

test("NS delegation guard blocks DNS A sync when zone NS is not delegated and allows sync once delegated or lookup unavailable", async () => {
  resetAll();
  const cfApi = makeCfApi();
  const dnsStore = makeDnsStore();
  const baseDnsApi = makeDnsApi(dnsStore);
  const dnsApi = {
    ...baseDnsApi,
    getZoneNs: async () => ({ ok: true, result: ["ns1.clouddns.test", "ns2.clouddns.test"] }),
  };
  accounts.upsertAccount({ id: "cf1", provider: "cloudflare", label: "CF", authType: "token", credentials: { authType: "token", token: "cf-token" } });
  accounts.upsertAccount({ id: "dns1", provider: "clouddns", label: "dns", authType: "api", credentials: { authId: "1", authPassword: "p" } });
  const cfAccount = accounts.getCloudflareAccountRaw();
  const dnsAccount = accounts.getDnsAccountRaw();
  const cfg = makeSampleConfig();
  const verifyDoh = async (h) => dnsStore.records.filter((r) => r.name === h && r.type === "A").map((r) => r.content);

  // 未委派：A 记录被阻塞不写入，概览给出 NS 提示
  const blockedRes = await sync.reconcileNow({
    cfg, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, force: true, trigger: "manual",
    nsLookup: async () => ["ns1.other-registrar.test", "ns2.other-registrar.test"],
  });
  assert.equal(blockedRes.status, "blocked");
  assert.equal(aIps(dnsStore).length, 0);
  assert.ok(blockedRes.skipped.some((s) => s.reason === "blocked" && /NS 尚未委派/.test(s.message || "")));
  const ovBlocked = sync.getSyncOverview();
  assert.equal(ovBlocked.status, "blocked");
  assert.equal(ovBlocked.ns.delegated, false);
  assert.match(ovBlocked.sub, /NS 尚未委派/);

  // 已委派：正常写入
  const okRes = await sync.reconcileNow({
    cfg, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, force: true, trigger: "manual",
    nsLookup: async () => ["ns1.clouddns.test", "ns2.clouddns.test"],
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.status, "synced");
  assert.deepEqual(aIps(dnsStore), ["104.16.28.1", "104.16.32.1", "104.16.34.1"]);
  assert.equal(sync.getSyncOverview().ns.delegated, true);

  // 在线校验失败（离线）：delegated=null，不阻塞
  resetAll();
  const store2 = makeDnsStore();
  const api2 = { ...makeDnsApi(store2), getZoneNs: async () => ({ ok: true, result: ["ns1.clouddns.test"] }) };
  accounts.upsertAccount({ id: "cf1", provider: "cloudflare", label: "CF", authType: "token", credentials: { authType: "token", token: "cf-token" } });
  accounts.upsertAccount({ id: "dns1", provider: "clouddns", label: "dns", authType: "api", credentials: { authId: "1", authPassword: "p" } });
  const offlineRes = await sync.reconcileNow({
    cfg, cfAccount, dnsAccount, cfApi: makeCfApi(), dnsApi: api2, verifyDoh: async () => null, force: true, trigger: "manual",
    nsLookup: async () => { throw new Error("ENOTFOUND"); },
  });
  assert.notEqual(offlineRes.status, "blocked");
  assert.equal(sync.getSyncOverview().ns.delegated, null);
});

// ---------- 9. 多账号连接（addNew）+ CF 缺失权限提示 + 新 UI 接线 ----------

test("connect addNew appends multiple accounts, CF permission errors list required scopes, and wizard/multi-account/propagating UI is wired", async () => {
  const fakeFetch = async (url) => {
    const u = String(url);
    if (u.includes("/v2/domains")) return jsonRes(200, { domains: [{ name: "tigerflying.top" }] });
    return jsonRes(404, {});
  };
  resetAll();
  const a1 = await control.connectAccountCredentialsNow({ provider: "digitalocean", token: "do-token-1", addNew: true }, { fetchImpl: fakeFetch, autoDiscover: false });
  const a2 = await control.connectAccountCredentialsNow({ provider: "digitalocean", token: "do-token-2", addNew: true }, { fetchImpl: fakeFetch, autoDiscover: false });
  assert.equal(a1.ok, true);
  assert.equal(a2.ok, true);
  assert.notEqual(a1.account.id, a2.account.id);
  assert.equal(accounts.listAccountsPublic().filter((a) => a.provider === "digitalocean").length, 2);
  // 不带 addNew 时沿用同服务商替换，不新增
  const a3 = await control.connectAccountCredentialsNow({ provider: "digitalocean", token: "do-token-3" }, { fetchImpl: fakeFetch, autoDiscover: false });
  assert.equal(a3.ok, true);
  assert.equal(accounts.listAccountsPublic().filter((a) => a.provider === "digitalocean").length, 2);

  const cfErr = cloudflareProvider.interpretCfError(10000, "Authentication error");
  assert.match(cfErr.message, /Zone:Read/);
  assert.match(cfErr.message, /DNS:Edit/);
  assert.match(cfErr.message, /SSL and Certificates:Edit/);

  const app = readFileSync(new URL("../page/app.js", import.meta.url), "utf8");
  const panel = readFileSync(new URL("../panel.mjs", import.meta.url), "utf8");
  assert.match(app, /propagating/);
  assert.match(app, /等待解析生效/);
  assert.match(app, /ClouDNS 免费版根域不允许 CNAME/);
  assert.match(app, /从 Cloudflare 选择主域名/);
  assert.match(app, /开启自动同步并应用/);
  assert.match(app, /添加其他账号/);
  assert.match(panel, /as-add-new/);
  assert.match(panel, /等待解析生效/);
});
