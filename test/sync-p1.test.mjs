// Portal Hub — v3.3.0 P1 扩展测试：DNSPod / 阿里云 DNS 适配器、回滚、自动刷新优选 IP、通知与重试保护
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const tempHome = mkdtempSync(join(tmpdir(), "portal-hub-p1-test-"));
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
process.env.PORTAL_HUB_CF_OAUTH_CLIENT_ID = "test-cf-client-id";

mkdirSync(join(tempHome, ".cache", "magpie"), { recursive: true });
mkdirSync(join(tempHome, ".cloudflared"), { recursive: true });

const accounts = await import("../accounts.mjs");
const registry = await import("../providers/registry.mjs");
const dnspod = await import("../providers/dnspod.mjs");
const aliyun = await import("../providers/aliyun.mjs");
const sync = await import("../sync.mjs");
const discover = await import("../discover.mjs");
const models = await import("../models.mjs");
const control = await import("../control.mjs");
const page = await import("../page.mjs");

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

function makeCfFakeStore() {
  return {
    zones: [{ id: "z1", name: "tigerflying.top" }],
    cfRecords: [
      { id: "r_gw", zoneId: "z1", name: "gw.tigerflying.top", type: "CNAME", content: "8f3c2a1b-1111-2222-3333-abcdefabcdef.cfargotunnel.com", proxied: true, ttl: 1 },
    ],
    fallbackOrigin: "",
    customHostnames: [],
    calls: [],
    failNext: null,
  };
}

function makeCfApi(store) {
  let seq = 10;
  const api = {
    listZones: async () => ({ ok: true, result: store.zones }),
    listDnsRecords: async (zoneId) => {
      if (store.failNext?.op === "listDnsRecords") {
        const f = store.failNext;
        store.failNext = null;
        return f.result;
      }
      return { ok: true, result: store.cfRecords.filter((r) => r.zoneId === zoneId) };
    },
    createDnsRecord: async (zoneId, rec) => {
      store.calls.push({ op: "cf_create", zoneId, rec });
      if (store.failNext?.op === "create") { const f = store.failNext; store.failNext = null; return f.result; }
      const id = `cf_${++seq}`;
      store.cfRecords.push({ id, zoneId, ...rec, name: String(rec.name).toLowerCase() });
      return { ok: true, result: { id, ...rec } };
    },
    updateDnsRecord: async (zoneId, id, rec) => {
      store.calls.push({ op: "cf_update", zoneId, id, rec });
      if (store.failNext?.op === "update") { const f = store.failNext; store.failNext = null; return f.result; }
      const idx = store.cfRecords.findIndex((r) => r.id === id);
      if (idx >= 0) store.cfRecords[idx] = { ...store.cfRecords[idx], ...rec, id, zoneId };
      return { ok: true, result: { id, ...rec } };
    },
    deleteDnsRecord: async (zoneId, id) => {
      store.calls.push({ op: "cf_delete", zoneId, id });
      if (store.failNext?.op === "delete") { const f = store.failNext; store.failNext = null; return f.result; }
      store.cfRecords = store.cfRecords.filter((r) => r.id !== id);
      return { ok: true, result: { id } };
    },
    getFallbackOrigin: async () => ({ ok: true, result: { origin: store.fallbackOrigin || "" } }),
    setFallbackOrigin: async (zoneId, origin) => {
      store.calls.push({ op: "cf_setFallback", zoneId, origin });
      store.fallbackOrigin = origin;
      return { ok: true, result: { origin } };
    },
    listCustomHostnames: async () => ({ ok: true, result: store.customHostnames }),
    createCustomHostname: async (zoneId, hostname) => {
      store.calls.push({ op: "cf_createCustomHostname", zoneId, hostname });
      const ch = {
        id: `ch_${++seq}`,
        hostname,
        status: "pending_validation",
        ssl: {
          status: "pending_validation",
          validation_records: [{ txt_name: `_acme-challenge.${hostname}`, txt_value: "dcv-token-1" }],
        },
        ownership_verification: { name: `_cf-custom-hostname.${hostname}`, value: "own-token-1" },
      };
      store.customHostnames.push(ch);
      return { ok: true, result: ch };
    },
    getCustomHostname: async (zoneId, id) => {
      const ch = store.customHostnames.find((c) => c.id === id) || null;
      return ch ? { ok: true, result: ch } : { ok: false, status: 404, error: "not found" };
    },
  };
  return api;
}

function makeDnsFakeStore(provider = "clouddns", zone = "cf.tigerflying.top") {
  return { provider, zone, records: [], calls: [], failNext: null };
}

function makeDnsApi(store) {
  let seq = 100;
  const full = (host, zone) => {
    const h = String(host || "").toLowerCase().replace(/\.$/, "");
    const z = String(zone || "").toLowerCase().replace(/\.$/, "");
    if (!h || h === "@") return z;
    if (h === z || h.endsWith(`.${z}`)) return h;
    return `${h}.${z}`;
  };
  return {
    provider: store.provider,
    listZones: async () => ({ ok: true, result: [{ id: store.zone, name: store.zone }] }),
    listRecords: async (zone) => {
      if (store.failNext?.op === "listRecords") {
        const f = store.failNext;
        store.failNext = null;
        return f.result;
      }
      return { ok: true, result: store.records.filter((r) => !r.zoneName || r.zoneName === zone).map((r) => ({ ...r })) };
    },
    addRecord: async (zone, rec) => {
      store.calls.push({ op: "add", zone, rec: { ...rec } });
      if (store.failNext?.op === "add") { const f = store.failNext; store.failNext = null; return f.result; }
      const id = `dns_${++seq}`;
      store.records.push({
        id,
        zoneName: zone,
        name: full(rec.host || rec.name, zone),
        type: String(rec.type || "A").toUpperCase(),
        content: String(rec.value ?? rec.content ?? ""),
        ttl: Number(rec.ttl) || 60,
      });
      return { ok: true, result: { id } };
    },
    deleteRecord: async (_zone, id) => {
      store.calls.push({ op: "delete", id });
      if (store.failNext?.op === "delete") { const f = store.failNext; store.failNext = null; return f.result; }
      store.records = store.records.filter((r) => r.id !== id);
      return { ok: true, result: { status: "Success" } };
    },
  };
}

function makeAccounts() {
  return {
    cfAccount: { id: "cf1", provider: "cloudflare", kind: "cloudflare", label: "CF", authType: "token", status: "connected", credentials: { authType: "token", token: "cf-token" } },
    dnsAccount: { id: "dns1", provider: "clouddns", kind: "dns", label: "dns", authType: "api", status: "connected", credentials: { authId: "1", authPassword: "p" } },
  };
}

