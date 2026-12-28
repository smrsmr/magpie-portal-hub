// Portal Hub — Magpie 页面控制器自动化测试（隔离临时目录，不读写真实配置）
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import vm from "node:vm";

const tempHome = mkdtempSync(join(tmpdir(), "portal-hub-page-test-"));
const pageDataFile = join(tempHome, "page-data.js");
const pageStateFile = join(tempHome, "page-state.json");
const netStateFile = join(tempHome, "net-state.json");

process.env.USERPROFILE = tempHome;
process.env.HOME = tempHome;
process.env.PORTAL_HUB_GATEWAY_PORT = "1";
process.env.PORTAL_HUB_NO_TUNNEL = "1";
process.env.PORTAL_HUB_NO_OPEN = "1";
process.env.PORTAL_HUB_CF_SERVICE = "portal-hub-test-nonexistent-service";
process.env.PORTAL_HUB_CF_CONFIG = join(tempHome, ".cloudflared", "config.yml");
process.env.PORTAL_HUB_PAGE_DATA = pageDataFile;
process.env.PORTAL_HUB_PAGE_STATE = pageStateFile;
process.env.PORTAL_HUB_NET_STATE = netStateFile;
process.env.PORTAL_HUB_PAGE_SECRET_TTL = "200";

mkdirSync(join(tempHome, ".cache", "magpie"), { recursive: true });

const page = await import("../page.mjs");
const pkgVersion = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

function readSnapshotFile() {
  const content = readFileSync(pageDataFile, "utf8");
  assert.match(content, /globalThis\.PORTAL_HUB = /);
  const line = content.split(/\r?\n/).find((l) => l.startsWith("globalThis.PORTAL_HUB = "));
  assert.ok(line, "snapshot line missing");
  const json = line.slice("globalThis.PORTAL_HUB = ".length).replace(/;\s*$/, "");
  return JSON.parse(json);
}

after(() => {
  try { page.disposePageBridge(); } catch {}
  try { rmSync(tempHome, { recursive: true, force: true }); } catch {}
});

test("validatePageRequest accepts known actions and rejects bad input", () => {
  const now = Date.now();
  const ok = page.validatePageRequest({ id: "abcdefgh1234", action: "probe", at: now }, now);
  assert.equal(ok.ok, true);
  assert.equal(ok.action, "probe");

  const unknown = page.validatePageRequest({ id: "abcdefgh1234", action: "drop-db", at: now }, now);
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /未知操作/);

  const badId = page.validatePageRequest({ id: "x", action: "probe", at: now }, now);
  assert.equal(badId.ok, false);
  assert.match(badId.error, /ID/);

  const expired = page.validatePageRequest({ id: "abcdefgh1234", action: "probe", at: now - 11 * 60_000 }, now);
  assert.equal(expired.ok, false);
  assert.match(expired.error, /过期/);

  const tooMany = page.validatePageRequest({
    id: "abcdefgh1234",
    action: "whitelist",
    at: now,
    allowed: Array.from({ length: 301 }, (_, i) => "p/m" + i),
    enforceWhitelist: true,
  }, now);
  assert.equal(tooMany.ok, false);
  assert.match(tooMany.error, /上限/);

  const goodWhitelist = page.validatePageRequest({
    id: "abcdefgh1234",
    action: "whitelist",
    at: now,
    allowed: ["a/b", "a/b", "c/d"],
    enforceWhitelist: true,
  }, now);
  assert.equal(goodWhitelist.ok, true);
  assert.deepEqual(goodWhitelist.payload.allowed, ["a/b", "c/d"]);
});

test("key-create produces masked keys, ephemeral secret expires, and state never stores secret", async () => {
  const id = "req_key_create_0001";
  const receipt = await page.handlePageRequest({ id, action: "key-create", at: Date.now(), name: "手机" });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.id, id);
  assert.equal(receipt.secret, undefined, "receipt persisted to state must not contain secret");

  const keysFile = join(tempHome, ".cache", "magpie", "portal-hub-keys.json");
  const keysRaw = JSON.parse(readFileSync(keysFile, "utf8"));
  const secret = keysRaw[0].secret;
  assert.ok(secret && secret.startsWith("ph-"));

  await page.scheduleSnapshot(true);
  let snap = readSnapshotFile();
  assert.equal(snap.version, pkgVersion);
  assert.equal(snap.keys.length, 1);
  assert.equal(snap.keys[0].secret, undefined);
  assert.equal(snap.keys[0].hash, undefined);
  assert.ok(snap.keys[0].masked.includes("*"));
  assert.ok(snap.receipts[0].secret === secret, "active ephemeral secret should be visible briefly");
  assert.ok(snap.receipts[0].secretUntil > Date.now());

  await new Promise((r) => setTimeout(r, 320));
  await page.scheduleSnapshot(true);
  snap = readSnapshotFile();
  const receiptAfter = snap.receipts.find((r) => r.id === id);
  assert.ok(receiptAfter);
  assert.equal(receiptAfter.secret, undefined, "secret should expire from snapshot");

  const stateText = readFileSync(pageStateFile, "utf8");
  assert.ok(!stateText.includes(secret), "secret must never be persisted in page state");
});

