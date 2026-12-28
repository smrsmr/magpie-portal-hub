// route-ledger.mjs — 网关路由台账旁路补全自动化测试（隔离临时目录）
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const tempHome = mkdtempSync(join(tmpdir(), "portal-hub-route-ledger-test-"));
process.env.USERPROFILE = tempHome;
process.env.HOME = tempHome;

const routesFile = join(tempHome, ".cache", "magpie", "portal-hub-routes.json");
process.env.PORTAL_HUB_ROUTES_FILE = routesFile;

const ledger = await import("../route-ledger.mjs");

after(() => {
  try { ledger.stopRouteLedger(); } catch {}
  try { rmSync(tempHome, { recursive: true, force: true }); } catch {}
});

test("buildRouteSummary 脱敏并组装路由组 / 直连摘要", () => {
  const ledgerRow = {
    route_id: 1798418650401,
    t: "2026-12-28T08:55:16.638+08:00",
    ms: 6482,
    req: "auto/hy4.1-flash",
    model: "hy4.1-flash",
    provider: "anthropic-ai",
    providerName: "Anthropic AI",
    served: "hy4.1-flash-free",
    ep: "/v1/responses → /v1/chat/completions",
    ttft_ms: 2402,
    session: "session-secret-123",
  };
  const traceRow = {
    id: 1798418650401,
    model: "group/auto-hy4-1-flash",
    group: { id: "auto-hy4-1-flash", ref: "auto/hy4.1-flash", name: "Hy4.1 flash", routing: "free", members: ["anthropic-ai/hy4.1-flash", "other/hy4.1-flash"] },
    affinity: { kept: true, why: "turn" },
    tries: [
      { model: "other/hy4.1-flash", who: "secret-user@example.com", account: "other/abc123", status: 429, ms: 320 },
      { model: "anthropic-ai/hy4.1-flash", who: "secret-user@example.com", account: "anthropic-ai/def456", status: 200, ms: 6100 },
    ],
  };
  const route = ledger.buildRouteSummary(ledgerRow, traceRow, 1798418650401);
  assert.equal(route.enrichStatus, "ok");
  assert.equal(route.source, "ledger+trace");
  assert.equal(route.kind, "group");
  assert.equal(route.group.ref, "auto/hy4.1-flash");
  assert.equal(route.group.routing, "free");
  assert.equal(route.group.membersCount, 2);
  assert.equal(route.provider, "anthropic-ai");
  assert.equal(route.targetModel, "anthropic-ai/hy4.1-flash");
  assert.equal(route.served, "hy4.1-flash-free");
  assert.equal(route.retries, 1);
  assert.equal(route.tries.length, 2);
  assert.equal(route.affinity.kept, true);

  // 脱敏断言：绝不出现邮箱 / who / account / session
  const serialized = JSON.stringify(route);
  assert.ok(!serialized.includes("secret-user@example.com"));
  assert.ok(!serialized.includes("\"who\""));
  assert.ok(!serialized.includes("\"account\""));
  assert.ok(!serialized.includes("session-secret"));
  assert.ok(route.tries.every((t) => !("who" in t) && !("account" in t)));

  // 直连模型（无 trace）降级为 ledger only，仍可展示 provider/targetModel/ep
  const direct = ledger.buildRouteSummary({
    route_id: 2, t: "2026-12-28T08:56:00Z", ms: 1200,
    req: "wps-lingxi/model-x", model: "model-x", provider: "wps-lingxi", providerName: "WPS 灵犀",
    served: "model-x-1214", ep: "/v1/messages",
  }, null, 2);
  assert.equal(direct.kind, "model");
  assert.equal(direct.source, "ledger");
  assert.equal(direct.targetModel, "wps-lingxi/model-x");
  assert.equal(direct.provider, "wps-lingxi");
  assert.deepEqual(direct.tries, []);
});