function resetAll() {
  try { sync.stopSyncScheduler(); } catch {}
  sync.resetSyncRuntime();
  sync.saveLedger({ version: 1, resources: {}, lastRun: null, journals: [] });
  accounts.clearAccounts();
}

// ---------- DNSPod / 阿里云 DNS 适配器 ----------

test("DNSPod adapter uses Token API, maps zones/records, clamps TTL to 600 and detects auth errors", async () => {
  const calls = [];
  const fakeFetch = async (url, init = {}) => {
    const params = new URLSearchParams(String(init.body || ""));
    calls.push({ url: String(url), params });
    assert.equal(params.get("login_token"), "12345,secret-token");
    if (url.endsWith("/User.Detail")) {
      return jsonRes(200, { status: { code: "1", message: "操作成功" }, user: { id: "12345", username: "demo" } });
    }
    if (url.endsWith("/Domain.List")) {
      return jsonRes(200, { status: { code: "1" }, domains: [{ id: "901", name: "tigerflying.top", grade: "DP_Free" }] });
    }
    if (url.endsWith("/Record.List")) {
      assert.equal(params.get("domain_id"), "901");
      return jsonRes(200, {
        status: { code: "1" },
        records: [
          { id: "r1", name: "gw", type: "A", value: "104.16.34.1", ttl: "600" },
          { id: "r2", name: "@", type: "A", value: "104.16.28.1", ttl: "600" },
        ],
      });
    }
    if (url.endsWith("/Record.Create")) {
      assert.equal(params.get("sub_domain"), "api");
      assert.equal(params.get("record_type"), "A");
      assert.equal(params.get("value"), "104.16.32.1");
      assert.equal(params.get("ttl"), "600");
      return jsonRes(200, { status: { code: "1" }, record: { id: "r_new" } });
    }
    if (url.endsWith("/Record.Remove")) {
      assert.equal(params.get("record_id"), "r_new");
      return jsonRes(200, { status: { code: "1" } });
    }
    return jsonRes(200, { status: { code: "-1", message: "登录失败" } });
  };
  const api = dnspod.createDnspodApi({ token: "12345,secret-token" }, { fetchImpl: fakeFetch, baseUrl: "https://dnspod.test" });
  assert.equal((await api.verify()).ok, true);
  const zones = await api.listZones();
  assert.equal(zones.result[0].name, "tigerflying.top");
  const recs = await api.listRecords("tigerflying.top");
  assert.equal(recs.result[0].name, "gw.tigerflying.top");
  assert.equal(recs.result[1].name, "tigerflying.top");
  const added = await api.addRecord("tigerflying.top", { type: "A", host: "api", value: "104.16.32.1", ttl: 60 });
  assert.equal(added.ok, true);
  assert.equal(added.result.id, "r_new");
  assert.equal(added.result.ttl, 600);
  assert.equal((await api.deleteRecord("tigerflying.top", "r_new")).ok, true);

  const badApi = dnspod.createDnspodApi({ token: "1,bad" }, {
    fetchImpl: async () => jsonRes(200, { status: { code: "-1", message: "登录失败，请检查 Token" } }),
    baseUrl: "https://dnspod.test",
  });
  const bad = await badApi.verify();
  assert.equal(bad.ok, false);
  assert.equal(bad.status, 401);
  assert.match(bad.error, /Token|登录/);
});

test("Aliyun DNS adapter signs RPC requests with HMAC-SHA1 and maps records / auth errors", async () => {
  const seen = [];
  const secret = "ali-secret-key";
  const fakeFetch = async (url) => {
    const u = new URL(String(url));
    const params = {};
    for (const [k, v] of u.searchParams.entries()) params[k] = v;
    const signature = params.Signature;
    delete params.Signature;
    const expected = aliyun.signAliyunRpc({ method: "GET", params, accessKeySecret: secret }).signature;
    assert.equal(signature, expected, "request signature must match RPC HMAC-SHA1");
    assert.equal(params.AccessKeyId, "ali-ak-id");
    assert.equal(params.Version, "2015-01-09");
    assert.equal(params.Timestamp, "2026-12-27T11:00:00Z");
    assert.equal(params.SignatureNonce, "fixed-nonce");
    seen.push(params);
    if (params.Action === "DescribeDomains") {
      return jsonRes(200, { TotalCount: 1, Domains: { Domain: [{ DomainId: "d1", DomainName: "tigerflying.top" }] } });
    }
    if (params.Action === "DescribeDomainRecords") {
      assert.equal(params.DomainName, "tigerflying.top");
      return jsonRes(200, {
        TotalCount: 2,
        DomainRecords: {
          Record: [
            { RecordId: "rec1", RR: "api", Type: "A", Value: "104.16.34.1", TTL: 600 },
            { RecordId: "rec2", RR: "@", Type: "TXT", Value: "verify", TTL: 600 },
          ],
        },
      });
    }
    if (params.Action === "AddDomainRecord") {
      assert.equal(params.RR, "api");
      assert.equal(params.Value, "104.16.32.1");
      assert.equal(params.TTL, "600");
      return jsonRes(200, { RecordId: "rec_new" });
    }
    if (params.Action === "DeleteDomainRecord") {
      assert.equal(params.RecordId, "rec_new");
      return jsonRes(200, { RequestId: "req1" });
    }
    return jsonRes(400, { Code: "InvalidAccessKeyId.NotFound", Message: "Specified access key is not found." });
  };
  const api = aliyun.createAliyunDnsApi({ accessKeyId: "ali-ak-id", accessKeySecret: secret }, {
    fetchImpl: fakeFetch,
    baseUrl: "https://aliyun.test",
    now: "2026-12-27T11:00:00.123Z",
    nonce: "fixed-nonce",
  });
  assert.equal((await api.verify()).ok, true);
  const zones = await api.listZones();
  assert.equal(zones.result[0].name, "tigerflying.top");
  const recs = await api.listRecords("tigerflying.top");
  assert.equal(recs.result[0].name, "api.tigerflying.top");
  assert.equal(recs.result[1].name, "tigerflying.top");
  const added = await api.addRecord("tigerflying.top", { type: "A", host: "api", value: "104.16.32.1", ttl: 60 });
  assert.equal(added.ok, true);
  assert.equal(added.result.id, "rec_new");
  assert.equal(added.result.ttl, 600);
  assert.equal((await api.deleteRecord("tigerflying.top", "rec_new")).ok, true);
  assert.ok(seen.some((p) => p.Action === "AddDomainRecord"));

  const badApi = aliyun.createAliyunDnsApi({ accessKeyId: "bad", accessKeySecret: "bad" }, {
    fetchImpl: async () => jsonRes(400, { Code: "InvalidAccessKeyId.NotFound", Message: "Specified access key is not found." }),
    baseUrl: "https://aliyun.test",
  });
  const bad = await badApi.verify();
  assert.equal(bad.ok, false);
  assert.equal(bad.status, 401);
  assert.match(bad.advice, /AccessKey|权限/);
});

