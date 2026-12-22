// Portal Hub — 模型白名单闭环测试：失效模型检测/清理、别名解析、/v1/models 过滤
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const tempHome = mkdtempSync(join(tmpdir(), "portal-hub-models-test-"));
process.env.USERPROFILE = tempHome;
process.env.HOME = tempHome;
process.env.PORTAL_HUB_GATEWAY_PORT = "1";

const models = await import("../models.mjs");
const configFile = join(tempHome, ".cache", "magpie", "portal-hub-config.json");
mkdirSync(join(tempHome, ".cache", "magpie"), { recursive: true });

after(() => {
  try { rmSync(tempHome, { recursive: true, force: true }); } catch {}
});

test("findStaleModels flags whitelist entries missing from scanned models", () => {
  const list = [{ id: "p/m" }, { id: "p/real" }];
  assert.deepEqual(models.findStaleModels(["p/m", "p/stale", "stale-bare"], list), ["p/stale", "stale-bare"]);
  assert.deepEqual(models.findStaleModels(["p/m"], []), [], "模型列表为空时不应误判失效");
  assert.deepEqual(models.findStaleModels(["m"], list), [], "裸 ID 应能命中 provider/model");
});

test("pruneAllowedModels removes stale entries and persists config", () => {
  writeFileSync(configFile, JSON.stringify({
    allowedModels: ["p/m", "p/stale", "p/real"],
    enforceWhitelist: true,
  }), "utf8");
  const r = models.pruneAllowedModels([{ id: "p/m" }, { id: "p/real" }]);
  assert.deepEqual(r.removed, ["p/stale"]);
  assert.deepEqual(r.allowed, ["p/m", "p/real"]);
  const saved = JSON.parse(readFileSync(configFile, "utf8"));
  assert.deepEqual(saved.allowedModels, ["p/m", "p/real"]);
});

test("resolveModelAlias and filterGatewayModels honor whitelist and aliases", () => {
  writeFileSync(configFile, JSON.stringify({
    allowedModels: ["p/m", "p/real"],
    enforceWhitelist: true,
    modelAliases: { fast: "p/real", bad: "p/other" },
  }), "utf8");
  assert.equal(models.resolveModelAlias("fast"), "p/real");
  assert.equal(models.resolveModelAlias("p/m"), "p/m");

  const filtered = models.filterGatewayModels({
    object: "list",
    data: [{ id: "p/m" }, { id: "p/real" }, { id: "p/other" }],
  });
  const ids = filtered.data.map((m) => m.id).sort();
  assert.deepEqual(ids, ["fast", "p/m", "p/real"]);
  const aliasEntry = filtered.data.find((m) => m.id === "fast");
  assert.equal(aliasEntry.owned_by, "portal-hub-alias");
});
