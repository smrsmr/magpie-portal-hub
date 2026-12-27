// magpie-portal-hub — 拓扑 / 排障文档自动生成（P2）
//
// 只读汇总本机同步配置、脱敏账号摘要、绑定、期望记录、托管台账、发现证据、历史与通知，
// 输出 Markdown 排障文档。文档绝不含任何凭据 / token / 密码 / 密钥。

import { loadConfig, normalizeSyncConfig } from "./models.mjs";
import * as accounts from "./accounts.mjs";
import {
  getSyncOverview,
  loadLedger,
  loadHistory,
  loadNotifications,
  buildDesiredState,
} from "./sync.mjs";

function cell(v) {
  const s = v == null ? "" : String(v);
  return s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function fmtTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d.toISOString() : String(iso);
}

function providerLabel(p) {
  try {
    return accounts.providerMeta(p)?.label || String(p || "未知");
  } catch {
    return String(p || "未知");
  }
}

function buildTroubleshooting(overview, sc) {
  const tips = [];
  const status = overview?.status || "unlinked";
  const ev = Array.isArray(overview?.autofill?.evidence) ? overview.autofill.evidence : [];
  const nsEv = ev.find((e) => e && e.field === "dnsNs");
  if (status === "unlinked") {
    tips.push("尚未同时连接 Cloudflare 与 DNS 账号：请在本机面板「账号与自动同步」或设置页登录两个账号，登录后会自动只读发现并预览填充。");
  }
  if (status === "auth_expired") {
    tips.push("账号登录已失效：同步已熔断，不再重试写入；请在设置页或面板重新登录，登录成功后会自动补推本地变更。");
  }
  if (status === "conflict") {
    tips.push("存在未托管同名不同值记录或清理确认：打开同步页「查看差异 / 合并」，勾选「接管并替换」后才会写入远端；未托管记录不会被自动覆盖。");
  }
  if (status === "waiting") {
    tips.push("Cloudflare for SaaS 证书仍在验证：已写入验证 TXT / 临时 CNAME，证书 active 后会自动切换为优选 A 记录，期间无需手动干预。");
  }
  if (status === "blocked") {
    tips.push("部分资源被阻塞：检查 Cloudflare for SaaS 是否已启用、Fallback Origin 是否误填 100:: 占位地址、ingress 是否指向网关端口。");
  }
  if (status === "error" || status === "partial" || status === "drift") {
    if (/反复修改/.test(overview?.lastError || "")) {
      tips.push("24 小时内云端记录被反复改回（≥ 3 次）：已暂停自动修复；请检查是否有其它工具 / 脚本在管理该域名，再手动点击「立即修复」继续一次。");
    } else if (overview?.retryAt) {
      tips.push(`服务商限流或暂时不可用：已进入指数退避重试（连续失败 ${overview.consecutiveFailures || 1} 次），下次自动重试时间 ${fmtTime(overview.retryAt)}；也可手动点击「立即同步」立即重试。`);
    } else {
      tips.push("同步存在错误或远端漂移：查看下方「最近同步历史」与「托管资源」中的错误信息，确认后点击「立即同步」或单资源「修复」。");
    }
  }
  if (nsEv && /未委派|未能在线校验/.test(String(nsEv.detail || ""))) {
    tips.push(`DNS NS 委派提示：${nsEv.detail}。请到域名注册商处把 NS 指向 DNS 服务商给出的 nameserver 列表，委派生效后再同步该 zone。`);
  }
  if (sc?.window?.enabled) {
    tips.push(`同步窗口已开启（${sc.window.start} – ${sc.window.end}）：自动同步仅在窗口内执行，窗口外会延后到下一次窗口开始；手动同步不受限制。`);
  }
  if (overview?.consecutiveFailures > 0 && !overview?.retryAt) {
    tips.push("存在连续失败记录：请检查本机网络、系统代理与 DNS 服务商控制台状态。");
  }
  if (!tips.length) {
    tips.push("当前同步状态正常：如遇到异常，可先在同步页执行「预览变更」查看差异，再查看下方历史与台账。");
  }
  return tips;
}