test("registry exposes DNSPod/Aliyun metadata, connect flow saves sanitized account, and sync builds TTL 600 for them", async () => {
  resetAll();
  assert.equal(registry.getProviderMeta("dnspod").label, "DNSPod");
  assert.equal(registry.getProviderMeta("dnspod").minTtl, 600);
  assert.equal(registry.getProviderMeta("aliyun").minTtl, 600);
  assert.equal(registry.getProviderMeta("clouddns").minTtl, 60);

  // connect DNSPod via injected fetch
  const dpFetch = async (url) => {
    if (url.endsWith("/User.Detail")) return jsonRes(200, { status: { code: "1" }, user: { id: "12345" } });
    if (url.endsWith("/Domain.List")) return jsonRes(200, { status: { code: "1" }, domains: [{ id: "901", name: "cf.tigerflying.top" }] });
    return jsonRes(200, { status: { code: "1" } });
  };
  const conn = await control.connectAccountCredentialsNow(
    { provider: "dnspod", token: "12345,dp-super-secret" },
    { fetchImpl: dpFetch, baseUrl: "https://dnspod.test", autoDiscover: false }
  );
  assert.equal(conn.ok, true);
  assert.equal(conn.account.provider, "dnspod");
  assert.equal(conn.account.credentials, undefined);
  assert.equal(JSON.stringify(accounts.listAccountsPublic()).includes("dp-super-secret"), false);
  assert.equal(accounts.getConnectedAccountRaw("dnspod").credentials.token, "12345,dp-super-secret");
  assert.equal(accounts.getAccountsOverview().connected.dnspod, true);
  assert.equal(accounts.getAccountsOverview().connected.dns, true);

  // buildDesiredState honors DNSPod TTL 600
  const cfgDp = makeSampleConfig({ syncConfig: { bindings: { dnsProvider: "dnspod", dnsAccountId: conn.account.id } } });
  const desired = sync.buildDesiredState(cfgDp);
  const aItem = desired.find((i) => i.kind === "dns_a_set");
  assert.equal(aItem.provider, "dnspod");
  assert.equal(aItem.desired.ttl, 600);
  assert.match(aItem.group, /DNSPod/);

  // sync engine applies via generic DNS provider adapter unchanged
  const cfStore = makeCfFakeStore();
  const cfApi = makeCfApi(cfStore);
  const dnsStore = makeDnsFakeStore("dnspod", "cf.tigerflying.top");
  const dnsApi = makeDnsApi(dnsStore);
  const accountsEnv = makeAccounts();
  const verifyDoh = async (host) => dnsStore.records.filter((r) => r.name === host && r.type === "A").map((r) => r.content);
  const res = await control.runSyncNow({
    cfg: cfgDp,
    cfAccount: accountsEnv.cfAccount,
    dnsAccount: { id: conn.account.id, provider: "dnspod", status: "connected", credentials: { token: "x" } },
    cfApi,
    dnsApi,
    verifyDoh,
    force: true,
  });
  assert.equal(res.ok, true);
  assert.equal(res.status, "synced");
  const added = dnsStore.calls.filter((c) => c.op === "add");
  assert.equal(added.length, 3);
  assert.ok(added.every((c) => c.rec.ttl === 600), "DNSPod addRecord must receive TTL 600");
  assert.deepEqual(dnsStore.records.map((r) => r.content).sort(), ["104.16.28.1", "104.16.32.1", "104.16.34.1"]);
});

// ---------- 同步历史回滚 ----------

