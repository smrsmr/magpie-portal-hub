// Portal Hub — 反代转发行为回归测试：路径修正记录、上游 keep-alive、客户端断开区分
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { createServer as createNetServer } from "node:net";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const tempHome = mkdtempSync(join(tmpdir(), "portal-hub-forward-test-"));
process.env.USERPROFILE = tempHome;
process.env.HOME = tempHome;
process.env.PORTAL_HUB_NO_TUNNEL = "1";
process.env.PORTAL_HUB_PROXY_RETRY_MS = "50";
process.env.PORTAL_HUB_UPSTREAM_TIMEOUT_MS = "5000";

let gatewayConnections = 0;
let slowResponse = false;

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
    res.end(JSON.stringify({ object: "list", data: [{ id: "p/m" }] }));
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

function proxyRequest(path, headers = {}, method = "GET") {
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

  const row = await waitForLog((r) => r.aborted === "client");
  assert.ok(row, "客户端断开应记录 aborted=client");
  assert.equal(row.status, 499);
  assert.ok(slowResponse);
});
