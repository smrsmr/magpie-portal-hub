// Portal Hub — 端到端自检测试（隔离本地假网关/假隧道服务）
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const tempHome = mkdtempSync(join(tmpdir(), "portal-hub-selfcheck-test-"));
process.env.USERPROFILE = tempHome;
process.env.HOME = tempHome;
process.env.PORTAL_HUB_NO_TUNNEL = "1";
process.env.PORTAL_HUB_NO_OPEN = "1";

let expectedAuth = "";
const server = createServer((req, res) => {
  if (req.url === "/portal-hub/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.url === "/v1/models") {
    if (req.headers.authorization !== expectedAuth) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "unauthorized" } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: "p/m" }, { id: "p/real" }] }));
    return;
  }
  res.writeHead(404);
  res.end();
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;

process.env.PORTAL_HUB_PROXY_PORT = String(port);
process.env.PORTAL_HUB_GATEWAY_PORT = String(port);

const keys = await import("../keys.mjs");
const control = await import("../control.mjs");

mkdirSync(join(tempHome, ".cache", "magpie"), { recursive: true });
const created = keys.createKey("自检测试");
expectedAuth = `Bearer ${created.secret}`;
writeFileSync(join(tempHome, ".cache", "magpie", "portal-hub-config.json"), JSON.stringify({
  permanentDomain: base,
  tunnelMode: "auto",
  allowedModels: ["p/m", "p/real"],
  enforceWhitelist: true,
}), "utf8");

after(async () => {
  try { keys.flushKeys(); } catch {}
  await new Promise((resolve) => server.close(resolve));
  try { rmSync(tempHome, { recursive: true, force: true }); } catch {}
});

test("runSelfCheck passes local, tunnel and public auth stages and verifies model", async () => {
  const r = await control.runSelfCheck({ model: "p/m" });
  assert.equal(r.ok, true);
  assert.equal(r.stages.length, 3);
  assert.deepEqual(r.stages.map((s) => s.id), ["local", "tunnel", "auth"]);
  assert.ok(r.stages.every((s) => s.ok));
  assert.match(r.summary, /自检通过/);
  assert.match(r.summary, /模型列表 2 个/);
});

test("runSelfCheck reports model not in visible list", async () => {
  const r = await control.runSelfCheck({ model: "p/missing" });
  assert.equal(r.ok, false);
  const auth = r.stages.find((s) => s.id === "auth");
  assert.equal(auth.ok, false);
  assert.match(auth.detail, /不在当前密钥可见列表/);
});
