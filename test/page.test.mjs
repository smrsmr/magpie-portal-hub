// Portal Hub — Magpie 页面控制器自动化测试（隔离临时目录，不读写真实配置）
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const tempHome = mkdtempSync(join(tmpdir(), "portal-hub-page-test-"));
const pageDataFile = join(tempHome, "page-data.js");
const pageStateFile = join(tempHome, "page-state.json");

process.env.USERPROFILE = tempHome;
process.env.HOME = tempHome;
process.env.PORTAL_HUB_GATEWAY_PORT = "1";
process.env.PORTAL_HUB_NO_TUNNEL = "1";
process.env.PORTAL_HUB_NO_OPEN = "1";
process.env.PORTAL_HUB_CF_SERVICE = "portal-hub-test-nonexistent-service";
process.env.PORTAL_HUB_CF_CONFIG = join(tempHome, ".cloudflared", "config.yml");
process.env.PORTAL_HUB_PAGE_DATA = pageDataFile;
process.env.PORTAL_HUB_PAGE_STATE = pageStateFile;
process.env.PORTAL_HUB_PAGE_SECRET_TTL = "50";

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

  await new Promise((r) => setTimeout(r, 90));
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
