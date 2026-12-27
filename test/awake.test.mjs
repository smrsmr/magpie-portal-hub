// Portal Hub — v3.1.0 防休眠保活（keep-awake）测试
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const tempHome = mkdtempSync(join(tmpdir(), "portal-hub-awake-test-"));
process.env.USERPROFILE = tempHome;
process.env.HOME = tempHome;
process.env.PORTAL_HUB_NO_TUNNEL = "1";
process.env.PORTAL_HUB_NO_OPEN = "1";

mkdirSync(join(tempHome, ".cache", "magpie"), { recursive: true });

const models = await import("../models.mjs");
const awake = await import("../awake.mjs");
const page = await import("../page.mjs");

after(() => {
  try { awake.stopKeepAwake(); } catch {}
  try { page.disposePageBridge(); } catch {}
  try { rmSync(tempHome, { recursive: true, force: true }); } catch {}
});

test("buildKeepAwakeCommand 生成各平台保活命令", () => {
  const win = awake.buildKeepAwakeCommand("win32", 1234);
  assert.equal(win.command, "powershell.exe");
  const winScript = win.args.join(" ");
  assert.ok(winScript.includes("SetThreadExecutionState"));
  assert.ok(winScript.includes("2147483651"));
  assert.ok(winScript.includes("$parent = 1234"));

  const mac = awake.buildKeepAwakeCommand("darwin", 1);
  assert.equal(mac.command, "caffeinate");
  assert.deepEqual(mac.args, ["-d", "-i", "-s"]);

  const linux = awake.buildKeepAwakeCommand("linux", 1);
  assert.equal(linux.command, "systemd-inhibit");
  assert.ok(linux.args.includes("--what=idle:sleep"));

  assert.equal(awake.buildKeepAwakeCommand("freebsd", 1), null);
  assert.equal(awake.isKeepAwakeSupported("freebsd"), false);
  assert.equal(awake.isKeepAwakeSupported("win32"), true);
});

test("keepAwake 配置默认关闭并可持久化", () => {
  assert.equal(models.loadConfig().keepAwake, false);
  const cfg = models.loadConfig();
  cfg.keepAwake = true;
  models.saveConfig(cfg);
  assert.equal(models.loadConfig().keepAwake, true);
  const st = awake.getAwakeStatus();
  assert.equal(st.enabled, true);
  assert.equal(st.supported, true);
  assert.equal(st.platform, process.platform);
});

test("页面快照与 keep-awake 动作校验", () => {
  const snap = page.buildPageSnapshot();
  assert.equal(typeof snap.config.keepAwake, "boolean");
  assert.equal(typeof snap.awake, "object");
  assert.equal(typeof snap.awake.active, "boolean");
  assert.equal(typeof snap.awake.enabled, "boolean");
  assert.ok("lockScreenGuarded" in snap.awake);

  const ok = page.validatePageRequest({ id: "awake-test-1234", action: "keep-awake", at: Date.now(), on: true });
  assert.equal(ok.ok, true);
  assert.equal(ok.payload.on, true);

  const bad = page.validatePageRequest({ id: "awake-test-1235", action: "keep-awake", at: Date.now(), on: "yes" });
  assert.equal(bad.ok, false);
});

test("setKeepAwake 启停保活子进程并更新状态", async () => {
  awake.stopKeepAwake();

  // 关闭状态不启动子进程
  let st = awake.setKeepAwake(false);
  assert.equal(st.enabled, false);
  assert.equal(st.active, false);

  // 开启：等待保活子进程就绪
  st = awake.setKeepAwake(true);
  assert.equal(st.enabled, true);
  assert.equal(models.loadConfig().keepAwake, true);

  if (process.platform === "win32" || process.platform === "darwin") {
    const deadline = Date.now() + 12000;
    while (!awake.getAwakeStatus().active && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 150));
    }
    st = awake.getAwakeStatus();
    assert.equal(st.active, true, `keep-awake child should be active (error: ${st.error})`);
    assert.ok(Number.isInteger(st.pid) && st.pid > 0);
  } else {
    // Linux: systemd-inhibit 在容器/精简系统中可能不存在，只验证不抛异常
    await new Promise((r) => setTimeout(r, 400));
    st = awake.getAwakeStatus();
    assert.equal(typeof st.active, "boolean");
  }

  // 关闭：保活子进程退出
  st = awake.setKeepAwake(false);
  assert.equal(st.enabled, false);
  assert.equal(st.active, false);
  assert.equal(models.loadConfig().keepAwake, false);

  awake.stopKeepAwake();
});

test("锁屏守卫：开启时 VIDEOCONLOCK 设为 0，关闭时恢复原值", () => {
  if (process.platform !== "win32") return;
  awake.setKeepAwake(false);
  const before = awake.getLockScreenTimeout();
  assert.ok(before && Number.isInteger(before.ac) && Number.isInteger(before.dc));

  const applied = awake.applyLockScreenGuard();
  assert.equal(applied.applied, true);
  const during = awake.getLockScreenTimeout();
  assert.equal(during.ac, 0);
  assert.equal(during.dc, 0);
  assert.equal(awake.getAwakeStatus().lockScreenGuarded, true);

  const restored = awake.restoreLockScreenGuard();
  assert.equal(restored, true);
  const after = awake.getLockScreenTimeout();
  assert.equal(after.ac, applied.original.ac);
  assert.equal(after.dc, applied.original.dc);
  assert.equal(awake.getAwakeStatus().lockScreenGuarded, false);
});