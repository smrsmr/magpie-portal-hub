// Portal Hub — 反代端口占用后持续重试并自动恢复的回归测试
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createServer as createNetServer } from "node:net";
import { request as httpRequest } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const tempHome = mkdtempSync(join(tmpdir(), "portal-hub-proxy-test-"));

process.env.USERPROFILE = tempHome;
process.env.HOME = tempHome;
process.env.PORTAL_HUB_GATEWAY_PORT = "1";
process.env.PORTAL_HUB_NO_TUNNEL = "1";
process.env.PORTAL_HUB_PROXY_RETRY_MS = "80";

const blocker = createNetServer();
await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
const port = blocker.address().port;
process.env.PORTAL_HUB_PROXY_PORT = String(port);

const proxy = await import("../proxy.mjs");

let blockerClosed = false;
function closeBlocker() {
  if (blockerClosed) return Promise.resolve();
  blockerClosed = true;
  return new Promise((resolve) => blocker.close(() => resolve()));
}

after(async () => {
  try { proxy.stopProxy(); } catch {}
  await closeBlocker().catch(() => {});
  try { rmSync(tempHome, { recursive: true, force: true }); } catch {}
});

test("proxy keeps retrying while port is busy and recovers after release", async () => {
  proxy.startProxy();
  await new Promise((r) => setTimeout(r, 260));

  let st = proxy.getProxyStatus();
  assert.equal(st.running, false, "proxy must not bind while blocker holds the port");
  assert.ok(st.attempt > 0, "proxy should keep attempting while port is busy");

  await closeBlocker();

  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    st = proxy.getProxyStatus();
    if (st.running) break;
    await new Promise((r) => setTimeout(r, 80));
  }
  assert.equal(st.running, true, "proxy should recover after port is released");
  assert.equal(st.error, null);

  const health = await new Promise((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1",
      port,
      path: "/portal-hub/health",
      method: "GET",
      timeout: 2000,
    }, (res) => {
      let body = "";
      res.on("data", (c) => { body += c; });
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.end();
  });
  assert.equal(health.status, 200);
  assert.match(health.body, /"ok":true/);

  proxy.stopProxy();
  const stopped = proxy.getProxyStatus();
  assert.equal(stopped.running, false);
  assert.equal(stopped.retrying, false);
});

test("proxy normalizes duplicated /v1 prefix for clients with base URL ending in /v1", () => {
  assert.equal(proxy.normalizeProxyPath("/v1/v1/messages"), "/v1/messages");
  assert.equal(proxy.normalizeProxyPath("/v1/v1/v1/chat/completions"), "/v1/chat/completions");
  assert.equal(proxy.normalizeProxyPath("/v1/v1"), "/v1");
  assert.equal(proxy.normalizeProxyPath("/v1/messages"), "/v1/messages");
  assert.equal(proxy.normalizeProxyPath("/v1/v10/messages"), "/v1/v10/messages");
  assert.equal(proxy.normalizeProxyPath("/portal-hub/health"), "/portal-hub/health");
});
