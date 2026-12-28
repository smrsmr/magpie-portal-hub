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
const aiReviewStateFile = join(tempHome, "ai-review-state.json");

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
process.env.PORTAL_HUB_AI_REVIEW_STATE = aiReviewStateFile;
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
  assert.equal(page.preferredNetBaseFromConfig({ preferredIps: { host: "bad host!" } }), "");
  assert.equal(page.preferredNetBaseFromConfig({}), "");
  assert.equal(page.currentNetBaseUrl({ tunnelMode: "auto", preferredIps: { host: "api.cf.tigerflying.top" }, permanentDomain: "https://gw.hu3778.top" }), "https://api.cf.tigerflying.top");
  assert.equal(page.currentNetBaseUrl({ tunnelMode: "auto", preferredIps: { host: "" }, syncConfig: { bindings: { preferredHost: "api.cf.example.com" } }, permanentDomain: "https://gw.hu3778.top" }), "https://gw.hu3778.top");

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

test("validatePageRequest accepts ai-review and validates windowSec", () => {
  const now = Date.now();
  const okDefault = page.validatePageRequest({ id: "req_ai_review_0001", action: "ai-review", at: now }, now);
  assert.equal(okDefault.ok, true);
  assert.equal(okDefault.payload.windowSec, 900);
  const ok300 = page.validatePageRequest({ id: "req_ai_review_0002", action: "ai-review", at: now, windowSec: 300 }, now);
  assert.equal(ok300.ok, true);
  assert.equal(ok300.payload.windowSec, 300);
  const bad = page.validatePageRequest({ id: "req_ai_review_0003", action: "ai-review", at: now, windowSec: 123 }, now);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /时间窗口/);
});

test("buildAiReviewSummary produces redacted latency stats, split, slow requests and deltas", () => {
  const now = Date.parse("2026-12-28T04:15:00.000Z");
  const mk = (offsetMs, opts = {}) => ({
    t: new Date(now + offsetMs).toISOString(),
    model: opts.model || "auto/hy4.1-flash",
    status: opts.status != null ? opts.status : 200,
    ms: opts.ms != null ? opts.ms : 2000,
    in: opts.in != null ? opts.in : 1200,
    out: opts.out != null ? opts.out : 300,
    forwarded: opts.forwarded !== false,
    keyName: "手机-敏感",
    ip: "203.0.113.9",
    ua: "SecretAgent/1.0",
    path: "/v1/chat/completions",
    route: opts.route || {
      enrichStatus: "ok",
      kind: "group",
      asked: "auto/hy4.1-flash",
      provider: "anthropic-ai",
      providerName: "Anthropic AI",
      targetModel: "anthropic-ai/hy4.1-flash",
      ttftMs: opts.ttftMs != null ? opts.ttftMs : 1200,
      retries: opts.retries || 0,
      swapped: !!opts.swapped,
      group: { id: "auto-hy4-1-flash", ref: "auto/hy4.1-flash", name: "Hy4.1 flash", routing: opts.free ? "free" : "" },
      tries: [{ who: "secret-user@example.com", account: "acc-123" }],
    },
  });
  const rows = [
    mk(-60_000, { ms: 4000, ttftMs: 2500, out: 2200 }),
    mk(-120_000, { ms: 8000, ttftMs: 5000, out: 400, retries: 1, free: true }),
    mk(-180_000, { ms: 3000, ttftMs: 2000, out: 100 }),
    mk(-200_000, { ms: 600, status: 429, ttftMs: null }),
    mk(-210_000, { ms: 2, status: 403, forwarded: false, ttftMs: null }),
    mk(-220_000, { ms: 9000, status: 499, ttftMs: null }),
    mk(-960_000, { ms: 2000, ttftMs: 1000, out: 100 }),
    mk(-2_000_000, { ms: 50000 }),
  ];
  const summary = page.buildAiReviewSummary({
    rows,
    now,
    windowSec: 900,
    tunnelStats: { avg: 340, peak: 420, success: 100 },
  });
  assert.equal(summary.windowSec, 900);
  assert.equal(summary.stats.total, 6);
  assert.equal(summary.stats.ok, 3);
  assert.equal(summary.stats.completed, 5);
  assert.equal(summary.stats.successRate, 60);
  assert.equal(summary.stats.avgMs, 5000);
  assert.equal(summary.stats.p50, 4000);
  assert.equal(summary.stats.p95, 8000);
  assert.equal(summary.stats.ttftAvgMs, 3167);
  assert.ok(summary.split);
  assert.equal(summary.split.ttftPct, 63);
  assert.equal(summary.split.genPct, 37);
  assert.equal(summary.retry.requestsWithRetry, 1);
  assert.equal(summary.retry.totalRetries, 1);
  assert.equal(summary.slow.length, 3);
  assert.equal(summary.slow[0].ms, 8000);
  assert.equal(summary.slow[0].route, "auto/hy4.1-flash");
  assert.equal(summary.slow[0].provider, "Anthropic AI");
  assert.equal(summary.slow[0].free, true);
  assert.equal(summary.slow[0].retries, 1);
  assert.equal(summary.prevStats.total, 1);
  assert.equal(summary.prevStats.p50, 2000);
  assert.equal(summary.deltas.p50Pct, 100);
  assert.equal(summary.tunnel.avgMs, 340);
  assert.equal(summary.routed, 6);
  const text = JSON.stringify(summary);
  for (const secret of ["手机-敏感", "203.0.113.9", "SecretAgent", "/v1/chat", "secret-user@example.com", "acc-123"]) {
    assert.ok(!text.includes(secret), `summary must not include ${secret}`);
  }

  const empty = page.buildAiReviewSummary({ rows: [], now, windowSec: 900 });
  assert.equal(empty.stats.total, 0);
  assert.equal(empty.slow.length, 0);
  assert.equal(empty.split, null);
});