test("matchHubToGateway 按时间+模型 1:1 独占匹配，不误配本地拦截请求", () => {
  ledger.resetRouteLedgerCache({ clearFile: true });
  const base = Date.parse("2026-12-28T08:57:00.000Z");
  const hubRows = [
    // 本地 403 拦截（未进网关），即便同一时刻有相同模型的网关记录也不能匹配（Hub 日志 t 为结束时刻）
    { t: new Date(base + 700).toISOString(), keyName: "旧手机", model: "auto/hy4.1-flash", status: 403, ms: 5, forwarded: false },
    // 两条同模型的已转发请求（结束时刻分别 = base+7000 / base+10000）
    { t: new Date(base + 7000).toISOString(), keyName: "DSH", model: "auto/hy4.1-flash", status: 200, ms: 2100 },
    { t: new Date(base + 10000).toISOString(), keyName: "Codex", model: "auto/hy4.1-flash", status: 200, ms: 2000 },
    // 与上一条同结束时刻的第三方并发请求（竞争同一 route_id 102，只能一对一）
    { t: new Date(base + 10000).toISOString(), keyName: "并发客户端", model: "auto/hy4.1-flash", status: 200, ms: 2000 },
    // 无匹配网关记录
    { t: new Date(base + 20000).toISOString(), keyName: "DSH", model: "other/model", status: 200, ms: 900 },
  ];
  const ledgerRows = [
    // 结束时间 = base+6000&base+1000 = base+7000（与 hub#1 结束 base+7100 差 100ms）
    { route_id: 101, t: new Date(base + 6000).toISOString(), ms: 1000, req: "auto/hy4.1-flash", model: "hy4.1-flash", provider: "p1", providerName: "P1", served: "hy4.1-flash", ep: "/v1/responses → /v1/chat/completions", ttft_ms: 900 },
    // 结束时间 = base+9000 + 1000 = base+10000（与 hub#2 结束 base+10000 完全一致）
    { route_id: 102, t: new Date(base + 9000).toISOString(), ms: 1000, req: "auto/hy4.1-flash", model: "hy4.1-flash", provider: "p2", providerName: "P2", served: "hy4.1-flash", ep: "/v1/responses → /v1/chat/completions", ttft_ms: 850 },
    // 与本地拦截 hub#0 同时间同模型，但该 hub 未转发，不得被消费
    { route_id: 103, t: new Date(base - 500).toISOString(), ms: 1200, req: "auto/hy4.1-flash", model: "hy4.1-flash", provider: "p3", providerName: "P3", served: "hy4.1-flash", ep: "/v1/responses" },
  ];
  const traceRows = [
    { id: 101, group: { id: "auto-hy4-1-flash", ref: "auto/hy4.1-flash", name: "Hy4.1 flash", routing: "free" }, tries: [{ model: "p1/hy4.1-flash", who: "x@y.com", status: 200, ms: 1000 }], affinity: { kept: true, why: "turn" } },
  ];
  const matched = ledger.matchHubToGateway(hubRows, ledgerRows, traceRows, { now: base + 30000 });
  assert.equal(matched.length, 2, "only two forwarded hub rows should match");
  const keys = matched.map((m) => m.hubIndex).sort((a, b) => a - b);
  assert.equal(keys[0], 1, "hub#1 always matches route 101");
  assert.ok(keys[1] === 2 || keys[1] === 3, "exactly one of the two competing hub rows takes route 102");
  assert.ok(!keys.includes(0), "local denied hub#0 must not be matched");
  assert.ok(!keys.includes(4), "unmatched hub#4 must not be matched");
  const rids = matched.map((m) => m.routeId).sort((a, b) => a - b);
  assert.deepEqual(rids, [101, 102], "each gateway route_id used at most once");
  assert.equal(new Set(matched.map((m) => m.hubIndex)).size, matched.length, "one route per hub row");
  assert.equal(new Set(rids).size, rids.length, "one hub row per route_id");
});

