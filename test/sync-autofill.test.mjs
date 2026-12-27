// Portal Hub — v3.2.0 账号登录（仅本机凭据）、只读发现自动填充与 DNS / SaaS 同步引擎测试
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const tempHome = mkdtempSync(join(tmpdir(), "portal-hub-sync-test-"));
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
process.env.PORTAL_HUB_CF_OAUTH_CLIENT_ID = "test-cf-client-id";
process.env.PORTAL_HUB_CF_OAUTH_AUTHORIZE_URL = "https://dash.cloudflare.com/oauth2/auth";
process.env.PORTAL_HUB_CF_OAUTH_TOKEN_URL = "https://dash.cloudflare.com/oauth2/token";
process.env.PORTAL_HUB_CF_API_BASE = "https://cf.test/api";
process.env.PORTAL_HUB_CLOUDNS_API_BASE = "https://clouddns.test";

mkdirSync(join(tempHome, ".cache", "magpie"), { recursive: true });
mkdirSync(join(tempHome, ".cloudflared"), { recursive: true });

const accounts = await import("../accounts.mjs");
const cfProvider = await import("../providers/cloudflare.mjs");
const cdProvider = await import("../providers/clouddns.mjs");
const registry = await import("../providers/registry.mjs");
const discover = await import("../discover.mjs");
const sync = await import("../sync.mjs");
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

function resetLedgerAndRuntime() {
  try { sync.stopSyncScheduler(); } catch {}
  sync.resetSyncRuntime();
  sync.saveLedger({ version: 1, resources: {}, lastRun: null });
}

function makeStores() {
  return {
    zones: [{ id: "z1", name: "tigerflying.top", status: "active" }],
    cfAccountId: "acc1",
    tunnels: [{ id: "8f3c2a1b-1111-2222-3333-abcdefabcdef", name: "portal-hub" }],
    cfRecords: [
      {
        id: "r_gw",
        zoneId: "z1",
        name: "gw.tigerflying.top",
        type: "CNAME",
        content: "8f3c2a1b-1111-2222-3333-abcdefabcdef.cfargotunnel.com",
        proxied: true,
        ttl: 1,
      },
    ],
    dnsZone: "cf.tigerflying.top",
    dnsRecords: [],
    saasAvailable: true,
    fallbackOrigin: "",
    customHostnames: [],
    nextId: 1,
    calls: [],
    authFail: null,
  };
}

function makeFakeApis(store) {
  let seq = 100;
  const cfApi = {
    provider: "cloudflare",
    verifyToken: async () => ({ ok: true }),
    listZones: async () => {
      store.calls.push({ op: "cf_listZones" });
      if (store.authFail === "cf-zone") return { ok: false, status: 401, error: "invalid token" };
      return { ok: true, result: store.zones };
    },
    listTunnels: async () => ({ ok: true, result: store.tunnels }),
    listDnsRecords: async (zoneId) => {
      store.calls.push({ op: "cf_listDnsRecords", zoneId });
      if (store.authFail === "cf") return { ok: false, status: 401, error: "Invalid API Token" };
      return { ok: true, result: store.cfRecords.filter((r) => !r.zoneId || r.zoneId === zoneId) };
    },
    createDnsRecord: async (zoneId, rec) => {
      store.calls.push({ op: "cf_createDns", zoneId, rec: { ...rec } });
      const id = `cf_rec_${++seq}`;
      store.cfRecords.push({ id, zoneId, ...rec, name: String(rec.name || "").toLowerCase() });
      return { ok: true, result: { id, ...rec } };
    },
    updateDnsRecord: async (zoneId, recordId, rec) => {
      store.calls.push({ op: "cf_updateDns", zoneId, recordId, rec: { ...rec } });
      const idx = store.cfRecords.findIndex((r) => r.id === recordId);
      if (idx >= 0) store.cfRecords[idx] = { ...store.cfRecords[idx], ...rec, id: recordId, zoneId };
      return { ok: true, result: { id: recordId, ...rec } };
    },
    deleteDnsRecord: async (zoneId, recordId) => {
      store.calls.push({ op: "cf_deleteDns", zoneId, recordId });
      store.cfRecords = store.cfRecords.filter((r) => r.id !== recordId);
      return { ok: true, result: { id: recordId } };
    },
    getFallbackOrigin: async (zoneId) => {
      store.calls.push({ op: "cf_getFallback", zoneId });
      if (!store.saasAvailable) return { ok: false, status: 400, code: 1456, error: "Cloudflare for SaaS not enabled" };
      return { ok: true, result: { origin: store.fallbackOrigin || null } };
    },
    setFallbackOrigin: async (zoneId, origin) => {
      store.calls.push({ op: "cf_setFallback", zoneId, origin });
      store.fallbackOrigin = origin;
      return { ok: true, result: { origin } };
    },
    listCustomHostnames: async (zoneId) => {
      store.calls.push({ op: "cf_listCustomHostnames", zoneId });
      return { ok: true, result: store.customHostnames };
    },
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
      store.calls.push({ op: "cf_getCustomHostname", zoneId, id });
      const ch = store.customHostnames.find((c) => c.id === id) || null;
      return ch ? { ok: true, result: ch } : { ok: false, status: 404, error: "not found" };
    },
    deleteCustomHostname: async (zoneId, id) => {
      store.calls.push({ op: "cf_deleteCustomHostname", zoneId, id });
      store.customHostnames = store.customHostnames.filter((c) => c.id !== id);
      return { ok: true };
    },
  };

  const fullName = (host, zone) => {
    const h = String(host || "").toLowerCase().replace(/\.$/, "");
    const z = String(zone || "").toLowerCase().replace(/\.$/, "");
    if (!h || h === "@") return z;
    if (h === z || h.endsWith(`.${z}`)) return h;
    return `${h}.${z}`;
  };
  const dnsApi = {
    provider: "clouddns",
    verify: async () => ({ ok: true, result: [{ name: store.dnsZone }] }),
    listZones: async () => ({ ok: true, result: [{ id: store.dnsZone, name: store.dnsZone }] }),
    listRecords: async (zone) => {
      store.calls.push({ op: "dns_listRecords", zone });
      if (store.authFail === "dns") return { ok: false, status: 401, error: "ClouDNS auth failed" };
      return { ok: true, result: store.dnsRecords.filter((r) => !r.zoneName || r.zoneName === zone).map((r) => ({ ...r })) };
    },
    addRecord: async (zone, rec) => {
      const name = fullName(rec.host || rec.name, zone);
      store.calls.push({ op: "addRecord", zone, host: rec.host, name, type: rec.type, value: rec.value, ttl: rec.ttl });
      const id = `dns_rec_${++seq}`;
      store.dnsRecords.push({
        id,
        zoneName: zone,
        name,
        type: String(rec.type || "A").toUpperCase(),
        content: String(rec.value ?? rec.content ?? ""),
        ttl: Number(rec.ttl) || 60,
      });
      return { ok: true, result: { id, name, type: rec.type, content: rec.value, ttl: rec.ttl } };
    },
    deleteRecord: async (zone, id) => {
      store.calls.push({ op: "deleteRecord", zone, id });
      store.dnsRecords = store.dnsRecords.filter((r) => r.id !== id);
      return { ok: true, result: { status: "Success" } };
    },
  };
  return { cfApi, dnsApi };
}