test("parseAiReviewJson and buildAiReviewReport merge AI output with local stats and fallback", () => {
  const parsed = page.parseAiReviewJson('```json\n{"rating":"良好","verdict":"P50 4.0s，健康","factorNotes":{"p50":"稳定","ttft":"首字占大头","retry":"1 次 429"},"slowTags":["重试切换","长输出","免费组排队"],"suggestions":["建议一","建议二"]}\n```');
  assert.ok(parsed);
  assert.equal(parsed.rating, "良好");
  assert.equal(parsed.factorNotes.ttft, "首字占大头");
  assert.deepEqual(parsed.suggestions, ["建议一", "建议二"]);
  assert.equal(page.parseAiReviewJson("not json"), null);
  assert.equal(page.parseAiReviewJson('{"rating":"乱写"}').rating, null);

  const now = Date.parse("2026-12-28T04:15:00.000Z");
  const summary = page.buildAiReviewSummary({
    now,
    windowSec: 900,
    rows: [
      {
        t: new Date(now - 10_000).toISOString(), model: "auto/a", status: 200, ms: 4000, out: 2200,
        route: { enrichStatus: "ok", ttftMs: 3000, retries: 0, group: { ref: "auto/a", routing: "free" } },
      },
      {
        t: new Date(now - 20_000).toISOString(), model: "auto/b", status: 200, ms: 6000, out: 100,
        route: { enrichStatus: "ok", ttftMs: 4000, retries: 2, group: { ref: "auto/b", routing: "" } },
      },
    ],
  });
  const usage = { promptTokens: 900, completionTokens: 200, totalTokens: 1100 };
  const report = page.buildAiReviewReport({
    summary,
    ai: { parsed, model: "auto/default", responseModel: "group/auto-default", usage },
    model: "auto/default",
    usage,
    requestId: "req_x",
    now,
  });
  assert.equal(report.rating, "良好");
  assert.equal(report.verdict, "P50 4.0s，健康");
  assert.equal(report.factors[0].sub, "稳定");
  assert.equal(report.slowRequests[0].tag.text, "重试 ×2");
  assert.equal(report.slowRequests[1].tag.text, "长输出");
  assert.equal(report.slowRequests[1].free, true);
  assert.equal(report.privacy.promptTokens, 900);
  assert.equal(report.degraded, false);

  const fallback = page.buildAiReviewReport({
    summary,
    ai: { parsed: null, text: "oops", model: "auto/default" },
    model: "auto/default",
    now,
  });
  assert.equal(fallback.degraded, true);
  assert.ok(fallback.verdict.includes("成功率"));
  assert.ok(fallback.suggestions.length >= 2);
  assert.ok(["优秀", "良好", "一般", "需关注"].includes(fallback.rating));
});

