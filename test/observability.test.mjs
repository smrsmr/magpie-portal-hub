// Portal Hub — 观测能力测试：Token 旁路提取、聚合统计、筛选/导出、页面噪声折叠
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const tempHome = mkdtempSync(join(tmpdir(), "portal-hub-observability-test-"));
process.env.USERPROFILE = tempHome;
process.env.HOME = tempHome;
process.env.PORTAL_HUB_NO_TUNNEL = "1";
process.env.PORTAL_HUB_GATEWAY_PORT = "1";
process.env.PORTAL_HUB_PAGE_DATA = join(tempHome, "page-data.js");
process.env.PORTAL_HUB_PAGE_STATE = join(tempHome, "page-state.json");
process.env.PORTAL_HUB_NET_STATE = join(tempHome, "net-state.json");
process.env.PORTAL_HUB_CF_SERVICE = "portal-hub-test-nonexistent-service";

mkdirSync(join(tempHome, ".cache", "magpie"), { recursive: true });
const requests = await import("../requests.mjs");
const proxy = await import("../proxy.mjs");
const page = await import("../page.mjs");

after(() => {
  try { page.disposePageBridge(); } catch {}
  try { rmSync(tempHome, { recursive: true, force: true }); } catch {}
});

test("extractUsageFromResponse parses JSON and SSE usage shapes", () => {
  assert.deepEqual(
    proxy.extractUsageFromResponse("application/json", JSON.stringify({ usage: { prompt_tokens: 12, completion_tokens: 34 } })),
    { inTokens: 12, outTokens: 34 }
  );
  assert.deepEqual(
    proxy.extractUsageFromResponse("application/json", JSON.stringify({ usage: { input_tokens: 5, output_tokens: 7 } })),
    { inTokens: 5, outTokens: 7 }
  );
  const sse = [
    'data: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}',
    'data: {"type":"content_block_delta","delta":{"text":"hi"}}',
    'data: {"type":"message_delta","usage":{"output_tokens":20}}',
    'data: [DONE]',
  ].join("\n");
  assert.deepEqual(proxy.extractUsageFromResponse("text/event-stream; charset=utf-8", sse), { inTokens: 10, outTokens: 20 });
  const responsesSse = 'event: response.completed\ndata: {"response":{"usage":{"input_tokens":3,"output_tokens":4}}}\n';
  assert.deepEqual(proxy.extractUsageFromResponse("text/event-stream", responsesSse), { inTokens: 3, outTokens: 4 });
  assert.deepEqual(proxy.extractUsageFromResponse("application/json", "not json"), { inTokens: 0, outTokens: 0 });
});

test("summarizeCalls aggregates 24h window, percentiles, tokens and top keys/models", () => {
  const now = Date.parse("2026-12-22T12:00:00Z");
  const rows = [
    { t: "2026-12-22T11:50:00Z", keyName: "手机", model: "p/a", status: 200, ms: 100, in: 10, out: 20 },
    { t: "2026-12-22T11:40:00Z", keyName: "手机", model: "p/a", status: 500, ms: 300, in: 5, out: 0 },
    { t: "2026-12-22T11:30:00Z", keyName: "开发机", model: "p/b", status: 200, ms: 200, in: 1, out: 2 },
    { t: "2026-12-20T00:00:00Z", keyName: "旧记录", model: "p/c", status: 200, ms: 9999, in: 100, out: 100 },
  ];
  const s = requests.summarizeCalls(rows, { now, windowMs: 24 * 3600 * 1000 });
  assert.equal(s.total, 3);
  assert.equal(s.errors, 1);
  assert.equal(s.errorRate, 33.3);
  assert.equal(s.avgMs, 200);
  assert.equal(s.p50, 200);
  assert.equal(s.p95, 300);
  assert.equal(s.inTokens, 16);
  assert.equal(s.outTokens, 22);
  assert.equal(s.byKey[0].name, "手机");
  assert.equal(s.byKey[0].count, 2);
  assert.equal(s.byModel[0].model, "p/a");
});

test("summarizeCalls separates 499 client cancels from errors and latency", () => {
  const now = Date.parse("2026-12-22T12:00:00Z");
  const rows = [
    { t: "2026-12-22T11:59:00Z", keyName: "手机", model: "p/a", status: 200, ms: 100, in: 1, out: 1 },
    { t: "2026-12-22T11:58:00Z", keyName: "手机", model: "p/a", status: 500, ms: 300, in: 0, out: 0 },
    { t: "2026-12-22T11:57:00Z", keyName: "手机", model: "p/a", status: 499, ms: 8000, aborted: "client", phase: "upload" },
  ];
  const s = requests.summarizeCalls(rows, { now, windowMs: 24 * 3600 * 1000 });
  assert.equal(s.total, 3);
  assert.equal(s.canceled, 1);
  assert.equal(s.errors, 1, "499 不应计入错误数");
  assert.equal(s.errorRate, 50);
  assert.equal(s.canceledRate, 33.3);
  assert.equal(s.avgMs, 200, "499 的上传/等待耗时不应污染平均延迟");
  assert.equal(s.p95, 300);
  assert.equal(s.byKey[0].canceled, 1);
  assert.equal(s.byKey[0].errors, 1);
});