test("rollback reverts a created run (CF DNS + A set), restores an updated A set, and guards against stale/non-rollbackable runs", async () => {
  resetAll();
  const cfStore = makeCfFakeStore();
  cfStore.cfRecords = []; // 首次创建主域名 CNAME
  const cfApi = makeCfApi(cfStore);
  const dnsStore = makeDnsFakeStore("clouddns", "cf.tigerflying.top");
  const dnsApi = makeDnsApi(dnsStore);
  const { cfAccount, dnsAccount } = makeAccounts();
  const cfg = makeSampleConfig({ preferredIps: { ips: ["104.16.34.1"] } });
  const verifyDoh = async (host) => dnsStore.records.filter((r) => r.name === host && r.type === "A").map((r) => r.content);

  // 第一次运行：创建主域名 CNAME + 1 条 A 记录（可回滚）
  const run1 = await control.runSyncNow({ cfg, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, force: true });
  assert.equal(run1.ok, true);
  assert.equal(run1.status, "synced");
  assert.equal(cfStore.cfRecords.length, 1);
  assert.deepEqual(dnsStore.records.map((r) => r.content), ["104.16.34.1"]);
  const ledger1 = sync.loadLedger();
  assert.ok(ledger1.journals.some((j) => j.runId === run1.runId && j.entries.every((e) => e.rollbackable)));

  const ov1 = control.getSyncStateNow();
  const h1 = ov1.history.find((h) => h.id === run1.runId);
  assert.ok(h1 && h1.rollbackable === true);

  // 回滚第一次运行：删除新建的 CNAME 与 A 记录并清理台账
  const rb1 = await control.rollbackSyncRunNow(run1.runId, { cfg, cfAccount, dnsAccount, cfApi, dnsApi });
  assert.equal(rb1.ok, true);
  assert.equal(rb1.rolledBack.length, 2);
  assert.equal(cfStore.cfRecords.length, 0);
  assert.equal(dnsStore.records.length, 0);
  assert.deepEqual(Object.keys(sync.loadLedger().resources), []);
  assert.match(rb1.message, /已回滚/);
  assert.ok(sync.loadHistory(5).some((h) => h.trigger === "rollback" && h.rollbackOf === run1.runId));

  const rbAgain = await control.rollbackSyncRunNow(run1.runId, { cfg, cfAccount, dnsAccount, cfApi, dnsApi });
  assert.equal(rbAgain.ok, false);
  assert.match(rbAgain.error, /已回滚/);

  // 重建：runA 创建，runB 更新 A 集合，回滚 runB 恢复到 runA 状态
  const runA = await control.runSyncNow({ cfg, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, force: true });
  assert.equal(runA.ok, true);
  assert.deepEqual(dnsStore.records.map((r) => r.content).sort(), ["104.16.34.1"]);
  const cfg2 = makeSampleConfig({ preferredIps: { ips: ["104.16.34.1", "104.16.34.2"] } });
  const runB = await control.runSyncNow({ cfg: cfg2, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, force: true });
  assert.equal(runB.ok, true);
  assert.deepEqual(dnsStore.records.map((r) => r.content).sort(), ["104.16.34.1", "104.16.34.2"]);

  const rbB = await control.rollbackSyncRunNow(runB.runId, { cfg: cfg2, cfAccount, dnsAccount, cfApi, dnsApi });
  assert.equal(rbB.ok, true);
  assert.deepEqual(dnsStore.records.map((r) => r.content).sort(), ["104.16.34.1"]);
  const ledgerAfterRb = sync.loadLedger();
  const aKey = Object.keys(ledgerAfterRb.resources).find((k) => k.includes(":A:api.cf.tigerflying.top"));
  assert.ok(aKey);
  assert.deepEqual(ledgerAfterRb.resources[aKey].desired.values, ["104.16.34.1"]);

  // 后续再修改记录后，旧 run 的 appliedHash 校验会拒绝回滚
  const cfg3 = makeSampleConfig({ preferredIps: { ips: ["104.16.34.9"] } });
  const runC = await control.runSyncNow({ cfg: cfg3, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, force: true });
  assert.equal(runC.ok, true);
  const stale = await control.rollbackSyncRunNow(runA.runId, { cfg: cfg3, cfAccount, dnsAccount, cfApi, dnsApi });
  assert.equal(stale.ok, false);
  assert.match(stale.error, /后续|不再由 Hub 托管/);

  // 首次未托管冲突接管（不可回滚）
  resetAll();
  const cfStore2 = makeCfFakeStore();
  const cfApi2 = makeCfApi(cfStore2);
  const dnsStore2 = makeDnsFakeStore("clouddns", "cf.tigerflying.top");
  dnsStore2.records = [{ id: "old1", zoneName: "cf.tigerflying.top", name: "api.cf.tigerflying.top", type: "A", content: "104.17.160.128", ttl: 300 }];
  const dnsApi2 = makeDnsApi(dnsStore2);
  const aKey2 = "clouddns:dns1:cf.tigerflying.top:A:api.cf.tigerflying.top";
  const conflictRun = await control.runSyncNow({ cfg, cfAccount, dnsAccount, cfApi: cfApi2, dnsApi: dnsApi2, verifyDoh, force: true, confirmations: [aKey2] });
  assert.equal(conflictRun.ok, true);
  const conflictRb = await control.rollbackSyncRunNow(conflictRun.runId, { cfg, cfAccount, dnsAccount, cfApi: cfApi2, dnsApi: dnsApi2 });
  assert.equal(conflictRb.ok, false);
  assert.match(conflictRb.error, /不可自动回滚|首次接管/);

  // 页面动作 sync-rollback 校验与透传
  const bad = page.validatePageRequest({ id: "req_rb_bad_0001", action: "sync-rollback", at: Date.now(), runId: "evil" });
  assert.equal(bad.ok, false);
  const good = page.validatePageRequest({ id: "req_rb_ok_0001", action: "sync-rollback", at: Date.now(), runId: runA.runId });
  assert.equal(good.ok, true);
  assert.equal(good.payload.runId, runA.runId);
});

// ---------- 自动刷新优选 IP 后同步 ----------

test("autoRefreshPreferred scans better IPs, updates local preferredIps and syncs DNS with cooldown & threshold guards", async () => {
  resetAll();
  const cfStore = makeCfFakeStore();
  const cfApi = makeCfApi(cfStore);
  const dnsStore = makeDnsFakeStore("clouddns", "cf.tigerflying.top");
  const dnsApi = makeDnsApi(dnsStore);
  const { cfAccount, dnsAccount } = makeAccounts();
  const verifyDoh = async (host) => dnsStore.records.filter((r) => r.name === host && r.type === "A").map((r) => r.content);

  // 先建立托管基线（旧 IP）
  const cfgBase = makeSampleConfig({ preferredIps: { ips: ["104.16.1.1"], baselineMs: 200 } });
  const baseRun = await control.runSyncNow({ cfg: cfgBase, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, force: true });
  assert.equal(baseRun.ok, true);
  assert.deepEqual(dnsStore.records.map((r) => r.content), ["104.16.1.1"]);

  // 开启自动刷新：扫描发现明显更快 IP -> 更新本地 preferredIps 并同步 DNS
  const cfgAuto = makeSampleConfig({
    preferredIps: { ips: ["104.16.1.1"], baselineMs: 200 },
    syncConfig: { autoRefreshPreferred: true },
  });
  let scanCalls = 0;
  const fakeScan = async () => {
    scanCalls += 1;
    return {
      ok: true,
      results: [
        { ip: "104.16.50.4", ms: 160 },
        { ip: "104.16.50.1", ms: 80 },
        { ip: "104.16.50.2", ms: 95 },
        { ip: "104.16.50.3", ms: 110 },
      ],
    };
  };
  const refreshed = await sync.reconcileNow({
    cfg: cfgAuto,
    cfAccount,
    dnsAccount,
    cfApi,
    dnsApi,
    verifyDoh,
    trigger: "timer",
    force: false,
    autoRefreshScan: fakeScan,
  });
  assert.equal(scanCalls, 1);
  assert.equal(refreshed.ok, true);
  assert.equal(refreshed.status, "synced");
  assert.equal(refreshed.autoRefresh.updated, true);
  assert.deepEqual(cfgAuto.preferredIps.ips, ["104.16.50.1", "104.16.50.2", "104.16.50.3"]);
  assert.equal(cfgAuto.preferredIps.baselineMs, 80);
  assert.match(refreshed.message, /自动刷新优选 IP/);
  assert.match(refreshed.message, /104\.16\.50\.1/);
  assert.deepEqual(dnsStore.records.map((r) => r.content).sort(), ["104.16.50.1", "104.16.50.2", "104.16.50.3"]);
  const persisted = models.loadConfig().preferredIps;
  assert.deepEqual(persisted.ips, ["104.16.50.1", "104.16.50.2", "104.16.50.3"]);
  const hist = sync.loadHistory(3);
  assert.equal(hist[0].trigger, "auto-refresh");
  assert.match(hist[0].message, /自动刷新优选 IP/);

  // 冷却期内不再重复扫描
  let secondCalls = 0;
  const cooldownRes = await sync.reconcileNow({
    cfg: cfgAuto,
    cfAccount,
    dnsAccount,
    cfApi,
    dnsApi,
    verifyDoh,
    trigger: "timer",
    force: false,
    autoRefreshScan: async () => { secondCalls += 1; return { ok: true, results: [{ ip: "104.16.99.1", ms: 10 }] }; },
  });
  assert.equal(secondCalls, 0);
  assert.equal(cooldownRes.ok, true);
  assert.deepEqual(models.loadConfig().preferredIps.ips, ["104.16.50.1", "104.16.50.2", "104.16.50.3"]);

  // 未达改进阈值不更新
  const noBetter = await sync.maybeAutoRefreshPreferred(cfgAuto, {
    forceRefresh: true,
    autoRefreshScan: async () => ({ ok: true, results: [{ ip: "104.16.77.1", ms: 75 }] }),
  });
  assert.equal(noBetter.updated, false);
  assert.equal(noBetter.reason, "no-better");
  assert.deepEqual(cfgAuto.preferredIps.ips, ["104.16.50.1", "104.16.50.2", "104.16.50.3"]);

  // 关闭开关时不扫描
  const disabledCfg = makeSampleConfig({ preferredIps: { ips: ["104.16.50.1"], baselineMs: 80 }, syncConfig: { autoRefreshPreferred: false } });
  let disabledScans = 0;
  const disabledRes = await sync.maybeAutoRefreshPreferred(disabledCfg, {
    autoRefreshScan: async () => { disabledScans += 1; return { ok: true, results: [] }; },
  });
  assert.equal(disabledRes.updated, false);
  assert.equal(disabledRes.reason, "disabled");
  assert.equal(disabledScans, 0);
});