test("runAiReviewNow uses gateway default auto model, sends only redacted stats, caches report and snapshot", async () => {
  const now = Date.parse("2026-12-28T05:00:00.000Z");
  const reqFile = join(tempHome, ".cache", "magpie", "portal-hub-requests.jsonl");
  const rows = [
    { t: new Date(now - 30_000).toISOString(), keyId: "k-secret", keyName: "手机敏感", model: "auto/hy4.1-flash", status: 200, ms: 4200, in: 1200, out: 300, ip: "203.0.113.9", ua: "SecretUA/1.0", path: "/v1/chat/completions" },
    { t: new Date(now - 60_000).toISOString(), keyId: "k-secret", keyName: "手机敏感", model: "auto/hy4.1-flash", status: 200, ms: 6000, in: 900, out: 200, ip: "203.0.113.9", ua: "SecretUA/1.0", path: "/v1/chat/completions" },
  ];
  writeFileSync(reqFile, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  const calls = [];
  const fetcher = async (req) => {
    calls.push(req);
    if (req.method === "GET" && req.url.endsWith("/v1/models")) {
      return { status: 200, json: { data: [{ id: "provider/model-a" }, { id: "auto/default-group" }, { id: "auto/second" }] } };
    }
    if (req.method === "POST" && req.url.endsWith("/v1/chat/completions")) {
      return {
        status: 200,
        json: {
          model: "group/auto-default-group",
          choices: [{ message: { content: '{"rating":"良好","verdict":"延迟健康，P50 4.2s","factorNotes":{"p50":"稳定"},"slowTags":["正常"],"suggestions":["建议一","建议二","建议三"]}' } }],
          usage: { prompt_tokens: 800, completion_tokens: 180, total_tokens: 980 },
        },
      };
    }
    return { status: 404, text: "not found", json: null };
  };
  const res = await page.runAiReviewNow({ windowSec: 900, now, requestId: "req_ai_review_0001", fetcher });
  assert.equal(res.ok, true);
  assert.match(res.message, /评级 良好/);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].url.endsWith("/v1/models"));
  assert.equal(calls[1].body.model, "auto/default-group");
  const sent = JSON.stringify(calls[1].body);
  assert.ok(sent.includes("auto/hy4.1-flash"));
  for (const secret of ["手机敏感", "k-secret", "203.0.113.9", "SecretUA", "/v1/chat/completions"]) {
    assert.ok(!sent.includes(secret), `gateway prompt must not include ${secret}`);
  }
  const state = JSON.parse(readFileSync(aiReviewStateFile, "utf8"));
  assert.equal(state.running, null);
  assert.equal(state.error, null);
  assert.equal(state.last.rating, "良好");
  assert.equal(state.last.requestId, "req_ai_review_0001");
  assert.equal(state.last.model, "auto/default-group");
  assert.equal(state.last.privacy.promptTokens, 800);
  await page.scheduleSnapshot(true);
  const snap = readSnapshotFile();
  assert.equal(snap.aiReview.running, null);
  assert.equal(snap.aiReview.last.requestId, "req_ai_review_0001");
  assert.equal(snap.aiReview.last.rating, "良好");
  const snapAi = JSON.stringify(snap.aiReview);
  assert.ok(!snapAi.includes("手机敏感") && !snapAi.includes("203.0.113.9") && !snapAi.includes("SecretUA"));
});

