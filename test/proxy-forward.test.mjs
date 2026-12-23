// Portal Hub — 反代转发行为回归测试：路径修正记录、上游 keep-alive、客户端断开区分
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { createServer as createNetServer } from "node:net";
import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const tempHome = mkdtempSync(join(tmpdir(), "portal-hub-forward-test-"));
process.env.USERPROFILE = tempHome;
process.env.HOME = tempHome;
process.env.PORTAL_HUB_NO_TUNNEL = "1";
process.env.PORTAL_HUB_PROXY_RETRY_MS = "50";
process.env.PORTAL_HUB_UPSTREAM_TIMEOUT_MS = "5000";
process.env.PORTAL_HUB_CONCURRENCY_SAMPLE_MS = "500";

let gatewayConnections = 0;
let slowResponse = false;
let gatewayChatRequests = 0;

const gateway = createHttpServer((req, res) => {
  if (req.url === "/v1/slow") {
    slowResponse = true;
    // 故意延迟，等待客户端断开
    const timer = setTimeout(() => {
      if (!res.writableEnded) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      }
    }, 1500);
    res.on("close", () => clearTimeout(timer));
    return;
  }
  if (req.url === "/v1/models") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      object: "list",
      data: [{ id: "p/m" }, { id: "p/real" }, { id: "p/other" }],
    }));
    return;
  }
  if (req.url === "/v1/responses" || req.url === "/v1/chat/completions") {
    if (req.url === "/v1/chat/completions") gatewayChatRequests += 1;
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      let parsed = null;
      try { parsed = JSON.parse(body); } catch {}
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ received: parsed, usage: { prompt_tokens: 11, completion_tokens: 22 } }));
    });
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
});
gateway.on("connection", () => { gatewayConnections += 1; });
await new Promise((resolve) => gateway.listen(0, "127.0.0.1", resolve));
const gatewayPort = gateway.address().port;

// 找一个空闲端口作为反代端口
const probe = createNetServer();
await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
const proxyPort = probe.address().port;
await new Promise((resolve) => probe.close(resolve));

process.env.PORTAL_HUB_GATEWAY_PORT = String(gatewayPort);
process.env.PORTAL_HUB_PROXY_PORT = String(proxyPort);

const proxy = await import("../proxy.mjs");
const keys = await import("../keys.mjs");

const key = keys.createKey("转发测试");
const auth = `Bearer ${key.secret}`;
const requestsFile = join(tempHome, ".cache", "magpie", "portal-hub-requests.jsonl");

function proxyRequest(path, headers = {}, method = "GET", body = null) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1", port: proxyPort, path, method,
      headers: { authorization: auth, ...headers }, timeout: 3000,
    }, (res) => {
      let body = "";
      res.on("data", (c) => { body += c; });
      res.on("end", () => resolve({ status: res.statusCode, body, headers: res.headers }));
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("timeout")));
    if (body != null) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

function readLogRows() {
  if (!existsSync(requestsFile)) return [];
  return readFileSync(requestsFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

async function waitForLog(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = readLogRows();
    const hit = rows.find(predicate);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 30));
  }
  return null;
}

after(async () => {
  try { proxy.stopProxy(); } catch {}
  try { keys.flushKeys(); } catch {}
  await new Promise((resolve) => gateway.close(() => resolve()));
  try { rmSync(tempHome, { recursive: true, force: true }); } catch {}
});