// ---------- 通知中心与宿主 toast ----------

test("sync notifications capture conflict/sync/rollback events, invoke host notifier, and support mark-read via control/API/page action", async () => {
  resetAll();
  sync.saveNotifications([]);
  const toasts = [];
  control.setSyncNotifierNow((n) => toasts.push(n));
  try {
    const cfStore = makeCfFakeStore();
    const cfApi = makeCfApi(cfStore);
    const dnsStore = makeDnsFakeStore("clouddns", "cf.tigerflying.top");
    dnsStore.records = [{ id: "old1", zoneName: "cf.tigerflying.top", name: "api.cf.tigerflying.top", type: "A", content: "104.17.160.128", ttl: 300 }];
    const dnsApi = makeDnsApi(dnsStore);
    const { cfAccount, dnsAccount } = makeAccounts();
    const cfg = makeSampleConfig({ preferredIps: { ips: ["104.16.34.1"] } });
    const verifyDoh = async (host) => dnsStore.records.filter((r) => r.name === host && r.type === "A").map((r) => r.content);
    const key = "clouddns:dns1:cf.tigerflying.top:A:api.cf.tigerflying.top";

    // 首次未确认冲突 -> conflict 通知 + host toast
    const conflictRun = await control.runSyncNow({ cfg, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, force: true });
    assert.equal(conflictRun.status, "conflict");
    assert.equal(toasts.length >= 1, true);
    assert.equal(toasts[0].type, "conflict");
    assert.equal(toasts[0].level, "warn");
    assert.match(toasts[0].title, /冲突/);

    // 确认接管成功 -> synced 通知
    const okRun = await control.runSyncNow({ cfg, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, force: true, confirmations: [key] });
    assert.equal(okRun.ok, true);
    assert.ok(toasts.some((n) => n.type === "synced" && n.level === "ok"));

    const state1 = control.getSyncNotificationsNow(20);
    assert.ok(state1.unread >= 2);
    assert.ok(state1.items.some((it) => it.type === "conflict"));
    assert.ok(state1.items.some((it) => it.type === "synced"));
    assert.ok(!JSON.stringify(state1).includes("cf-token"));

    // 回滚 -> rollback 通知
    const rb = await control.rollbackSyncRunNow(okRun.runId, { cfg, cfAccount, dnsAccount, cfApi, dnsApi });
    assert.equal(rb.ok, false); // 首次接管冲突 run 不可回滚
    // 运行一次可回滚的本地更新
    const cfg2 = makeSampleConfig({ preferredIps: { ips: ["104.16.34.1", "104.16.34.2"] } });
    const run2 = await control.runSyncNow({ cfg: cfg2, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, force: true });
    assert.equal(run2.ok, true);
    const rb2 = await control.rollbackSyncRunNow(run2.runId, { cfg: cfg2, cfAccount, dnsAccount, cfApi, dnsApi });
    assert.equal(rb2.ok, true);
    assert.ok(toasts.some((n) => n.type === "rollback" && n.level === "ok"));

    // 单个通知标记已读 + 全部已读
    const before = control.getSyncNotificationsNow(20);
    const firstUnread = before.items.find((it) => !it.read);
    assert.ok(firstUnread);
    const afterOne = control.markSyncNotificationsReadNow({ id: firstUnread.id });
    assert.equal(afterOne.unread, before.unread - 1);
    const afterAll = control.markSyncNotificationsReadNow({ all: true });
    assert.equal(afterAll.unread, 0);

    // 页面快照 & 页面动作
    const snap = page.buildPageSnapshot();
    assert.equal(snap.sync.notifications.unread, 0);
    assert.ok(Array.isArray(snap.sync.notifications.items));
    const bad = page.validatePageRequest({ id: "req_ntf_bad_0001", action: "sync-notify-read", at: Date.now() });
    assert.equal(bad.ok, false);
    const good = page.validatePageRequest({ id: "req_ntf_ok_0001", action: "sync-notify-read", at: Date.now(), all: true });
    assert.equal(good.ok, true);
    const goodOne = page.validatePageRequest({ id: "req_ntf_ok_0003", action: "sync-notify-read", at: Date.now(), notifyId: firstUnread.id });
    assert.equal(goodOne.ok, true);
    assert.equal(goodOne.payload.id, firstUnread.id);
    const receipt = await page.handlePageRequest({ id: "req_ntf_ok_0002", action: "sync-notify-read", at: Date.now(), all: true });
    assert.equal(receipt.ok, true);
    assert.match(receipt.message, /已读/);

    // 快照/动画脚本包含通知 UI 入口
    const html = readFileSync(new URL("../page/index.html", import.meta.url), "utf8");
    const appSrc = readFileSync(new URL("../page/app.js", import.meta.url), "utf8");
    assert.match(html, /id="ph-notif-btn"/);
    assert.match(html, /id="ph-notif-dot"/);
    assert.match(appSrc, /openNotificationsModal/);
  } finally {
    control.setSyncNotifierNow(null);
  }
});