function makeSampleConfig(overrides = {}) {
  const base = {
    permanentDomain: "gw.tigerflying.top",
    preferredIps: {
      host: "api.cf.tigerflying.top",
      ips: ["104.16.34.1", "104.16.28.1", "104.16.32.1"],
      baselineMs: 120,
    },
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
  if (overrides.preferredIps) {
    overrides.preferredIps = { ...base.preferredIps, ...overrides.preferredIps };
  }
  return { ...base, ...overrides };
}

function makeAccounts(cfId = "cf1", dnsId = "dns1") {
  return {
    cfAccount: { id: cfId, provider: "cloudflare", kind: "cloudflare", label: "CF Test", authType: "token", status: "connected", credentials: { authType: "token", token: "cf-token-secret" }, zones: [{ id: "z1", name: "tigerflying.top" }] },
    dnsAccount: { id: dnsId, provider: "clouddns", kind: "dns", label: "dns***", authType: "api", status: "connected", credentials: { authId: "dns-id", authPassword: "dns-pass-secret" }, zones: [{ id: "cf.tigerflying.top", name: "cf.tigerflying.top" }] },
  };
}

// ---------- 1. 本地凭据存储与脱敏 ----------

test("accounts store keeps credentials only in local 0600 JSON file and sanitizes public views", () => {
  accounts.clearAccounts();
  const expectedFile = join(tempHome, ".config", "magpie", "portal-hub-accounts.json");
  assert.equal(accounts.getAccountsFilePath(), expectedFile);

  const savedCf = accounts.upsertAccount({
    provider: "cloudflare",
    label: "测试账号",
    authType: "token",
    credentials: { authType: "token", token: "cf-secret-token-123" },
    zones: [{ id: "z1", name: "example.com", status: "active" }],
  });
  accounts.upsertAccount({
    provider: "clouddns",
    label: "dns***",
    authType: "api",
    credentials: { authId: "12345", authPassword: "cd-secret-pass-456" },
  });

  assert.ok(existsSync(expectedFile), "accounts file created at ~/.config/magpie");
  const rawFile = readFileSync(expectedFile, "utf8");
  assert.match(rawFile, /cf-secret-token-123/);
  assert.match(rawFile, /cd-secret-pass-456/);

  assert.equal(savedCf.credentials, undefined);
  const pub = accounts.listAccountsPublic();
  assert.equal(pub.length, 2);
  const pubText = JSON.stringify(pub);
  assert.ok(!pubText.includes("cf-secret-token-123"));
  assert.ok(!pubText.includes("cd-secret-pass-456"));
  assert.equal(pub[0].zones[0].name, "example.com");

  const overview = accounts.getAccountsOverview();
  assert.equal(overview.connected.cloudflare, true);
  assert.equal(overview.connected.clouddns, true);
  assert.equal(overview.storage.localOnly, true);
  assert.equal(overview.storage.cloudBackup, false);
  assert.equal(overview.storage.file, "~/.config/magpie/portal-hub-accounts.json");

  const removed = accounts.removeAccount(savedCf.id);
  assert.ok(removed);
  assert.equal(accounts.listAccountsPublic().length, 1);
  accounts.clearAccounts();
});

// ---------- 2. Cloudflare OAuth 2.0 + PKCE ----------

test("Cloudflare OAuth 2.0 PKCE starts authorization, exchanges code server-side, and is one-time", async () => {
  accounts.clearAccounts();
  const started = control.startAccountConnectNow("cloudflare", "oauth", { panelPort: 3455 });
  assert.equal(started.ok, true);
  assert.equal(started.configured, true);
  const authUrl = new URL(started.authorizeUrl);
  assert.equal(authUrl.searchParams.get("response_type"), "code");
  assert.equal(authUrl.searchParams.get("client_id"), "test-cf-client-id");
  assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
  assert.ok(authUrl.searchParams.get("code_challenge"));
  assert.equal(authUrl.searchParams.get("state"), started.state);
  assert.equal(authUrl.searchParams.get("redirect_uri"), "http://127.0.0.1:3455/oauth/cloudflare/callback");

  const session = accounts.consumeOAuthSession(started.state);
  assert.ok(session && session.verifier && session.verifier.length >= 40);
  assert.equal(accounts.consumeOAuthSession(started.state), null, "state is single-use");

  // 重新发起一次用于回调交换
  const started2 = control.startAccountConnectNow("cloudflare", "oauth", { panelPort: 3455 });
  let tokenBody = null;
  const fakeFetch = async (url, init = {}) => {
    const u = String(url);
    if (u === "https://dash.cloudflare.com/oauth2/token") {
      tokenBody = new URLSearchParams(String(init.body || ""));
      return jsonRes(200, { access_token: "oauth-access-token-xyz", refresh_token: "oauth-refresh-xyz", expires_in: 3600 });
    }
    if (u.startsWith("https://cf.test/api/zones")) {
      return jsonRes(200, { success: true, result: [{ id: "z1", name: "tigerflying.top", status: "active" }], result_info: { total_pages: 1 } });
    }
    if (u.startsWith("https://cf.test/api/accounts")) {
      return jsonRes(200, { success: true, result: [{ id: "acc1", name: "Tiger" }] });
    }
    if (u.includes("/cfd_tunnel")) {
      return jsonRes(200, { success: true, result: [{ id: "8f3c2a1b-1111-2222-3333-abcdefabcdef", name: "portal-hub" }] });
    }
    if (u.includes("/dns_records")) {
      return jsonRes(200, {
        success: true,
        result: [
          { id: "r1", name: "gw.tigerflying.top", type: "CNAME", content: "8f3c2a1b-1111-2222-3333-abcdefabcdef.cfargotunnel.com", proxied: true },
        ],
        result_info: { total_pages: 1 },
      });
    }
    return jsonRes(404, { success: false, errors: [{ code: 404, message: "not found" }] });
  };

  const cb = await control.handleOAuthCallbackNow("cloudflare", { code: "auth-code-1", state: started2.state }, { fetchImpl: fakeFetch });
  assert.equal(cb.ok, true);
  assert.ok(tokenBody);
  assert.equal(tokenBody.get("grant_type"), "authorization_code");
  assert.equal(tokenBody.get("code"), "auth-code-1");
  assert.equal(tokenBody.get("client_id"), "test-cf-client-id");
  assert.ok(tokenBody.get("code_verifier"));
  assert.ok(tokenBody.get("redirect_uri").endsWith("/oauth/cloudflare/callback"));

  const raw = accounts.getCloudflareAccountRaw();
  assert.ok(raw);
  assert.equal(raw.authType, "oauth");
  assert.equal(raw.credentials.accessToken, "oauth-access-token-xyz");
  assert.equal(raw.status, "connected");
  assert.ok(raw.zones.some((z) => z.name === "tigerflying.top"));
  assert.equal(JSON.stringify(accounts.listAccountsPublic()).includes("oauth-access-token-xyz"), false);

  const replay = await control.handleOAuthCallbackNow("cloudflare", { code: "auth-code-1", state: started2.state }, { fetchImpl: fakeFetch });
  assert.equal(replay.ok, false);
  assert.match(replay.error, /state/);

  // 未配置 OAuth 客户端时回退标记
  const oldClientId = process.env.PORTAL_HUB_CF_OAUTH_CLIENT_ID;
  delete process.env.PORTAL_HUB_CF_OAUTH_CLIENT_ID;
  try {
    const noClient = control.startAccountConnectNow("cloudflare", "oauth");
    assert.equal(noClient.ok, false);
    assert.equal(noClient.needsCredentials, true);
  } finally {
    process.env.PORTAL_HUB_CF_OAUTH_CLIENT_ID = oldClientId;
  }
  accounts.clearAccounts();
});

// ---------- 3. Provider 适配器 ----------

test("Cloudflare and ClouDNS providers use expected endpoints, auth headers and error mapping", async () => {
  const requests = [];
  const cfFetch = async (url, init = {}) => {
    const u = new URL(String(url));
    requests.push({ url: u, method: init.method || "GET", headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
    if (u.pathname.endsWith("/user/tokens/verify")) {
      return jsonRes(200, { success: true, result: { status: "active" } });
    }
    if (u.pathname.endsWith("/zones")) {
      return jsonRes(200, { success: true, result: [{ id: "z1", name: "tigerflying.top", status: "active" }], result_info: { total_pages: 1 } });
    }
    if (u.pathname.endsWith("/custom_hostnames/fallback_origin")) {
      return jsonRes(400, { success: false, errors: [{ code: 1456, message: "SaaS not enabled" }] });
    }
    if (u.pathname.endsWith("/dns_records") && (init.method || "GET") === "POST") {
      return jsonRes(200, { success: true, result: { id: "rec_new", ...JSON.parse(init.body) } });
    }
    return jsonRes(200, { success: true, result: [] });
  };
  const cfApi = cfProvider.createCloudflareApi({ authType: "token", token: "cf-token-1" }, { fetchImpl: cfFetch, baseUrl: "https://cf.test/api" });
  const verify = await cfApi.verifyToken();
  assert.equal(verify.ok, true);
  assert.equal(requests[0].headers.authorization, "Bearer cf-token-1");
  const zones = await cfApi.listZones();
  assert.equal(zones.result[0].name, "tigerflying.top");
  const created = await cfApi.createDnsRecord("z1", { type: "A", name: "api.cf.tigerflying.top", content: "104.16.34.1", ttl: 60, proxied: false });
  assert.equal(created.ok, true);
  assert.equal(created.result.id, "rec_new");
  const fb = await cfApi.getFallbackOrigin("z1");
  assert.equal(fb.ok, false);
  assert.equal(fb.code, 1456);
  assert.match(fb.error, /Cloudflare for SaaS/);
  assert.match(fb.advice, /Custom Hostnames/);

  const cdRequests = [];
  const cdFetch = async (url) => {
    const u = new URL(String(url));
    cdRequests.push(u);
    assert.equal(u.searchParams.get("auth-id"), "9001");
    assert.equal(u.searchParams.get("auth-password"), "cd-pass");
    if (u.pathname === "/dns/list-zones.json") {
      return jsonRes(200, { "cf.tigerflying.top": { name: "cf.tigerflying.top", type: "master" } });
    }
    if (u.pathname === "/dns/records.json") {
      return jsonRes(200, {
        r1: { id: "r1", type: "A", host: "api", "record-value": "104.16.34.1", ttl: 60 },
        r2: { id: "r2", type: "A", host: "api", "record-value": "104.16.28.1", ttl: 60 },
      });
    }
    if (u.pathname === "/dns/add-record.json") {
      return jsonRes(200, { status: "Success", id: "new_r3" });
    }
    if (u.pathname === "/dns/delete-record.json") {
      return jsonRes(200, { status: "Success" });
    }
    return jsonRes(200, { status: "Failed" });
  };
  const cdApi = cdProvider.createCloudDnsApi({ authId: "9001", authPassword: "cd-pass" }, { fetchImpl: cdFetch, baseUrl: "https://clouddns.test" });
  assert.equal((await cdApi.verify()).ok, true);
  const cdZones = await cdApi.listZones();
  assert.equal(cdZones.result[0].name, "cf.tigerflying.top");
  const recs = await cdApi.listRecords("cf.tigerflying.top");
  assert.equal(recs.result.length, 2);
  assert.equal(recs.result[0].name, "api.cf.tigerflying.top");
  assert.equal(recs.result[0].content, "104.16.34.1");
  const added = await cdApi.addRecord("cf.tigerflying.top", { type: "A", host: "api", value: "104.16.32.1", ttl: 60 });
  assert.equal(added.ok, true);
  assert.equal(added.result.id, "new_r3");
  assert.equal(cdRequests.some((u) => u.pathname === "/dns/add-record.json"), true);

  assert.equal(registry.getProviderMeta("clouddns").label, "ClouDNS");
  assert.equal(registry.createProviderApi("cloudflare", { token: "x" }).provider, "cloudflare");
});

// ---------- 4. 只读发现与自动填充 ----------

test("deriveAutoFill and compareAutoFill infer main domain, tunnel, ingress and preferred IPs from account resources", () => {
  const cfAccount = { id: "cf1", provider: "cloudflare", label: "CF" };
  const dnsAccount = { id: "dns1", provider: "clouddns", label: "dns***" };
  const input = {
    cfAccount,
    dnsAccount,
    zones: [{ id: "z1", name: "tigerflying.top" }],
    tunnels: [{ id: "8f3c2a1b-1111-2222-3333-abcdefabcdef", name: "portal-hub" }],
    cfRecords: [
      { id: "r1", name: "gw.tigerflying.top", type: "CNAME", content: "8f3c2a1b-1111-2222-3333-abcdefabcdef.cfargotunnel.com", proxied: true },
      { id: "r2", name: "alt.tigerflying.top", type: "CNAME", content: "8f3c2a1b-1111-2222-3333-abcdefabcdef.cfargotunnel.com", proxied: true },
    ],
    saas: { available: true, fallbackOrigin: "gw.tigerflying.top", customHostnames: [] },
    dnsZones: [{ id: "cf.tigerflying.top", name: "cf.tigerflying.top" }],
    dnsRecords: [
      { id: "a1", zoneName: "cf.tigerflying.top", name: "api.cf.tigerflying.top", type: "A", content: "104.16.34.1" },
      { id: "a2", zoneName: "cf.tigerflying.top", name: "api.cf.tigerflying.top", type: "A", content: "104.16.28.1" },
      { id: "a3", zoneName: "cf.tigerflying.top", name: "api.cf.tigerflying.top", type: "A", content: "104.16.32.1" },
      { id: "a4", zoneName: "cf.tigerflying.top", name: "old.cf.tigerflying.top", type: "A", content: "1.2.3.4" },
    ],
    existingConfig: {},
  };
  const cand = discover.deriveAutoFill(input);
  assert.equal(cand.permanentDomain, "gw.tigerflying.top");
  assert.equal(cand.tunnel.name, "portal-hub");
  assert.equal(cand.tunnel.id, "8f3c2a1b-1111-2222-3333-abcdefabcdef");
  assert.deepEqual(cand.ingressRules.map((r) => r.hostname), ["alt.tigerflying.top"]);
  assert.equal(cand.preferredIps.host, "api.cf.tigerflying.top");
  assert.deepEqual(cand.preferredIps.ips, ["104.16.34.1", "104.16.28.1", "104.16.32.1"]);
  assert.equal(cand.bindings.zoneId, "z1");
  assert.equal(cand.bindings.dnsZone, "cf.tigerflying.top");
  assert.equal(cand.bindings.dnsProvider, "clouddns");
  assert.ok(cand.evidence.length >= 4);
  assert.ok(cand.evidence.some((ev) => ev.field === "preferredIps" && /104\.16\.34\.1/.test(ev.detail)));

  // 空本机：所有字段为 new，推荐采用发现值，requiresConfirm=true
  const emptyDiff = discover.compareAutoFill({}, cand);
  assert.equal(emptyDiff.localEmpty, true);
  assert.equal(emptyDiff.requiresConfirm, true);
  for (const f of ["permanentDomain", "preferredHost", "preferredIps", "ingressRules", "tunnel"]) {
    const it = emptyDiff.items.find((x) => x.field === f);
    assert.equal(it.status, "new");
    assert.equal(it.recommended, "discovered");
  }

  // 本机已有不同值：默认保留本机
  const localCfg = {
    permanentDomain: "old.example.com",
    preferredIps: { host: "api.cf.tigerflying.top", ips: ["104.16.34.1"] },
    ingressRules: [],
    syncConfig: { bindings: {} },
  };
  const conflictDiff = discover.compareAutoFill(localCfg, cand);
  assert.equal(conflictDiff.hasConflict, true);
  assert.equal(conflictDiff.requiresConfirm, true);
  const pd = conflictDiff.items.find((x) => x.field === "permanentDomain");
  assert.equal(pd.status, "diff");
  assert.equal(pd.recommended, "local");

  // 默认选择：只填充本机为空的字段，保留本机已有不同值（含 preferredIps）
  const appliedDefault = discover.applyAutoFillSelection({ candidate: cand, localConfig: localCfg });
  assert.equal(appliedDefault.config.permanentDomain, "old.example.com");
  assert.ok(!appliedDefault.applied.includes("permanentDomain"));
  assert.ok(!appliedDefault.applied.includes("preferredIps"), "diff fields must preserve local by default");
  assert.deepEqual(appliedDefault.config.preferredIps.ips, ["104.16.34.1"]);
  assert.ok(appliedDefault.applied.includes("ingressRules"));
  assert.ok(appliedDefault.applied.includes("tunnel"));
  assert.equal(appliedDefault.config.syncConfig.bindings.dnsZone, "cf.tigerflying.top");

  // 显式选择以账号为准才覆盖本机
  const appliedOverride = discover.applyAutoFillSelection({
    candidate: cand,
    localConfig: localCfg,
    selection: { permanentDomain: "discovered", preferredIps: "discovered" },
  });
  assert.equal(appliedOverride.config.permanentDomain, "gw.tigerflying.top");
  assert.ok(appliedOverride.applied.includes("permanentDomain"));
  assert.ok(appliedOverride.applied.includes("preferredIps"));
  assert.deepEqual(appliedOverride.config.preferredIps.ips, ["104.16.34.1", "104.16.28.1", "104.16.32.1"]);
});

test("discoverFromApis is read-only, reports evidence and handles auth errors / SaaS degradation", async () => {
  const store = makeStores();
  store.dnsRecords = [
    { id: "a1", zoneName: "cf.tigerflying.top", name: "api.cf.tigerflying.top", type: "A", content: "104.16.34.1" },
    { id: "a2", zoneName: "cf.tigerflying.top", name: "api.cf.tigerflying.top", type: "A", content: "104.16.28.1" },
    { id: "a3", zoneName: "cf.tigerflying.top", name: "api.cf.tigerflying.top", type: "A", content: "104.16.32.1" },
  ];
  const { cfApi, dnsApi } = makeFakeApis(store);
  const res = await discover.discoverFromApis({
    cfApi,
    dnsApi,
    cfAccount: { id: "cf1", provider: "cloudflare" },
    dnsAccount: { id: "dns1", provider: "clouddns" },
    config: {},
  });
  assert.equal(res.ok, true);
  assert.equal(res.candidate.permanentDomain, "gw.tigerflying.top");
  assert.deepEqual(res.candidate.preferredIps.ips, ["104.16.34.1", "104.16.28.1", "104.16.32.1"]);
  assert.equal(res.sources.cloudflare.zones, 1);
  assert.equal(res.sources.dns.provider, "clouddns");
  const writes = store.calls.filter((c) => ["addRecord", "deleteRecord", "cf_createDns", "cf_updateDns", "cf_deleteDns", "cf_setFallback", "cf_createCustomHostname"].includes(c.op));
  assert.deepEqual(writes, [], "discovery must be read-only");

  // SaaS 未启用：降级但不阻塞
  const store2 = makeStores();
  store2.saasAvailable = false;
  const apis2 = makeFakeApis(store2);
  const degraded = await discover.discoverFromApis({
    cfApi: apis2.cfApi,
    dnsApi: apis2.dnsApi,
    cfAccount: { id: "cf1", provider: "cloudflare" },
    dnsAccount: { id: "dns1", provider: "clouddns" },
    config: {},
  });
  assert.equal(degraded.ok, true);
  assert.equal(degraded.candidate.saas.available, false);

  // 认证失效
  const store3 = makeStores();
  store3.authFail = "cf-zone";
  const apis3 = makeFakeApis(store3);
  const expired = await discover.discoverFromApis({
    cfApi: apis3.cfApi,
    dnsApi: apis3.dnsApi,
    cfAccount: { id: "cf1", provider: "cloudflare" },
    dnsAccount: { id: "dns1", provider: "clouddns" },
    config: {},
  });
  assert.equal(expired.ok, false);
  assert.equal(expired.authExpired, true);
  assert.match(expired.error, /401|invalid|token/i);
});

// ---------- 5. 同步引擎 ----------

test("sync engine requires confirmation for unmanaged A record conflict, then replaces with add-before-delete and repairs drift", async () => {
  resetLedgerAndRuntime();
  const store = makeStores();
  // 样例：ClouDNS 侧实际为 104.17.160.128 / 104.19.160.64 / 104.18.192.1
  store.dnsRecords = [
    { id: "old1", zoneName: store.dnsZone, name: "api.cf.tigerflying.top", type: "A", content: "104.17.160.128", ttl: 300 },
    { id: "old2", zoneName: store.dnsZone, name: "api.cf.tigerflying.top", type: "A", content: "104.19.160.64", ttl: 300 },
    { id: "old3", zoneName: store.dnsZone, name: "api.cf.tigerflying.top", type: "A", content: "104.18.192.1", ttl: 300 },
  ];
  const { cfApi, dnsApi } = makeFakeApis(store);
  const { cfAccount, dnsAccount } = makeAccounts();
  const cfg = makeSampleConfig();
  const dohCalls = [];
  const verifyDoh = async (host) => {
    const ips = store.dnsRecords.filter((r) => r.name === host && r.type === "A").map((r) => r.content);
    dohCalls.push({ host, ips });
    return ips;
  };

  // 预览：识别未托管同名不同值冲突
  const preview = await control.previewSyncPlanNow({ cfg, cfAccount, dnsAccount, cfApi, dnsApi });
  assert.equal(preview.ok, true);
  const aItem = preview.plan.items.find((i) => i.kind === "dns_a_set");
  assert.equal(aItem.action, "conflict");
  assert.equal(aItem.requiresConfirm, true);
  const aKey = aItem.key;
  assert.equal(store.calls.some((c) => c.op === "addRecord" || c.op === "deleteRecord"), false, "preview must not write");

  // 未确认：不覆盖未托管记录
  const unconfirmed = await control.runSyncNow({ cfg, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, force: true });
  assert.equal(unconfirmed.ok, false);
  assert.equal(unconfirmed.status, "conflict");
  assert.ok(unconfirmed.conflicts.includes(aKey));
  assert.deepEqual(store.dnsRecords.map((r) => r.content).sort(), ["104.17.160.128", "104.18.192.1", "104.19.160.64"]);
  assert.equal(Boolean(sync.loadLedger().resources[aKey]), false);

  // 首次确认接管：先加后删、回读 + DoH 校验
  store.calls = [];
  const confirmed = await control.runSyncNow({ cfg, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, force: true, confirmations: [aKey] });
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.status, "synced");
  assert.equal(confirmed.dohVerified, true);
  const addIdxs = store.calls.map((c, i) => (c.op === "addRecord" ? i : -1)).filter((i) => i >= 0);
  const delIdxs = store.calls.map((c, i) => (c.op === "deleteRecord" ? i : -1)).filter((i) => i >= 0);
  assert.equal(addIdxs.length, 3);
  assert.equal(delIdxs.length, 3);
  assert.ok(Math.max(...addIdxs) < Math.min(...delIdxs), "A set replacement must add missing before deleting extra");
  assert.deepEqual(store.dnsRecords.filter((r) => r.type === "A").map((r) => r.content).sort(), ["104.16.28.1", "104.16.32.1", "104.16.34.1"]);
  assert.ok(dohCalls.length >= 1 && dohCalls[dohCalls.length - 1].host === "api.cf.tigerflying.top");
  const ledger1 = sync.loadLedger();
  assert.equal(ledger1.resources[aKey].managed, true);
  assert.deepEqual(ledger1.resources[aKey].desired.values, ["104.16.34.1", "104.16.28.1", "104.16.32.1"]);
  assert.equal(ledger1.resources[aKey].stage, "active");
  assert.ok(sync.loadHistory(5).length >= 1);

  // 外部漂移：托管记录自动修复，无需再次确认
  store.dnsRecords = store.dnsRecords.filter((r) => r.type !== "A");
  store.dnsRecords.push(
    { id: "drift1", zoneName: store.dnsZone, name: "api.cf.tigerflying.top", type: "A", content: "104.17.160.128", ttl: 300 },
    { id: "keep1", zoneName: store.dnsZone, name: "api.cf.tigerflying.top", type: "A", content: "104.16.34.1", ttl: 300 }
  );
  store.calls = [];
  const repaired = await control.runSyncNow({ cfg, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, force: true });
  assert.equal(repaired.ok, true);
  assert.equal(repaired.status, "synced");
  assert.deepEqual(store.dnsRecords.filter((r) => r.type === "A").map((r) => r.content).sort(), ["104.16.28.1", "104.16.32.1", "104.16.34.1"]);
  assert.equal(sync.loadLedger().resources[aKey].driftCount, 1);

  // 本地 preferredIps 更新：严格同步新集合（先加后删）
  const cfg2 = makeSampleConfig({ preferredIps: { ips: ["104.16.34.1", "104.16.34.2"] } });
  store.calls = [];
  const updated = await control.runSyncNow({ cfg: cfg2, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, force: true });
  assert.equal(updated.ok, true);
  assert.equal(updated.status, "synced");
  assert.deepEqual(store.dnsRecords.filter((r) => r.type === "A").map((r) => r.content).sort(), ["104.16.34.1", "104.16.34.2"]);
  const add2 = store.calls.map((c, i) => (c.op === "addRecord" ? i : -1)).filter((i) => i >= 0);
  const del2 = store.calls.map((c, i) => (c.op === "deleteRecord" ? i : -1)).filter((i) => i >= 0);
  assert.equal(add2.length, 1);
  assert.equal(del2.length, 2);
  assert.ok(Math.max(...add2) < Math.min(...del2));
});

test("matching unmanaged records are adopted without writes; managed deletes require confirmation", async () => {
  resetLedgerAndRuntime();
  const store = makeStores();
  store.dnsRecords = [
    { id: "a1", zoneName: store.dnsZone, name: "api.cf.tigerflying.top", type: "A", content: "104.16.34.1", ttl: 60 },
    { id: "a2", zoneName: store.dnsZone, name: "api.cf.tigerflying.top", type: "A", content: "104.16.28.1", ttl: 60 },
    { id: "a3", zoneName: store.dnsZone, name: "api.cf.tigerflying.top", type: "A", content: "104.16.32.1", ttl: 60 },
  ];
  const { cfApi, dnsApi } = makeFakeApis(store);
  const { cfAccount, dnsAccount } = makeAccounts();
  const cfg = makeSampleConfig();
  const verifyDoh = async () => ["104.16.34.1", "104.16.28.1", "104.16.32.1"];

  const res = await control.runSyncNow({ cfg, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, force: true });
  assert.equal(res.ok, true);
  assert.equal(res.status, "synced");
  assert.equal(store.calls.some((c) => c.op === "addRecord" || c.op === "deleteRecord"), false, "adopt must not write remote");
  const ledger = sync.loadLedger();
  const aKey = Object.keys(ledger.resources).find((k) => k.includes(":A:api.cf.tigerflying.top"));
  assert.ok(aKey);
  assert.equal(ledger.resources[aKey].managed, true);
  assert.equal(ledger.resources[aKey].remoteIds.length, 3);

  // 本地清空优选入口：托管记录进入待清理（需确认）
  const cfgEmpty = makeSampleConfig({ preferredIps: { host: "", ips: [] } });
  const delPreview = await control.previewSyncPlanNow({ cfg: cfgEmpty, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh });
  const delItem = delPreview.plan.items.find((i) => i.action === "delete");
  assert.ok(delItem && delItem.requiresConfirm === true);
  assert.ok(delItem.key.includes(":A:api.cf.tigerflying.top"));

  store.calls = [];
  const delUnconfirmed = await control.runSyncNow({ cfg: cfgEmpty, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, force: true });
  assert.equal(delUnconfirmed.ok, false);
  assert.equal(delUnconfirmed.status, "conflict");
  assert.equal(store.calls.some((c) => c.op === "deleteRecord"), false);
  assert.equal(store.dnsRecords.length, 3);

  const delConfirmed = await control.runSyncNow({ cfg: cfgEmpty, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, force: true, confirmations: [delItem.key] });
  assert.equal(delConfirmed.ok, true);
  assert.equal(delConfirmed.status, "synced");
  assert.equal(store.calls.filter((c) => c.op === "deleteRecord").length, 3);
  assert.equal(store.dnsRecords.length, 0);
  assert.equal(Boolean(sync.loadLedger().resources[delItem.key]), false);
});

test("two-phase Cloudflare for SaaS waits for Custom Hostname active, writes validation records, then removes temp CNAME and switches A records", async () => {
  resetLedgerAndRuntime();
  const store = makeStores();
  store.dnsRecords = [];
  const { cfApi, dnsApi } = makeFakeApis(store);
  const { cfAccount, dnsAccount } = makeAccounts();
  const cfg = makeSampleConfig({ syncConfig: { scopes: { saasPreferred: true } } });
  const verifyDoh = async (host) => store.dnsRecords.filter((r) => r.name === host && r.type === "A").map((r) => r.content);

  const first = await control.runSyncNow({ cfg, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, force: true });
  assert.equal(first.ok, true);
  assert.equal(first.status, "waiting");
  assert.equal(store.fallbackOrigin, "gw.tigerflying.top");
  assert.equal(store.customHostnames.length, 1);
  // 验证记录：ownership TXT + DCV TXT + 临时 CNAME（因为尚无 A/CNAME）
  const typesWritten = store.dnsRecords.map((r) => `${r.name}|${r.type}|${r.content}`).sort();
  assert.ok(typesWritten.some((x) => x.startsWith("_cf-custom-hostname.api.cf.tigerflying.top|TXT|own-token-1")));
  assert.ok(typesWritten.some((x) => x.startsWith("_acme-challenge.api.cf.tigerflying.top|TXT|dcv-token-1")));
  assert.ok(typesWritten.some((x) => x === "api.cf.tigerflying.top|CNAME|gw.tigerflying.top"));
  assert.equal(store.dnsRecords.some((r) => r.type === "A"), false, "A records must wait until cert active");
  const hostKey = Object.keys(sync.loadLedger().resources).find((k) => k.includes("SAAS_HOST:api.cf.tigerflying.top"));
  assert.ok(hostKey);
  assert.equal(sync.loadLedger().resources[hostKey].stage, "pending_validation");

  // 证书变为 active：第二轮删除临时 CNAME 并添加优选 A 记录
  store.customHostnames[0].status = "active";
  store.customHostnames[0].ssl.status = "active";
  store.calls = [];
  const second = await control.runSyncNow({ cfg, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, force: true });
  assert.equal(second.ok, true);
  assert.equal(second.status, "synced");
  assert.equal(sync.loadLedger().resources[hostKey].stage, "active");
  assert.equal(store.dnsRecords.some((r) => r.type === "CNAME"), false, "temp CNAME removed after active");
  assert.equal(store.dnsRecords.filter((r) => r.type === "TXT").length, 2, "verification TXT records kept");
  assert.deepEqual(store.dnsRecords.filter((r) => r.type === "A").map((r) => r.content).sort(), ["104.16.28.1", "104.16.32.1", "104.16.34.1"]);
});

test("unmanaged same-name CNAME conflicts with desired A set and requires confirmation before replacing", async () => {
  resetLedgerAndRuntime();
  const store = makeStores();
  store.dnsRecords = [
    { id: "cn1", zoneName: store.dnsZone, name: "api.cf.tigerflying.top", type: "CNAME", content: "gw.tigerflying.top", ttl: 300 },
  ];
  const { cfApi, dnsApi } = makeFakeApis(store);
  const { cfAccount, dnsAccount } = makeAccounts();
  const cfg = makeSampleConfig({ preferredIps: { ips: ["104.16.34.1"] } });
  const verifyDoh = async () => ["104.16.34.1"];

  const preview = await control.previewSyncPlanNow({ cfg, cfAccount, dnsAccount, cfApi, dnsApi });
  const aItem = preview.plan.items.find((i) => i.kind === "dns_a_set");
  assert.equal(aItem.action, "conflict");
  assert.equal(aItem.requiresConfirm, true);
  assert.match(aItem.summary, /CNAME/);

  store.calls = [];
  const unconfirmed = await control.runSyncNow({ cfg, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, force: true });
  assert.equal(unconfirmed.status, "conflict");
  assert.equal(store.dnsRecords.some((r) => r.type === "CNAME"), true);

  const confirmed = await control.runSyncNow({ cfg, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh, force: true, confirmations: [aItem.key] });
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.status, "synced");
  const delIdx = store.calls.findIndex((c) => c.op === "deleteRecord" && c.id === "cn1");
  const addIdx = store.calls.findIndex((c) => c.op === "addRecord");
  assert.ok(delIdx >= 0 && addIdx > delIdx, "conflicting CNAME must be removed before adding A records");
  assert.equal(store.dnsRecords.some((r) => r.type === "CNAME"), false);
  assert.deepEqual(store.dnsRecords.filter((r) => r.type === "A").map((r) => r.content), ["104.16.34.1"]);
});

test("blocked plans skip invalid states: SaaS not enabled, 100:: fallback and dangerous gateway ingress port", async () => {
  // 100:: 与危险 ingress 端口（纯函数）
  const cfgInvalid = makeSampleConfig({
    permanentDomain: "100::",
    ingressRules: [{ hostname: "bad.tigerflying.top", service: "http://127.0.0.1:3425" }],
    syncConfig: { scopes: { primaryDns: false, ingressDns: true, saasPreferred: true, syncPreferredIps: false } },
  });
  const desired = sync.buildDesiredState(cfgInvalid);
  const fbItem = desired.find((i) => i.kind === "cf_saas_fallback");
  assert.equal(fbItem.blocked, true);
  assert.match(fbItem.reason, /100::/);
  const ingressItem = desired.find((i) => i.kind === "cf_dns" && i.name === "bad.tigerflying.top");
  assert.equal(ingressItem.blocked, true);
  assert.match(ingressItem.reason, /安全拦截|网关端口/);

  // Cloudflare for SaaS 未启用（1456）
  resetLedgerAndRuntime();
  const store = makeStores();
  store.saasAvailable = false;
  store.dnsRecords = [{ id: "a1", zoneName: store.dnsZone, name: "api.cf.tigerflying.top", type: "A", content: "104.17.160.128" }];
  const { cfApi, dnsApi } = makeFakeApis(store);
  const { cfAccount, dnsAccount } = makeAccounts();
  const cfg = makeSampleConfig({ syncConfig: { scopes: { saasPreferred: true } } });
  const preview = await control.previewSyncPlanNow({ cfg, cfAccount, dnsAccount, cfApi, dnsApi });
  assert.equal(preview.ok, true);
  assert.ok(preview.plan.items.some((i) => i.kind === "cf_saas_fallback" && i.action === "blocked"));
  assert.ok(preview.plan.items.some((i) => i.kind === "cf_saas_host" && i.action === "blocked"));
  assert.ok(preview.plan.items.some((i) => i.kind === "dns_a_set" && i.action === "blocked" && i.waiting));
  store.calls = [];
  accounts.clearAccounts();
  accounts.upsertAccount({ provider: "cloudflare", label: "CF", authType: "token", credentials: { authType: "token", token: "t" } });
  accounts.upsertAccount({ provider: "clouddns", label: "dns", authType: "api", credentials: { authId: "1", authPassword: "p" } });
  const blockedRun = await control.runSyncNow({ cfg, cfAccount, dnsAccount, cfApi, dnsApi, force: true });
  assert.equal(blockedRun.status, "blocked");
  assert.match(blockedRun.message, /Cloudflare for SaaS|Fallback Origin|启用/);
  const forbiddenWrites = store.calls.filter((c) => ["cf_setFallback", "cf_createCustomHostname", "addRecord", "deleteRecord"].includes(c.op));
  assert.deepEqual(forbiddenWrites, [], "blocked plan must not write remote");
  assert.equal(control.getSyncStateNow().status, "blocked");
});

test("preview -> applySyncPlanNow validates planId freshness and applies confirmations; auto-sync disabled skips scheduled triggers", async () => {
  resetLedgerAndRuntime();
  const store = makeStores();
  store.dnsRecords = [
    { id: "old1", zoneName: store.dnsZone, name: "api.cf.tigerflying.top", type: "A", content: "104.17.160.128", ttl: 300 },
  ];
  const { cfApi, dnsApi } = makeFakeApis(store);
  const { cfAccount, dnsAccount } = makeAccounts();
  const cfg = makeSampleConfig({ preferredIps: { ips: ["104.16.34.1"] } });
  const verifyDoh = async () => ["104.16.34.1"];

  const preview = await control.previewSyncPlanNow({ cfg, cfAccount, dnsAccount, cfApi, dnsApi });
  assert.equal(preview.ok, true);
  const aItem = preview.plan.items.find((i) => i.kind === "dns_a_set");
  assert.equal(aItem.action, "conflict");
  const planId = preview.plan.id;
  assert.match(planId, /^plan_/);

  // 错误 planId 被判定为过期计划
  const stale = await control.applySyncPlanNow("plan_wrong_id", [aItem.key], { cfg, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh });
  assert.equal(stale.ok, false);
  assert.equal(stale.status, "stale");
  assert.equal(store.calls.some((c) => c.op === "addRecord" || c.op === "deleteRecord"), false);

  // 正确 planId + 确认项成功应用
  const applied = await control.applySyncPlanNow(planId, [aItem.key], { cfg, cfAccount, dnsAccount, cfApi, dnsApi, verifyDoh });
  assert.equal(applied.ok, true);
  assert.equal(applied.status, "synced");
  assert.deepEqual(store.dnsRecords.filter((r) => r.type === "A").map((r) => r.content), ["104.16.34.1"]);

  // 自动同步关闭时，定时/启动触发不自动写入远端
  resetLedgerAndRuntime();
  const store2 = makeStores();
  store2.dnsRecords = [
    { id: "old2", zoneName: store2.dnsZone, name: "api.cf.tigerflying.top", type: "A", content: "104.17.160.128", ttl: 300 },
  ];
  const apis2 = makeFakeApis(store2);
  const cfgPaused = makeSampleConfig({ preferredIps: { ips: ["104.16.34.1"] }, syncConfig: { enabled: false } });
  const skipped = await sync.requestSync("startup", { cfg: cfgPaused, cfAccount, dnsAccount, cfApi: apis2.cfApi, dnsApi: apis2.dnsApi, verifyDoh });
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.status, "paused");
  assert.equal(store2.calls.length, 0);
});