test("runAiReviewNow fails honestly on idle window, gateway outage, no models and falls back on invalid model JSON", async () => {
  const now = Date.parse("2026-12-28T06:00:00.000Z");
  const reqFile = join(tempHome, ".cache", "magpie", "portal-hub-requests.jsonl");

  // 1) 无请求（空闲）：不调用网关，保留上次成功报告
  writeFileSync(reqFile, "", "utf8");
  let called = false;
  const idle = await page.runAiReviewNow({
    windowSec: 900, now, requestId: "req_ai_idle_0001",
    fetcher: async () => { called = true; return { status: 200, json: { data: [] } }; },
  });
  assert.equal(idle.ok, false);
  assert.match(idle.message, /无请求（空闲）/);
  assert.equal(called, false, "idle window should not call gateway");
  let state = JSON.parse(readFileSync(aiReviewStateFile, "utf8"));
  assert.equal(state.running, null);
  assert.equal(state.error.requestId, "req_ai_idle_0001");
  assert.ok(state.last, "previous successful report should be kept on failure");

  // 2) 网关不可用
  writeFileSync(reqFile, JSON.stringify({ t: new Date(now - 10_000).toISOString(), model: "auto/a", status: 200, ms: 1000 }) + "\n", "utf8");
  const down = await page.runAiReviewNow({
    windowSec: 300, now, requestId: "req_ai_down_0001",
    fetcher: async () => { throw new Error("connect ECONNREFUSED"); },
  });
  assert.equal(down.ok, false);
  assert.match(down.message, /暂不可用或网关默认路由无可用模型/);
  state = JSON.parse(readFileSync(aiReviewStateFile, "utf8"));
  assert.equal(state.error.requestId, "req_ai_down_0001");
  assert.ok(state.last);

  // 3) 网关无可用模型
  const noModel = await page.runAiReviewNow({
    windowSec: 300, now, requestId: "req_ai_nomodel_0001",
    fetcher: async (req) => {
      if (req.url.endsWith("/v1/models")) return { status: 200, json: { data: [] } };
      return { status: 500, text: "unexpected", json: null };
    },
  });
  assert.equal(noModel.ok, false);
  assert.match(noModel.message, /无可用模型/);

  // 4) 模型返回非 JSON：诚实降级为本地统计报告（degraded）
  const degraded = await page.runAiReviewNow({
    windowSec: 300, now, requestId: "req_ai_degraded_0001",
    fetcher: async (req) => {
      if (req.url.endsWith("/v1/models")) return { status: 200, json: { data: [{ id: "auto/default-group" }] } };
      return {
        status: 200,
        json: {
          model: "group/auto-default-group",
          choices: [{ message: { content: "sorry I cannot output json" } }],
          usage: { prompt_tokens: 300, completion_tokens: 20 },
        },
      };
    },
  });
  assert.equal(degraded.ok, true);
  state = JSON.parse(readFileSync(aiReviewStateFile, "utf8"));
  assert.equal(state.error, null);
  assert.equal(state.last.requestId, "req_ai_degraded_0001");
  assert.equal(state.last.degraded, true);
  assert.ok(state.last.verdict.length > 0);
});

test("AI review UI and action are wired into page assets", () => {
  const pageSrc = readFileSync(new URL("../page.mjs", import.meta.url), "utf8");
  const html = readFileSync(new URL("../page/index.html", import.meta.url), "utf8");
  const appSrc = readFileSync(new URL("../page/app.js", import.meta.url), "utf8");
  const css = readFileSync(new URL("../page/style.css", import.meta.url), "utf8");
  assert.match(pageSrc, /"ai-review"/);
  assert.match(pageSrc, /\/v1\/chat\/completions/);
  assert.match(pageSrc, /resolveGatewayDefaultModel/);
  assert.match(html, /id="ph-ai-modal"/);
  assert.match(html, /id="i-spark"/);
  assert.match(appSrc, /AI 测评/);
  assert.match(appSrc, /ai-review/);
  assert.match(appSrc, /renderAiModal/);
  assert.match(appSrc, /net-eval-hint/);
  assert.match(css, /\.modal\.ai-modal/);
  assert.match(css, /\.net-eval-hint/);
});

