// Portal Hub — cloudflared 更新/替换测试：Windows 服务占用识别、直接替换与提权助手脚本
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, copyFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn, execFile } from "node:child_process";

const tempHome = mkdtempSync(join(tmpdir(), "portal-hub-cf-upgrade-test-"));
process.env.USERPROFILE = tempHome;
process.env.HOME = tempHome;
process.env.PORTAL_HUB_NO_TUNNEL = "1";
process.env.PORTAL_HUB_NO_OPEN = "1";
process.env.PORTAL_HUB_GATEWAY_PORT = "1";
process.env.PORTAL_HUB_CF_CONFIG = join(tempHome, ".cloudflared", "config.yml");
process.env.PORTAL_HUB_CF_SERVICE = "portal-hub-test-nonexistent-service";

const cacheDir = join(tempHome, ".cache", "magpie");
mkdirSync(cacheDir, { recursive: true });
mkdirSync(join(tempHome, ".cloudflared"), { recursive: true });

const cfservice = await import("../cfservice.mjs");

after(() => {
  try { rmSync(tempHome, { recursive: true, force: true }); } catch {}
});

test("serviceImagePathReferences matches quoted/unquoted target paths case-insensitively", () => {
  const target = "C:\\Users\\demo\\.cache\\magpie\\cloudflared.exe";
  assert.equal(cfservice.serviceImagePathReferences(`"${target}" --config "C:\\Windows\\System32\\config\\systemprofile\\.cloudflared\\config.yml" tunnel run portal-hub`, target), true);
  assert.equal(cfservice.serviceImagePathReferences(`${target.replace(/\\/g, "/")} --config x.yml tunnel run portal-hub`, target), true);
  assert.equal(cfservice.serviceImagePathReferences(`"${target.toUpperCase()}" tunnel run portal-hub`, target), true);
  assert.equal(cfservice.serviceImagePathReferences(`"C:\\Program Files\\cloudflared\\cloudflared.exe" tunnel run portal-hub`, target), false);
  assert.equal(cfservice.serviceImagePathReferences(`"${target}.bak" tunnel run portal-hub`, target), false);
  assert.equal(cfservice.serviceImagePathReferences("", target), false);
  assert.equal(cfservice.serviceImagePathReferences(`"${target}"`, ""), false);
});

test("replaceCfBinaryWithService replaces unlocked binary without service involvement", async () => {
  const target = join(cacheDir, "cloudflared.exe");
  const tmp = target + ".download";
  writeFileSync(target, "old-binary", "utf8");
  writeFileSync(tmp, "new-binary", "utf8");
  const phases = [];
  const r = await cfservice.replaceCfBinaryWithService(tmp, target, (p) => phases.push(p));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.replaced, true);
  assert.equal(existsSync(tmp), false);
  assert.equal(readFileSync(target, "utf8"), "new-binary");
});

test("upgrade helper script copies tmp over target when service is not running", { skip: process.platform !== "win32" }, async () => {
  const script = cfservice.writeHelperScript();
  assert.ok(script && existsSync(script));
  const target = join(cacheDir, "cloudflared-helper-target.exe");
  const tmp = target + ".download";
  const resultFile = join(cacheDir, "helper-upgrade-result.json");
  writeFileSync(target, "old-helper-binary", "utf8");
  writeFileSync(tmp, "new-helper-binary", "utf8");
  try { rmSync(resultFile, { force: true }); } catch {}

  const code = await new Promise((resolve) => {
    execFile("powershell.exe", [
      "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script,
      "-Action", "upgrade",
      "-ServiceName", "portal-hub-test-nonexistent-service",
      "-TmpExe", tmp,
      "-TargetExe", target,
      "-ResultFile", resultFile,
    ], { timeout: 30000, windowsHide: true }, (err, stdout, stderr) => {
      resolve(err ? 1 : 0);
    });
  });
  assert.equal(code, 0);
  const res = JSON.parse(readFileSync(resultFile, "utf8"));
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(readFileSync(target, "utf8"), "new-helper-binary");
  assert.equal(existsSync(tmp), false);
});

test("replaceCfBinaryWithService reports clear error when binary is locked by another process", { skip: process.platform !== "win32" }, async () => {
  const pingSrc = join(process.env.SystemRoot || "C:\\Windows", "System32", "ping.exe");
  if (!existsSync(pingSrc)) return;
  const target = join(cacheDir, "locked.exe");
  const tmp = target + ".download";
  copyFileSync(pingSrc, target);
  const orig = readFileSync(target);
  writeFileSync(tmp, "new-locked-binary", "utf8");
  const child = spawn(target, ["-n", "30", "127.0.0.1"], { stdio: "ignore", windowsHide: true });
  await new Promise((r) => setTimeout(r, 300));
  try {
    const r = await cfservice.replaceCfBinaryWithService(tmp, target);
    assert.equal(r.ok, false);
    assert.match(r.error, /正被其它进程占用|无法覆盖/);
    assert.deepEqual(readFileSync(target), orig);
    assert.equal(existsSync(tmp), true);
  } finally {
    try { child.kill("SIGKILL"); } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
});