test("auth errors stop sync and mark account expired; notify mode only reports pending", async () => {
  resetLedgerAndRuntime();
  accounts.clearAccounts();
  accounts.upsertAccount({
    provider: "cloudflare",
    label: "CF",
    authType: "token",
    credentials: { authType: "token", token: "cf-token" },
  });
  const store = makeStores();
  store.authFail = "cf";
  store.dnsRecords = [
    { id: "old1", zoneName: store.dnsZone, name: "api.cf.tigerflying.top", type: "A", content: "104.17.160.128" },
  ];
  const { cfApi, dnsApi } = makeFakeApis(store);
  const { cfAccount, dnsAccount } = makeAccounts();
  const cfg = makeSampleConfig();

  const expired = await control.runSyncNow({ cfg, cfAccount, dnsAccount, cfApi, dnsApi, force: true });
  assert.equal(expired.ok, false);
  assert.equal(expired.status, "auth_expired");
  assert.equal(accounts.getCloudflareAccountRaw().status, "expired");
  assert.equal(store.calls.some((c) => c.op === "addRecord" || c.op === "deleteRecord"), false);

  // 仅提示模式：只生成待同步状态，不写入远端
  resetLedgerAndRuntime();
  accounts.clearAccounts();
  const store2 = makeStores();
  store2.dnsRecords = [
    { id: "old1", zoneName: store2.dnsZone, name: "api.cf.tigerflying.top", type: "A", content: "104.17.160.128" },
  ];
  const apis2 = makeFakeApis(store2);
  const cfgNotify = makeSampleConfig({
    preferredIps: { ips: ["104.16.34.1"] },
    syncConfig: { mode: "notify" },
  });
  const resNotify = await sync.reconcileNow({
    cfg: cfgNotify,
    cfAccount,
    dnsAccount,
    cfApi: apis2.cfApi,
    dnsApi: apis2.dnsApi,
    force: false,
    trigger: "timer",
  });
  assert.equal(resNotify.ok, true);
  assert.equal(resNotify.status, "pending");
  assert.equal(store2.calls.some((c) => c.op === "addRecord" || c.op === "deleteRecord"), false);
  assert.match(resNotify.message, /仅提示/);
});