test("startAiReviewJob returns immediately, completes in background and recoverAiReviewJob resumes interrupted runs", async () => {
  const now = Date.parse("2026-12-28T07:00:00.000Z");
  const reqFile = join(tempHome, ".cache", "magpie", "portal-hub-requests.jsonl");
  writeFileSync(reqFile, [
    JSON.stringify({ t: new Date(now - 20_000).toISOString(), keyName: "敏感", model: "auto/a", status: 200, ms: 3000, in: 500, out: 200, ip: "203.0.113.7", ua: "UA/1" }),
    JSON.stringify({ t: new Date(now - 40_000).toISOString(), keyName: "敏感", model: "auto/a", status: 200, ms: 5000, in: 500, out: 300, ip: "203.0.113.7", ua: "UA/1" }),
  ].join("\n") + "\n", "utf8");
  const fetcher = async (req) => {
    if (req.method === "GET" && req.url.endsWith("/v1/models")) {
      return { status: 200, json: { data: [{ id: "auto/default-group" }] } };
    }
    return {
      status: 200,
      json: {
        model: "group/auto-default-group",
        choices: [{ message: { content: '{"rating":"良好","verdict":"后台完成","factorNotes":{},"slowTags":["正常"],"suggestions":["建议一","建议二"]}' } }],
        usage: { prompt_tokens: 400, completion_tokens: 90, total_tokens: 490 },
      },
    };
  };
  const started = page.startAiReviewJob({ windowSec: 900, now, requestId: "req_ai_async_0001", fetcher });
  assert.equal(started.ok, true);
  assert.equal(started.started, true);
  assert.match(started.message, /已开始/);
  const running = JSON.parse(readFileSync(aiReviewStateFile, "utf8")).running;
  assert.equal(running.requestId, "req_ai_async_0001");
  assert.equal(running.stage, "analyze");
  assert.equal(running.progress.total, 2);
  await started.promise;
  let state = JSON.parse(readFileSync(aiReviewStateFile, "utf8"));
  assert.equal(state.running, null);
  assert.equal(state.error, null);
  assert.equal(state.last.requestId, "req_ai_async_0001");
  assert.equal(state.last.verdict, "后台完成");

  // 模拟插件重载留下的 running 状态：恢复任务用同一 requestId 续跑
  writeFileSync(aiReviewStateFile, JSON.stringify({
    last: state.last,
    error: null,
    running: {
      at: Date.now(), startedAt: Date.now(), windowSec: 900, requestId: "req_ai_recover_0001",
      stage: "analyze", attempts: 0, progress: { total: 2, ok: 2, errors: 0, routed: 0, ttftCount: 0 },
    },
  }), "utf8");
  const rec = page.recoverAiReviewJob({ now, fetcher });
  assert.equal(rec.ok, true);
  assert.equal(rec.recovered, true);
  assert.equal(rec.started, true);
  assert.ok(rec.promise);
  await rec.promise;
  state = JSON.parse(readFileSync(aiReviewStateFile, "utf8"));
  assert.equal(state.running, null);
  assert.equal(state.error, null);
  assert.equal(state.last.requestId, "req_ai_recover_0001");

  // 多次中断后不再无限恢复，诚实写错误
  writeFileSync(aiReviewStateFile, JSON.stringify({
    last: state.last,
    error: null,
    running: {
      at: Date.now(), startedAt: Date.now(), windowSec: 900, requestId: "req_ai_recover_0002",
      stage: "analyze", attempts: 2, progress: {},
    },
  }), "utf8");
  const exhausted = page.recoverAiReviewJob({ now, fetcher });
  assert.equal(exhausted.ok, false);
  assert.equal(exhausted.recovered, false);
  assert.match(exhausted.message, /多次被中断/);
  state = JSON.parse(readFileSync(aiReviewStateFile, "utf8"));
  assert.equal(state.running, null);
  assert.equal(state.error.requestId, "req_ai_recover_0002");
});