test("summarizeCalls exposes success-only latency excluding errors, 499 and noise", () => {
  const now = Date.parse("2026-12-22T12:00:00Z");
  const rows = [
    { t: "2026-12-22T11:59:00Z", keyName: "手机", model: "p/a", status: 200, ms: 100, path: "/v1/chat/completions" },
    { t: "2026-12-22T11:58:00Z", keyName: "手机", model: "p/a", status: 200, ms: 300, path: "/v1/chat/completions" },
    { t: "2026-12-22T11:57:00Z", keyName: "手机", model: "p/a", status: 500, ms: 5000, path: "/v1/chat/completions" },
    { t: "2026-12-22T11:56:00Z", keyName: "手机", model: "p/a", status: 499, ms: 9000, path: "/v1/chat/completions" },
    { t: "2026-12-22T11:55:00Z", keyName: "(无效key)", model: "", status: 401, ms: 2, path: "/api/hello" },
    { t: "2026-12-22T11:54:00Z", keyName: "手机", model: "", status: 200, ms: 1, path: "/api/hello" },
  ];
  const s = requests.summarizeCalls(rows, { now, windowMs: 24 * 3600 * 1000 });
  assert.equal(s.successCount, 2);
  assert.equal(s.successAvgMs, 200);
  assert.equal(s.successP50, 100);
  assert.equal(s.successP95, 300);
  assert.equal(s.successP99, 300);
  // 兼容旧字段：非 499 全部计入（包含错误与噪声）
  assert.equal(s.avgMs, Math.round((100 + 300 + 5000 + 2 + 1) / 5));
});

test("filterCalls supports key/model/status/path and noise folding; toCsv escapes fields", () => {
  const rows = [
    { t: "2026-12-22T11:00:00Z", keyName: "手机", model: "p/a", status: 200, ms: 10, path: "/v1/chat/completions" },
    { t: "2026-12-22T11:01:00Z", keyName: "手机", model: "p/b", status: 403, ms: 1, path: "/v1/messages" },
    { t: "2026-12-22T11:02:00Z", keyName: "(无效key)", model: "", status: 401, ms: 1, path: "/api/hello" },
  ];
  assert.equal(requests.filterCalls(rows, { status: "4xx" }).length, 2);
  assert.equal(requests.filterCalls(rows, { key: "手机", model: "p/a" }).length, 1);
  assert.equal(requests.filterCalls(rows, { path: "/messages" }).length, 1);
  assert.equal(requests.filterCalls(rows, { hideNoise: true }).length, 2);
  assert.equal(requests.isNoiseCall(rows[2]), true);
  assert.equal(requests.isNoiseCall(rows[0]), false);

  // 公网未鉴权扫描（无效密钥 + 非 /v1 路径）折叠为噪声，但真实 /v1 401 与有效密钥 401 不折叠
  const scannerRows = [
    { keyId: null, keyName: "(无效key)", status: 401, path: "/.hg/store/requires", ms: 0 },
    { keyId: null, keyName: "(无效key)", status: 401, path: "/.git/config", ms: 1 },
    { keyId: null, keyName: "(无效key)", status: 401, path: "/.svn/wc.db", ms: 1 },
    { keyId: null, keyName: "(无效key)", status: 401, path: "/.env", ms: 0 },
    { keyId: null, keyName: "(无效key)", status: 401, path: "/random/probe", ms: 0 },
  ];
  for (const r of scannerRows) {
    assert.equal(requests.isScannerProbe(r), true, r.path + " should be scanner probe");
    assert.equal(requests.isNoiseCall(r), true, r.path + " should fold as noise");
  }
  // /v1 业务路径的 401（密钥错误）需可见，不折叠；有效密钥但已停用/过期的 401 也不折叠
  assert.equal(requests.isNoiseCall({ keyId: null, keyName: "(无效key)", status: 401, path: "/v1/responses" }), false);
  assert.equal(requests.isNoiseCall({ keyId: "k1", keyName: "手机", status: 401, path: "/.git/config" }), false);
  assert.equal(requests.isNoiseCall({ keyId: null, keyName: "(无效key)", status: 403, path: "/.git/config" }), false);
  assert.equal(requests.filterCalls([{ ...scannerRows[0], t: "x" }, { t: "y", keyId: "k1", keyName: "手机", model: "p/a", status: 200, path: "/v1/responses" }], { hideNoise: true }).length, 1);

  const csv = requests.toCsv([{ t: "x", keyName: 'a,"b"', status: 200 }]);
  assert.match(csv, /"a,""b"""/);
});

test("page snapshot folds noise and exposes aggregate stats", () => {
  const now = new Date().toISOString();
  const rows = [
    { t: now, keyId: "k1", keyName: "手机", model: "p/a", status: 200, ms: 50, in: 3, out: 4, path: "/v1/chat/completions" },
    { t: now, keyId: null, keyName: "(无效key)", model: "", status: 401, ms: 1, in: 0, out: 0, path: "/api/hello" },
    { t: now, keyId: null, keyName: "(无效key)", model: "", status: 401, ms: 0, in: 0, out: 0, path: "/.hg/store/requires" },
    { t: now, keyId: null, keyName: "(无效key)", model: "", status: 401, ms: 1, in: 0, out: 0, path: "/.git/config" },
  ];
  writeFileSync(
    join(tempHome, ".cache", "magpie", "portal-hub-requests.jsonl"),
    rows.map((r) => JSON.stringify(r)).join("\n") + "\n",
    "utf8"
  );
  const snap = page.buildPageSnapshot();
  assert.equal(snap.requests.length, 1);
  assert.equal(snap.stats.noise, 3);
  assert.equal(snap.stats.aggregate.total, 4);
  assert.equal(snap.stats.aggregate.inTokens, 3);
  assert.equal(snap.stats.aggregate.outTokens, 4);
  assert.ok(snap.cfUpdate && typeof snap.cfUpdate === "object");
});