test("sync config persistence and scheduler lifecycle are safe", async () => {
  resetLedgerAndRuntime();
  accounts.clearAccounts();
  const saved = control.saveSyncConfigNow({
    enabled: false,
    mode: "notify",
    intervalSec: 900,
    autoRefreshPreferred: true,
    scopes: { primaryDns: true, ingressDns: false, saasPreferred: false, syncPreferredIps: true },
    autofill: { autoFillOnLogin: false, adoptMatching: true },
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.syncConfig.enabled, false);
  assert.equal(saved.syncConfig.mode, "notify");
  assert.equal(saved.syncConfig.intervalSec, 900);
  assert.equal(saved.syncConfig.autoRefreshPreferred, true);
  assert.equal(saved.syncConfig.scopes.ingressDns, false);
  assert.equal(saved.syncConfig.autofill.autoFillOnLogin, false);
  const cfg = models.loadConfig();
  assert.equal(cfg.syncConfig.mode, "notify");

  // 无连接账号时 notifyDesiredChanged 不调度；scheduler 启动/停止不抛错
  process.env.PORTAL_HUB_SYNC_STARTUP_MS = "20";
  process.env.PORTAL_HUB_SYNC_TICK_MS = "40";
  process.env.PORTAL_HUB_SYNC_DEBOUNCE_MS = "15";
  assert.equal(sync.notifyDesiredChanged("preferred-ips"), false);
  const started = control.startSyncSchedulerNow();
  assert.equal(started.ok, true);
  await new Promise((r) => setTimeout(r, 90));
  control.stopSyncSchedulerNow();
  assert.doesNotThrow(() => control.stopSyncSchedulerNow());
  const overview = control.getSyncStateNow();
  assert.equal(overview.status, "unlinked");
  assert.equal(overview.accounts.length, 0);
});

// ---------- 6. Magpie 页面动作 / 快照与凭据边界 ----------

test("page snapshot exposes sanitized accounts and sync state without credentials", async () => {
  accounts.clearAccounts();
  accounts.upsertAccount({
    provider: "cloudflare",
    label: "CF 页面测试",
    authType: "token",
    credentials: { authType: "token", token: "page-secret-cf-token" },
    zones: [{ id: "z1", name: "tigerflying.top" }],
  });
  accounts.upsertAccount({
    provider: "clouddns",
    label: "dns***",
    authType: "api",
    credentials: { authId: "777", authPassword: "page-secret-clouddns-pass" },
  });

  const snap = page.buildPageSnapshot();
  assert.ok(snap.accounts && Array.isArray(snap.accounts.accounts));
  assert.equal(snap.accounts.accounts.length, 2);
  assert.equal(snap.accounts.storage.localOnly, true);
  assert.equal(snap.accounts.storage.cloudBackup, false);
  assert.ok(snap.sync && typeof snap.sync === "object");
  assert.equal(typeof snap.sync.headline, "string");
  assert.ok(snap.sync.config && snap.sync.config.scopes);
  assert.ok(Array.isArray(snap.sync.resources));
  assert.ok(Array.isArray(snap.sync.history));
  const snapText = JSON.stringify(snap);
  assert.ok(!snapText.includes("page-secret-cf-token"), "snapshot must not leak CF token");
  assert.ok(!snapText.includes("page-secret-clouddns-pass"), "snapshot must not leak ClouDNS password");
  assert.ok(!snapText.includes("configDoc"), "snapshot must not mention cloud configDoc");
  const syncSlice = JSON.stringify({ accounts: snap.accounts, sync: snap.sync, config: snap.config });
  assert.ok(!syncSlice.includes("page-secret-cf-token"));
  assert.ok(!syncSlice.includes("page-secret-clouddns-pass"));
  assert.ok(!syncSlice.includes('"credentials"'), "accounts/sync projection must not expose credentials object");
});

test("page request validation accepts sync actions and rejects credential fields or invalid payloads", () => {
  const now = Date.now();
  const goodConfig = page.validatePageRequest({
    id: "req_sync_cfg_0001",
    action: "sync-config",
    at: now,
    enabled: true,
    mode: "notify",
    intervalSec: 120,
    autoRefreshPreferred: true,
    scopes: { primaryDns: false, ingressDns: true },
    autofill: { autoFillOnLogin: false },
    unknownField: "dropped",
  }, now);
  assert.equal(goodConfig.ok, true);
  assert.equal(goodConfig.payload.mode, "notify");
  assert.equal(goodConfig.payload.intervalSec, 120);
  assert.equal(goodConfig.payload.scopes.primaryDns, false);
  assert.equal(goodConfig.payload.unknownField, undefined);

  const goodApply = page.validatePageRequest({
    id: "req_sync_apply_001",
    action: "sync-apply",
    at: now,
    planId: "plan_abc123_x1",
    confirmations: ["clouddns:dns1:cf.tigerflying.top:A:api.cf.tigerflying.top"],
  }, now);
  assert.equal(goodApply.ok, true);
  assert.equal(goodApply.payload.confirmations.length, 1);

  const goodAutofill = page.validatePageRequest({
    id: "req_sync_af_0001",
    action: "sync-autofill",
    at: now,
    selection: { permanentDomain: "discovered", preferredIps: "local", unknown: "x" },
    fresh: true,
  }, now);
  assert.equal(goodAutofill.ok, true);
  assert.deepEqual(goodAutofill.payload.selection, { permanentDomain: "discovered", preferredIps: "local" });

  const goodResource = page.validatePageRequest({
    id: "req_sync_res_0001",
    action: "sync-resource",
    at: now,
    key: "clouddns:dns1:cf.tigerflying.top:A:api.cf.tigerflying.top",
    op: "release",
  }, now);
  assert.equal(goodResource.ok, true);

  const goodAccount = page.validatePageRequest({
    id: "req_sync_acc_0001",
    action: "sync-account",
    at: now,
    accountId: "dns_abc123",
    op: "disconnect",
    cleanup: true,
  }, now);
  assert.equal(goodAccount.ok, true);

  // 凭据字段一律拒绝进入页面请求通道
  const withToken = page.validatePageRequest({
    id: "req_sync_bad_0001",
    action: "sync-connect",
    at: now,
    provider: "cloudflare",
    mode: "token",
    token: "should-never-pass",
  }, now);
  assert.equal(withToken.ok, false);
  assert.match(withToken.error, /凭据/);

  const withNestedPass = page.validatePageRequest({
    id: "req_sync_bad_0002",
    action: "sync-config",
    at: now,
    autofill: { authPassword: "bad" },
  }, now);
  assert.equal(withNestedPass.ok, false);

  const badProvider = page.validatePageRequest({ id: "req_sync_bad_0003", action: "sync-connect", at: now, provider: "godaddy", mode: "oauth" }, now);
  assert.equal(badProvider.ok, false);
  const badPlan = page.validatePageRequest({ id: "req_sync_bad_0004", action: "sync-apply", at: now, planId: "hack;rm" }, now);
  assert.equal(badPlan.ok, false);
  const badInterval = page.validatePageRequest({ id: "req_sync_bad_0005", action: "sync-config", at: now, intervalSec: 5 }, now);
  assert.equal(badInterval.ok, false);
  const badOp = page.validatePageRequest({ id: "req_sync_bad_0006", action: "sync-resource", at: now, key: "clouddns:a:b:A:c", op: "delete" }, now);
  assert.equal(badOp.ok, false);
});

test("page actions persist sync config, release ledger resource, and never persist credentials in page state", async () => {
  // 1) sync-config 写入本地配置
  const r1 = await page.handlePageRequest({
    id: "req_sync_cfg_0002",
    action: "sync-config",
    at: Date.now(),
    enabled: true,
    mode: "auto",
    intervalSec: 600,
    scopes: { primaryDns: true, ingressDns: true, saasPreferred: false, syncPreferredIps: true },
    autofill: { autoFillOnLogin: true, adoptMatching: false },
  });
  assert.equal(r1.ok, true);
  const cfg = models.loadConfig();
  assert.equal(cfg.syncConfig.intervalSec, 600);
  assert.equal(cfg.syncConfig.autofill.adoptMatching, false);
  assert.equal(cfg.syncConfig.scopes.saasPreferred, false);

  // 2) sync-resource release 只解除托管台账
  const key = "clouddns:dns1:cf.tigerflying.top:A:api.cf.tigerflying.top";
  sync.saveLedger({
    version: 1,
    resources: {
      [key]: {
        key,
        provider: "clouddns",
        kind: "dns_a_set",
        managed: true,
        name: "api.cf.tigerflying.top",
        recordType: "A",
        desired: { type: "A", values: ["104.16.34.1"], ttl: 60 },
        remoteIds: ["a1"],
      },
    },
    lastRun: null,
  });
  const r2 = await page.handlePageRequest({ id: "req_sync_rel_0001", action: "sync-resource", at: Date.now(), key, op: "release" });
  assert.equal(r2.ok, true);
  assert.equal(sync.loadLedger().resources[key], undefined);

  // 3) 凭据请求被拒绝且不落盘到页面状态
  const secret = "never-persist-secret-999";
  const r3 = await page.handlePageRequest({
    id: "req_sync_bad_0010",
    action: "sync-connect",
    at: Date.now(),
    provider: "cloudflare",
    mode: "token",
    token: secret,
  });
  assert.equal(r3.ok, false);
  const stateText = readFileSync(join(tempHome, "page-state.json"), "utf8");
  assert.ok(!stateText.includes(secret), "rejected credential must never be persisted in page state");
  await page.scheduleSnapshot(true);
  const snapText = readFileSync(join(tempHome, "page-data.js"), "utf8");
  assert.ok(!snapText.includes(secret));

  // 4) sync-connect（凭据类）只提示打开本地面板，绝不接收凭据
  const r4 = await page.handlePageRequest({
    id: "req_sync_conn_001",
    action: "sync-connect",
    at: Date.now(),
    provider: "clouddns",
    mode: "credentials",
  });
  assert.equal(r4.action, "sync-connect");
  assert.match(r4.message, /面板|凭据/);
  assert.equal(r4.token, undefined);
});

test("page bundle wires sync & settings tabs, shield modal and new actions; no cloud config sync references", () => {
  const html = readFileSync(new URL("../page/index.html", import.meta.url), "utf8");
  const appSrc = readFileSync(new URL("../page/app.js", import.meta.url), "utf8");
  const css = readFileSync(new URL("../page/style.css", import.meta.url), "utf8");

  assert.doesNotThrow(() => new Function(appSrc), "app.js must compile");
  assert.match(html, /data-tab="sync"/);
  assert.match(html, /data-tab="settings"/);
  assert.match(html, /data-panel="sync"/);
  assert.match(html, /data-panel="settings"/);
  assert.match(html, /id="ph-security-modal"/);
  assert.match(html, /id="ph-sync-modal"/);
  const riverIdx = html.indexOf("signal-river.js");
  const appIdx = html.indexOf("app.js");
  assert.ok(riverIdx > 0 && appIdx > riverIdx);

  assert.match(appSrc, /function renderSync\b/);
  assert.match(appSrc, /function renderSettings\b/);
  assert.match(appSrc, /Local|ph-security-btn/);
  assert.match(appSrc, /本地凭据与同步边界/);
  assert.match(appSrc, /仅留本机（不同步）/);
  assert.match(appSrc, /sync-autofill/);
  assert.match(appSrc, /sync-config/);
  assert.match(appSrc, /sync-resource/);
  assert.match(appSrc, /sync-account/);
  assert.match(appSrc, /openAutofillModal/);
  assert.match(appSrc, /openSyncPlanModal/);
  assert.match(appSrc, /不保存云端配置备份|不保存云端备份/);
  assert.ok(!/configDoc/.test(appSrc), "Magpie page must not reference cloud configDoc");

  // 设置页不再单独平铺两张边界卡片，而是由标题栏图标弹窗承载
  const settingsFnIdx = appSrc.indexOf("function renderSettings");
  assert.ok(settingsFnIdx > 0);
  const settingsSlice = appSrc.slice(settingsFnIdx, settingsFnIdx + 9000);
  assert.ok(!settingsSlice.includes('" 本地凭据与同步边界"'), "settings must not render boundary card");
  assert.ok(!settingsSlice.includes('" 仅留本机（不同步）"'), "settings must not render local-only card");
  assert.ok(!settingsSlice.includes("仅留本机（不同步）"));
  assert.ok(settingsSlice.includes("ph-security-btn"), "settings header exposes shield icon button");
  assert.ok(settingsSlice.includes("账号与登录") && settingsSlice.includes("同步规则") && settingsSlice.includes("自动填充规则"));
  assert.ok(!settingsSlice.includes('type = "password"') && !settingsSlice.includes("password\""));

  assert.match(css, /\.sync-hero\b/);
  assert.match(css, /\.settings-head\b/);
  assert.match(css, /\.icon-orb\b/);
  assert.match(css, /\.sec-chips\b/);
});