test("duplicate request id returns cached receipt without re-execution", async () => {
  const id = "dedupe_probe_0001";
  const req = { id, action: "probe", at: Date.now() };
  const first = await page.handlePageRequest(req);
  assert.equal(first.ok, true);
  const second = await page.handlePageRequest(req);
  assert.equal(second.id, id);
  assert.equal(second.receivedAt, first.receivedAt);
});

test("interrupted pending request is not replayed and marks result unknown", async () => {
  const id = "req_interrupt_0001";
  const at = Date.now();
  writeFileSync(pageStateFile, JSON.stringify({
    receipts: [],
    pending: { id, action: "probe", requestAt: at, startedAt: at },
  }), "utf8");
  const receipt = await page.handlePageRequest({ id, action: "probe", at });
  assert.equal(receipt.ok, false);
  assert.match(receipt.message, /中断/);
});

test("expired request records a before-dispatch rejection", async () => {
  const id = "req_expired_0001";
  const receipt = await page.handlePageRequest({ id, action: "probe", at: Date.now() - 11 * 60_000 });
  assert.equal(receipt.ok, false);
  assert.equal(receipt.beforeDispatch, true);
  assert.match(receipt.message, /过期/);
});

test("whitelist action persists config and snapshot reflects it", async () => {
  const id = "req_whitelist_0001";
  const before = page.buildPageSnapshot();
  const receipt = await page.handlePageRequest({
    id,
    action: "whitelist",
    at: Date.now(),
    allowed: ["auto/test-model"],
    enforceWhitelist: true,
  });
  assert.equal(receipt.ok, true);
  await page.scheduleSnapshot(true);
  const snap = readSnapshotFile();
  assert.deepEqual(snap.config.allowedModels, ["auto/test-model"]);
  assert.equal(snap.config.enforceWhitelist, true);
  assert.notEqual(before.generated, undefined);
});

test("whitelist-prune receipt includes removed entries and snapshot clears stale", async () => {
  writeFileSync(join(tempHome, ".cache", "magpie", "providers-state.json"), JSON.stringify({
    version: 1,
    providers: {
      providers: [
        {
          id: "p",
          name: "P",
          chosen: ["m"],
          models: [{ id: "m", on: true, free: false, context: 1000 }],
        },
      ],
      gateway: { groups: [] },
    },
  }), "utf8");
  const configFile = join(tempHome, ".cache", "magpie", "portal-hub-config.json");
  writeFileSync(configFile, JSON.stringify({
    allowedModels: ["p/m", "p/stale"],
    enforceWhitelist: true,
  }), "utf8");
  const id = "req_whitelist_prune_0001";
  const receipt = await page.handlePageRequest({ id, action: "whitelist-prune", at: Date.now() });
  assert.equal(receipt.ok, true);
  assert.deepEqual(receipt.removed, ["p/stale"]);
  await page.scheduleSnapshot(true);
  const snap = readSnapshotFile();
  assert.deepEqual(snap.config.allowedModels, ["p/m"]);
  assert.deepEqual(snap.models.stale, []);
});

test("startPageBridge handles an incoming options request and writes snapshot", async () => {
  const id = "bridge_request_0001";
  page.startPageBridge({ request: { id, action: "probe", at: Date.now() } });
  await new Promise((r) => setTimeout(r, 500));
  await page.scheduleSnapshot(true);
  const snap = readSnapshotFile();
  const receipt = (snap.receipts || []).find((r) => r.id === id);
  assert.ok(receipt, "receipt from bridge request should appear in snapshot");
  assert.equal(receipt.ok, true);
  page.disposePageBridge();
  assert.ok(existsSync(pageDataFile));
});

test("summarizeNet computes current, average, peak, jitter and success rate", () => {
  const stats = page.summarizeNet([
    { t: 1, ms: 100, ok: true, status: 200 },
    { t: 2, ms: 300, ok: true, status: 200 },
    { t: 3, ms: 50, ok: false, status: 0 },
  ]);
  assert.equal(stats.current, 50);
  assert.equal(stats.avg, 200);
  assert.equal(stats.peak, 300);
  assert.equal(stats.jitter, 200);
  assert.equal(stats.success, 66.7);
  assert.equal(stats.samples, 3);
  assert.equal(stats.ok, 2);
});

test("summarizeRequestLatency computes success-request e2e percentiles, TTFT and success rate", () => {
  const stats = page.summarizeRequestLatency([
    { t: 1000, ms: 1000, status: 200, ok: true, forwarded: true, ttftMs: 400 },
    { t: 2000, ms: 3000, status: 200, ok: true, forwarded: true, ttftMs: 1200 },
    { t: 3000, ms: 500, status: 429, ok: false, forwarded: true, ttftMs: null },
    { t: 4000, ms: 0, status: 401, ok: false, forwarded: false, ttftMs: null },
    { t: 5000, ms: 9000, status: 499, ok: false, forwarded: true, ttftMs: null },
  ]);
  assert.equal(stats.total, 5);
  assert.equal(stats.ok, 2);
  assert.equal(stats.canceled, 1);
  assert.equal(stats.completed, 4);
  assert.equal(stats.errors, 2);
  assert.equal(stats.successRate, 50);
  assert.equal(stats.avgMs, 2000);
  assert.equal(stats.p50, 1000);
  assert.equal(stats.p95, 3000);
  assert.equal(stats.ttftAvgMs, 800);
  assert.equal(stats.ttftP50, 400);
  assert.equal(stats.ttftP95, 1200);
  assert.equal(stats.ttftCount, 2);
  assert.equal(stats.lastAt, 5000);
});