test("ai-review pending request after plugin reload resumes instead of marking interrupted", async () => {
  const now = Date.now();
  const id = "req_ai_pending_0001";
  const at = now - 1000;
  const reqFile = join(tempHome, ".cache", "magpie", "portal-hub-requests.jsonl");
  writeFileSync(reqFile, JSON.stringify({ t: new Date(now - 10_000).toISOString(), model: "auto/a", status: 200, ms: 1000 }) + "\n", "utf8");
  writeFileSync(aiReviewStateFile, JSON.stringify({
    last: null,
    error: null,
    running: { at: now, startedAt: now, windowSec: 900, requestId: id, stage: "analyze", attempts: 0, progress: { total: 1, ok: 1, errors: 0, routed: 0, ttftCount: 0 } },
  }), "utf8");
  writeFileSync(pageStateFile, JSON.stringify({
    receipts: [],
    pending: { id, action: "ai-review", requestAt: at, startedAt: at },
  }), "utf8");
  const receipt = await page.handlePageRequest({ id, action: "ai-review", at, windowSec: 900 });
  assert.equal(receipt.ok, true);
  assert.match(receipt.message, /已开始|正在分析/);
  assert.ok(!receipt.message.includes("中断"), "ai-review must not be marked interrupted");
  // 恢复任务会尝试连接测试网关（端口 1）并失败，等待其结束避免影响后续测试
  await new Promise((r) => setTimeout(r, 500));
  const state = JSON.parse(readFileSync(aiReviewStateFile, "utf8"));
  assert.equal(state.running, null);
  assert.equal(state.error.requestId, id);
});

test("requests.js clearPending unlocks pending request", async () => {
  const { readFileSync: read } = await import("node:fs");
  const vm = await import("node:vm");
  const source = read(new URL("../page/requests.js", import.meta.url), "utf8");
  const context = vm.createContext({
    globalThis: {}, crypto: globalThis.crypto, Date, Object, Map, Set, Array, Uint8Array, Promise, Error, Math, String, Number, setTimeout, clearTimeout,
  });
  context.globalThis = context;
  vm.runInContext(source, context);
  let resolveSet;
  const req = context.PHRequests({
    options: {
      get: async () => ({}),
      set: () => new Promise((resolve) => { resolveSet = resolve; }),
    },
  });
  const p = req.send("ai-review", { windowSec: 900 });
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(req.status().locked);
  assert.equal(req.status().pending.action, "ai-review");
  assert.equal(req.clearPending(), true);
  assert.equal(req.status().locked, false);
  assert.equal(req.status().pending, null);
  assert.equal(req.clearPending(), false);
  resolveSet({});
  const sent = await p;
  assert.equal(sent.action, "ai-review");
});

test("core panel redesign wires verdict bar, bento cards and removes duplicated cards", () => {
  const appSrc = readFileSync(new URL("../page/app.js", import.meta.url), "utf8");
  const css = readFileSync(new URL("../page/style.css", import.meta.url), "utf8");
  const html = readFileSync(new URL("../page/index.html", import.meta.url), "utf8");
  assert.match(appSrc, /function collectCoreAlerts\b/);
  assert.match(appSrc, /function renderCorePanel\b/);
  assert.match(appSrc, /renderCorePanel\(panel, s\)/);
  assert.match(appSrc, /verdict-bar/);
  assert.match(appSrc, /core-bento/);
  assert.match(appSrc, /接入与入口/);
  assert.match(appSrc, /运行链路/);
  assert.match(appSrc, /密钥与模型/);
  assert.match(appSrc, /运行保障/);
  assert.match(appSrc, /直连网关 :/);
  assert.match(appSrc, /白名单未启用/);
  assert.match(appSrc, /w\.level !== "info"/);
  assert.ok(!appSrc.includes("自动化与保活"), "duplicated automation card should be removed from board");
  assert.ok(!appSrc.includes("keyinfo-card"), "legacy keyinfo card should be replaced by core panel");
  assert.match(css, /\.verdict-bar\b/);
  assert.match(css, /\.core-bento\b/);
  assert.match(css, /\.core-card\.entry-card\b/);
  assert.match(css, /\.chain-rail\b/);
  assert.match(html, /app\.js\?v=/);
});