test("syncRouteLedgerOnce 持久化与 overlayRoutes 幂等合并、失败降级", async () => {
  ledger.resetRouteLedgerCache({ clearFile: true });
  const hubTime = new Date("2026-12-28T09:00:10.000Z");
  const hubRows = [
    { t: hubTime.toISOString(), keyId: "k1", keyName: "DSH", model: "auto/hy4.1-flash", status: 200, ms: 2000, in: 100, out: 20, path: "/v1/responses", ip: "127.0.0.1" },
    { t: new Date(hubTime.getTime() - 1000).toISOString(), keyId: "k2", keyName: "旧手机", model: "blocked/model", status: 403, ms: 4, path: "/v1/chat/completions", forwarded: false },
  ];
  const reqFile = join(tempHome, ".cache", "magpie", "portal-hub-requests.jsonl");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  mkdirSync(join(tempHome, ".cache", "magpie"), { recursive: true });
  writeFileSync(reqFile, hubRows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

  const ledgerStart = new Date(hubTime.getTime() - 2000);
  ledger.__setRouteFetchersForTest({
    fetchJson: async (path) => {
      if (path.startsWith("/v1/magpie/usage/requests")) {
        return {
          rows: [{
            route_id: 501,
            t: ledgerStart.toISOString(),
            ms: 2000,
            req: "auto/hy4.1-flash",
            model: "hy4.1-flash",
            provider: "p1",
            providerName: "Provider 1",
            served: "hy4.1-flash-free",
            ep: "/v1/responses → /v1/chat/completions",
            ttft_ms: 1200,
          }],
        };
      }
      if (path === "/v1/magpie/trace") {
        return { routes: [{ id: 501, group: { id: "auto-hy4-1-flash", ref: "auto/hy4.1-flash", name: "Hy4.1 flash", routing: "free" }, affinity: { kept: true, why: "turn" }, tries: [{ model: "p1/hy4.1-flash", status: 200, ms: 2000 }] }] };
      }
      throw new Error("unexpected path " + path);
    },
  });

  const res = await ledger.syncRouteLedgerOnce({ now: Date.now() });
  assert.equal(res.ok, true);
  assert.equal(res.matched, 1);
  // 同一 route_id 在后续同步轮次中不再被重复消费
  const res2 = await ledger.syncRouteLedgerOnce({ now: Date.now() });
  assert.equal(res2.ok, true);
  assert.equal(res2.matched, 0);
  assert.equal(existsSync(routesFile), true, "routes cache file persisted");
  const disk = readFileSync(routesFile, "utf8");
  assert.ok(!disk.includes("who"));
  assert.ok(!disk.includes("secret"));

  const { recentCalls } = await import("../requests.mjs");
  const recent = recentCalls(10);
  const out1 = ledger.overlayRoutes(recent, Date.now());
  const out2 = ledger.overlayRoutes(recent, Date.now());
  assert.deepEqual(out1, out2, "overlayRoutes must be idempotent");
  const routed = out1.find((r) => r.model === "auto/hy4.1-flash");
  assert.ok(routed.route && routed.route.provider === "p1");
  assert.equal(routed.route.kind, "group");
  assert.equal(routed.route.group.routing, "free");
  assert.equal(routed.route.targetModel, "p1/hy4.1-flash");
  const blocked = out1.find((r) => r.model === "blocked/model");
  assert.equal(blocked.forwarded, false);
  assert.equal(blocked.route.enrichStatus, "not_forwarded");

  // 未匹配的已转发旧请求 -> unmatched；最近请求 -> pending
  const unm = ledger.overlayRoutes([
    { t: new Date(Date.now() - 120_000).toISOString(), model: "m/x", status: 200, ms: 50 },
    { t: new Date().toISOString(), model: "m/y", status: 200, ms: 50 },
  ], Date.now());
  assert.equal(unm[0].route.enrichStatus, "unmatched");
  assert.equal(unm[1].route.enrichStatus, "pending");

  // 网关持续失败：连续 3 次后 getRouteSyncStatus().ok=false，未匹配请求降级为 unavailable
  ledger.__setRouteFetchersForTest({
    fetchJson: async () => { throw new Error("ECONNREFUSED"); },
  });
  for (let i = 0; i < 3; i++) {
    const fail = await ledger.syncRouteLedgerOnce({ now: Date.now() });
    assert.equal(fail.ok, false);
  }
  assert.equal(ledger.getRouteSyncStatus().ok, false);
  assert.match(ledger.getRouteSyncStatus().lastError, /ECONNREFUSED/);
  const degraded = ledger.overlayRoutes([{ t: new Date(Date.now() - 120_000).toISOString(), model: "m/z", status: 200, ms: 10 }], Date.now());
  assert.equal(degraded[0].route.enrichStatus, "unavailable");

  ledger.__setRouteFetchersForTest(null);
});
