// Portal Hub — 存储层回归测试：密钥内存缓存/防抖落盘、请求日志 statSync 与轮转
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const tempHome = mkdtempSync(join(tmpdir(), "portal-hub-storage-test-"));
process.env.USERPROFILE = tempHome;
process.env.HOME = tempHome;
process.env.PORTAL_HUB_KEYS_FLUSH_MS = "10000";
process.env.PORTAL_HUB_REQUESTS_MAX_BYTES = "1024";

const keys = await import("../keys.mjs");
const requests = await import("../requests.mjs");

const cacheDir = join(tempHome, ".cache", "magpie");
const keysFile = join(cacheDir, "portal-hub-keys.json");
const requestsFile = join(cacheDir, "portal-hub-requests.jsonl");

after(() => {
  try { keys.flushKeys(); } catch {}
  try { rmSync(tempHome, { recursive: true, force: true }); } catch {}
});

test("keys cache defers callCount writes and flushKeys persists them", () => {
  mkdirSync(cacheDir, { recursive: true });
  const created = keys.createKey("缓存测试");
  assert.ok(created.secret.startsWith("ph-"));

  const before = JSON.parse(readFileSync(keysFile, "utf8")).find((k) => k.id === created.id);
  assert.equal(before.callCount, 0);

  const ok1 = keys.validateKey(`Bearer ${created.secret}`);
  const ok2 = keys.validateKey(created.secret);
  assert.equal(ok1.id, created.id);
  assert.equal(ok2.id, created.id);

  const onDiskBeforeFlush = JSON.parse(readFileSync(keysFile, "utf8")).find((k) => k.id === created.id);
  assert.equal(onDiskBeforeFlush.callCount, 0, "热路径不应逐请求同步写盘");
  assert.equal(keys.listKeys().find((k) => k.id === created.id).callCount, 2, "内存缓存应已累计调用次数");

  assert.equal(keys.flushKeys(), true);
  const onDiskAfterFlush = JSON.parse(readFileSync(keysFile, "utf8")).find((k) => k.id === created.id);
  assert.equal(onDiskAfterFlush.callCount, 2);
  assert.ok(onDiskAfterFlush.lastUsed);
  assert.equal(keys.flushKeys(), false, "无脏数据时 flushKeys 应返回 false");
});

test("requests log rotates at size threshold and records path/abort metadata", () => {
  mkdirSync(cacheDir, { recursive: true });
  const oldContent = "{\"old\":true}\n" + "x".repeat(2048) + "\n";
  writeFileSync(requestsFile, oldContent, "utf8");

  requests.recordCall({
    keyId: "k1", keyName: "客户端", model: "p/m", status: 200, ms: 12,
    path: "/v1/models", rawPath: "/v1/v1/models", pathFixed: true,
  });
  requests.recordCall({
    keyId: "k1", keyName: "客户端", model: "p/m", status: 499, ms: 30,
    path: "/v1/messages", aborted: "client",
  });

  assert.ok(existsSync(requestsFile + ".1"), "超过阈值后应轮转出 .1 文件");
  assert.equal(readFileSync(requestsFile + ".1", "utf8"), oldContent);

  const lines = readFileSync(requestsFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].path, "/v1/models");
  assert.equal(lines[0].rawPath, "/v1/v1/models");
  assert.equal(lines[0].pathFixed, true);
  assert.equal(lines[1].aborted, "client");

  const recent = requests.recentCalls(10);
  assert.equal(recent.length, 2);
  assert.equal(recent[0].status, 499);

  // 再次超阈值时应保留 .1 / .2 两代
  writeFileSync(requestsFile, "y".repeat(2048) + "\n", "utf8");
  requests.recordCall({ keyId: "k1", keyName: "客户端", status: 200, path: "/v1/models" });
  assert.ok(existsSync(requestsFile + ".2"), "应保留两代轮转文件");
  assert.equal(readFileSync(requestsFile + ".1", "utf8"), "y".repeat(2048) + "\n");
});