test("summarizeRequestLatency returns honest empty metrics when idle", () => {
  const empty = page.summarizeRequestLatency([]);
  assert.equal(empty.total, 0);
  assert.equal(empty.completed, 0);
  assert.equal(empty.successRate, null);
  assert.equal(empty.avgMs, null);
  assert.equal(empty.p50, null);
  assert.equal(empty.p95, null);
  assert.equal(empty.ttftAvgMs, null);
  assert.equal(empty.ttftCount, 0);
  assert.equal(empty.lastAt, null);
});

test("net probe samples health endpoint, persists samples and pauses when service stopped", async () => {
  const server = createServer((req, res) => {
    if (req.url === "/portal-hub/health") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const configFile = join(tempHome, ".cache", "magpie", "portal-hub-config.json");
  const base = `http://127.0.0.1:${port}`;
  writeFileSync(configFile, JSON.stringify({
    permanentDomain: base,
    tunnelMode: "auto",
    allowedModels: [],
    enforceWhitelist: true,
    serviceDesired: "running",
  }), "utf8");

  try {
    page.startNetProbe();
    let snap = null;
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 50));
      snap = page.buildPageSnapshot();
      if (snap.net && snap.net.samples.length > 0) break;
    }
    assert.ok(snap && snap.net, "snapshot should expose net state");
    assert.ok(snap.net.samples.length >= 1, "probe should record a sample");
    assert.equal(snap.net.samples[0].ok, true);
    assert.equal(snap.net.samples[0].status, 200);
    assert.equal(snap.net.paused, false);
    assert.equal(snap.net.source, base);
    assert.ok(snap.net.stats.samples >= 1);
    assert.ok(snap.net.stats.avg >= 0);
    assert.equal(snap.tunnel.alive, true, "successful probe should sync tunnel alive state");
    assert.ok(existsSync(netStateFile), "net samples should be persisted");

    const before = snap.net.samples.length;
    writeFileSync(configFile, JSON.stringify({
      permanentDomain: base,
      tunnelMode: "auto",
      allowedModels: [],
      enforceWhitelist: true,
      serviceDesired: "stopped",
    }), "utf8");
    page.startNetProbe();
    await new Promise((r) => setTimeout(r, 120));
    snap = page.buildPageSnapshot();
    assert.equal(snap.net.paused, true);
    assert.equal(snap.net.samples.length, before, "stopped service should pause new samples");
  } finally {
    page.stopNetProbe();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("preferredNetBaseFromConfig and net probe use the preferred entry address over the permanent domain", async () => {
  assert.equal(page.preferredNetBaseFromConfig({ preferredIps: { host: "api.cf.tigerflying.top" } }), "https://api.cf.tigerflying.top");
  assert.equal(page.preferredNetBaseFromConfig({ preferredIps: { host: "https://API.cf.tigerflying.top/v1" } }), "https://api.cf.tigerflying.top");
  assert.equal(page.preferredNetBaseFromConfig({ syncConfig: { bindings: { preferredHost: "api.cf.example.com" } } }), "https://api.cf.example.com");
  assert.equal(page.preferredNetBaseFromConfig({ preferredIps: { host: "bad host!" } }), "");
  assert.equal(page.preferredNetBaseFromConfig({}), "");
  assert.equal(page.currentNetBaseUrl({ tunnelMode: "auto", preferredIps: { host: "api.cf.tigerflying.top" }, permanentDomain: "https://gw.hu3778.top" }), "https://api.cf.tigerflying.top");
  assert.equal(page.currentNetBaseUrl({ tunnelMode: "auto", preferredIps: { host: "" }, syncConfig: { bindings: { preferredHost: "api.cf.example.com" } }, permanentDomain: "https://gw.hu3778.top" }), "https://api.cf.example.com");
  assert.equal(page.currentNetBaseUrl({ tunnelMode: "auto", preferredIps: { host: "" }, syncConfig: { bindings: {} }, permanentDomain: "https://gw.hu3778.top" }), "https://gw.hu3778.top");

  // 配置优选地址后，采样与快照 source 应使用优选地址而不是主域名
  let hits = 0;
  const server = createServer((req, res) => {
    hits += 1;
    res.writeHead(200);
    res.end("ok");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const configFile = join(tempHome, ".cache", "magpie", "portal-hub-config.json");
  writeFileSync(configFile, JSON.stringify({
    permanentDomain: `http://127.0.0.1:${port}`,
    preferredIps: { host: "127.0.0.1:1", ips: ["127.0.0.1"] },
    tunnelMode: "auto",
    allowedModels: [],
    enforceWhitelist: true,
    serviceDesired: "running",
  }), "utf8");
  try { rmSync(netStateFile, { force: true }); } catch {}
  try {
    page.startNetProbe();
    let snap = null;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 50));
      snap = page.buildPageSnapshot();
      if (snap.net && snap.net.samples.length > 0) break;
    }
    assert.ok(snap && snap.net);
    assert.equal(snap.net.source, "https://127.0.0.1:1");
    assert.ok(snap.net.samples.length >= 1);
    assert.equal(snap.net.samples[0].ok, false, "unreachable preferred port should fail the sample");
    assert.equal(hits, 0, "permanent domain should not be probed when preferred address is configured");
  } finally {
    page.stopNetProbe();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("snapshot exposes concurrency status alongside net samples", () => {
  const snap = page.buildPageSnapshot();
  assert.ok(snap.concurrency, "snapshot should expose concurrency state");
  assert.equal(typeof snap.concurrency.active, "number");
  assert.equal(typeof snap.concurrency.peak, "number");
  assert.equal(typeof snap.concurrency.total, "number");
  assert.equal(typeof snap.concurrency.completed, "number");
  assert.ok(Array.isArray(snap.concurrency.samples));
  assert.ok(Array.isArray(snap.concurrency.list));
  assert.ok(Array.isArray(snap.concurrency.byKey));
  assert.ok(Array.isArray(snap.concurrency.byModel));
  assert.ok(Number(snap.concurrency.intervalMs) >= 500);
});

test("key actions use keyId without colliding with request id", async () => {
  const createId = "req_key_create_0002";
  const created = await page.handlePageRequest({
    id: createId,
    action: "key-create",
    at: Date.now(),
    name: "冲突测试",
  });
  assert.equal(created.ok, true);

  const keysFile = join(tempHome, ".cache", "magpie", "portal-hub-keys.json");
  const keys = JSON.parse(readFileSync(keysFile, "utf8"));
  const target = keys.find((k) => k.name === "冲突测试");
  assert.ok(target, "created key should exist");

  // 请求 id 与密钥 id 必须相互独立：回执 id 应等于请求 id，而不是密钥 id
  const regenId = "req_key_regen_0001";
  const regen = await page.handlePageRequest({
    id: regenId,
    action: "key-regenerate",
    at: Date.now(),
    keyId: target.id,
  });
  assert.equal(regen.ok, true);
  assert.equal(regen.id, regenId);
  assert.notEqual(regen.id, target.id);
  const snap1 = page.buildPageSnapshot();
  const regenSnap1 = (snap1.receipts || []).find((r) => r.id === regenId);
  assert.ok(regenSnap1 && typeof regenSnap1.secret === "string" && regenSnap1.secret.startsWith("ph-"),
    "regenerated secret should be exposed once via snapshot under request id");

  // 同一个密钥用新请求 id 再次重新生成应能再次执行（不被旧回执误判为重复请求）
  const regen2Id = "req_key_regen_0002";
  const regen2 = await page.handlePageRequest({
    id: regen2Id,
    action: "key-regenerate",
    at: Date.now(),
    keyId: target.id,
  });
  assert.equal(regen2.ok, true);
  assert.equal(regen2.id, regen2Id);
  const snap2 = page.buildPageSnapshot();
  const regenSnap2 = (snap2.receipts || []).find((r) => r.id === regen2Id);
  assert.ok(regenSnap2 && regenSnap2.secret);
  assert.notEqual(regenSnap2.secret, regenSnap1.secret);

  // 重命名 / 删除同样使用 keyId
  const renameId = "req_key_rename_0001";
  const renamed = await page.handlePageRequest({
    id: renameId,
    action: "key-rename",
    at: Date.now(),
    keyId: target.id,
    name: "冲突测试改名",
  });
  assert.equal(renamed.ok, true);
  assert.equal(renamed.id, renameId);

  const deleteId = "req_key_delete_0001";
  const deleted = await page.handlePageRequest({
    id: deleteId,
    action: "key-delete",
    at: Date.now(),
    keyId: target.id,
  });
  assert.equal(deleted.ok, true);
  assert.equal(deleted.id, deleteId);

  const afterKeys = JSON.parse(readFileSync(keysFile, "utf8"));
  assert.ok(!afterKeys.some((k) => k.id === target.id), "deleted key should be removed");

  // 缺少 keyId 时应明确拒绝，而不是误用请求 id
  const missing = page.validatePageRequest({
    id: "req_key_missing_0001",
    action: "key-regenerate",
    at: Date.now(),
  });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /密钥 ID 无效/);
});

test("key-reveal returns the stored secret ephemerally with request id", async () => {
  const createId = "req_key_create_0003";
  const created = await page.handlePageRequest({ id: createId, action: "key-create", at: Date.now(), name: "查看测试" });
  assert.equal(created.ok, true);
  const keys = JSON.parse(readFileSync(join(tempHome, ".cache", "magpie", "portal-hub-keys.json"), "utf8"));
  const target = keys.find((k) => k.name === "查看测试");
  assert.ok(target, "created key should exist");

  const revealId = "req_key_reveal_0001";
  const revealed = await page.handlePageRequest({ id: revealId, action: "key-reveal", at: Date.now(), keyId: target.id });
  assert.equal(revealed.ok, true);
  assert.equal(revealed.id, revealId);
  assert.equal(revealed.secret, undefined, "receipt persisted to state must not contain secret");
  const snap = page.buildPageSnapshot();
  const receipt = (snap.receipts || []).find((r) => r.id === revealId);
  assert.ok(receipt && receipt.secret === target.secret, "revealed secret should match stored secret");
  assert.ok(receipt.secretUntil > Date.now());
  const snapKey = snap.keys.find((k) => k.id === target.id);
  assert.equal(snapKey.secret, undefined, "keys list in snapshot must stay masked");

  const missingKey = await page.handlePageRequest({ id: "req_key_reveal_0002", action: "key-reveal", at: Date.now(), keyId: "nope" });
  assert.equal(missingKey.ok, false);
  assert.match(missingKey.message, /不存在/);

  const missingParam = page.validatePageRequest({ id: "req_key_reveal_0003", action: "key-reveal", at: Date.now() });
  assert.equal(missingParam.ok, false);
  assert.match(missingParam.error, /密钥 ID 无效/);
});

test("key-policy action updates per-key restrictions", async () => {
  const createId = "req_key_policy_create";
  const created = await page.handlePageRequest({ id: createId, action: "key-create", at: Date.now(), name: "策略测试" });
  assert.equal(created.ok, true);
  const keysRaw = JSON.parse(readFileSync(join(tempHome, ".cache", "magpie", "portal-hub-keys.json"), "utf8"));
  const target = keysRaw.find((k) => k.name === "策略测试");
  assert.ok(target);

  const id = "req_key_policy_0001";
  const receipt = await page.handlePageRequest({
    id,
    action: "key-policy",
    at: Date.now(),
    keyId: target.id,
    enabled: false,
    allowedModels: ["p/m", "p/m", "p/real"],
    rpmLimit: 5,
    dailyLimit: 100,
  });
  assert.equal(receipt.ok, true);
  await page.scheduleSnapshot(true);
  const snap = readSnapshotFile();
  const k = snap.keys.find((x) => x.id === target.id);
  assert.equal(k.enabled, false);
  assert.deepEqual(k.allowedModels, ["p/m", "p/real"]);
  assert.equal(k.rpmLimit, 5);
  assert.equal(k.dailyLimit, 100);

  const bad = page.validatePageRequest({ id: "req_key_policy_bad1", action: "key-policy", at: Date.now(), keyId: target.id, expiresAt: "not-a-date" });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /过期时间/);
});

test("model-alias action persists aliases and snapshot exposes stale models", async () => {
  const bad = page.validatePageRequest({
    id: "req_alias_bad_0001",
    action: "model-alias",
    at: Date.now(),
    aliases: [],
  });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /别名/);

  const id = "req_alias_ok_0001";
  const receipt = await page.handlePageRequest({
    id,
    action: "model-alias",
    at: Date.now(),
    aliases: { fast: "p/real" },
  });
  assert.equal(receipt.ok, true);
  await page.scheduleSnapshot(true);
  const snap = readSnapshotFile();
  assert.equal(snap.config.modelAliases.fast, "p/real");
  assert.ok(Array.isArray(snap.models.stale));
});

test("requests.js keeps reserved envelope fields from being overwritten by payload", async () => {
  const { readFileSync: read } = await import("node:fs");
  const vm = await import("node:vm");
  const source = read(new URL("../page/requests.js", import.meta.url), "utf8");
  let captured = null;
  const context = vm.createContext({
    globalThis: {},
    crypto: globalThis.crypto,
    Date,
    Object,
    Map,
    Set,
    Array,
    Uint8Array,
    Promise,
    Error,
    Math,
    String,
    Number,
    setTimeout,
    clearTimeout,
  });
  context.globalThis = context;
  vm.runInContext(source, context);
  const req = context.PHRequests({
    options: {
      get: async () => ({ request: { id: "old" } }),
      set: async (opts) => { captured = opts; return opts; },
    },
  });
  const sent = await req.send("key-regenerate", { keyId: "k1", id: "evil", action: "hack", at: 1 });
  assert.ok(captured && captured.request);
  assert.equal(captured.request.id, sent.id);
  assert.notEqual(captured.request.id, "evil");
  assert.equal(captured.request.action, "key-regenerate");
  assert.equal(captured.request.keyId, "k1");
  assert.ok(captured.request.at > 1);
  assert.equal(captured.request.id.length, 32);
});

test("requests.js observeSnapshot can recover receipt by action + requestAt", async () => {
  const { readFileSync: read } = await import("node:fs");
  const vm = await import("node:vm");
  const source = read(new URL("../page/requests.js", import.meta.url), "utf8");
  const context = vm.createContext({
    globalThis: {},
    crypto: globalThis.crypto,
    Date, Object, Map, Set, Array, Uint8Array, Promise, Error, Math, String, Number,
    setTimeout, clearTimeout,
  });
  context.globalThis = context;
  vm.runInContext(source, context);
  const req = context.PHRequests({
    options: {
      get: async () => ({}),
      set: async (opts) => opts,
    },
  });
  const pending = req.send("key-regenerate", { keyId: "k1" });
  await Promise.resolve();
  const p = req.status().pending;
  assert.ok(p, "pending should be set synchronously");
  // 模拟旧版本回执 id 与请求 id 不一致但 action/requestAt 相同
  const receipt = req.observeSnapshot({
    receipts: [{ id: "different_id_1234", action: "key-regenerate", requestAt: p.at, ok: true, message: "ok" }],
  });
  assert.ok(receipt && receipt.ok === true);
  assert.equal(req.status().pending, null);
  await pending.catch(() => {});
});

function loadSignalRiverVm() {
  const source = readFileSync(new URL("../page/signal-river.js", import.meta.url), "utf8");
  const context = vm.createContext({
    globalThis: {},
    Math, Date, Number, String, Object, Array, Map, Set, Float32Array, RegExp,
    Boolean, JSON, Promise, Error, isFinite, parseFloat, parseInt,
  });
  context.globalThis = context;
  vm.runInContext(source, context);
  return context.PHSignalRiver;
}

test("signal-river.js clusters requests, builds stages, layout and hit-testing", () => {
  const SR = loadSignalRiverVm();
  assert.ok(SR && typeof SR.buildRiverModel === "function");
  assert.ok(typeof SR.layoutRiver === "function");
  assert.ok(typeof SR.hitTestRiver === "function");

  const baseTime = Date.now();
  const models = ["openai/gpt-5", "anthropic/claude", "google/gemini", "local/r1", "qwen/max"];
  const keys = ["手机", "桌面", "自动脚本"];
  const statuses = [200, 200, 200, 200, 429, 200, 499, 502, 200, 200];
  const requests = [];
  for (let i = 0; i < 40; i++) {
    const st = statuses[i % statuses.length];
    const denied = i % 13 === 0;
    const isGroup = /^(openai|anthropic)\//.test(models[i % models.length]);
    const provider = isGroup ? (i % 2 === 0 ? "p-openai" : "p-anthropic") : ("p-" + models[i % models.length].split("/")[0]);
    requests.push({
      t: new Date(baseTime - i * 1000).toISOString(),
      keyName: keys[i % keys.length],
      model: models[i % models.length],
      status: denied ? 403 : st,
      forwarded: !denied,
      ms: 120 + (i % 7) * 90,
      in: 100 + i * 5,
      out: 30 + i * 2,
      path: i % 2 === 0 ? "/v1/chat/completions" : "/v1/responses",
      ip: "127.0.0.1",
      route: denied ? { enrichStatus: "not_forwarded" } : {
        enrichStatus: "ok",
        kind: isGroup ? "group" : "model",
        provider,
        providerName: provider,
        targetModel: provider + "/" + models[i % models.length].split("/").pop(),
        served: models[i % models.length].split("/").pop(),
        ep: "/v1/responses → /v1/chat/completions",
        ttftMs: 500,
        retries: i % 9 === 0 ? 1 : 0,
        tries: [{ provider, model: models[i % models.length].split("/").pop(), status: st, ms: 300 }],
        affinity: { kept: true, why: "turn" },
        ...(isGroup ? { group: { id: models[i % models.length].split("/").pop().replace(/\//g, "-"), ref: models[i % models.length], name: "Group", routing: i % 3 === 0 ? "free" : "" } } : {}),
      },
    });
  }
  const rejected = requests.filter((r) => r.status >= 400 && r.status !== 499).length;
  const canceled = requests.filter((r) => r.status === 499).length;

  const snapshot = {
    requests,
    stats: {
      recent: requests.length,
      rejected,
      canceled,
      avgMs: 380,
      noise: 4,
      aggregate: {
        total: 240,
        windowHours: 24,
        errors: rejected,
        canceled,
        errorRate: 2.1,
        p50: 310,
        p95: 940,
        p99: 1400,
        inTokens: 12000,
        outTokens: 4000,
      },
    },
  };

  const model = SR.buildRiverModel(snapshot, "logs");
  assert.equal(model.bundles.length, 5, "one bundle per distinct model");
  assert.equal(model.bundles.filter((b) => b.kept).length, 5, "all bundles with admitted requests pass gate (no fake Top-2 cutoff)");
  assert.equal(model.stats.groupHits > 0, true, "group hits counted");
  assert.equal(model.hasKnownProv, true, "provider aggregation built from route data");
  assert.ok(model.routeNodes.length > 0, "route nodes built");
  const modelColorIdx = model.bundles.map((b) => b.colorIndex).sort((a, b) => a - b);
  assert.equal(new Set(modelColorIdx).size, model.bundles.length, "each model has a unique color index");
  for (const dark of [false, true]) {
    const seen = new Set();
    for (let i = 0; i < 24; i++) {
      const c = SR.modelColorAt(i, dark);
      const key = [c.r, c.g, c.b].join(",");
      assert.ok(!seen.has(key), "model color #" + i + " must not repeat (dark=" + dark + ")");
      seen.add(key);
    }
  }
  assert.ok(model.featured.length > 0, "featured rotation candidates exist");
  assert.ok(model.featured.every((r) => r.status < 400 && r.status !== 499), "featured prefers 2xx");

  // 布局：新四段几何常量（20% / 43% / 67% / 72% / 75.5%）与确定性
  const layout = SR.layoutRiver(900, 320, model, { variant: "logs" });
  assert.equal(layout.empty, false);
  assert.equal(layout.gateX, 900 * 0.20);
  assert.equal(layout.dropEndX, 900 * 0.255);
  assert.equal(layout.routeX, 900 * 0.43);
  assert.equal(layout.provX, 900 * 0.67);
  assert.equal(layout.outX, 900 * 0.72);
  assert.equal(layout.iconX, 900 * 0.755);
  assert.equal(layout.iconY, 320 * 0.42);
  assert.equal(layout.outY, 320 * 0.42);
  assert.ok(layout.strands.length >= 30 && layout.strands.length <= 170);
  assert.ok(layout.keptStrands.length > 0 && layout.nonKeptStrands.length > 0, "both admitted and denied strands exist");
  for (let i = 1; i < layout.strands[0].pts.length; i += 2) {
    assert.ok(layout.strands[0].pts[i] >= 1 && layout.strands[0].pts[i] <= 319, "strand y stays in canvas");
  }
  const layout2 = SR.layoutRiver(900, 320, model, { variant: "logs" });
  assert.equal(layout2.strands.length, layout.strands.length);
  assert.equal(layout2.strands[5].pts[10], layout.strands[5].pts[10], "layout deterministic");

  // 命中：上游模型图标 / 入口源流线 / 汇聚段 / 路由节点 / 供应商段 / 真实准入拦截
  const icon = layout.iconRect;
  const paperHit = SR.hitTestRiver(layout, icon.x + icon.w / 2, icon.y + icon.h / 2, model);
  assert.ok(paperHit && paperHit.kind === "paper", "paper icon should be hit");
  assert.match(paperHit.title, /上游模型/);

  const admittedStrand = layout.keptStrands[0];
  const srcX = 0.10 * 900;
  const srcY = SR.samplePreY(admittedStrand, srcX, layout.stride);
  const srcHit = SR.hitTestRiver(layout, srcX, srcY, model);
  assert.ok(srcHit, "source strand should be hit");
  assert.equal(srcHit.region, "source");
  assert.ok(srcHit.request, "source hit exposes real request");
  assert.match(srcHit.subtitle, /客户端/);

  const convX = 0.30 * 900;
  const convY = SR.samplePreY(admittedStrand, convX, layout.stride);
  const convHit = SR.hitTestRiver(layout, convX, convY, model);
  assert.ok(convHit && convHit.region === "converged", "converged bundle should be hit");
  assert.match(convHit.subtitle, /条请求汇入路由层/);

  const rn = layout.routeNodes[0];
  const rnHit = SR.hitTestRiver(layout, layout.routeX, rn.slotY, model);
  assert.ok(rnHit && rnHit.region === "route-node", "route node anchor should be hit");
  assert.match(rnHit.title, /路由组|直连模型|未解析路由/);

  const provStrand = layout.keptStrands.find((s) => s.providerNode && s.providerNode.provider) || layout.keptStrands[0];
  const keptX = 0.55 * 900;
  const keptY = SR.samplePostY(provStrand, keptX);
  const keptHit = SR.hitTestRiver(layout, keptX, keptY, model);
  assert.ok(keptHit && (keptHit.region === "provider" || keptHit.region === "kept"), "post-route strand should be hit");
  assert.match(keptHit.title, /已落地|已过准入|上游请求失败/);

  const droppedStrand = layout.nonKeptStrands[0];
  const dropX = layout.gateX + 14;
  const dropY = SR.samplePostY(droppedStrand, dropX);
  const dropHit = SR.hitTestRiver(layout, dropX, dropY, model);
  assert.ok(dropHit && dropHit.region === "dropped", "denied tail should be hit");
  assert.match(dropHit.title, /未过 Hub 准入/);

  assert.equal(SR.hitTestRiver(layout, dropX, 900, model), null, "far pointer should miss");

  // 无路由数据时诚实降级（仅入口视角，不伪造供应商）
  const fallbackModel = SR.buildRiverModel({ requests: requests.map((r) => ({ ...r, route: null, forwarded: true, status: 200 })), stats: {} }, "board");
  assert.equal(fallbackModel.hasKnownProv, false);
  assert.ok(fallbackModel.providers.some((p) => p.key === "__direct_to_log__"));

  // 空态与单条样本
  const emptyModel = SR.buildRiverModel({ requests: [], stats: {} }, "board");
  const emptyLayout = SR.layoutRiver(400, 220, emptyModel, { variant: "board" });
  assert.equal(emptyModel.bundles.length, 0);
  assert.equal(emptyLayout.empty, true);
  assert.equal(SR.hitTestRiver(emptyLayout, 100, 100, emptyModel), null);

  const one = SR.buildRiverModel({ requests: [requests[1]], stats: {} }, "board");
  assert.equal(one.bundles.length, 1);
  assert.equal(one.bundles[0].kept, true);
  const oneLayout = SR.layoutRiver(400, 200, one, { variant: "board" });
  assert.equal(oneLayout.empty, false);
  assert.ok(oneLayout.strands.length >= 28);
});

test("signal-river.js parses theme colors and integrates with page snapshot/logs-clear", async () => {
  const SR = loadSignalRiverVm();
  const assertColor = (c, r, g, b, a) => {
    assert.ok(c, "color parsed");
    assert.equal(c.r, r);
    assert.equal(c.g, g);
    assert.equal(c.b, b);
    assert.equal(c.a, a);
  };
  assertColor(SR.parseCssColor("rgb(255, 122, 26)"), 255, 122, 26, 1);
  assertColor(SR.parseCssColor("rgba(18, 23, 38, 0.08)"), 18, 23, 38, 0.08);
  assertColor(SR.parseCssColor("color(srgb 1 0.48 0.1)"), 255, 122, 26, 1);
  assertColor(SR.parseCssColor("#ff6900"), 255, 105, 0, 1);
  assert.equal(SR.parseCssColor("not-a-color"), null);

  const reqFile = join(tempHome, ".cache", "magpie", "portal-hub-requests.jsonl");
  const rows = [
    { t: new Date().toISOString(), keyId: "k1", keyName: "手机", model: "p/m1", status: 200, ms: 210, in: 100, out: 50, path: "/v1/chat/completions", ip: "127.0.0.1" },
    { t: new Date().toISOString(), keyId: "k2", keyName: "桌面", model: "p/m2", status: 429, ms: 35, in: 0, out: 0, path: "/v1/chat/completions", ip: "127.0.0.1" },
  ];
  writeFileSync(reqFile, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  const snap = page.buildPageSnapshot();
  assert.equal(snap.requests.length, 2);
  assert.ok(snap.requestLatency && Array.isArray(snap.requestLatency.samples));
  assert.equal(snap.requestLatency.samples.length, 2);
  assert.ok(snap.requestLatency.samples.some((s) => s.ok === true && s.status === 200));
  assert.ok(snap.requestLatency.samples.some((s) => s.ok === false && s.status === 429));
  assert.ok(snap.requestLatency.samples.every((s) => s.ttftMs === null));
  assert.equal(snap.requestLatency.windows["60"].total, 2);
  assert.equal(snap.requestLatency.windows["60"].ok, 1);
  assert.equal(snap.requestLatency.windows["60"].successRate, 50);
  assert.equal(snap.requestLatency.windows["60"].avgMs, 210);
  const latencyText = JSON.stringify(snap.requestLatency.samples);
  assert.ok(!latencyText.includes("手机") && !latencyText.includes("keyId") && !latencyText.includes("127.0.0.1"), "latency samples must stay redacted");
  const riverModel = SR.buildRiverModel(snap, "logs");
  assert.equal(riverModel.bundles.length, 2);

  const receipt = await page.handlePageRequest({ id: "req_logs_clear_river1", action: "logs-clear", at: Date.now() });
  assert.equal(receipt.ok, true);
  await page.scheduleSnapshot(true);
  const cleared = page.buildPageSnapshot();
  assert.equal(cleared.requests.length, 0);
  assert.equal(cleared.requestLatency.samples.length, 0);
  assert.equal(cleared.requestLatency.windows["60"].total, 0);
  assert.equal(cleared.requestLatency.windows["60"].successRate, null);
  const emptyRiver = SR.buildRiverModel(cleared, "logs");
  assert.equal(emptyRiver.bundles.length, 0);
});

test("page/index.html and app.js integrate signal-river on board and logs", () => {
  const html = readFileSync(new URL("../page/index.html", import.meta.url), "utf8");
  const riverIdx = html.indexOf("signal-river.js");
  const appIdx = html.indexOf("app.js");
  assert.ok(riverIdx > 0 && appIdx > 0 && riverIdx < appIdx, "signal-river.js loaded before app.js");
  const appSrc = readFileSync(new URL("../page/app.js", import.meta.url), "utf8");
  assert.match(appSrc, /PHSignalRiver/);
  assert.match(appSrc, /buildRiverModel/);
  assert.match(appSrc, /riverDetailsOpen/);
  assert.match(appSrc, /riverFilter/);
  assert.match(appSrc, /buildRiverFilterPills/);
  assert.match(appSrc, /buildRouteChain/);
  assert.match(appSrc, /routeBadgeSpecs/);
  assert.match(appSrc, /highlightRequestRow/);
  assert.match(appSrc, /清空日志/);
  assert.match(appSrc, /查看全部/);
  assert.match(appSrc, /renderHeroMetrics/);
  assert.match(appSrc, /successAvgMs/);
  assert.match(appSrc, /primaryCallUrl/);
  assert.match(appSrc, /真实请求耗时/);
  assert.match(appSrc, /隧道链路探测/);
  assert.match(appSrc, /requestLatency/);
  assert.match(appSrc, /netMode/);
  assert.match(appSrc, /无请求（空闲）/);
  assert.ok(!appSrc.includes("隧道网络 · 实时波动"), "legacy probe title should be renamed to 隧道链路探测");
  assert.match(html, /id="ph-hero-metrics"/);
  const css = readFileSync(new URL("../page/style.css", import.meta.url), "utf8");
  assert.match(css, /\.river-plate\b/);
  assert.match(css, /\.river-spot\b/);
  assert.match(css, /\.river-layout\b/);
  assert.match(css, /\.row-route-chain\b/);
  assert.match(css, /\.river-filter-pills\b/);
  assert.match(css, /\.hero-metrics\b/);
});