// ---------- 退避重试 / 漂移保护 / 证书轮询 / NS 委派 / 断开清理 ----------

test("transient 500 errors trigger exponential backoff, skip timer triggers, and recover on manual force run", async () => {
  resetAll();
  sync.saveNotifications([]);
  const cfStore = makeCfFakeStore();
  const cfApi = makeCfApi(cfStore);
  const dnsStore = makeDnsFakeStore("clouddns", "cf.tigerflying.top");
  const dnsApi = makeDnsApi(dnsStore);
  const { cfAccount, dnsAccount } = makeAccounts();
  const cfg = makeSampleConfig({ preferredIps: { ips: ["104.16.34.1"] } });
  const verifyDoh = async () => ["104.16.34.1"];

  dnsStore.failNext = { op: "add", result: { ok: false, status: 500, error: "ClouDNS 500 服务暂时不可用" } };
  const firstFail = await sync.reconcileNow({ cfg, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, trigger: "timer", force: false });
  assert.ok(["error", "partial"].includes(firstFail.status));
  assert.equal(firstFail.backoffMs, 5000);
  const rt1 = sync.getSyncRuntime();
  assert.equal(rt1.consecutiveFailures, 1);
  assert.ok(rt1.nextRetryAt > Date.now());
  const ov1 = control.getSyncStateNow();
  assert.equal(ov1.consecutiveFailures, 1);
  assert.ok(ov1.retryAt);
  assert.equal(ov1.backoffMs, 5000);

  // 退避期内定时触发被跳过，不调用远端 API
  const callsBefore = dnsStore.calls.length;
  const skipped = await sync.requestSync("timer", { cfg, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh });
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.status, "backoff");
  assert.equal(dnsStore.calls.length, callsBefore);

  // 连续失败升级退避到 15s
  dnsStore.failNext = { op: "add", result: { ok: false, status: 500, error: "ClouDNS 500 服务暂时不可用" } };
  const secondFail = await sync.reconcileNow({ cfg, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, trigger: "timer", force: false });
  assert.equal(secondFail.backoffMs, 15000);
  assert.equal(sync.getSyncRuntime().consecutiveFailures, 2);

  // 手动强制同步可立即重试并恢复
  const recovered = await control.runSyncNow({ cfg, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, force: true });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.status, "synced");
  assert.equal(sync.getSyncRuntime().consecutiveFailures, 0);
  assert.equal(sync.getSyncRuntime().nextRetryAt, 0);
  assert.deepEqual(dnsStore.records.map((r) => r.content), ["104.16.34.1"]);
});

test("24h drift guard pauses automatic repairs after 3 repairs and allows a manual force repair once", async () => {
  resetAll();
  const cfStore = makeCfFakeStore();
  const cfApi = makeCfApi(cfStore);
  const dnsStore = makeDnsFakeStore("clouddns", "cf.tigerflying.top");
  const dnsApi = makeDnsApi(dnsStore);
  const { cfAccount, dnsAccount } = makeAccounts();
  const cfg = makeSampleConfig({ preferredIps: { ips: ["104.16.34.1"] } });
  const verifyDoh = async (host) => dnsStore.records.filter((r) => r.name === host && r.type === "A").map((r) => r.content);

  const initRun = await control.runSyncNow({ cfg, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, force: true });
  assert.equal(initRun.ok, true);
  const key = "clouddns:dns1:cf.tigerflying.top:A:api.cf.tigerflying.top";
  const ledger = sync.loadLedger();
  assert.ok(ledger.resources[key]);
  const now = Date.now();
  ledger.resources[key].driftHistory = [now - 1000, now - 2000, now - 3000];
  ledger.resources[key].driftCount = 3;
  sync.saveLedger(ledger);

  // 外部再次把远端改掉，定时同步触发 24h 修复保护
  dnsStore.records = [{ id: "ext1", zoneName: "cf.tigerflying.top", name: "api.cf.tigerflying.top", type: "A", content: "104.17.9.9", ttl: 300 }];
  const callsBefore = dnsStore.calls.length;
  const paused = await sync.reconcileNow({ cfg, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, trigger: "timer", force: false });
  assert.equal(paused.status, "error");
  assert.match(paused.errors[0].message, /反复修改/);
  assert.equal(paused.errors[0].paused, true);
  assert.equal(dnsStore.calls.length, callsBefore, "paused auto-repair must not write remote");
  assert.deepEqual(dnsStore.records.map((r) => r.content), ["104.17.9.9"]);
  const pausedLedger = sync.loadLedger();
  assert.equal(pausedLedger.resources[key].autoRepairPaused, true);
  accounts.upsertAccount({ id: "cf1", provider: "cloudflare", label: "CF", authType: "token", credentials: { authType: "token", token: "t" } });
  accounts.upsertAccount({ id: "dns1", provider: "clouddns", label: "dns", authType: "api", credentials: { authId: "1", authPassword: "p" } });
  const ov = control.getSyncStateNow();
  assert.match(ov.headline, /反复修改/);
  assert.match(ov.sub, /立即修复|其它工具/);

  // 手动「立即修复」（force）可继续一次
  const forced = await control.runSyncNow({ cfg, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, force: true });
  assert.equal(forced.ok, true);
  assert.equal(forced.status, "synced");
  assert.deepEqual(dnsStore.records.map((r) => r.content), ["104.16.34.1"]);
  const afterLedger = sync.loadLedger();
  assert.equal(afterLedger.resources[key].autoRepairPaused, false);
  assert.ok(afterLedger.resources[key].driftHistory.length >= 4);
});