test("proxy forwards requests, reuses upstream keep-alive socket, and logs normalized path", async () => {
  proxy.startProxy();
  const deadline = Date.now() + 2000;
  while (!proxy.getProxyStatus().running && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(proxy.getProxyStatus().running, true);

  const r1 = await proxyRequest("/v1/v1/models");
  assert.equal(r1.status, 200);
  assert.match(r1.body, /"p\/m"/);
  const row = await waitForLog((r) => r.path === "/v1/models" && r.rawPath === "/v1/v1/models");
  assert.ok(row, "应记录归一化路径与原始路径");
  assert.equal(row.pathFixed, true);
  assert.equal(row.status, 200);

  const r2 = await proxyRequest("/v1/models");
  assert.equal(r2.status, 200);
  assert.equal(gatewayConnections, 1, "连续请求应复用上游 keep-alive 连接");
});

test("models list is filtered by whitelist and includes allowed aliases", async () => {
  mkdirSync(join(tempHome, ".cache", "magpie"), { recursive: true });
  writeFileSync(join(tempHome, ".cache", "magpie", "portal-hub-config.json"), JSON.stringify({
    allowedModels: ["p/m", "p/real"],
    enforceWhitelist: true,
    modelAliases: { fast: "p/real", bad: "p/other" },
  }), "utf8");

  const r = await proxyRequest("/v1/models");
  assert.equal(r.status, 200);
  const ids = JSON.parse(r.body).data.map((m) => m.id).sort();
  assert.deepEqual(ids, ["fast", "p/m", "p/real"]);
});

test("/v1/responses enforces whitelist and aliases rewrite the forwarded model", async () => {
  const denied = await proxyRequest("/v1/responses", { "content-type": "application/json" }, "POST", { model: "p/other" });
  assert.equal(denied.status, 403);
  assert.match(denied.body, /model_not_allowed/);

  const allowed = await proxyRequest("/v1/responses", { "content-type": "application/json" }, "POST", { model: "p/m", input: "hi" });
  assert.equal(allowed.status, 200);

  const aliased = await proxyRequest("/v1/chat/completions", { "content-type": "application/json" }, "POST", { model: "fast", messages: [] });
  assert.equal(aliased.status, 200);
  assert.equal(JSON.parse(aliased.body).received.model, "p/real");
  const row = await waitForLog((x) => x.requestedModel === "fast");
  assert.ok(row, "别名改写应记录 requestedModel");
  assert.equal(row.model, "p/real");
  assert.equal(row.in, 11);
  assert.equal(row.out, 22);
});

test("per-key policy restricts models, enforces rpm limit, and blocks disabled/expired keys", async () => {
  const k2 = keys.createKey("受限客户端");
  keys.setKeyPolicy(k2.id, { allowedModels: ["p/m"], rpmLimit: 4 });
  const auth2 = `Bearer ${k2.secret}`;

  const listRes = await proxyRequest("/v1/models", { authorization: auth2 });
  assert.equal(listRes.status, 200);
  assert.deepEqual(JSON.parse(listRes.body).data.map((m) => m.id), ["p/m"]);

  const denied = await proxyRequest("/v1/chat/completions", { authorization: auth2, "content-type": "application/json" }, "POST", { model: "p/real" });
  assert.equal(denied.status, 403);

  const ok1 = await proxyRequest("/v1/chat/completions", { authorization: auth2, "content-type": "application/json" }, "POST", { model: "p/m" });
  assert.equal(ok1.status, 200);
  const ok2 = await proxyRequest("/v1/chat/completions", { authorization: auth2, "content-type": "application/json" }, "POST", { model: "p/m" });
  assert.equal(ok2.status, 200);
  const limited = await proxyRequest("/v1/chat/completions", { authorization: auth2, "content-type": "application/json" }, "POST", { model: "p/m" });
  assert.equal(limited.status, 429);
  assert.match(limited.body, /rate_limit_exceeded/);

  keys.setKeyPolicy(k2.id, { enabled: false });
  const disabled = await proxyRequest("/v1/models", { authorization: auth2 });
  assert.equal(disabled.status, 403);
  assert.match(disabled.body, /key_disabled/);

  keys.setKeyPolicy(k2.id, { enabled: true, expiresAt: "2000-01-01T00:00:00Z" });
  const expired = await proxyRequest("/v1/models", { authorization: auth2 });
  assert.equal(expired.status, 403);
  assert.match(expired.body, /key_expired/);
});

test("access control enforces IP allowlist and CORS preflight", async () => {
  const cfgPath = join(tempHome, ".cache", "magpie", "portal-hub-config.json");
  const prev = JSON.parse(readFileSync(cfgPath, "utf8"));
  writeFileSync(cfgPath, JSON.stringify({
    ...prev,
    ipAllowlist: ["203.0.113.0/24"],
    corsEnabled: true,
  }), "utf8");

  const preflight = await proxyRequest("/v1/models", { origin: "https://app.example", "access-control-request-method": "GET" }, "OPTIONS");
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers["access-control-allow-origin"], "*");

  const denied = await proxyRequest("/v1/models", { "cf-connecting-ip": "198.51.100.9" });
  assert.equal(denied.status, 403);
  assert.match(denied.body, /ip_not_allowed/);

  const allowed = await proxyRequest("/v1/models", { "cf-connecting-ip": "203.0.113.5" });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers["access-control-allow-origin"], "*");

  writeFileSync(cfgPath, JSON.stringify(prev), "utf8");
});