export function generateTopologyDoc(opts = {}) {
  const now = opts.now ? new Date(opts.now) : new Date();
  let cfg;
  try { cfg = opts.cfg || loadConfig(); } catch { cfg = { syncConfig: normalizeSyncConfig() }; }
  const sc = normalizeSyncConfig(cfg.syncConfig);
  let overview;
  try { overview = opts.overview || getSyncOverview(); } catch { overview = {}; }
  let ledger;
  try { ledger = opts.ledger || loadLedger(); } catch { ledger = { resources: {}, policies: {} }; }
  let history;
  try { history = opts.history || loadHistory(10); } catch { history = []; }
  let notifications;
  try { notifications = opts.notifications || loadNotifications(); } catch { notifications = []; }
  if (notifications && !Array.isArray(notifications) && Array.isArray(notifications.items)) notifications = notifications.items;

  let desired = [];
  try { desired = buildDesiredState(cfg, { dnsProvider: overview?.bindings?.dnsProvider || sc.bindings.dnsProvider || "clouddns" }); } catch { desired = []; }

  const accountsPub = Array.isArray(overview?.accounts?.accounts) ? overview.accounts.accounts : accounts.listAccountsPublic();
  const bindings = overview?.bindings || sc.bindings || {};
  const lines = [];
  lines.push("# Portal Hub 同步拓扑与排障文档");
  lines.push("");
  lines.push(`- 生成时间：${now.toISOString()}`);
  lines.push(`- 同步状态：${overview?.status || "unlinked"}（${overview?.headline || "—"}）`);
  lines.push(`- 上次同步：${fmtTime(overview?.lastSyncAt)}`);
  lines.push(`- 下次巡检：${fmtTime(overview?.nextCheckAt)}`);
  if (overview?.lastError) lines.push(`- 最近错误：${overview.lastError}`);
  if (overview?.retryAt) lines.push(`- 退避重试：连续失败 ${overview.consecutiveFailures || 1} 次，下次重试 ${fmtTime(overview.retryAt)}`);
  lines.push("- 安全说明：本文档只包含脱敏摘要，不含任何登录凭据、Token、密码或 API Key；账号凭据只保存在本机 `~/.config/magpie/portal-hub-accounts.json`（0600）。");
  lines.push("");

  lines.push("## 1. 同步拓扑");
  lines.push("");
  lines.push("```text");
  lines.push(`本机 Hub（唯一事实来源）`);
  lines.push(`  ├─ Cloudflare 账号：${providerLabel("cloudflare")} · ${bindings.cloudflareAccountId || "未绑定"} · zone ${bindings.zoneName || "未绑定"}`);
  lines.push(`  │    主域名 ${bindings.primaryHost || cfg.permanentDomain || "未设置"} → 隧道 ${bindings.tunnelName || "未绑定"}（${bindings.tunnelId || "—"}）`);
  lines.push(`  │    Fallback Origin：${bindings.fallbackOrigin || "未设置"}`);
  lines.push(`  └─ DNS 账号：${providerLabel(bindings.dnsProvider || "clouddns")} · ${bindings.dnsAccountId || "未绑定"} · zone ${bindings.dnsZone || "未绑定"}`);
  lines.push(`       优选入口 ${bindings.preferredHost || cfg.preferredIps?.host || "未设置"} → ${(cfg.preferredIps?.ips || []).join(" / ") || "未配置 IP"}`);
  lines.push("```");
  lines.push("");

  lines.push("## 2. 账号（脱敏）");
  lines.push("");
  if (!accountsPub.length) {
    lines.push("尚未登录任何账号。");
  } else {
    lines.push("| 服务商 | 账号 ID | 标签 | 认证方式 | 状态 | Zones | 权限 | 上次校验 |");
    lines.push("|---|---|---|---|---|---|---|---|");
    for (const a of accountsPub) {
      const zones = (a.zones || []).map((z) => z.name || z).join(", ") || "—";
      lines.push(`| ${cell(providerLabel(a.provider))} | ${cell(a.id)} | ${cell(a.label)} | ${cell(a.authType)} | ${cell(a.status)} | ${cell(zones)} | ${cell((a.scopes || []).join(", ") || "—")} | ${cell(fmtTime(a.lastVerifiedAt))} |`);
    }
  }
  lines.push("");

  lines.push("## 3. 同步规则与绑定");
  lines.push("");
  lines.push(`- 自动同步：${sc.enabled ? "开启" : "关闭"} · 模式：${sc.mode === "notify" ? "仅提示" : "自动"} · 巡检间隔：${sc.intervalSec}s · 自动刷新优选 IP：${sc.autoRefreshPreferred ? "开启" : "关闭"}`);
  lines.push(`- 同步窗口：${sc.window?.enabled ? `${sc.window.start} – ${sc.window.end}` : "未启用（全天）"} · 写入限速间隔：${sc.writeGapMs}ms`);
  const scopes = Object.entries(sc.scopes || {}).filter(([, v]) => v !== false).map(([k]) => k).join(", ") || "无";
  lines.push(`- 同步范围：${scopes}`);
  lines.push(`- 绑定：zone=${bindings.zoneName || "—"}（${bindings.zoneId || "—"}）· tunnel=${bindings.tunnelName || "—"}（${bindings.tunnelId || "—"}）· DNS=${providerLabel(bindings.dnsProvider || "—")} / ${bindings.dnsZone || "—"} · 优选入口=${bindings.preferredHost || "—"}`);
  lines.push("");

  lines.push("## 4. 期望记录（来自本机配置）");
  lines.push("");
  if (!desired.length) {
    lines.push("尚未生成期望记录（请先配置永久域名 / 优选入口，或开启对应同步范围）。");
  } else {
    lines.push("| 类型 | 资源 | 记录 | 期望值 |");
    lines.push("|---|---|---|---|");
    for (const d of desired) {
      const val = d.kind === "dns_a_set"
        ? `${(d.desired?.values || []).join(" / ")}（TTL ${d.desired?.ttl || 60}）`
        : (d.desired?.content || d.desired?.origin || d.desired?.hostname || JSON.stringify(d.desired || {}));
      lines.push(`| ${cell(d.kind)} | ${cell(d.name)} | ${cell(d.recordType || "")} | ${cell(val)} |`);
    }
  }
  lines.push("");

  lines.push("## 5. 托管台账（Hub 管理记录）");
  lines.push("");
  const resources = Object.values(ledger.resources || {});
  if (!resources.length) {
    lines.push("台账为空：尚未接管或写入任何远端记录。");
  } else {
    lines.push("| 资源 Key | 服务商 | 类型 | 托管 | 阶段 | 策略 | 期望 | 上次应用 |");
    lines.push("|---|---|---|---|---|---|---|---|");
    for (const r of resources) {
      const pol = (ledger.policies && ledger.policies[r.key]) || "auto";
      lines.push(`| ${cell(r.key)} | ${cell(providerLabel(r.provider))} | ${cell(r.recordType || r.kind)} | ${r.managed ? "是" : "否"} | ${cell(r.stage || "—")} | ${cell(pol)} | ${cell(JSON.stringify(r.desired || {}))} | ${cell(fmtTime(r.lastAppliedAt))} |`);
    }
  }
  lines.push("");

  lines.push("## 6. 只读发现证据");
  lines.push("");
  const evidence = Array.isArray(overview?.autofill?.evidence) ? overview.autofill.evidence : [];
  if (!evidence.length) {
    lines.push("暂无发现证据：在同步页或面板点击「预览自动填充 / 重新发现」生成。");
  } else {
    for (const ev of evidence) {
      lines.push(`- **${ev.label || ev.field}**：${ev.detail || ""}${ev.value != null && !Array.isArray(ev.value) ? `（${ev.value}）` : ""}`);
    }
  }
  const discErrors = Array.isArray(overview?.autofill?.errors) ? overview.autofill.errors : [];
  if (discErrors.length) {
    lines.push("");
    lines.push("发现阶段降级 / 未授权项：");
    for (const e of discErrors) lines.push(`- ${e.source || "发现"}：${e.message || JSON.stringify(e)}`);
  }
  lines.push("");

  lines.push("## 7. 最近同步历史");
  lines.push("");
  if (!history.length) {
    lines.push("暂无同步历史。");
  } else {
    lines.push("| 时间 | 触发 | 状态 | 变更 | 冲突 | 错误 | 可回滚 | 消息 |");
    lines.push("|---|---|---|---|---|---|---|---|");
    for (const h of history.slice(0, 10)) {
      const rb = h.rolledBackAt ? "已回滚" : (h.rollbackable ? "可回滚" : "—");
      lines.push(`| ${cell(fmtTime(h.at))} | ${cell(h.trigger || "")} | ${cell(h.status || "")} | ${cell(h.changes ?? 0)} | ${cell(h.conflicts ?? 0)} | ${cell(h.errors ?? 0)} | ${rb} | ${cell(h.message || "")} |`);
    }
  }
  lines.push("");

  lines.push("## 8. 最近通知");
  lines.push("");
  if (!notifications.length) {
    lines.push("暂无通知。");
  } else {
    for (const n of notifications.slice(0, 8)) {
      lines.push(`- [${n.level || "info"}${n.read ? " · 已读" : " · 未读"}] ${fmtTime(n.at)} · ${n.title || ""}：${n.message || ""}`);
    }
  }
  lines.push("");

  lines.push("## 9. 排障建议");
  lines.push("");
  for (const tip of buildTroubleshooting(overview, sc)) lines.push(`- ${tip}`);
  lines.push("");
  lines.push("常用排查步骤：");
  lines.push("1. 在本机面板打开 `GET /api/sync/state` 与 `GET /api/sync/notifications`，确认同步状态与最近错误。");
  lines.push("2. 用公共 DoH 或 `dig` 核对优选入口 A 记录是否与本地 `preferredIps` 一致（注意 TTL 与解析缓存）。");
  lines.push("3. 核对 DNS 服务商控制台中的 zone NS 委派是否与注册商一致。");
  lines.push("4. 若远端被其它工具改回，先停止其它工具，再在同步页手动点击「立即修复 / 立即同步」。");
  lines.push("5. 需要撤销最近一次同步时，在同步历史中点击「回滚」（仅支持可回滚的运行）。");
  lines.push("");

  const markdown = lines.join("\n");
  return {
    ok: true,
    generatedAt: now.toISOString(),
    filename: `portal-hub-topology-${now.toISOString().slice(0, 10)}.md`,
    markdown,
  };
}