test("waiting certificate polling follows 10s/30s/1m/5m backoff and resets after cert becomes active", async () => {
  // 纯函数验证等待退避序列
  sync.resetSyncRuntime();
  const cfgWait = makeSampleConfig();
  assert.equal(sync.scheduleNextCheck("waiting", cfgWait, 0), 10_000);
  assert.equal(sync.scheduleNextCheck("waiting", cfgWait, 0), 30_000);
  assert.equal(sync.scheduleNextCheck("waiting", cfgWait, 0), 60_000);
  assert.equal(sync.scheduleNextCheck("waiting", cfgWait, 0), 300_000);
  assert.equal(sync.scheduleNextCheck("waiting", cfgWait, 0), 300_000);
  assert.equal(sync.scheduleNextCheck("synced", cfgWait, 0), 300_000);

  resetAll();
  const oldPoll = process.env.PORTAL_HUB_SYNC_WAIT_POLL_MS;
  process.env.PORTAL_HUB_SYNC_WAIT_POLL_MS = "15";
  try {
    const cfStore = makeCfFakeStore();
    cfStore.cfRecords = [];
    cfStore.customHostnames = [];
    const cfApi = makeCfApi(cfStore);
    const dnsStore = makeDnsFakeStore("clouddns", "cf.tigerflying.top");
    const dnsApi = makeDnsApi(dnsStore);
    const { cfAccount, dnsAccount } = makeAccounts();
    const cfg = makeSampleConfig({ syncConfig: { scopes: { saasPreferred: true } } });
    const verifyDoh = async (host) => dnsStore.records.filter((r) => r.name === host && r.type === "A").map((r) => r.content);

    const w1 = await control.runSyncNow({ cfg, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, force: true });
    assert.equal(w1.status, "waiting");
    assert.equal(sync.getSyncRuntime().waitPollAttempt, 1);
    assert.equal(sync.getSyncRuntime().waitPollDelayMs, 15);
    const next1 = Date.parse(control.getSyncStateNow().nextCheckAt);
    assert.ok(next1 >= Date.now() - 50 && next1 <= Date.now() + 1000);

    const w2 = await control.runSyncNow({ cfg, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, force: true });
    assert.equal(w2.status, "waiting");
    assert.equal(sync.getSyncRuntime().waitPollAttempt, 2);
    assert.equal(sync.getSyncRuntime().waitPollDelayMs, 15);

    // 证书 active 后切换 A 记录并重置等待轮询计数
    cfStore.customHostnames[0].status = "active";
    cfStore.customHostnames[0].ssl.status = "active";
    const active = await control.runSyncNow({ cfg, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, force: true });
    assert.equal(active.ok, true);
    assert.equal(active.status, "synced");
    assert.equal(sync.getSyncRuntime().waitPollAttempt, 0);
    assert.equal(sync.getSyncRuntime().waitPollDelayMs, 0);
    assert.deepEqual(dnsStore.records.filter((r) => r.type === "A").map((r) => r.content).sort(), ["104.16.28.1", "104.16.32.1", "104.16.34.1"]);
  } finally {
    if (oldPoll === undefined) delete process.env.PORTAL_HUB_SYNC_WAIT_POLL_MS;
    else process.env.PORTAL_HUB_SYNC_WAIT_POLL_MS = oldPoll;
  }
});

test("ClouDNS discovery reports NS delegation status non-blockingly via injectable lookup", async () => {
  const cfApi = {
    listZones: async () => ({ ok: true, result: [{ id: "z1", name: "tigerflying.top" }] }),
    listAccounts: async () => ({ ok: true, result: [{ id: "acc1", name: "Tiger" }] }),
    listTunnels: async () => ({ ok: true, result: [{ id: "8f3c2a1b-1111-2222-3333-abcdefabcdef", name: "portal-hub" }] }),
    listDnsRecords: async () => ({ ok: true, result: [{ id: "r1", name: "gw.tigerflying.top", type: "CNAME", content: "8f3c2a1b-1111-2222-3333-abcdefabcdef.cfargotunnel.com", proxied: true }] }),
    getFallbackOrigin: async () => ({ ok: false, code: 1456, error: "SaaS not enabled" }),
  };
  const zoneNs = ["dns1.clouddns.test", "dns2.clouddns.test"];
  const dnsApi = {
    listZones: async () => ({ ok: true, result: [{ id: "cf.tigerflying.top", name: "cf.tigerflying.top" }] }),
    listRecords: async () => ({ ok: true, result: [
      { id: "a1", name: "api.cf.tigerflying.top", type: "A", content: "104.16.34.1" },
    ] }),
    getZoneNs: async (zone) => ({ ok: true, result: zone === "cf.tigerflying.top" ? zoneNs : [] }),
  };
  const cfAccount = { id: "cf1", provider: "cloudflare" };
  const dnsAccount = { id: "dns1", provider: "clouddns" };

  const wrongNs = await discover.discoverFromApis({
    cfApi, dnsApi, cfAccount, dnsAccount, config: {},
    nsLookup: async () => ["ns1.other-registrar.test", "ns2.other-registrar.test"],
  });
  assert.equal(wrongNs.ok, true);
  assert.equal(wrongNs.ns.delegated, false);
  assert.match(wrongNs.ns.note, /未委派/);
  assert.ok(wrongNs.evidence.some((ev) => ev.field === "dnsNs" && /未委派/.test(ev.detail)));
  assert.equal(wrongNs.candidate.permanentDomain, "gw.tigerflying.top"); // 不阻塞发现

  const rightNs = await discover.discoverFromApis({
    cfApi, dnsApi, cfAccount, dnsAccount, config: {},
    nsLookup: async () => zoneNs,
  });
  assert.equal(rightNs.ns.delegated, true);
  assert.match(rightNs.ns.note, /已委派/);

  const offline = await discover.discoverFromApis({
    cfApi, dnsApi, cfAccount, dnsAccount, config: {},
    nsLookup: async () => { throw new Error("ENOTFOUND"); },
  });
  assert.equal(offline.ok, true);
  assert.equal(offline.ns.delegated, null);
  assert.match(offline.ns.note, /未能在线校验/);
});