test("client abort during upload is recorded as 499 upload and partial body is not forwarded", async () => {
  const before = gatewayChatRequests;
  await new Promise((resolve) => {
    const req = httpRequest({
      host: "127.0.0.1", port: proxyPort, path: "/v1/chat/completions", method: "POST",
      headers: { authorization: auth, "content-type": "application/json", "content-length": "1000" },
    });
    req.on("error", () => resolve());
    req.write('{"model":"p/m"');
    setTimeout(() => { try { req.destroy(); } catch {} resolve(); }, 80);
  });
  const row = await waitForLog((r) => r.status === 499 && r.aborted === "client" && r.path === "/v1/chat/completions");
  assert.ok(row, "上传中断应记为 499");
  assert.equal(row.phase, "upload");
  assert.equal(gatewayChatRequests, before, "不完整 body 不应转发给上游");
});

test("client disconnect is recorded as 499 instead of 502", async () => {
  slowResponse = false;
  await new Promise((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1", port: proxyPort, path: "/v1/slow", method: "GET",
      headers: { authorization: auth },
    }, () => {});
    req.on("error", () => resolve()); // destroy 会触发 error
    req.end();
    setTimeout(() => { try { req.destroy(); } catch {} resolve(); }, 120);
  });

  const row = await waitForLog((r) => r.aborted === "client" && r.path === "/v1/slow");
  assert.ok(row, "客户端断开应记录 aborted=client");
  assert.equal(row.status, 499);
  assert.ok(slowResponse);
});

test("concurrency tracking counts in-flight requests, keeps peak, and releases on completion", async () => {
  // 等待上一个用例的断开事件收尾
  const idleDeadline = Date.now() + 1000;
  while (proxy.getConcurrencyStatus().active > 0 && Date.now() < idleDeadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  const before = proxy.getConcurrencyStatus();
  const baselineDone = before.completed;
  assert.equal(before.active, 0, "空闲时应无在途请求");

  const inflight = [
    proxyRequest("/v1/slow"),
    proxyRequest("/v1/slow"),
    proxyRequest("/v1/slow"),
  ];
  // 等待三个请求都进入在途状态
  const deadline = Date.now() + 800;
  let mid = null;
  while (Date.now() < deadline) {
    mid = proxy.getConcurrencyStatus();
    if (mid.active >= 3) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(mid, "应能读取并发状态");
  assert.equal(mid.active, 3, "三个慢请求应同时计入在途并发");
  assert.ok(mid.peak >= 3, "峰值应至少为 3");
  assert.equal(mid.list.length, 3);
  assert.ok(mid.list.every((r) => r.keyName === "转发测试" && r.path === "/v1/slow"));
  assert.ok(mid.byKey.some((k) => k.keyName === "转发测试" && k.count === 3));
  assert.equal(mid.total, before.total + 3);

  const results = await Promise.all(inflight);
  assert.ok(results.every((r) => r.status === 200));
  const after = proxy.getConcurrencyStatus();
  assert.equal(after.active, 0, "请求完成后应释放并发计数");
  assert.equal(after.completed, baselineDone + 3);
  assert.ok(after.samples.length > 0, "应持续记录并发采样");
});
