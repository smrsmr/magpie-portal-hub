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
const providersStateFile = join(tempHome, ".cache", "magpie", "providers-state.json");
const providersConfigFile = join(tempHome, ".config", "magpie", "providers.json");
mkdirSync(join(tempHome, ".cache", "magpie"), { recursive: true });
mkdirSync(join(tempHome, ".config", "magpie"), { recursive: true });

function writeProviderFixtures() {
  writeFileSync(providersStateFile, JSON.stringify({
    version: 1,
    providers: {
      providers: [
        {
          id: "opencode-go",
          name: "OpenCode Go",
          off: false,
          chosen: ["qwen3-v4.1-flash", "qwen3-v4.1-flash-free"],
          models: [
            { id: "qwen3-v4.1-flash", on: true, free: false, rate: 0.5, context: 1000000, name: "Paid Flash" },
            { id: "qwen3-v4.1-flash-free", on: true, free: true, context: 200000, name: "Free Flash" },
          ],
        },
        {
          id: "volcengine",
          name: "Volcengine",
          off: true,
          chosen: ["qwen3-v4.1-flash"],
          models: [
            { id: "qwen3-v4.1-flash", on: true, free: false, context: 1048576, name: "Disabled Provider Model" },
          ],
        },
        {
          id: "hunyuan-ai",
          name: "Hunyuan AI",
          off: false,
          chosen: ["qwen3-v4.1-flash", "hy4flash-free"],
          models: [
            { id: "qwen3-v4.1-flash", on: true, free: true, context: 1000000 },
            { id: "hy4flash-free", on: true, free: true, context: 960000 },
          ],
        },
      ],
      gateway: {
        groups: [
          {
            id: "auto/qwen3-v4.1-flash",
            name: "Qwen V4.1 Flash",
            context: 1000000,
            members: ["hunyuan-ai/qwen3-v4.1-flash", "opencode-go/qwen3-v4.1-flash-free"],
          },
          {
            id: "auto/hy4flash-free",
            name: "Hy4 flash (FREE)",
            context: 1000000,
            members: ["hunyuan-ai/hy4flash-free"],
          },
        ],
      },
    },
  }), "utf8");
  writeFileSync(providersConfigFile, JSON.stringify({
    groups: [
      {
        id: "auto-qwen3-v4-1-flash",
        name: "Qwen V4.1 Flash",
        members: ["hunyuan-ai/qwen3-v4.1-flash", "opencode-go/qwen3-v4.1-flash-free"],
        routing: "free",
        context: 1000000,
      },
      {
        id: "auto-hy4flash-free",
        name: "Hy4 flash (FREE)",
        members: ["hunyuan-ai/hy4flash-free"],
        routing: "free",
        context: 1000000,
      },
    ],
  }), "utf8");
}

after(() => {
  try { rmSync(tempHome, { recursive: true, force: true }); } catch {}
});

test("findStaleModels flags whitelist entries missing from scanned models", () => {
  const list = [{ id: "p/m" }, { id: "p/real" }];
  assert.deepEqual(models.findStaleModels(["p/m", "p/stale", "stale-bare"], list), ["p/stale", "stale-bare"]);
  assert.deepEqual(models.findStaleModels(["p/m"], []), [], "模型列表为空时不应误判失效");
  assert.deepEqual(models.findStaleModels(["m"], list), [], "裸 ID 应能命中 provider/model");
  assert.deepEqual(
    models.findStaleModels(["wps-lingxi/x"], [{ id: "opencode-go/x" }]),
    ["wps-lingxi/x"],
    "带 provider 前缀的条目不应被其他供应商的同名模型掩盖"
  );
});

test("scanModels skips disabled providers and falls back to local route groups", async () => {
  writeProviderFixtures();
  const list = await models.scanModels();
  const ids = list.map((m) => m.id);
  assert.ok(!ids.includes("volcengine/qwen3-v4.1-flash"), "已关闭供应商的模型不应出现在扫描结果");
  assert.ok(ids.includes("opencode-go/qwen3-v4.1-flash"));
  assert.ok(ids.includes("auto/qwen3-v4.1-flash"), "网关不可用时仍应保留本地路由组");
  assert.ok(ids.includes("auto/hy4flash-free"));

  const autoQwen = list.find((m) => m.id === "auto/qwen3-v4.1-flash");
  assert.equal(autoQwen.free, true);
  assert.equal(autoQwen.context, 1000000);
  assert.equal(autoQwen.providerName, "路由组");
  assert.ok(autoQwen.badges.includes("免费"));
  assert.ok(autoQwen.badges.includes("1M"));

  const autoHy = list.find((m) => m.id === "auto/hy4flash-free");
  assert.equal(autoHy.free, true);
  assert.ok(autoHy.badges.includes("免费"));

  assert.deepEqual(
    models.findStaleModels(["auto/qwen3-v4.1-flash", "auto/hy4flash-free", "opencode-go/qwen3-v4.1-flash-free", "volcengine/qwen3-v4.1-flash"], list),
    ["volcengine/qwen3-v4.1-flash"]
  );
});

test("only_free accepts free auto route groups and rejects paid models", () => {
  writeProviderFixtures();
  const cfg = { enforceWhitelist: false, allowedModels: [] };
  models.setOptionsSource({ option: (plugin, key) => key === "only_free" });
  try {
    assert.equal(models.isModelAllowed("auto/qwen3-v4.1-flash", cfg), true, "routing:free 的 auto 路由组应视为免费");
    assert.equal(models.isModelAllowed("opencode-go/qwen3-v4.1-flash-free", cfg), true);
    assert.equal(models.isModelAllowed("opencode-go/qwen3-v4.1-flash", cfg), false);
  } finally {
    models.setOptionsSource(null);
  }
});

test("prefixed whitelist entries do not leak across providers", () => {
  const cfg = { enforceWhitelist: true, allowedModels: ["wps-lingxi/x"] };
  assert.equal(models.isModelAllowed("wps-lingxi/x", cfg), true);
  assert.equal(models.isModelAllowed("opencode-go/x", cfg), false);
  assert.equal(models.isModelAllowed("x", cfg), true, "裸请求仍可命中带前缀白名单条目");

  const bareCfg = { enforceWhitelist: true, allowedModels: ["x"] };
  assert.equal(models.isModelAllowed("opencode-go/x", bareCfg), true);
  assert.equal(
    models.isModelAllowedForKey("wps-lingxi/x", { allowedModels: ["opencode-go/x"] }, { enforceWhitelist: false, allowedModels: [] }),
    false
  );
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