test("disconnect cleanup plan lists only managed Hub resources, requires confirmation, and never touches unmanaged records", async () => {
  resetAll();
  const cfStore = makeCfFakeStore();
  cfStore.cfRecords = [];
  const cfApi = makeCfApi(cfStore);
  const dnsStore = makeDnsFakeStore("clouddns", "cf.tigerflying.top");
  const dnsStoreApi = makeDnsApi(dnsStore);
  const verifyDoh = async (host) => dnsStore.records.filter((r) => r.name === host && r.type === "A").map((r) => r.content);

  accounts.upsertAccount({ id: "cf1", provider: "cloudflare", label: "CF", authType: "token", credentials: { authType: "token", token: "cf-token" } });
  accounts.upsertAccount({ id: "dns1", provider: "clouddns", label: "dns", authType: "api", credentials: { authId: "1", authPassword: "p" } });
  const cfAccount = accounts.getCloudflareAccountRaw();
  const dnsAccount = accounts.getDnsAccountRaw();
  const cfg = makeSampleConfig({ preferredIps: { ips: ["104.16.34.1"] } });
  const run = await control.runSyncNow({ cfg, cfAccount, dnsAccount, cfApi, dnsApi: dnsStoreApi, verifyDoh, force: true });
  assert.equal(run.ok, true);
  // 加入一条未托管记录
  dnsStore.records.push({ id: "unmanaged1", zoneName: "cf.tigerflying.top", name: "www.cf.tigerflying.top", type: "A", content: "9.9.9.9", ttl: 300 });

  const plan = sync.planAccountCleanup("dns1");
  assert.equal(plan.items.length, 1);
  assert.equal(plan.items[0].recordType, "A");
  assert.equal(plan.items.some((x) => x.name === "www.cf.tigerflying.top"), false);

  // 第一次只返回清理计划，不删除账号与远端
  const stage1 = await control.disconnectAccountNow("dns1", { cleanup: true, dnsApi: dnsStoreApi });
  assert.equal(stage1.ok, true);
  assert.equal(stage1.cleanup.needsConfirm, true);
  assert.equal(stage1.cleanup.items.length, 1);
  assert.ok(accounts.getAccountRaw("dns1"), "account kept until cleanup confirm");
  assert.equal(dnsStore.records.some((r) => r.name === "api.cf.tigerflying.top"), true);

  // 二次确认后执行清理：只删托管 A 记录，不动未托管记录
  const stage2 = await control.disconnectAccountNow("dns1", { cleanup: true, cleanupConfirm: true, dnsApi: dnsStoreApi });
  assert.equal(stage2.ok, true);
  assert.equal(stage2.cleanup.stage, "done");
  assert.equal(stage2.cleanup.deleted.length, 1);
  assert.equal(dnsStore.records.some((r) => r.name === "api.cf.tigerflying.top"), false);
  assert.equal(dnsStore.records.some((r) => r.id === "unmanaged1"), true, "unmanaged record must not be touched");
  assert.equal(accounts.getAccountRaw("dns1"), null);
  assert.equal(Boolean(sync.loadLedger().resources["clouddns:dns1:cf.tigerflying.top:A:api.cf.tigerflying.top"]), false);
  assert.ok(accounts.getAccountRaw("cf1"), "other account untouched");
});

test("deriveAutoFill skips other-tunnel CNAMEs, records wildcards separately, keeps hub-ingress note and prefers api.* with most A records", () => {
  const cand = discover.deriveAutoFill({
    cfAccount: { id: "cf1", provider: "cloudflare" },
    dnsAccount: { id: "dns1", provider: "clouddns" },
    zones: [{ id: "z1", name: "tigerflying.top" }],
    tunnels: [{ id: "aaaa0001-0000-0000-0000-000000000001", name: "portal-hub" }, { id: "bbbb0002-0000-0000-0000-000000000002", name: "other" }],
    cfRecords: [
      { id: "p", name: "gw.tigerflying.top", type: "CNAME", content: "aaaa0001-0000-0000-0000-000000000001.cfargotunnel.com" },
      { id: "i1", name: "img.tigerflying.top", type: "CNAME", content: "aaaa0001-0000-0000-0000-000000000001.cfargotunnel.com", comment: "portal-hub ingress" },
      { id: "i2", name: "other.tigerflying.top", type: "CNAME", content: "bbbb0002-0000-0000-0000-000000000002.cfargotunnel.com" },
      { id: "w1", name: "*.tigerflying.top", type: "CNAME", content: "aaaa0001-0000-0000-0000-000000000001.cfargotunnel.com" },
    ],
    dnsZones: [{ id: "cf.tigerflying.top", name: "cf.tigerflying.top" }],
    dnsRecords: [
      { id: "a1", zoneName: "cf.tigerflying.top", name: "www.tigerflying.top", type: "A", content: "104.16.1.1" },
      { id: "a2", zoneName: "cf.tigerflying.top", name: "api-b.tigerflying.top", type: "A", content: "104.16.2.1" },
      { id: "a3", zoneName: "cf.tigerflying.top", name: "api-a.tigerflying.top", type: "A", content: "104.16.3.1" },
      { id: "a4", zoneName: "cf.tigerflying.top", name: "api-a.tigerflying.top", type: "A", content: "104.16.3.2" },
    ],
    existingConfig: {},
  });

  assert.equal(cand.permanentDomain, "gw.tigerflying.top");
  assert.equal(cand.tunnel.id, "aaaa0001-0000-0000-0000-000000000001");
  // 仅保留同隧道显式 CNAME；其它隧道与通配符不进入 ingressRules
  assert.deepEqual(cand.ingressRules.map((r) => r.hostname), ["img.tigerflying.top"]);
  assert.equal(cand.ingressRules[0].note, "portal-hub ingress");
  assert.deepEqual(cand.wildcards, ["*.tigerflying.top"]);
  // 优选入口优先 api.* 且 A 记录最多的主机
  assert.equal(cand.preferredIps.host, "api-a.tigerflying.top");
  assert.deepEqual(cand.preferredIps.ips, ["104.16.3.1", "104.16.3.2"]);
  const ev = cand.evidence.find((e) => e.field === "ingressRules");
  assert.match(ev.detail, /其它隧道/);
  assert.match(ev.detail, /通配符/);
});

test("page bundle and panel wire P1 wizard, notifications, rollback and cleanup confirm UI", () => {
  const html = readFileSync(new URL("../page/index.html", import.meta.url), "utf8");
  const app = readFileSync(new URL("../page/app.js", import.meta.url), "utf8");
  const css = readFileSync(new URL("../page/style.css", import.meta.url), "utf8");
  const panel = readFileSync(new URL("../panel.mjs", import.meta.url), "utf8");
  assert.match(html, /id="ph-notif-btn"/);
  assert.match(app, /wizard-steps/);
  assert.match(app, /openWizardModal/);
  assert.match(app, /sync-rollback/);
  assert.match(app, /sync-notify-read/);
  assert.match(css, /\.wizard-step/);
  assert.match(panel, /data-as-rollback/);
  assert.match(panel, /cleanupConfirm: true/);
  assert.match(panel, /as-notifications/);
  assert.match(panel, /as-history/);
});
